/**
 * System prompt, tool schema, and preset override layer for `dsh-harness-kit`.
 *
 * Keeps `dshHarnessKitReady` decoupled from `systemPrompt` injection to avoid a
 * Cordis circular dependency with `system-prompt`, and degrades gracefully if an
 * internal DSH package is unavailable so `win_bash` can still register.
 *
 * @module dsh-harness-kit/overrides
 */

import { ALIGN_COMMAND_NAME } from './config.js'

export const EXTRA_PROMPT_SECTION = 'dsh-harness-kit:extra-system-prompt'
export const EXTRA_PROMPT_ORDER = 200
export const CONTEXT_HYGIENE_PROMPT_SECTION = 'dsh-harness-kit:context-hygiene'
export const CONTEXT_HYGIENE_PROMPT_ORDER = 210
export const TEAM_DELEGATION_SECTION = 'dsh-harness-kit:team-delegation'
export const TEAM_DELEGATION_ORDER = 610
export const READY_SERVICE = 'dshHarnessKitReady'
export const DEDICATED_FILE_TOOLS = ['glob', 'grep', 'read', 'edit', 'write']

const SHELL_TOOL_NAMES = new Set(['bash', 'pwsh', 'win_bash'])
const SURFACE_SECTION_NAMES = new Set(['harness:source', 'app:web-surface'])
const LS_EXAMPLE_RE = /"ls" → "List files in current directory";\s*/
const ASSEMBLE_HOOK_SYMBOL = Symbol.for('dsh-harness-kit.assemble-hook')
const LEGACY_PLUGIN_NAMES = ['dsh-win-bash', 'dsh-default-overrides']

function isLegacyPluginName(value) {
  return typeof value === 'string'
    && LEGACY_PLUGIN_NAMES.some(name => value === name || value.endsWith(`/${name}`))
}

/**
 * Fail fast when a legacy standalone plugin is still installed beside this bundle.
 */
export function assertNoLegacyPlugins(ctx) {
  const found = new Set()
  for (const entry of ctx.loader.entries()) {
    const options = entry?.options ?? {}
    for (const value of [options.name, options.id]) {
      if (isLegacyPluginName(value)) found.add(value)
    }
  }
  if (found.size > 0) {
    throw new Error(
      `dsh-harness-kit: legacy plugin ${[...found].join(', ')} is still installed; `
      + 'remove it before enabling dsh-harness-kit to avoid duplicate shell tools and prompt rules.',
    )
  }
}

/**
 * Patch shell tool schemas when dedicated file tools exist in the session:
 * strips `"ls"` examples from `description` parameter docs and appends a
 * dedicated-tools-first suffix unless already declared.
 * @param tools - assembled tool definitions.
 * @returns patched tool list (or `tools` unchanged when no dedicated tool exists).
 */
export function patchShellToolSchemas(tools, guardMode = 'block') {
  if (!Array.isArray(tools)) return tools
  const toolNames = new Set(tools.map(tool => tool?.name))
  const dedicated = DEDICATED_FILE_TOOLS.filter(name => toolNames.has(name))
  if (dedicated.length === 0) return tools
  const dedicatedList = dedicated.join(', ')

  return tools.map(tool => {
    if (!SHELL_TOOL_NAMES.has(tool?.name)) return tool
    let description = typeof tool.description === 'string' ? tool.description : ''
    if (!/NEVER use (?:this tool|it) for file search/i.test(description)) {
      const suffix = `NEVER use this tool for file search, content search, or reading/writing/editing files (including inline scripts doing file I/O); use ${dedicatedList} instead. Reserve it for builds, tests, package managers, git operations, and process management (log redirection like \`make > build.log 2>&1\` and \`git commit -F - <<EOF\` are allowed).`
      description = description.length > 0 ? `${description} ${suffix}` : suffix
    }
    if (guardMode === 'block' && !/Pure shell file-viewing commands are blocked before execution/i.test(description)) {
      description = `${description} Pure shell file-viewing commands are blocked before execution.`
    } else if (guardMode === 'note' && !/Pure shell file-viewing commands are reported with a reminder/i.test(description)) {
      description = `${description} Pure shell file-viewing commands are reported with a reminder.`
    }
    let parameters = tool.parameters
    const paramDesc = parameters?.properties?.description?.description
    if (typeof paramDesc === 'string' && LS_EXAMPLE_RE.test(paramDesc)) {
      parameters = {
        ...parameters,
        properties: {
          ...parameters.properties,
          description: {
            ...parameters.properties.description,
            description: paramDesc.replace(LS_EXAMPLE_RE, ''),
          },
        },
      }
    }
    return { ...tool, description, ...(parameters !== tool.parameters ? { parameters } : {}) }
  })
}

function flattenRows(rows) {
  const flat = []
  function visit(entries) {
    if (!Array.isArray(entries)) return
    for (const row of entries) {
      flat.push(row)
      if (row?.group === true) visit(row.config)
    }
  }
  visit(rows)
  return flat
}

async function importOptional(ctx, specifier, label) {
  try {
    return await ctx.loader.import(specifier)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.(`dsh-harness-kit: optional module ${specifier} unavailable (${label}): ${msg}`)
    return undefined
  }
}

function isUnauthorizedSubagentError(error) {
  return typeof error === 'object'
    && error !== null
    && error.name === 'SubagentError'
    && error.code === 'UNAUTHORIZED'
}

function isTeamEnabledForAgent(spCtx, agent) {
  if (agent === undefined) return false
  const agentTeams = spCtx.get?.('agentTeams')
  if (typeof agentTeams?.isEnabled !== 'function') return false
  try {
    return agentTeams.isEnabled(agent) === true
  } catch (error) {
    if (isUnauthorizedSubagentError(error)) return false
    throw error
  }
}

/**
 * Determine whether `agent` is a subagent/teammate rather than a root/Lead agent.
 * Returns `null` when subagent ownership raises `SubagentError(UNAUTHORIZED)` so
 * callers can fail closed.
 */
export function isSubagentAgent(spCtx, agent) {
  if (agent === undefined) return false
  const subagents = spCtx?.get?.('subagents')
  try {
    if (typeof subagents?.namesOf === 'function') {
      return subagents.namesOf(agent)?.parent !== undefined
    }
    if (typeof subagents?.rootOf === 'function') {
      return subagents.rootOf(agent) !== agent
    }
  } catch (error) {
    if (isUnauthorizedSubagentError(error)) return null
    throw error
  }
  return agent?.session?.header?.origin === 'subagent'
}

/**
 * Register a user-invocable runtime skill (zero resident tokens when `modelInvocable: false`).
 * Uses `ctx.inject(['skills'], ...)` when available so plugin startup is never blocked when
 * the host skills service is absent or loads later.
 */
export function registerRuntimeSkill(ctx, registration) {
  const mount = (skillsService) => {
    if (typeof skillsService?.register !== 'function') return undefined
    try {
      return skillsService.register(registration)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-harness-kit: could not register /${registration.name} skill: ${error}`)
      return undefined
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (skillCtx) => {
      const dispose = mount(skillCtx?.skills ?? skillCtx?.get?.('skills'))
      if (typeof dispose === 'function') skillCtx.effect?.(() => dispose)
    })
    return
  }
  const direct = ctx.skills ?? ctx.get?.('skills')
  const dispose = mount(direct)
  if (typeof dispose === 'function') ctx.effect?.(() => dispose)
}

/**
 * Apply preset, identity, web-surface, extra-prompt, and shell-schema overrides.
 * @param ctx - plugin context.
 * @param settings - normalized config.
 * @param options - optional `{ disablePwsh }` override.
 */
export async function applyOverrides(ctx, settings, options = {}) {
  const disablePwsh = options.disablePwsh === true
  const [presetMod, includeMod, systemPromptMod, webAppMod] = await Promise.all([
    importOptional(ctx, '@deepseek-ai/dsh-agent-preset', 'disabledTools'),
    importOptional(ctx, '@deepseek-ai/cordis-plugin-include', 'disabledTools'),
    importOptional(ctx, '@deepseek-ai/dsh-system-prompt', 'includeHarnessIdentity'),
    ctx.loader.import('@deepseek-ai/dsh-web-app').catch(() => undefined),
  ])

  const AgentPreset = presetMod?.default
  const applyEntryPatches = includeMod?.applyEntryPatches
  const SystemPrompt = systemPromptMod?.default
  const applyWebApp = webAppMod?.apply

  if (settings.surfaceContext === true && applyWebApp === undefined) {
    ctx.logger?.warn?.('dsh-harness-kit: surfaceContext is enabled but @deepseek-ai/dsh-web-app is unavailable in this profile.')
  }

  const patched = new WeakMap()

  function installAssembleHook(systemPrompt) {
    if (systemPrompt === undefined || settings.patchShellSchemas !== true) return
    let state = systemPrompt[ASSEMBLE_HOOK_SYMBOL]
    if (state === undefined) {
      state = {
        original: systemPrompt.assemble,
        wrapper: undefined,
        owners: 0,
        guardMode: settings.guard.mode,
      }
      systemPrompt[ASSEMBLE_HOOK_SYMBOL] = state
      state.wrapper = async function (context = {}) {
        const assembly = await state.original.call(this, context)
        if (!Array.isArray(assembly.tools)) return assembly
        return { ...assembly, tools: patchShellToolSchemas(assembly.tools, state.guardMode) }
      }
      systemPrompt.assemble = state.wrapper
    }
    state.guardMode = settings.guard.mode
    state.owners += 1
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      state.owners -= 1
      if (state.owners > 0) return
      if (systemPrompt[ASSEMBLE_HOOK_SYMBOL] !== state) return
      if (systemPrompt.assemble === state.wrapper) systemPrompt.assemble = state.original
      delete systemPrompt[ASSEMBLE_HOOK_SYMBOL]
    }
  }

  function installSurfaceFilter(parentCtx) {
    if (settings.surfaceContext !== false) return
    const off = parentCtx.on('system-prompt/assemble', async (assembly, context, next) => {
      const presentation = await next()
      return {
        ...presentation,
        sections: (presentation.sections ?? []).filter(section => !SURFACE_SECTION_NAMES.has(section.name)),
        contexts: (presentation.contexts ?? []).filter(entry => !SURFACE_SECTION_NAMES.has(entry.name)),
      }
    }, { global: true })
    parentCtx.effect(() => off)
  }

  function disableEntryById(targetId) {
    const disable = (entry) => {
      if (entry?.options?.id !== targetId || entry.options.disabled === true) return
      entry.update({ disabled: true }).catch(error => {
        ctx.logger?.warn?.(`dsh-harness-kit: could not disable ${targetId}: ${error}`)
      })
    }
    for (const entry of ctx.loader.entries()) disable(entry)
    const off = ctx.on('loader/entry-init', disable)
    if (typeof off === 'function') ctx.effect(() => off)
  }
  if (settings.surfaceContext === false) disableEntryById('harness-dev-context')
  if (disablePwsh) disableEntryById('tool-pwsh')
  installSurfaceFilter(ctx)

  const autoDisabled = disablePwsh ? ['tool-pwsh'] : []

  ctx.on('internal/config', function (fiber, next) {
    const config = next()
    if (SystemPrompt !== undefined && fiber?.runtime?.callback === SystemPrompt) {
      return { ...config, includeHarnessIdentity: settings.includeHarnessIdentity }
    }
    if (applyWebApp !== undefined && fiber?.runtime?.callback === applyWebApp) {
      return { ...config, surfaceContext: settings.surfaceContext }
    }
    if (AgentPreset === undefined || applyEntryPatches === undefined || fiber?.runtime?.callback !== AgentPreset) {
      return config
    }
    if (config.id !== 'standard' || (settings.disabledTools.length === 0 && autoDisabled.length === 0)) return config
    if (patched.has(config)) return patched.get(config)

    const rows = flattenRows(config.plugins)
    const knownIds = new Set(rows.map(row => row?.id))
    const disabledSet = new Set()
    for (const id of settings.disabledTools) {
      if (knownIds.has(id)) {
        disabledSet.add(id)
      } else {
        ctx.logger?.warn?.(`dsh-harness-kit: disabledTools names ${JSON.stringify(id)}, which is not a row of the standard preset; skipping.`)
      }
    }
    for (const id of autoDisabled) {
      if (knownIds.has(id)) disabledSet.add(id)
    }
    const disabledIds = [...disabledSet]
    if (disabledIds.length === 0) {
      patched.set(config, config)
      return config
    }
    const patchedPlugins = applyEntryPatches(
      config.plugins,
      disabledIds.map(id => ({ id, disabled: true })),
      (message, ...args) => ctx.logger?.warn?.(message, ...args),
    )
    const result = {
      ...config,
      plugins: patchedPlugins.data ?? patchedPlugins,
    }
    patched.set(config, result)
    patched.set(result, result)
    return result
  }, { global: true })

  // Provide readiness before injecting `systemPrompt` so `system-prompt` can wait on it without a cycle.
  ctx.provide(READY_SERVICE, true)

  if (settings.alignCommand !== '') {
    registerRuntimeSkill(ctx, {
      name: ALIGN_COMMAND_NAME,
      description: 'Restate goal, root problem, constraints, success criteria, and uncertainties before editing (user-invoked via /align).',
      source: 'runtime',
      provider: 'dsh-harness-kit',
      invocation: { modelInvocable: false, userInvocable: true },
      content: settings.alignCommand,
    })
  }

  ctx.inject(['systemPrompt'], (spCtx) => {
    const restoreAssemble = installAssembleHook(spCtx.systemPrompt)
    if (typeof restoreAssemble === 'function') spCtx.effect(() => restoreAssemble)
    if (settings.extraSystemPrompt !== '') {
      spCtx.systemPrompt.section({
        name: EXTRA_PROMPT_SECTION,
        order: EXTRA_PROMPT_ORDER,
        interpolate: false,
        text: settings.extraSystemPrompt,
        retirement: `The instructions from ${EXTRA_PROMPT_SECTION} no longer apply.`,
      })
    }
    if (settings.contextHygiene.mode === 'steer' && settings.contextHygiene.prompt !== '') {
      spCtx.systemPrompt.section({
        name: CONTEXT_HYGIENE_PROMPT_SECTION,
        order: CONTEXT_HYGIENE_PROMPT_ORDER,
        interpolate: false,
        text: ({ agent } = {}) => {
          if (agent !== undefined && isSubagentAgent(spCtx, agent) !== false) return ''
          return settings.contextHygiene.prompt
        },
        retirement: `The instructions from ${CONTEXT_HYGIENE_PROMPT_SECTION} no longer apply.`,
      })
    }
    if (settings.teamDelegation !== '') {
      const teamPolicyOrder = spCtx.systemPrompt.getSectionOrder?.('TEAM_POLICY')
      const teamOrder = Number.isFinite(teamPolicyOrder) ? teamPolicyOrder + 10 : TEAM_DELEGATION_ORDER
      spCtx.systemPrompt.section({
        name: TEAM_DELEGATION_SECTION,
        order: teamOrder,
        interpolate: false,
        text: ({ agent } = {}) => {
          if (!isTeamEnabledForAgent(spCtx, agent)) return ''
          const teammate = isSubagentAgent(spCtx, agent)
          if (teammate === null) return ''
          return teammate ? settings.teamTeammatePrompt : settings.teamDelegation
        },
        retirement: `The instructions from ${TEAM_DELEGATION_SECTION} no longer apply.`,
      })
    }
  })

  if ((settings.disabledTools.length > 0 || disablePwsh) && AgentPreset !== undefined && applyEntryPatches !== undefined) {
    const refreshTargets = new Set(['preset-standard'])
    const refreshedPresets = new WeakSet()
    async function refreshPreset(fiber) {
      if (!fiber?.entry || !refreshTargets.has(fiber.entry.options?.id)) return
      if (refreshedPresets.has(fiber)) return
      if (Object.hasOwn(fiber.inject ?? {}, READY_SERVICE)) return
      refreshedPresets.add(fiber)
      try {
        await fiber.update(fiber.config, true)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-harness-kit: could not refresh preset ${fiber.entry.options.id}: ${error}`)
      }
    }
    const refreshEntry = (entry) => {
      if (entry.fiber) void refreshPreset(entry.fiber)
    }
    for (const entry of ctx.loader.entries()) refreshEntry(entry)
    ctx.on('internal/status', (fiber) => {
      if (fiber.state === 2 && fiber.entry) void refreshPreset(fiber)
    }, { global: true })
    const timer = setTimeout(() => {
      if (ctx.fiber?.uid == null) return
      for (const entry of ctx.loader.entries()) refreshEntry(entry)
    }, 250)
    timer.unref?.()
    ctx.effect(() => () => clearTimeout(timer))
  }
}
