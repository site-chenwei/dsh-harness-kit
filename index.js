/**
 * `dsh-harness-kit` — unified DeepSeek Harness plugin combining prompt &
 * preset overrides with a cross-platform shell guard and a guarded Git Bash
 * (`win_bash`) tool on Windows.
 *
 * Top-level `inject` intentionally excludes `systemPrompt`, `tools`, and
 * `subprocess`: `applyOverrides` must provide `dshHarnessKitReady` first so
 * `system-prompt` (which waits on `dshHarnessKitReady`) never deadlocks.
 *
 * @module dsh-harness-kit
 */

import {
  ALIGN_COMMAND_NAME,
  CONTEXT_HYGIENE_MODES,
  Config,
  DEDICATED_FILE_TOOL_RULE,
  DEFAULT_ALIGN_COMMAND_PROMPT,
  DEFAULT_CONTEXT_HYGIENE_PROMPT,
  DEFAULT_EXTRA_SYSTEM_PROMPT,
  DEFAULT_TEAM_DELEGATION_PROMPT,
  DEFAULT_TEAM_TEAMMATE_PROMPT,
  normalizeConfig,
} from './lib/config.js'
import {
  applyContextGuard,
  createContextHygieneAuditTool,
} from './lib/context-guard.js'
import {
  CONTEXT_HYGIENE_SKILL_NAME,
  auditSkills,
  checkContextHealth,
  checkContextHealthAsync,
  diffContextHealth,
  readSkillStats,
  recordSkillHit,
} from './lib/context-hygiene.js'
import {
  evaluateCommandGuard,
  parseStatements,
} from './lib/guard.js'
import {
  applyOverrides,
  assertNoLegacyPlugins,
  patchShellToolSchemas,
} from './lib/overrides.js'
import { applyShellGuard } from './lib/shell-guard.js'
import {
  applyWinBash,
  createWinBashDefinition,
  isWslBashLauncher,
  pathCandidates,
  renderResult,
  resolveBash,
  resolveWorkdir,
  wellKnownCandidates,
} from './lib/win-bash.js'

export const name = 'dsh-harness-kit'
export const inject = ['loader', 'agentPresets']

export {
  ALIGN_COMMAND_NAME,
  CONTEXT_HYGIENE_MODES,
  CONTEXT_HYGIENE_SKILL_NAME,
  Config,
  DEDICATED_FILE_TOOL_RULE,
  DEFAULT_ALIGN_COMMAND_PROMPT,
  DEFAULT_CONTEXT_HYGIENE_PROMPT,
  DEFAULT_EXTRA_SYSTEM_PROMPT,
  DEFAULT_TEAM_DELEGATION_PROMPT,
  DEFAULT_TEAM_TEAMMATE_PROMPT,
  normalizeConfig,
  patchShellToolSchemas,
  applyShellGuard,
  applyContextGuard,
  createContextHygieneAuditTool,
  checkContextHealth,
  checkContextHealthAsync,
  diffContextHealth,
  auditSkills,
  readSkillStats,
  recordSkillHit,
  parseStatements,
  evaluateCommandGuard,
  createWinBashDefinition,
  resolveBash,
  resolveWorkdir,
  isWslBashLauncher,
  wellKnownCandidates,
  pathCandidates,
  renderResult,
}

export async function apply(ctx, rawConfig = {}) {
  assertNoLegacyPlugins(ctx)
  const settings = normalizeConfig(rawConfig, ctx.logger)
  const resolvedBash = process.platform === 'win32' && settings.winBash.enabled
    ? resolveBash(settings.winBash)
    : undefined
  const shouldDisablePwsh = Boolean(
    process.platform === 'win32'
    && settings.winBash.enabled
    && settings.winBash.disablePwsh
    && resolvedBash?.file !== undefined,
  )
  await applyOverrides(ctx, settings, { disablePwsh: shouldDisablePwsh })
  ctx.inject(['tools'], (toolCtx) => {
    applyShellGuard(toolCtx, settings.guard)
    applyContextGuard(toolCtx, settings.contextHygiene)
  })
  ctx.inject(['tools', 'subprocess', 'systemPrompt'], (winCtx) => {
    applyWinBash(winCtx, settings.winBash, resolvedBash)
  })
}
