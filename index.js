/**
 * `dsh-harness-kit` — unified DeepSeek Harness plugin combining prompt &
 * preset overrides with a guarded Git Bash (`win_bash`) tool on Windows.
 *
 * Top-level `inject` intentionally excludes `systemPrompt`, `tools`, and
 * `subprocess`: `applyOverrides` must provide `dshHarnessKitReady` first so
 * `system-prompt` (which waits on `dshHarnessKitReady`) never deadlocks.
 *
 * @module dsh-harness-kit
 */

import {
  Config,
  DEFAULT_EXTRA_SYSTEM_PROMPT,
  normalizeConfig,
} from './lib/config.js'
import {
  evaluateCommandGuard,
  parseStatements,
} from './lib/guard.js'
import {
  applyOverrides,
  createSharedState,
  patchShellToolSchemas,
} from './lib/overrides.js'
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
  Config,
  DEFAULT_EXTRA_SYSTEM_PROMPT,
  normalizeConfig,
  patchShellToolSchemas,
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
  const settings = normalizeConfig(rawConfig, ctx.logger)
  const sharedState = createSharedState()
  await applyOverrides(ctx, settings, sharedState)
  ctx.inject(['tools', 'subprocess', 'systemPrompt'], (winCtx) => {
    applyWinBash(winCtx, settings.winBash, sharedState)
  })
}
