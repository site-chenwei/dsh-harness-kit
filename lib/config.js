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
  '## Execution Discipline',
  '- Independent tool calls go out together in one turn; serialize only when one call depends on another call\'s result.',
  '- Use dedicated file/search tools for reading, searching, listing, or editing files. Reserve shell tools for builds, tests, package managers, git operations, and process management. Redirecting command output to a log (`make > build.log 2>&1`) and `git commit -F - <<EOF` are allowed.',
  '- Narrow searches with path/include; stop when evidence is enough, and read spill files instead of retrying synonyms.',
  '- When the next tool call is clear, make it immediately; let tools establish facts instead of reasoning them out. Give a recommendation instead of surveying options.',
  '- Verify only the changed target and stop once it passes. Before destructive or outward-facing actions, inspect the target and confirm first.',
].join('\n')

export const DEFAULT_TEAM_DELEGATION_PROMPT = [
  '## Team Delegation',
  'When Team mode is available, decide before acting whether the task has two or more independent workstreams (separate files/modules, independent research questions, or distinct review angles) that can proceed without waiting on each other.',
  '- If yes, do not execute them serially yourself. Create one shared task per workstream with its exact deliverable, write scope, and dependencies; use `team_task_create` when available, otherwise delegate through `subagent`/`subagent_fork`. Start one named `subagent` per workstream in the same assistant message, then assign tasks with `team_task_update` action `reassign` or let teammates claim them.',
  '- The Lead owns planning, integration, final diff review, and verification; never duplicate a delegated workstream. Teammates execute only their assigned task and do not spawn more teammates unless explicitly asked.',
  '- Stay solo for small or tightly coupled work: a single file or small change, a strictly sequential chain, or work that cannot be split without duplicating context. Never spawn teammates merely to look busy.',
  '- Start independent delegations together in one assistant message — do not spawn one, wait, then spawn the next. While they run, continue useful work; use `wait_agent` only when blocked. Before the final answer, wait for all required teammates and review the final diff and tests.',
].join('\n')

const TOP_KEYS = [
  'includeHarnessIdentity',
  'surfaceContext',
  'patchShellSchemas',
  'disabledTools',
  'extraSystemPrompt',
  'teamDelegation',
  'guard',
  'winBash',
]
const WIN_BASH_KEYS = ['enabled', 'bashPath', 'timeoutMs', 'extraGuidance', 'guard']
const GUARD_KEYS = ['mode', 'allowPatterns']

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
      if (
        value.teamDelegation !== undefined
        && typeof value.teamDelegation !== 'boolean'
        && typeof value.teamDelegation !== 'string'
      ) {
        issues.push({ message: 'teamDelegation must be a boolean or string.', path: ['teamDelegation'] })
      }
      validateWinBash(value.winBash, issues)
      validateGuard(value.guard, issues, ['guard'])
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

  let teamDelegation = ''
  if (raw.teamDelegation === true) {
    teamDelegation = DEFAULT_TEAM_DELEGATION_PROMPT
  } else if (typeof raw.teamDelegation === 'string') {
    teamDelegation = raw.teamDelegation.trim()
  }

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

  const winBash = Object.freeze({
    enabled: rawWinBash.enabled ?? true,
    bashPath,
    timeoutMs: capTimeout(rawWinBash.timeoutMs, logger),
    extraGuidance: rawWinBash.extraGuidance?.trim() ?? '',
    guard,
  })

  return Object.freeze({
    includeHarnessIdentity: raw.includeHarnessIdentity ?? false,
    surfaceContext: raw.surfaceContext ?? false,
    patchShellSchemas: raw.patchShellSchemas ?? true,
    disabledTools: Object.freeze([...(raw.disabledTools ?? [])]),
    extraSystemPrompt,
    teamDelegation,
    guard,
    winBash,
  })
}
