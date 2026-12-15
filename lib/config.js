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
export const CONTEXT_HYGIENE_MODES = ['steer', 'off']
export const DEFAULT_CONTEXT_HYGIENE_MAX_BYTES = 12_800
export const DEFAULT_CONTEXT_HYGIENE_MAX_LINES = 180
export const DEFAULT_CONTEXT_HYGIENE_DOC_FILES = Object.freeze(['AGENTS.md', 'README.md'])
export const ALIGN_COMMAND_NAME = 'align'
export const DEDICATED_FILE_TOOL_RULE = 'Use dedicated file/search tools for reading, writing, editing, searching, or listing files; reserve shell tools for builds, tests, git operations, package/process management, and commands dedicated tools cannot perform (log redirection like `make > build.log 2>&1` and `git commit -F - <<EOF` are allowed).'

export const DEFAULT_ALIGN_COMMAND_PROMPT = [
  '# Align Before Acting',
  '',
  'The user explicitly invoked `/align` to align on intent before any changes are made. For this turn, override immediate-execution habits and do NOT edit files, run mutating commands, or start implementation.',
  '',
  'You may perform read-only inspection first (reading relevant code, docs, or configs) to ground your understanding in the actual repository. Then respond concisely in the user\'s language covering these five points and stop to wait for confirmation:',
  '1. **Goal**: the final outcome the user wants.',
  '2. **Underlying problem**: the root problem being solved, not just the surface instruction.',
  '3. **Constraints, assumptions & non-goals**: existing invariants, implicit assumptions you are making, and what must not be touched.',
  '4. **Success criteria**: how completion will be objectively verified.',
  '5. **Uncertainties & likely misreadings**: 1–3 concrete points where you are unsure or most likely to have misunderstood.',
  '',
  'Do not propose a full implementation plan or begin work until the user confirms or corrects these points.',
].join('\n')

export const DEFAULT_EXTRA_SYSTEM_PROMPT = [
  '## Execution Discipline',
  '- Send independent tool calls in the same assistant message; serialize only when one call depends on another call\'s result.',
  `- ${DEDICATED_FILE_TOOL_RULE}`,
  '- Narrow searches with the search tools\' `path`/`include` filters and stop once evidence is sufficient; when output is truncated with a spill file, read it instead of re-running the same query.',
  '- When requirements and the next tool call are clear, act immediately and let tools establish facts; if scope or intent is ambiguous, ask briefly before editing instead of guessing. Give a clear recommendation unless the user asks to compare options.',
  '- Prefer targeted verification of the changed scope (and directly affected callers/checks) over full suites; stop once it passes, or stop and report if a failure is confirmed to come from pre-existing baseline or environment issues.',
  '- Before destructive or outward-facing actions not explicitly authorized in the current request or delegated task, inspect the target and confirm first.',
  '',
  '## Coding Discipline (when editing code)',
  '- Minimal diffs: touch only lines required by the task, match surrounding style and comment density, never hand-edit generated files, and comment only on non-obvious invariants or the reasons behind non-obvious choices.',
  '- Validate at boundaries, trust internals: validate untrusted external inputs once at entry points; handle nullable/multi-state cases declared by the contract, and skip speculative null checks, fallbacks, retries, or legacy shims.',
  '- Never swallow errors: catch only to recover locally, translate to a contract error, or release resources/restore state; otherwise let errors propagate.',
  '- Restrained abstraction: extract helpers only when used at ≥2 call sites, when it clarifies a complex self-contained operation, or when required by the framework; avoid pass-through wrappers, single-impl interfaces, and opportunistic edits to unrelated defensive code.',
].join('\n')

export const DEFAULT_CONTEXT_HYGIENE_PROMPT = [
  '## Context Hygiene',
  '- When code changes invalidate entries already documented in existing docs (`AGENTS.md`, `README.md`, or the configured `contextHygiene.docFiles`) or project skills (layout, invariants, verification commands, or workflows), update only the affected entries concisely; do not create new docs or edit unrelated docs.',
].join('\n')

export const DEFAULT_TEAM_DELEGATION_PROMPT = [
  '## Team Delegation',
  'Before executing a non-trivial request in Team mode, decide whether it has two or more independent workstreams (separate files/modules, independent investigations, or distinct review angles).',
  '- Stay solo for small, single-file, strictly sequential, or tightly coupled work; never spawn teammates merely to look busy.',
  '- If splitting, create one shared task per workstream via `team_task_create` with its exact deliverable, disjoint `write_scopes` when editing files, and any `blocked_by` dependencies.',
  '- Launch named teammates (`subagent` for self-contained work, `subagent_fork` when parent history helps) in parallel within the active concurrency limit only for currently ready (unblocked) tasks, passing each teammate its task id to claim and complete.',
  '- As Lead, own planning, integration, final diff review, and verification; never duplicate an active delegated workstream. When only waiting on teammates remains, end your turn instead of polling or calling `wait_agent`.',
].join('\n')

export const DEFAULT_TEAM_TEAMMATE_PROMPT = [
  '## Teammate Scope',
  'Execute only your assigned scope (when given a shared task id, claim it with `team_task_update` before working and mark it completed only when done, or report blockers without marking it completed); do not spawn additional teammates unless explicitly asked.',
].join('\n')

const TOP_KEYS = [
  'includeHarnessIdentity',
  'surfaceContext',
  'patchShellSchemas',
  'disabledTools',
  'extraSystemPrompt',
  'alignCommand',
  'teamDelegation',
  'guard',
  'winBash',
  'contextHygiene',
]
const WIN_BASH_KEYS = [
  'enabled',
  'bashPath',
  'timeoutMs',
  'extraGuidance',
  'enableRunInBackground',
  'promoteOnTimeout',
  'disablePwsh',
  'guard',
]
const GUARD_KEYS = ['mode', 'allowPatterns']
const CONTEXT_HYGIENE_KEYS = [
  'mode',
  'prompt',
  'maxBytes',
  'maxLines',
  'docFiles',
  'skillTelemetry',
  'exposeAuditTool',
  'registerSkill',
  'statsPath',
]

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateGuard(raw, issues, pathPrefix = ['winBash', 'guard']) {
  if (raw === undefined) return
  if (!isPlainObject(raw)) {
    issues.push({ message: `${pathPrefix.join('.')} must be an object.`, path: pathPrefix })
    return
  }
  for (const key of Object.keys(raw)) {
    if (!GUARD_KEYS.includes(key)) {
      issues.push({
        message: `unknown config key "${pathPrefix.join('.')}.${key}"; accepted keys are ${GUARD_KEYS.join(', ')}.`,
        path: [...pathPrefix, key],
      })
    }
  }
  if (raw.mode !== undefined && !GUARD_MODES.includes(raw.mode)) {
    issues.push({
      message: `${pathPrefix.join('.')}.mode must be one of ${GUARD_MODES.join(', ')}.`,
      path: [...pathPrefix, 'mode'],
    })
  }
  if (raw.allowPatterns !== undefined) {
    if (!Array.isArray(raw.allowPatterns)) {
      issues.push({ message: `${pathPrefix.join('.')}.allowPatterns must be an array of regex strings.`, path: [...pathPrefix, 'allowPatterns'] })
    } else {
      raw.allowPatterns.forEach((pattern, index) => {
        if (typeof pattern !== 'string' || pattern === '') {
          issues.push({
            message: `${pathPrefix.join('.')}.allowPatterns[${index}] must be a non-empty string.`,
            path: [...pathPrefix, 'allowPatterns', index],
          })
          return
        }
        try {
          new RegExp(pattern)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          issues.push({
            message: `${pathPrefix.join('.')}.allowPatterns[${index}] is not a valid regex: ${msg}`,
            path: [...pathPrefix, 'allowPatterns', index],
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
  } else if (raw.timeoutMs !== undefined && raw.timeoutMs < 1) {
    issues.push({ message: 'winBash.timeoutMs must be at least 1.', path: ['winBash', 'timeoutMs'] })
  }
  if (raw.extraGuidance !== undefined && typeof raw.extraGuidance !== 'string') {
    issues.push({ message: 'winBash.extraGuidance must be a string.', path: ['winBash', 'extraGuidance'] })
  }
  if (raw.enableRunInBackground !== undefined && typeof raw.enableRunInBackground !== 'boolean') {
    issues.push({ message: 'winBash.enableRunInBackground must be a boolean.', path: ['winBash', 'enableRunInBackground'] })
  }
  if (raw.promoteOnTimeout !== undefined && typeof raw.promoteOnTimeout !== 'boolean') {
    issues.push({ message: 'winBash.promoteOnTimeout must be a boolean.', path: ['winBash', 'promoteOnTimeout'] })
  }
  if (raw.disablePwsh !== undefined && typeof raw.disablePwsh !== 'boolean') {
    issues.push({ message: 'winBash.disablePwsh must be a boolean.', path: ['winBash', 'disablePwsh'] })
  }
  validateGuard(raw.guard, issues)
}

function validateContextHygiene(raw, issues) {
  if (raw === undefined) return
  if (!isPlainObject(raw)) {
    issues.push({ message: 'contextHygiene must be an object.', path: ['contextHygiene'] })
    return
  }
  for (const key of Object.keys(raw)) {
    if (!CONTEXT_HYGIENE_KEYS.includes(key)) {
      issues.push({
        message: `unknown config key "contextHygiene.${key}"; accepted keys are ${CONTEXT_HYGIENE_KEYS.join(', ')}.`,
        path: ['contextHygiene', key],
      })
    }
  }
  if (raw.mode !== undefined && !CONTEXT_HYGIENE_MODES.includes(raw.mode)) {
    issues.push({
      message: `contextHygiene.mode must be one of ${CONTEXT_HYGIENE_MODES.join(', ')}.`,
      path: ['contextHygiene', 'mode'],
    })
  }
  if (raw.prompt !== undefined && typeof raw.prompt !== 'boolean' && typeof raw.prompt !== 'string') {
    issues.push({ message: 'contextHygiene.prompt must be a boolean or string.', path: ['contextHygiene', 'prompt'] })
  }
  for (const [key, label] of [['maxBytes', 'maxBytes'], ['maxLines', 'maxLines']]) {
    const val = raw[key]
    if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val))) {
      issues.push({ message: `contextHygiene.${label} must be a finite number.`, path: ['contextHygiene', key] })
    } else if (val !== undefined && val < 1) {
      issues.push({ message: `contextHygiene.${label} must be at least 1.`, path: ['contextHygiene', key] })
    }
  }
  if (raw.docFiles !== undefined) {
    if (!Array.isArray(raw.docFiles) || raw.docFiles.some(file => typeof file !== 'string' || file.trim().length === 0)) {
      issues.push({ message: 'contextHygiene.docFiles must be an array of non-empty strings.', path: ['contextHygiene', 'docFiles'] })
    }
  }
  for (const key of ['skillTelemetry', 'exposeAuditTool', 'registerSkill']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      issues.push({ message: `contextHygiene.${key} must be a boolean.`, path: ['contextHygiene', key] })
    }
  }
  if (raw.statsPath !== undefined && typeof raw.statsPath !== 'string') {
    issues.push({ message: 'contextHygiene.statsPath must be a string.', path: ['contextHygiene', 'statsPath'] })
  }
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
      if (
        value.alignCommand !== undefined
        && typeof value.alignCommand !== 'boolean'
        && typeof value.alignCommand !== 'string'
      ) {
        issues.push({ message: 'alignCommand must be a boolean or string.', path: ['alignCommand'] })
      }
      if (
        value.teamDelegation !== undefined
        && typeof value.teamDelegation !== 'boolean'
        && typeof value.teamDelegation !== 'string'
      ) {
        issues.push({ message: 'teamDelegation must be a boolean or string.', path: ['teamDelegation'] })
      }
      validateWinBash(value.winBash, issues)
      validateGuard(value.guard, issues, ['guard'])
      validateContextHygiene(value.contextHygiene, issues)
      return issues.length > 0 ? { issues } : { value }
    },
  },
}

function capTimeout(value, logger) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS
  const floored = Math.floor(value)
  const clamped = Math.min(floored, MAX_TIMEOUT_MS)
  if (clamped !== floored) {
    logger?.warn?.(`dsh-harness-kit: winBash.timeoutMs capped at ${MAX_TIMEOUT_MS}.`)
  }
  return clamped
}

function compileAllowPatterns(patterns) {
  return (patterns ?? []).map(pattern => new RegExp(pattern))
}

/**
 * Normalize raw row config into frozen runtime settings with out-of-the-box defaults.
 * @param rawConfig - raw plugin config object.
 * @param logger - optional Cordis logger for warnings.
 * @returns normalized frozen settings.
 */
export function normalizeConfig(rawConfig, logger) {
  const raw = rawConfig ?? {}
  const rawWinBash = raw.winBash ?? {}
  const rawGuard = { ...(rawWinBash.guard ?? {}), ...(raw.guard ?? {}) }

  let extraSystemPrompt = DEFAULT_EXTRA_SYSTEM_PROMPT
  if (raw.extraSystemPrompt === false) {
    extraSystemPrompt = ''
  } else if (typeof raw.extraSystemPrompt === 'string') {
    extraSystemPrompt = raw.extraSystemPrompt.trim()
  }

  let alignCommand = DEFAULT_ALIGN_COMMAND_PROMPT
  if (raw.alignCommand === false) {
    alignCommand = ''
  } else if (typeof raw.alignCommand === 'string') {
    alignCommand = raw.alignCommand.trim()
  }

  let teamDelegation = ''
  if (raw.teamDelegation === true) {
    teamDelegation = DEFAULT_TEAM_DELEGATION_PROMPT
  } else if (typeof raw.teamDelegation === 'string') {
    teamDelegation = raw.teamDelegation.trim()
  }
  const teamTeammatePrompt = raw.teamDelegation === true ? DEFAULT_TEAM_TEAMMATE_PROMPT : ''

  let bashPath
  if (rawWinBash.bashPath !== undefined) {
    const trimmed = rawWinBash.bashPath.trim()
    if (trimmed !== '') bashPath = trimmed
  }

  const mode = rawGuard.mode ?? 'block'
  const guard = Object.freeze({
    mode,
    allowPatterns: compileAllowPatterns(rawGuard.allowPatterns),
  })

  const enableRunInBackground = rawWinBash.enableRunInBackground ?? true
  const promoteOnTimeout = (rawWinBash.promoteOnTimeout ?? true) && enableRunInBackground
  const disablePwsh = rawWinBash.disablePwsh ?? true

  const winBash = Object.freeze({
    enabled: rawWinBash.enabled ?? true,
    bashPath,
    timeoutMs: capTimeout(rawWinBash.timeoutMs, logger),
    extraGuidance: rawWinBash.extraGuidance?.trim() ?? '',
    enableRunInBackground,
    promoteOnTimeout,
    disablePwsh,
    guard,
  })

  const rawCH = raw.contextHygiene ?? {}
  let contextHygienePrompt = DEFAULT_CONTEXT_HYGIENE_PROMPT
  if (rawCH.prompt === false) {
    contextHygienePrompt = ''
  } else if (typeof rawCH.prompt === 'string') {
    contextHygienePrompt = rawCH.prompt.trim()
  }
  const contextHygiene = Object.freeze({
    mode: rawCH.mode ?? 'steer',
    prompt: contextHygienePrompt,
    maxBytes: rawCH.maxBytes !== undefined ? Math.floor(rawCH.maxBytes) : DEFAULT_CONTEXT_HYGIENE_MAX_BYTES,
    maxLines: rawCH.maxLines !== undefined ? Math.floor(rawCH.maxLines) : DEFAULT_CONTEXT_HYGIENE_MAX_LINES,
    docFiles: Object.freeze(
      rawCH.docFiles !== undefined
        ? rawCH.docFiles.map(file => file.trim())
        : [...DEFAULT_CONTEXT_HYGIENE_DOC_FILES],
    ),
    skillTelemetry: rawCH.skillTelemetry ?? true,
    exposeAuditTool: rawCH.exposeAuditTool ?? true,
    registerSkill: rawCH.registerSkill ?? true,
    statsPath: rawCH.statsPath?.trim() ?? '',
  })

  return Object.freeze({
    includeHarnessIdentity: raw.includeHarnessIdentity ?? false,
    surfaceContext: raw.surfaceContext ?? false,
    patchShellSchemas: raw.patchShellSchemas ?? true,
    disabledTools: Object.freeze([...(raw.disabledTools ?? [])]),
    extraSystemPrompt,
    alignCommand,
    teamDelegation,
    teamTeammatePrompt,
    guard,
    winBash,
    contextHygiene,
  })
}
