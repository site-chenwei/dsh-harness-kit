/**
 * DeepSeek Harness native hook integration for `context-hygiene`.
 *
 * Hooks into DSH `0.2.3-alpha.4` Cordis events without touching `lib/shell-guard.js`
 * or `lib/win-bash.js`:
 * - `ctx.skills.register`: exposes `/context-hygiene` as a `userInvocable`-only runtime skill (0 resident tokens).
 * - `tools/pre-execute`: captures a per-(agent, cwd) baseline once in `steer` mode so legacy debt never loops.
 * - `tools/post-execute`: attaches `additionalContexts` notices in `steer` mode when `write`/`edit`/`apply_patch` touches `docFiles`.
 * - `tools/result` + `agent/turn-stopping`: steers once per turn when `steer` mode detects newly introduced doc issues.
 * - `tools/result` (`skill`) + `session/event` (`skill-invocation`): passively updates `~/.dsh/context-hygiene-stats.json`.
 *
 * @module dsh-harness-kit/context-guard
 */

import crypto from 'node:crypto'
import path from 'node:path'

import {
  CONTEXT_HYGIENE_SKILL_CONTENT,
  CONTEXT_HYGIENE_SKILL_NAME,
  auditSkills,
  checkContextHealth,
  diffContextHealth,
  formatAuditReport,
  formatHealthNotice,
  readSkillStats,
  recordSkillHit,
  resolveStatsPath,
} from './context-hygiene.js'
import { isSubagentAgent } from './overrides.js'

const CONTEXT_HYGIENE_NOTICE_KIND = 'dsh-harness-kit:context-hygiene'
const CONTEXT_SUMMARY_MAX_CHARS = 120
const DOC_EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'win_bash'])
const PATCH_FILE_LINE_RE = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm

function parseArguments(raw) {
  if (typeof raw === 'string') {
    try {
      return parseArguments(JSON.parse(raw))
    } catch {
      return {}
    }
  }
  return raw !== null && typeof raw === 'object' ? raw : {}
}

function extractTouchedDocPaths(toolName, rawArgs) {
  const args = parseArguments(rawArgs)
  if (toolName === 'write' || toolName === 'edit') {
    const filePath = typeof args.file_path === 'string' ? args.file_path.trim() : ''
    return filePath !== '' ? [filePath] : []
  }
  if (toolName === 'apply_patch') {
    const input = typeof args.input === 'string' ? args.input : ''
    if (input === '') return []
    const paths = []
    PATCH_FILE_LINE_RE.lastIndex = 0
    let match
    while ((match = PATCH_FILE_LINE_RE.exec(input)) !== null) {
      const target = match[1].trim()
      if (target !== '') paths.push(target)
    }
    return paths
  }
  return []
}

function touchesConfiguredDocFile(touchedPaths, cwd, docFiles) {
  if (touchedPaths.length === 0 || !cwd) return false
  const normalizedDocs = new Set(
    docFiles.map(doc => doc.replace(/^\.\//, '').replace(/\\/g, '/').toLowerCase()),
  )
  for (const touched of touchedPaths) {
    const abs = path.resolve(cwd, touched)
    const rel = path.relative(cwd, abs).split(path.sep).join('/').toLowerCase()
    if (normalizedDocs.has(rel)) return true
  }
  return false
}

function boundSummary(summary) {
  return summary.length <= CONTEXT_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`
}

function createMessageBuilder(ctx) {
  let loaderPromise
  return async (text, summary) => {
    if (loaderPromise === undefined) {
      loaderPromise = typeof ctx.loader?.import === 'function'
        ? Promise.resolve(ctx.loader.import('@deepseek-ai/dsh-llm')).catch(() => undefined)
        : Promise.resolve(undefined)
    }
    const llmMod = await loaderPromise
    const payload = {
      content: [{ type: 'text', text }],
      source: {
        kind: CONTEXT_HYGIENE_NOTICE_KIND,
        form: 'notice',
        summary: boundSummary(summary),
      },
    }
    if (typeof llmMod?.createUserMessage === 'function') {
      return llmMod.createUserMessage(payload)
    }
    return Object.freeze({
      id: crypto.randomUUID(),
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text })]),
      source: Object.freeze(payload.source),
    })
  }
}

async function resolveLocalWorkspace(ctx, agent, signal) {
  const wd = ctx.get?.('workingDirectory')
  if (typeof wd?.environment === 'function' && agent?.session !== undefined) {
    if (wd.environment(agent.session) !== undefined) return undefined
  }
  if (typeof wd?.ensure === 'function' && agent !== undefined) {
    try {
      const dir = await wd.ensure(agent, signal)
      if (typeof dir === 'string' && dir.trim() !== '') return dir.trim()
    } catch {
      return undefined
    }
  }
  const headerCwd = agent?.session?.header?.cwd
  return typeof headerCwd === 'string' && headerCwd.trim() !== '' ? headerCwd.trim() : undefined
}

function isRemoteSession(ctx, agent) {
  const wd = ctx.get?.('workingDirectory')
  return typeof wd?.environment === 'function'
    && agent?.session !== undefined
    && wd.environment(agent.session) !== undefined
}

function registerRuntimeSkill(ctx) {
  const registration = {
    name: CONTEXT_HYGIENE_SKILL_NAME,
    description: 'Audit and slim legacy AGENTS.md and review skill usage telemetry (user-invoked via /context-hygiene).',
    source: 'runtime',
    provider: 'dsh-harness-kit',
    invocation: { modelInvocable: false, userInvocable: true },
    content: CONTEXT_HYGIENE_SKILL_CONTENT,
  }
  const mount = (skillsService) => {
    if (typeof skillsService?.register !== 'function') return undefined
    try {
      return skillsService.register(registration)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-harness-kit: could not register /${CONTEXT_HYGIENE_SKILL_NAME} skill: ${error}`)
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
 * Create the optional read-only `context_hygiene_audit` tool definition.
 * Only exposed when `contextHygiene.exposeAuditTool` is `true`.
 */
export function createContextHygieneAuditTool(ctx, settings) {
  return {
    name: 'context_hygiene_audit',
    description: 'Read-only diagnostic tool to inspect local AGENTS.md / README.md health (byte/line budget, dead links/paths, line anchors) and skill usage telemetry. Call only when auditing docs/skills or running /context-hygiene—not after routine edits (automatic hooks already check edited docs).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: {
          type: 'string',
          description: 'Optional workspace root path; defaults to the current session workspace.',
        },
        staleDays: {
          type: 'integer',
          description: 'Days since last hit before an active skill is flagged as a zombie candidate (defaults to 30).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['cwd', 'summary', 'health', 'skillAudit'],
        properties: {
          cwd: { type: 'string' },
          summary: { type: 'string' },
          health: { type: 'object' },
          skillAudit: { type: 'object' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      title: 'Audit context hygiene and skills',
      kind: 'read',
      rawInput: typeof args?.cwd === 'string' && args.cwd !== '' ? args.cwd : '(workspace)',
    }),
    async execute(args, exec) {
      const parsed = parseArguments(args)
      if (exec?.environment !== undefined || isRemoteSession(ctx, exec?.agent)) {
        throw new Error('context_hygiene_audit only supports the local execution environment.')
      }
      const explicitCwd = typeof parsed.cwd === 'string' && parsed.cwd.trim() !== '' ? parsed.cwd.trim() : undefined
      const cwd = explicitCwd
        ?? await resolveLocalWorkspace(ctx, exec?.agent, exec?.signal)
        ?? process.cwd()

      const health = checkContextHealth(cwd, settings)
      const skillsService = ctx.skills ?? ctx.get?.('skills')
      let listedSkills
      if (typeof skillsService?.list === 'function') {
        try {
          listedSkills = await skillsService.list({
            cwd,
            scope: exec?.agent,
            signal: exec?.signal,
          })
        } catch {
          listedSkills = undefined
        }
      }
      const stats = readSkillStats(resolveStatsPath(settings.statsPath))
      const skillAudit = auditSkills(listedSkills, stats, {
        cwd,
        staleDays: typeof parsed.staleDays === 'number' ? parsed.staleDays : undefined,
      })
      return {
        cwd,
        health,
        skillAudit,
        summary: formatAuditReport(health, skillAudit),
      }
    },
  }
}

/**
 * Register DSH native hooks for context hygiene, legacy-debt baseline diffing,
 * passive skill telemetry, and the `/context-hygiene` runtime skill.
 *
 * @param ctx - Cordis plugin context (typically scoped with `tools`).
 * @param settings - normalized `settings.contextHygiene`.
 */
export function applyContextGuard(ctx, settings) {
  const registerSkill = settings.registerSkill !== false
  if (
    settings.mode === 'off'
    && !settings.skillTelemetry
    && !settings.exposeAuditTool
    && !registerSkill
  ) {
    return
  }

  if (registerSkill) {
    registerRuntimeSkill(ctx)
  }

  if (settings.exposeAuditTool && typeof ctx.tools?.register === 'function') {
    const unregisterAudit = ctx.tools.register(createContextHygieneAuditTool(ctx, settings))
    if (typeof unregisterAudit === 'function') ctx.effect?.(() => unregisterAudit)
  }

  const buildNotice = createMessageBuilder(ctx)
  const baselines = new WeakMap()
  const turnStates = new WeakMap()
  const statsPath = resolveStatsPath(settings.statsPath)
  let statsQueue = Promise.resolve()

  function getTurnState(agent) {
    let state = turnStates.get(agent)
    if (state === undefined) {
      state = { dirty: false, steeredTurn: null }
      turnStates.set(agent, state)
    }
    return state
  }

  function enqueueSkillHit(skillName, cwd) {
    if (typeof skillName !== 'string' || skillName.trim() === '') return
    statsQueue = statsQueue.then(() => {
      recordSkillHit(statsPath, { skillName, cwd })
    }).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`dsh-harness-kit: failed to update skill telemetry: ${msg}`)
    })
  }

  // 1) Capture baseline before first mutating tool per (agent, cwd) in `steer` mode.
  if (settings.mode === 'steer' && typeof ctx.on === 'function') {
    const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.agent === undefined || exec.environment !== undefined || !MUTATING_TOOLS.has(exec.name)) {
        return next()
      }
      const cwd = await resolveLocalWorkspace(ctx, exec.agent, exec.signal)
      if (cwd !== undefined) {
        let agentBaselines = baselines.get(exec.agent)
        if (agentBaselines === undefined) {
          agentBaselines = new Map()
          baselines.set(exec.agent, agentBaselines)
        }
        if (!agentBaselines.has(cwd)) {
          agentBaselines.set(cwd, checkContextHealth(cwd, settings))
        }
      }
      return next()
    }, { global: true })
    if (typeof offPre === 'function') ctx.effect?.(() => offPre)
  }

  // 2) Immediate `additionalContexts` reminder when editing configured `docFiles`.
  if (settings.mode === 'steer' && typeof ctx.on === 'function') {
    const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      if (decision.kind !== 'accept' || result?.isError === true) return decision
      if (exec.agent === undefined || exec.environment !== undefined || !DOC_EDIT_TOOLS.has(exec.name)) {
        return decision
      }
      const touched = extractTouchedDocPaths(exec.name, exec.arguments)
      if (touched.length === 0) return decision

      const cwd = await resolveLocalWorkspace(ctx, exec.agent, exec.signal)
      if (cwd === undefined || !touchesConfiguredDocFile(touched, cwd, settings.docFiles)) {
        return decision
      }

      const health = checkContextHealth(cwd, settings)
      const baseline = baselines.get(exec.agent)?.get(cwd)
      const diff = diffContextHealth(baseline, health)
      if (diff.newErrors.length === 0 && diff.newWarnings.length === 0) return decision

      const text = formatHealthNotice(diff.newErrors, diff.newWarnings, {
        preExistingCount: diff.preExistingErrors.length,
      })
      const summary = `context-hygiene: ${diff.newErrors.length} error(s), ${diff.newWarnings.length} warning(s)`
      const notice = await buildNotice(text, summary)
      return {
        ...decision,
        additionalContexts: [...(decision.additionalContexts ?? []), notice],
      }
    }, { global: true })
    if (typeof offPost === 'function') ctx.effect?.(() => offPost)
  }

  // 3) Track mutating tools (for turn-stopping) and `skill` tool hits (for telemetry).
  if ((settings.mode === 'steer' || settings.skillTelemetry) && typeof ctx.on === 'function') {
    const offResult = ctx.on('tools/result', (exec, result) => {
      if (result?.isError === true) return

      if (
        settings.mode === 'steer'
        && exec.agent !== undefined
        && exec.environment === undefined
        && MUTATING_TOOLS.has(exec.name)
      ) {
        getTurnState(exec.agent).dirty = true
      }

      if (settings.skillTelemetry && exec.name === 'skill') {
        const args = parseArguments(exec.arguments)
        const skillName = typeof result?.value?.name === 'string'
          ? result.value.name
          : (typeof args.name === 'string' ? args.name : undefined)
        if (skillName !== undefined) {
          const cwd = exec.agent?.session?.header?.cwd
          enqueueSkillHit(skillName, cwd)
        }
      }
    }, { global: true })
    if (typeof offResult === 'function') ctx.effect?.(() => offResult)
  }

  // 4) Capture user-explicit `/<skill>` invocations from session events.
  if (settings.skillTelemetry && typeof ctx.on === 'function') {
    const offSession = ctx.on('session/event', (session, event) => {
      if (event?.type !== 'user/message') return
      const source = event.data?.source
      if (source?.kind !== 'skill-invocation' || typeof source.name !== 'string') return
      enqueueSkillHit(source.name, session?.header?.cwd)
    }, { global: true })
    if (typeof offSession === 'function') ctx.effect?.(() => offSession)
  }

  // 5) End-of-turn guardrail (`steer` mode): diff against baseline and steer at most once per turn.
  if (settings.mode === 'steer' && typeof ctx.on === 'function') {
    const offStopping = ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
      if (agent === undefined || signal?.aborted === true) return
      if (isSubagentAgent(ctx, agent) !== false) return
      const state = turnStates.get(agent)
      if (!state?.dirty) return
      state.dirty = false
      if (state.steeredTurn === turn) return

      const cwd = await resolveLocalWorkspace(ctx, agent, signal)
      if (cwd === undefined || signal?.aborted === true) return

      const health = checkContextHealth(cwd, { ...settings, checkGitStatus: true })
      if (health.skippedReason !== undefined || health.ok) return

      const baseline = baselines.get(agent)?.get(cwd)
      const diff = diffContextHealth(baseline, health)
      if (!diff.hasNewErrors) return

      state.steeredTurn = turn
      const text = formatHealthNotice(diff.newErrors, [], {
        preExistingCount: diff.preExistingErrors.length,
        steer: true,
      })
      const summary = `context-hygiene: ${diff.newErrors.length} new issue(s) at turn end`
      const notice = await buildNotice(text, summary)
      agent.steer(notice)
    }, { global: true })
    if (typeof offStopping === 'function') ctx.effect?.(() => offStopping)
  }
}
