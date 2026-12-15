/**
 * Zero-dependency context hygiene & skill audit core engine for `dsh-harness-kit`.
 *
 * Uses only Node.js built-in modules (`node:fs`, `node:path`, `node:os`,
 * `node:crypto`, `node:child_process`) so offline and intranet DSH profiles can
 * check `AGENTS.md` size/line caps, dead repository paths/links, line-anchor
 * drift, and skill telemetry without external dependencies.
 *
 * @module dsh-harness-kit/context-hygiene
 */

import { execFile, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  DEFAULT_CONTEXT_HYGIENE_DOC_FILES,
  DEFAULT_CONTEXT_HYGIENE_MAX_BYTES,
  DEFAULT_CONTEXT_HYGIENE_MAX_LINES,
} from './config.js'

export const CONTEXT_HYGIENE_SKILL_NAME = 'context-hygiene'

export const CONTEXT_HYGIENE_SKILL_CONTENT = [
  '# Context Hygiene: AGENTS.md Slimming & Skills Audit Workflow',
  '',
  'Invoked on demand when the user explicitly enters `/context-hygiene` to slim stale repository context files and audit resident skills.',
  '',
  '## 1. Baseline Inventory (Inspect Before Editing)',
  '- If `context_hygiene_audit` is available, call it first to gather `AGENTS.md` / `README.md` byte & line metrics, dead links/paths, line anchors, tombstones, and skill telemetry.',
  '- Otherwise, use `read` on existing `AGENTS.md` / `README.md` (or configured `docFiles`) and active build/test manifests (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, etc.), and use `glob` then `read` on `.agents/skills/*/SKILL.md` (never call `read` on a directory).',
  '- Verify that cited repository paths exist and documented verification commands match actual project scripts or targets.',
  '',
  '## 2. Three-Bucket Rule Classification (Never Trim Blindly)',
  'Classify every existing rule in `AGENTS.md` into one of three buckets:',
  '1. **Remove (redundant or stale)**: directory-tree echoes, commands already obvious from manifests, generic LLM no-ops, dated removal tombstones, and fragile hardcoded line anchors (`file:line`).',
  '2. **Migrate to CI/checks**: deterministic constraints (boundary imports, naming/schema rules, copy regexes) should become lint/test/CI checks before removing the prose rule.',
  '3. **Protect & keep (prose-only guardrails)**: high-risk business/compliance red lines, non-obvious invariants, and pitfalls not discoverable from code or types—keep these even when close to the size cap.',
  '',
  '## 3. Rewrite Root `AGENTS.md` Concisely',
  '- Stay within configured `maxBytes` / `maxLines` (defaults: `<= 12,800` bytes and `<= 180` lines; keep small repos small and never pad to a lower bound).',
  '- Keep only four focused sections: (1) module/code map (directory or symbol level), (2) invariants not covered by automated checks, (3) irreducible high-risk business/compliance red lines, (4) minimal verification commands and project facts.',
  '- Move decision history and rejected alternatives to `.agents/notes/` or `docs/`; merge overlapping rules and prefer positive phrasing.',
  '- Present the three-bucket plan and confirm with the user before deleting ambiguous rules or deferring CI migrations. After editing, re-run `context_hygiene_audit` (or re-verify zero dead links/paths and budget compliance).',
  '',
  '## 4. Skills Audit & Exit Recommendations',
  '- Summarize each skill\'s directory bytes, `SKILL.md` line count, `description` length, hit count, `lastUsed` timestamp, and repo count from `context_hygiene_audit` (or configured `statsPath`, default `~/.dsh/context-hygiene-stats.json`).',
  '- Output only recommendations (remove, disable, or mark `disable-model-invocation`); **never delete or edit any global or shared Skill source file without explicit user confirmation**.',
].join('\n')

const KNOWN_FILE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.json', '.jsonc', '.yml', '.yaml', '.toml', '.xml', '.ini', '.conf',
  '.md', '.mdx', '.txt', '.rst',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.py', '.go', '.rs', '.ets', '.java', '.kt', '.swift',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp',
  '.css', '.scss', '.less', '.html', '.htm', '.svg', '.sql', '.graphql',
])

const KNOWN_REPO_DIR_PREFIXES = new Set([
  'src', 'lib', 'app', 'apps', 'packages', 'pkg', 'bin', 'scripts', 'script',
  'test', 'tests', '__tests__', 'spec', 'docs', 'doc', 'examples', 'example',
  'config', 'configs', 'public', 'assets', 'internal', 'cmd', 'tools',
  '.agents', '.github', '.claude',
])

const CHECKABLE_PACKAGE_SCRIPTS = ['test', 'check', 'lint', 'build', 'typecheck']
const DEFAULT_STALE_DAYS = 30
const MAX_AUDIT_WALK_ENTRIES = 2000

function countTextLines(raw) {
  return raw === '' ? 0 : raw.replace(/\r?\n$/, '').split(/\r?\n/).length
}

const MARKDOWN_LINK_RE = /(!?)\[[^\]]*\]\(([^)\n]+)\)/g
const INLINE_CODE_RE = /`([^`\n]+)`/g
const LINE_ANCHOR_RE = /(?:^|[\s(`])([A-Za-z0-9_./-]+\.(?:js|mjs|cjs|ts|tsx|jsx|ets|py|go|rs|cpp|cc|h|hpp|c|md):\d+(?:-\d+)?)(?=$|[\s)`.,;:])/g
const DATE_PREFIX_RE = /\b20\d\d-\d\d-\d\d\b/
const TOMBSTONE_WORD_RE = /(已删除|曾用|已废弃|已下线|已移除|不再使用|\bdeprecated\b|\bremoved\b)/i

/**
 * Resolve the local telemetry stats file path.
 * @param customPath - optional explicit path override.
 * @returns resolved absolute path.
 */
export function resolveStatsPath(customPath) {
  if (typeof customPath === 'string' && customPath.trim() !== '') {
    return path.resolve(customPath.trim())
  }
  const dshHome = process.env.DSH_HOME?.trim()
  return path.join(dshHome !== undefined && dshHome !== '' ? dshHome : path.join(os.homedir(), '.dsh'), 'context-hygiene-stats.json')
}

function isInsideRoot(root, target) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function normalizeRelPosix(root, absPath) {
  return path.relative(root, absPath).split(path.sep).join('/')
}

/**
 * Load optional `<cwd>/.context-hygiene.json` overrides without throwing on malformed files.
 * @param cwd - workspace root directory.
 * @returns `{ config, warnings }`.
 */
export function loadProjectConfig(cwd) {
  const filePath = path.join(cwd, '.context-hygiene.json')
  if (!fs.existsSync(filePath)) return { config: {}, warnings: [] }
  try {
    const rawText = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(rawText)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        config: {},
        warnings: [{
          code: 'invalid-config',
          file: '.context-hygiene.json',
          line: 1,
          message: '.context-hygiene.json must contain a JSON object; using plugin defaults.',
        }],
      }
    }
    const config = {}
    if (typeof parsed.maxBytes === 'number' && Number.isFinite(parsed.maxBytes) && parsed.maxBytes >= 1) {
      config.maxBytes = Math.floor(parsed.maxBytes)
    }
    if (typeof parsed.maxLines === 'number' && Number.isFinite(parsed.maxLines) && parsed.maxLines >= 1) {
      config.maxLines = Math.floor(parsed.maxLines)
    }
    if (Array.isArray(parsed.docFiles)) {
      const files = parsed.docFiles.filter(item => typeof item === 'string' && item.trim() !== '').map(s => s.trim())
      if (files.length > 0) config.docFiles = files
    }
    if (Array.isArray(parsed.ignorePaths)) {
      config.ignorePaths = parsed.ignorePaths
        .filter(item => typeof item === 'string' && item.trim() !== '')
        .map(s => s.trim())
    }
    if (typeof parsed.checkLineAnchors === 'boolean') {
      config.checkLineAnchors = parsed.checkLineAnchors
    }
    if (Array.isArray(parsed.protectedSections)) {
      config.protectedSections = parsed.protectedSections
        .filter(item => typeof item === 'string' && item.trim() !== '')
        .map(s => s.trim())
    }
    return { config, warnings: [] }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return {
      config: {},
      warnings: [{
        code: 'invalid-config',
        file: '.context-hygiene.json',
        line: 1,
        message: `could not parse .context-hygiene.json (${msg}); using plugin defaults.`,
      }],
    }
  }
}

const execFileAsync = promisify(execFile)

function isStructuralGitStatusOutput(output, docFiles) {
  const trimmed = output.trimEnd()
  if (trimmed === '') return false

  const docSet = new Set(docFiles.map(file => file.replace(/^\.\//, '').replace(/\\/g, '/').toLowerCase()))
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.length < 4) continue
    const status = line.slice(0, 2)
    if (/[?ADRC]/.test(status)) return true
    const rawPath = line.slice(3).trim()
    const candidates = rawPath.includes(' -> ') ? rawPath.split(' -> ') : [rawPath]
    for (const candidate of candidates) {
      const clean = candidate.replace(/^"(.*)"$/, '$1').replace(/^\.\//, '').replace(/\\/g, '/')
      const lower = clean.toLowerCase()
      if (docSet.has(lower) || lower === 'package.json' || lower.startsWith('scripts/') || lower.startsWith('.agents/skills/')) {
        return true
      }
    }
  }
  return false
}

/**
 * Detect whether git working tree has structural changes (add/delete/rename/copy/untracked)
 * or edits to docFiles / package.json / scripts/. Returns `null` when git is unavailable.
 */
function hasStructuralGitChanges(cwd, docFiles) {
  let output
  try {
    output = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  return isStructuralGitStatusOutput(output, docFiles)
}

async function hasStructuralGitChangesAsync(cwd, docFiles) {
  let output
  try {
    output = (await execFileAsync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
    })).stdout
  } catch {
    return null
  }
  return isStructuralGitStatusOutput(output, docFiles)
}

/**
 * Strip fenced code blocks (``` / ~~~) and HTML comments while preserving 1-based line numbers.
 */
function stripCodeAndComments(raw) {
  const lines = raw.split(/\r?\n/)
  const out = []
  let fence = null
  let inHtmlComment = false

  for (const originalLine of lines) {
    let line = originalLine
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (!inHtmlComment && fenceMatch) {
      const marker = fenceMatch[1]
      if (fence === null) {
        fence = { char: marker[0], len: marker.length }
        out.push('')
        continue
      }
      if (fence.char === marker[0] && marker.length >= fence.len && /^\s*(?:`{3,}|~{3,})\s*$/.test(line)) {
        fence = null
        out.push('')
        continue
      }
    }
    if (fence !== null) {
      out.push('')
      continue
    }

    let cleaned = ''
    let idx = 0
    while (idx < line.length) {
      if (inHtmlComment) {
        const end = line.indexOf('-->', idx)
        if (end === -1) {
          idx = line.length
          break
        }
        inHtmlComment = false
        idx = end + 3
        continue
      }
      const start = line.indexOf('<!--', idx)
      if (start === -1) {
        cleaned += line.slice(idx)
        break
      }
      cleaned += line.slice(idx, start)
      const end = line.indexOf('-->', start + 4)
      if (end === -1) {
        inHtmlComment = true
        break
      }
      idx = end + 3
    }
    out.push(cleaned)
  }
  return out
}

function isIgnoredTarget(target, ignorePatterns) {
  if (!ignorePatterns || ignorePatterns.length === 0) return false
  const clean = target.replace(/^\.\//, '').replace(/\\/g, '/')
  for (const pattern of ignorePatterns) {
    const norm = pattern.replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (norm === '') continue
    if (clean === norm || clean.startsWith(`${norm}/`)) return true
  }
  return false
}

function stripLineSuffix(token) {
  const lineHash = token.match(/^(.*?)#L\d+(?:-L?\d+)?$/i)
  if (lineHash) return lineHash[1]
  const colonLine = token.match(/^(.*?):(\d+(?:-\d+)?)$/)
  if (colonLine) return colonLine[1]
  return token
}

function isExternalOrPlaceholderLink(rawTarget) {
  if (rawTarget === '' || rawTarget.startsWith('#')) return true
  if (rawTarget.startsWith('<') && rawTarget.endsWith('>')) return true
  return /^(?:https?:|mailto:|file:|data:|javascript:|vscode:|conversation:)/i.test(rawTarget)
}

function extractLinkPath(rawInsideParens) {
  let target = rawInsideParens.trim()
  if (target.startsWith('<')) {
    const close = target.indexOf('>')
    if (close !== -1) target = target.slice(1, close).trim()
  } else {
    const spaceIdx = target.search(/\s/)
    if (spaceIdx !== -1) target = target.slice(0, spaceIdx)
  }
  if (isExternalOrPlaceholderLink(target)) return null
  const noQuery = target.split(/[?#]/)[0]
  if (noQuery === '') return null
  try {
    return decodeURIComponent(noQuery)
  } catch {
    return noQuery
  }
}

function isRepoPathCandidate(token, topEntries) {
  if (!token.includes('/')) return null
  if (/^(?:\/|~|\$|-|@|https?:|file:|node:|npm:|git\+|ssh:)/i.test(token)) return null
  if (/[\s*?{}<>|;&=()"'`]/.test(token) || token.includes('...')) return null
  if (token.startsWith('http:') || token.startsWith('https:')) return null

  const clean = stripLineSuffix(token)
  if (!clean.includes('/')) return null

  const hadTrailingSlash = clean.endsWith('/')
  const withoutTrailing = clean.replace(/\/+$/, '')
  if (withoutTrailing === '' || withoutTrailing === '.' || withoutTrailing === '..') return null

  const withoutDotSlash = withoutTrailing.replace(/^\.\//, '')
  const firstSeg = withoutDotSlash.split('/')[0]
  if (!firstSeg || firstSeg.includes(':')) return null

  const ext = path.extname(withoutTrailing).toLowerCase()
  const hasKnownExt = ext !== '' && KNOWN_FILE_EXTENSIONS.has(ext)
  const hasTopEntry = topEntries.has(firstSeg)
  const isKnownDir = hadTrailingSlash && KNOWN_REPO_DIR_PREFIXES.has(firstSeg)

  if (!hasKnownExt && !hasTopEntry && !isKnownDir) return null
  return withoutTrailing
}

function readPackageCheckScripts(root) {
  const pkgPath = path.join(root, 'package.json')
  if (!fs.existsSync(pkgPath)) return []
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    const scripts = pkg?.scripts
    if (scripts === null || typeof scripts !== 'object') return []
    return CHECKABLE_PACKAGE_SCRIPTS.filter(name => typeof scripts[name] === 'string' && scripts[name].trim() !== '')
  } catch {
    return []
  }
}

/**
 * Inspect workspace context documents (`AGENTS.md`, `README.md`, etc.) directly on disk.
 *
 * Size and line caps (`maxBytes`, `maxLines`) apply strictly to `AGENTS.md` so
 * ordinary long `README.md` files are only checked for dead links and dead paths.
 *
 * @param cwd - workspace root directory.
 * @param options - hygiene options.
 * @returns structured health report.
 */
export function checkContextHealth(cwd, options = {}) {
  const startMs = Date.now()
  if (typeof cwd !== 'string' || cwd.trim() === '' || !fs.existsSync(cwd)) {
    return {
      ok: true,
      skippedReason: 'invalid-cwd',
      errors: [],
      warnings: [],
      checkedFiles: [],
      metrics: {},
      durationMs: Date.now() - startMs,
    }
  }

  const root = path.resolve(cwd)
  const { config: projectCfg, warnings: configWarnings } = loadProjectConfig(root)

  const maxBytes = projectCfg.maxBytes ?? options.maxBytes ?? DEFAULT_CONTEXT_HYGIENE_MAX_BYTES
  const maxLines = projectCfg.maxLines ?? options.maxLines ?? DEFAULT_CONTEXT_HYGIENE_MAX_LINES
  const docFiles = projectCfg.docFiles ?? options.docFiles ?? DEFAULT_CONTEXT_HYGIENE_DOC_FILES
  const ignorePaths = projectCfg.ignorePaths ?? options.ignorePaths ?? []
  const checkLineAnchors = projectCfg.checkLineAnchors ?? options.checkLineAnchors ?? true

  const existingDocs = []
  for (const relDoc of docFiles) {
    if (typeof relDoc !== 'string' || relDoc.trim() === '') continue
    const absDoc = path.resolve(root, relDoc.trim())
    if (!isInsideRoot(root, absDoc)) continue
    try {
      const stat = fs.statSync(absDoc, { throwIfNoEntry: false })
      if (stat?.isFile() === true) {
        existingDocs.push({ relFile: normalizeRelPosix(root, absDoc), absPath: absDoc })
      }
    } catch {
      // Ignore unreadable candidates.
    }
  }

  if (existingDocs.length === 0) {
    return {
      ok: true,
      skippedReason: 'no-doc-files',
      errors: [],
      warnings: [...configWarnings],
      checkedFiles: [],
      metrics: {},
      durationMs: Date.now() - startMs,
    }
  }

  if (options.checkGitStatus === true) {
    const structuralChanges = options.structuralChanges !== undefined
      ? options.structuralChanges
      : hasStructuralGitChanges(root, docFiles)
    if (structuralChanges === false) {
      return {
        ok: true,
        skippedReason: 'no-structural-changes',
        errors: [],
        warnings: [...configWarnings],
        checkedFiles: [],
        metrics: {},
        durationMs: Date.now() - startMs,
      }
    }
  }

  let topEntries
  try {
    topEntries = new Set(fs.readdirSync(root))
  } catch {
    topEntries = new Set()
  }

  const errors = []
  const warnings = [...configWarnings]
  const metrics = {}
  const checkedFiles = []
  const packageScripts = readPackageCheckScripts(root)

  for (const { relFile, absPath } of existingDocs) {
    checkedFiles.push(relFile)
    const raw = fs.readFileSync(absPath, 'utf8')
    const bytes = Buffer.byteLength(raw, 'utf8')
    const lines = countTextLines(raw)
    metrics[relFile] = { bytes, lines }

    const isAgentsDoc = relFile.toLowerCase() === 'agents.md'
    if (isAgentsDoc) {
      if (bytes > maxBytes) {
        errors.push({
          code: 'size-limit',
          file: relFile,
          line: 1,
          actual: bytes,
          limit: maxBytes,
          message: `${relFile} is ${bytes} bytes (limit ${maxBytes}); move history or details to .agents/notes/ or docs/.`,
        })
      }
      if (lines > maxLines) {
        errors.push({
          code: 'line-limit',
          file: relFile,
          line: 1,
          actual: lines,
          limit: maxLines,
          message: `${relFile} has ${lines} lines (limit ${maxLines}); trim redundant prose or split reference details.`,
        })
      }
      if (packageScripts.length > 0 && !packageScripts.some(name => raw.includes(name))) {
        warnings.push({
          code: 'unlisted-script',
          file: relFile,
          line: 1,
          message: `${relFile} does not mention any package.json verification script (${packageScripts.join(', ')}).`,
        })
      }
    }

    const strippedLines = stripCodeAndComments(raw)
    const docDir = path.dirname(absPath)
    let tombstoneHits = 0

    for (let idx = 0; idx < strippedLines.length; idx += 1) {
      const lineNum = idx + 1
      const lineText = strippedLines[idx]
      if (lineText === '') continue

      if (DATE_PREFIX_RE.test(lineText) && TOMBSTONE_WORD_RE.test(lineText)) {
        tombstoneHits += 1
      }

      const matchedLinkSpans = []
      MARKDOWN_LINK_RE.lastIndex = 0
      let linkMatch
      while ((linkMatch = MARKDOWN_LINK_RE.exec(lineText)) !== null) {
        matchedLinkSpans.push([linkMatch.index, linkMatch.index + linkMatch[0].length])
        if (linkMatch[1] === '!') continue
        const target = extractLinkPath(linkMatch[2])
        if (target === null || isIgnoredTarget(target, ignorePaths)) continue
        const resolved = path.resolve(docDir, target)
        if (!fs.existsSync(resolved)) {
          errors.push({
            code: 'dead-link',
            file: relFile,
            line: lineNum,
            target,
            message: `${relFile}:${lineNum} broken relative link "${target}".`,
          })
        }
      }

      INLINE_CODE_RE.lastIndex = 0
      let codeMatch
      while ((codeMatch = INLINE_CODE_RE.exec(lineText)) !== null) {
        const start = codeMatch.index
        const insideLink = matchedLinkSpans.some(([s, e]) => start >= s && start < e)
        if (insideLink) continue
        const rawToken = codeMatch[1].trim()
        const candidate = isRepoPathCandidate(rawToken, topEntries)
        if (candidate === null || isIgnoredTarget(candidate, ignorePaths)) continue
        const existsFromRoot = fs.existsSync(path.resolve(root, candidate))
        const existsFromDoc = fs.existsSync(path.resolve(docDir, candidate))
        if (!existsFromRoot && !existsFromDoc) {
          errors.push({
            code: 'dead-path',
            file: relFile,
            line: lineNum,
            target: rawToken,
            message: `${relFile}:${lineNum} missing repo path "${rawToken}".`,
          })
        }
      }

      if (checkLineAnchors) {
        LINE_ANCHOR_RE.lastIndex = 0
        let anchorMatch
        while ((anchorMatch = LINE_ANCHOR_RE.exec(lineText)) !== null) {
          const anchor = anchorMatch[1]
          if (/^https?:/i.test(anchor)) continue
          warnings.push({
            code: 'line-anchor',
            file: relFile,
            line: lineNum,
            target: anchor,
            message: `${relFile}:${lineNum} hardcoded line anchor "${anchor}" drifts on edits; prefer symbol or file path.`,
          })
        }
      }
    }

    if (tombstoneHits >= 3) {
      warnings.push({
        code: 'stale-tombstone',
        file: relFile,
        line: 1,
        message: `${relFile} contains ${tombstoneHits} dated removal/deprecation tombstones; move history to .agents/notes/.`,
      })
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checkedFiles,
    metrics,
    durationMs: Date.now() - startMs,
  }
}

/**
 * Async variant for hook paths: awaits the structural git preflight so the
 * event loop is never blocked by a synchronous `git status` subprocess.
 */
export async function checkContextHealthAsync(cwd, options = {}) {
  if (options.checkGitStatus !== true || typeof cwd !== 'string' || cwd.trim() === '' || !fs.existsSync(cwd)) {
    return checkContextHealth(cwd, options)
  }
  const root = path.resolve(cwd)
  const { config: projectCfg } = loadProjectConfig(root)
  const docFiles = projectCfg.docFiles ?? options.docFiles ?? DEFAULT_CONTEXT_HYGIENE_DOC_FILES
  const structuralChanges = await hasStructuralGitChangesAsync(root, docFiles)
  return checkContextHealth(cwd, { ...options, structuralChanges })
}

function warningIdentityKey(warn) {
  if (warn.code === 'line-anchor') {
    return `${warn.code}::${warn.file}::${warn.target ?? ''}`
  }
  if (warn.code === 'stale-tombstone' || warn.code === 'unlisted-script' || warn.code === 'invalid-config') {
    return `${warn.code}::${warn.file}`
  }
  return `${warn.code}::${warn.file}::${warn.message}`
}

/**
 * Compare current health results against a session baseline so legacy debt does
 * not repeatedly trigger `agent.steer()` during unrelated work.
 *
 * @param baseline - baseline `checkContextHealth()` result captured before edits.
 * @param current - latest `checkContextHealth()` result.
 * @returns `{ hasNewErrors, newErrors, preExistingErrors, newWarnings, preExistingWarnings }`.
 */
export function diffContextHealth(baseline, current) {
  const curErrors = current?.errors ?? []
  const curWarnings = current?.warnings ?? []
  if (!baseline || !Array.isArray(baseline.errors)) {
    return {
      hasNewErrors: curErrors.length > 0,
      newErrors: [...curErrors],
      preExistingErrors: [],
      newWarnings: [...curWarnings],
      preExistingWarnings: [],
    }
  }

  const basePathKeys = new Set()
  const baseSizes = new Map()
  const baseLines = new Map()

  for (const err of baseline.errors) {
    if (err.code === 'dead-link' || err.code === 'dead-path') {
      basePathKeys.add(`${err.code}::${err.file}::${err.target}`)
    } else if (err.code === 'size-limit') {
      baseSizes.set(err.file, err.actual)
    } else if (err.code === 'line-limit') {
      baseLines.set(err.file, err.actual)
    }
  }

  const newErrors = []
  const preExistingErrors = []

  for (const err of curErrors) {
    if (err.code === 'dead-link' || err.code === 'dead-path') {
      const key = `${err.code}::${err.file}::${err.target}`
      if (basePathKeys.has(key)) preExistingErrors.push(err)
      else newErrors.push(err)
      continue
    }
    if (err.code === 'size-limit') {
      const prev = baseSizes.get(err.file)
      if (prev !== undefined && err.actual <= prev) preExistingErrors.push(err)
      else newErrors.push(err)
      continue
    }
    if (err.code === 'line-limit') {
      const prev = baseLines.get(err.file)
      if (prev !== undefined && err.actual <= prev) preExistingErrors.push(err)
      else newErrors.push(err)
      continue
    }
    newErrors.push(err)
  }

  const baseWarnKeys = new Set((baseline.warnings ?? []).map(warningIdentityKey))
  const newWarnings = []
  const preExistingWarnings = []
  for (const warn of curWarnings) {
    if (baseWarnKeys.has(warningIdentityKey(warn))) preExistingWarnings.push(warn)
    else newWarnings.push(warn)
  }

  return {
    hasNewErrors: newErrors.length > 0,
    newErrors,
    preExistingErrors,
    newWarnings,
    preExistingWarnings,
  }
}

/**
 * Compute an irreversible short repository identifier for privacy-safe telemetry.
 * @param cwd - repository root directory.
 * @returns 16-char hex digest.
 */
export function hashRepoId(cwd) {
  const normalized = typeof cwd === 'string' && cwd.trim() !== '' ? path.resolve(cwd.trim()) : 'unknown'
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

/**
 * Read persisted skill telemetry from disk.
 * @param statsPath - path to telemetry JSON file.
 * @returns `{ version: 1, skills: Record<string, { skillName, hitCount, lastUsedAt, repoHashes }> }`.
 */
export function readSkillStats(statsPath) {
  const empty = { version: 1, skills: {} }
  if (typeof statsPath !== 'string' || statsPath === '' || !fs.existsSync(statsPath)) return empty
  try {
    const parsed = JSON.parse(fs.readFileSync(statsPath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.skills !== 'object' || parsed.skills === null) {
      return empty
    }
    const skills = {}
    for (const [name, entry] of Object.entries(parsed.skills)) {
      if (entry === null || typeof entry !== 'object') continue
      const hitCount = typeof entry.hitCount === 'number' && Number.isFinite(entry.hitCount) && entry.hitCount >= 0
        ? Math.floor(entry.hitCount)
        : 0
      const lastUsedAt = typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null
      const firstUsedAt = typeof entry.firstUsedAt === 'string' ? entry.firstUsedAt : null
      const repoHashes = Array.isArray(entry.repoHashes)
        ? entry.repoHashes.filter(item => typeof item === 'string' && /^[a-f0-9]{16}$/.test(item))
        : []
      const sources = {}
      if (entry.sources !== null && typeof entry.sources === 'object') {
        for (const [source, count] of Object.entries(entry.sources)) {
          if (typeof count === 'number' && Number.isFinite(count) && count >= 0) sources[source] = Math.floor(count)
        }
      }
      skills[name] = { skillName: name, hitCount, lastUsedAt, firstUsedAt, repoHashes, sources }
    }
    return { version: 1, skills }
  } catch {
    return empty
  }
}

function acquireStatsLock(statsPath) {
  const lockPath = `${statsPath}.lock`
  const deadline = Date.now() + 2000
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      fs.closeSync(fd)
      return lockPath
    } catch (error) {
      if (error?.code !== 'EEXIST' || Date.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}

/**
 * Atomically record one skill activation using only whitelisted fields
 * (`{ skillName, hitCount, lastUsedAt, repoHashes }`) without storing raw paths or prompts.
 */
export function recordSkillHit(statsPath, { skillName, cwd, now = new Date(), source = 'unknown' }) {
  if (typeof skillName !== 'string' || skillName.trim() === '') return null
  const name = skillName.trim()
  const dir = path.dirname(statsPath)
  fs.mkdirSync(dir, { recursive: true })
  const lockPath = acquireStatsLock(statsPath)
  let updated
  try {
    const store = readSkillStats(statsPath)
    const existing = store.skills[name] ?? {
      skillName: name, hitCount: 0, lastUsedAt: null, firstUsedAt: null, repoHashes: [], sources: {},
    }
    const repoSet = new Set(existing.repoHashes)
    if (typeof cwd === 'string' && cwd.trim() !== '') {
      repoSet.add(hashRepoId(cwd))
    }
    const iso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
    const sources = { ...(existing.sources ?? {}) }
    sources[source] = (sources[source] ?? 0) + 1
    store.skills[name] = {
      skillName: name,
      hitCount: existing.hitCount + 1,
      lastUsedAt: iso,
      firstUsedAt: existing.firstUsedAt ?? iso,
      repoHashes: [...repoSet],
      sources,
    }

    const tmpPath = path.join(dir, `.context-hygiene-stats-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8')
    fs.renameSync(tmpPath, statsPath)
    updated = store.skills[name]
  } finally {
    try { fs.unlinkSync(lockPath) } catch { /* Another process may have removed its lock. */ }
  }

  return {
    skillName: updated.skillName,
    hitCount: updated.hitCount,
    lastUsedAt: updated.lastUsedAt,
    repoCount: updated.repoHashes.length,
  }
}

function measureDirBytes(dirPath) {
  let total = 0
  let seen = 0
  const stack = [dirPath]
  while (stack.length > 0 && seen < MAX_AUDIT_WALK_ENTRIES) {
    const current = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      seen += 1
      if (seen > MAX_AUDIT_WALK_ENTRIES) break
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size
        } catch {
          // Ignore transient unreadable file.
        }
      }
    }
  }
  return total
}

function discoverLocalSkills(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return []
  const root = path.join(path.resolve(cwd), '.agents', 'skills')
  if (!fs.existsSync(root)) return []
  const items = []
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillDir = path.join(root, entry.name)
    const skillMd = path.join(skillDir, 'SKILL.md')
    if (!fs.existsSync(skillMd)) continue
    let description = ''
    let modelInvocable = true
    try {
      const text = fs.readFileSync(skillMd, 'utf8')
      const descMatch = text.match(/^description:\s*(.+)$/m)
      if (descMatch) description = descMatch[1].trim().replace(/^["']|["']$/g, '')
      if (/^disable-model-invocation:\s*true\s*$/m.test(text)) modelInvocable = false
    } catch {
      // Ignore unreadable skill markdown.
    }
    items.push({
      name: entry.name,
      path: skillMd,
      description,
      source: 'project-agents',
      provider: 'filesystem',
      invocation: { modelInvocable, userInvocable: true },
      resourceBase: { kind: 'directory', path: skillDir },
    })
  }
  return items
}

/**
 * Audit resident skill budgets and telemetry hit rates to surface zombie candidates.
 * @param skills - `SkillSummary[]` from `ctx.skills.list()`, or `undefined` to scan `<cwd>/.agents/skills`.
 * @param stats - telemetry object returned by `readSkillStats()`, or `undefined`.
 * @param options - `{ cwd, staleDays, now }`.
 * @returns structured audit summary.
 */
export function auditSkills(skills, stats, options = {}) {
  const list = Array.isArray(skills) ? skills : discoverLocalSkills(options.cwd)
  const statsMap = stats?.skills ?? {}
  const hasTelemetry = Object.keys(statsMap).length > 0
  const staleDays = typeof options.staleDays === 'number' && options.staleDays > 0 ? options.staleDays : DEFAULT_STALE_DAYS
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now()
  const staleThresholdMs = staleDays * 86_400_000

  let totalResidentDescriptionChars = 0
  let totalDirBytes = 0
  const entries = []

  for (const skill of list) {
    const modelInvocable = skill?.invocation?.modelInvocable !== false
    const descLen = typeof skill?.description === 'string' ? skill.description.length : 0
    if (modelInvocable) totalResidentDescriptionChars += descLen

    let skillMdBytes = 0
    let skillMdLines = 0
    if (typeof skill?.path === 'string' && fs.existsSync(skill.path)) {
      try {
        const raw = fs.readFileSync(skill.path, 'utf8')
        skillMdBytes = Buffer.byteLength(raw, 'utf8')
        skillMdLines = countTextLines(raw)
      } catch {
        // Ignore unreadable file.
      }
    }

    const dirPath = skill?.resourceBase?.kind === 'directory'
      ? skill.resourceBase.path
      : (typeof skill?.path === 'string' ? path.dirname(skill.path) : undefined)
    const dirBytes = dirPath && fs.existsSync(dirPath) ? measureDirBytes(dirPath) : skillMdBytes
    totalDirBytes += dirBytes

    const stat = statsMap[skill.name]
    const hitCount = stat?.hitCount ?? 0
    const lastUsedAt = stat?.lastUsedAt ?? null
    const repoCount = stat?.repoHashes?.length ?? 0

    let zombieCandidate = false
    if (hasTelemetry && modelInvocable) {
      if (hitCount === 0) {
        zombieCandidate = true
      } else if (lastUsedAt !== null) {
        const parsedMs = Date.parse(lastUsedAt)
        if (Number.isFinite(parsedMs) && (nowMs - parsedMs) > staleThresholdMs) {
          zombieCandidate = true
        }
      }
    }

    entries.push({
      name: skill.name,
      source: skill.source ?? 'unknown',
      provider: skill.provider ?? 'unknown',
      modelInvocable,
      descriptionLength: descLen,
      skillMdLines,
      skillMdBytes,
      dirBytes,
      hitCount,
      lastUsedAt,
      repoCount,
      zombieCandidate,
    })
  }

  return {
    totalSkills: entries.length,
    modelInvocableCount: entries.filter(item => item.modelInvocable).length,
    totalResidentDescriptionChars,
    totalDirBytes,
    hasTelemetry,
    zombieCandidates: entries.filter(item => item.zombieCandidate).map(item => item.name),
    skills: entries,
  }
}

/**
 * Format concise health notice text for `tools/post-execute` or `agent.steer()`.
 */
export function formatHealthNotice(errors, warnings = [], options = {}) {
  const parts = []
  if (errors.length > 0) {
    parts.push(`[context-hygiene] ${errors.length} issue(s) found:`)
    for (const err of errors.slice(0, 6)) {
      parts.push(`- (${err.code}) ${err.message}`)
    }
    if (errors.length > 6) parts.push(`- ...and ${errors.length - 6} more error(s).`)
  }
  if (warnings.length > 0) {
    parts.push(`[context-hygiene] ${warnings.length} warning(s):`)
    for (const warn of warnings.slice(0, 4)) {
      parts.push(`- (${warn.code}) ${warn.message}`)
    }
    if (warnings.length > 4) parts.push(`- ...and ${warnings.length - 4} more warning(s).`)
  }
  if (options.steer === true && (errors.length > 0 || warnings.length > 0)) {
    parts.push('Fix only the newly introduced issue(s) above (or explain in your reply if a flagged reference is intentional); do not refactor pre-existing doc debt unasked.')
  }
  if (options.preExistingCount > 0) {
    parts.push(`Note: ${options.preExistingCount} pre-existing issue(s) were skipped; mention /context-hygiene to the user if full cleanup is needed (do not invoke it yourself).`)
  }
  return parts.join('\n')
}

/**
 * Render a readable markdown summary for the optional `context_hygiene_audit` tool.
 */
export function formatAuditReport(health, skillAudit) {
  const lines = ['## Context Hygiene Audit']
  lines.push(`- Checked files: ${health.checkedFiles.length > 0 ? health.checkedFiles.join(', ') : '(none)'}`)
  for (const [file, metric] of Object.entries(health.metrics ?? {})) {
    lines.push(`  - \`${file}\`: ${metric.bytes} bytes, ${metric.lines} lines`)
  }
  if (health.errors.length === 0 && health.warnings.length === 0) {
    lines.push('- Document health: OK (0 errors, 0 warnings)')
  } else {
    lines.push(`- Document health: ${health.errors.length} error(s), ${health.warnings.length} warning(s)`)
    for (const err of health.errors) lines.push(`  - [error:${err.code}] ${err.message}`)
    for (const warn of health.warnings) lines.push(`  - [warn:${warn.code}] ${warn.message}`)
  }

  lines.push('')
  lines.push('## Skills Audit')
  lines.push(`- Total skills: ${skillAudit.totalSkills} (model-invocable: ${skillAudit.modelInvocableCount}, resident description chars: ${skillAudit.totalResidentDescriptionChars}, total bytes: ${skillAudit.totalDirBytes})`)
  if (!skillAudit.hasTelemetry) {
    lines.push('- Telemetry: no recorded hits yet (ensure `contextHygiene.skillTelemetry` is enabled to collect passive hit counts)')
  } else if (skillAudit.zombieCandidates.length > 0) {
    lines.push(`- Zombie candidates: ${skillAudit.zombieCandidates.join(', ')}`)
  } else {
    lines.push('- Zombie candidates: none')
  }
  for (const skill of skillAudit.skills) {
    const tag = skill.zombieCandidate ? ' [zombie-candidate]' : ''
    const lastUsed = skill.lastUsedAt ?? 'never'
    lines.push(`  - \`${skill.name}\` (${skill.source}): desc=${skill.descriptionLength} chars, SKILL.md=${skill.skillMdLines} lines, size=${skill.dirBytes} B, hits=${skill.hitCount}, lastUsed=${lastUsed}, repos=${skill.repoCount}${tag}`)
  }
  return lines.join('\n')
}
