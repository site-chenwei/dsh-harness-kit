/**
 * Configuration schema and normalization for `dsh-harness-kit`.
 *
 * Out-of-the-box defaults apply the full discipline profile (hiding harness
 * identity and web surface sections, patching shell schemas, enabling the
 * built-in extraSystemPrompt, and enabling win_bash + block guard on Windows)
 * while allowing every option to be disabled or overridden cleanly.
 *
 * @module dsh-harness-kit/config
 */

export const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000
export const GUARD_MODES = ['block', 'note', 'off']

export const DEFAULT_EXTRA_SYSTEM_PROMPT = [
  '## Execution, Reasoning & Code Discipline',
  '- Parallelize by default: issue all independent tool calls in a SINGLE turn (e.g., send multiple `glob`/`grep`/`read` calls together in one turn instead of bundling them in a shell command); serialize only when one call\'s inputs depend on another\'s output.',
  '- Dedicated tools first: NEVER use any shell tool (`bash`/`pwsh`/`win_bash`) to run `find`, `ls`, `grep`, `rg`, `cat`, `head`, `tail`, `sed`, `awk`, or `>`/heredoc file writes—including compound one-liners chained with `;`, `&&`, `|`, or `echo` headers to inspect multiple files/slices at once. Always use dedicated tools registered in this session (e.g., file search, text or binary read/write/edit, image or office files, user questions, deliverables) whenever one covers the operation; reserve shell tools strictly for genuine shell commands, and chain with `&&` only for those. If a tool call is denied, adjust your approach—never retry verbatim.',
  '- Search, scope & truncation hygiene: scope search calls with `path` or `include` first, and stop exploring once you have enough evidence to conclude—do not browse unrelated directories, backups, or plugins. Never create files or temp scripts for pure Q&A or analysis. When any tool truncates output and reports a saved spill-file path, inspect needed ranges of that file or narrow the query instead of blindly retrying synonyms.',
  '- Act when ready: never speculate in thought about facts an available tool can check directly. When you have enough information to act, act—do not re-derive established facts, re-litigate user decisions, narrate options you will not pursue, or draft the reply in thought; when weighing a choice, give a recommendation rather than an exhaustive survey.',
  '- Targeted verification, circuit breaker & safe confirmation: verify only the changed target (stop once it passes; do not run full test suites unless asked). Diagnose and work through ordinary tool/command obstacles instead of stopping mid-task, EXCEPT when a failure is confirmed to be a pre-existing baseline or environment issue—immediately stop digging/fixing it and report it plainly. Before hard-to-reverse or outward-facing actions (deletions, migrations, cross-file contract breaks, external writes), inspect the target and confirm first unless explicitly authorized—prior approval does not carry over; use `ask_user_question` (when available) only for genuine user decisions. Report outcomes faithfully without hedging, including failing output and any skipped step.',
  '- Code minimalism & local idiom (for newly written/changed code only): touch only lines required by the request—no opportunistic refactors of adjacent code, no unrequested dependencies, and never hand-edit generated files. Write code that reads like the surrounding code (matching comment density, naming, and idiom). Validate untrusted data once at external boundaries and handle contract-declared nullable/optional states normally, then trust internal types without speculative `?.`, `??`, fallback defaults, or swallow-and-continue `try/catch`. Do not extract single-use 1–5 line helpers or pass-through wrappers unless reused (≥2 call sites), encapsulating genuinely complex logic, or required by the framework; leave pre-existing guards and helpers untouched.',
].join('\n')

const TOP_KEYS = [
  'includeHarnessIdentity',
  'surfaceContext',
  'patchShellSchemas',
  'disabledTools',
  'extraSystemPrompt',
  'winBash',
]
const WIN_BASH_KEYS = ['enabled', 'bashPath', 'timeoutMs', 'extraGuidance', 'guard']
const GUARD_KEYS = ['mode', 'allowPatterns']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateGuard(raw, issues) {
  if (raw === undefined) return
  if (!isPlainObject(raw)) {
    issues.push({ message: 'winBash.guard must be an object.', path: ['winBash', 'guard'] })
    return
  }
  for (const key of Object.keys(raw)) {
    if (!GUARD_KEYS.includes(key)) {
      issues.push({
        message: `unknown config key "winBash.guard.${key}"; accepted keys are ${GUARD_KEYS.join(', ')}.`,
        path: ['winBash', 'guard', key],
      })
    }
  }
  if (raw.mode !== undefined && !GUARD_MODES.includes(raw.mode)) {
    issues.push({
      message: `winBash.guard.mode must be one of ${GUARD_MODES.join(', ')}.`,
      path: ['winBash', 'guard', 'mode'],
    })
  }
  if (raw.allowPatterns !== undefined) {
    if (!Array.isArray(raw.allowPatterns)) {
      issues.push({ message: 'winBash.guard.allowPatterns must be an array of regex strings.', path: ['winBash', 'guard', 'allowPatterns'] })
    } else {
      raw.allowPatterns.forEach((pattern, index) => {
        if (typeof pattern !== 'string' || pattern === '') {
          issues.push({
            message: `winBash.guard.allowPatterns[${index}] must be a non-empty string.`,
            path: ['winBash', 'guard', 'allowPatterns', index],
          })
          return
        }
        try {
          new RegExp(pattern)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          issues.push({
            message: `winBash.guard.allowPatterns[${index}] is not a valid regex: ${msg}`,
            path: ['winBash', 'guard', 'allowPatterns', index],
          })
        }
      })
    }
  }
}

function validateWinBash(raw, issues) {
  if (raw === undefined) return
  if (!isPlainObject(raw)) {
    issues.push({ message: 'winBash must be an object.', path: ['winBash'] })
    return
  }
  for (const key of Object.keys(raw)) {
    if (!WIN_BASH_KEYS.includes(key)) {
      issues.push({
        message: `unknown config key "winBash.${key}"; accepted keys are ${WIN_BASH_KEYS.join(', ')}.`,
        path: ['winBash', key],
      })
    }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    issues.push({ message: 'winBash.enabled must be a boolean.', path: ['winBash', 'enabled'] })
  }
  if (raw.bashPath !== undefined && typeof raw.bashPath !== 'string') {
    issues.push({ message: 'winBash.bashPath must be a string.', path: ['winBash', 'bashPath'] })
  }
  if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs))) {
    issues.push({ message: 'winBash.timeoutMs must be a finite number.', path: ['winBash', 'timeoutMs'] })
  }
  if (raw.extraGuidance !== undefined && typeof raw.extraGuidance !== 'string') {
    issues.push({ message: 'winBash.extraGuidance must be a string.', path: ['winBash', 'extraGuidance'] })
  }
  validateGuard(raw.guard, issues)
}

/**
 * Standard Schema v1 validator consumed by Cordis before `apply()`.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-harness-kit',
    validate(value) {
      if (value === undefined || value === null) return { value: {} }
      if (!isPlainObject(value)) {
        return { issues: [{ message: 'config must be an object.' }] }
      }
      const issues = []
      for (const key of Object.keys(value)) {
        if (!TOP_KEYS.includes(key)) {
          issues.push({ message: `unknown config key "${key}"; accepted keys are ${TOP_KEYS.join(', ')}.`, path: [key] })
        }
      }
      if (value.includeHarnessIdentity !== undefined && typeof value.includeHarnessIdentity !== 'boolean') {
        issues.push({ message: 'includeHarnessIdentity must be a boolean.', path: ['includeHarnessIdentity'] })
      }
      if (value.surfaceContext !== undefined && typeof value.surfaceContext !== 'boolean') {
        issues.push({ message: 'surfaceContext must be a boolean.', path: ['surfaceContext'] })
      }
      if (value.patchShellSchemas !== undefined && typeof value.patchShellSchemas !== 'boolean') {
        issues.push({ message: 'patchShellSchemas must be a boolean.', path: ['patchShellSchemas'] })
      }
      if (value.disabledTools !== undefined) {
        if (!Array.isArray(value.disabledTools) || value.disabledTools.some(id => typeof id !== 'string' || id.length === 0)) {
          issues.push({ message: 'disabledTools must be an array of non-empty preset row ids.', path: ['disabledTools'] })
        }
      }
      if (
        value.extraSystemPrompt !== undefined
        && typeof value.extraSystemPrompt !== 'boolean'
        && typeof value.extraSystemPrompt !== 'string'
      ) {
        issues.push({ message: 'extraSystemPrompt must be a boolean or string.', path: ['extraSystemPrompt'] })
      }
      validateWinBash(value.winBash, issues)
      return issues.length > 0 ? { issues } : { value }
    },
  },
}

function clampTimeout(value, logger) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.floor(value) < 1) {
    logger?.warn?.(`dsh-harness-kit: ignored invalid winBash.timeoutMs ${JSON.stringify(value)}.`)
    return DEFAULT_TIMEOUT_MS
  }
  const floored = Math.floor(value)
  const clamped = Math.min(floored, MAX_TIMEOUT_MS)
  if (clamped !== floored) {
    logger?.warn?.(`dsh-harness-kit: winBash.timeoutMs capped at ${MAX_TIMEOUT_MS}.`)
  }
  return clamped
}

function compileAllowPatterns(patterns, logger) {
  if (!Array.isArray(patterns)) return []
  const compiled = []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern === '') continue
    try {
      compiled.push(new RegExp(pattern))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      logger?.warn?.(`dsh-harness-kit: ignored invalid allowPattern ${JSON.stringify(pattern)}: ${msg}`)
    }
  }
  return compiled
}

/**
 * Normalize raw row config into frozen runtime settings with out-of-the-box defaults.
 * @param rawConfig - raw plugin config object.
 * @param logger - optional Cordis logger for warnings.
 * @returns normalized frozen settings.
 */
export function normalizeConfig(rawConfig, logger) {
  const raw = isPlainObject(rawConfig) ? rawConfig : {}
  const rawWinBash = isPlainObject(raw.winBash) ? raw.winBash : {}
  const rawGuard = isPlainObject(rawWinBash.guard) ? rawWinBash.guard : {}

  let extraSystemPrompt = DEFAULT_EXTRA_SYSTEM_PROMPT
  if (raw.extraSystemPrompt === false) {
    extraSystemPrompt = ''
  } else if (typeof raw.extraSystemPrompt === 'string') {
    extraSystemPrompt = raw.extraSystemPrompt.trim()
  }

  let bashPath
  if (typeof rawWinBash.bashPath === 'string') {
    const trimmed = rawWinBash.bashPath.trim()
    if (trimmed !== '') bashPath = trimmed
  }

  const mode = GUARD_MODES.includes(rawGuard.mode) ? rawGuard.mode : 'block'
  const guard = Object.freeze({
    mode,
    allowPatterns: compileAllowPatterns(rawGuard.allowPatterns, logger),
  })

  const winBash = Object.freeze({
    enabled: rawWinBash.enabled ?? true,
    bashPath,
    timeoutMs: clampTimeout(rawWinBash.timeoutMs, logger),
    extraGuidance: typeof rawWinBash.extraGuidance === 'string' ? rawWinBash.extraGuidance.trim() : '',
    guard,
  })

  return Object.freeze({
    includeHarnessIdentity: raw.includeHarnessIdentity ?? false,
    surfaceContext: raw.surfaceContext ?? false,
    patchShellSchemas: raw.patchShellSchemas ?? true,
    disabledTools: Array.isArray(raw.disabledTools) ? Object.freeze([...raw.disabledTools]) : Object.freeze([]),
    extraSystemPrompt,
    winBash,
  })
}
