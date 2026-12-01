/**
 * Cross-platform execution guard for the host `bash` and `pwsh` tools.
 *
 * `win_bash` keeps its in-tool guard because it also has `script_path` and a
 * structured POLICY_BLOCKED failure. The host tools expose `command` through
 * `tools/pre-execute`, so the same lexical rules apply on macOS/Linux and
 * Windows PowerShell.
 *
 * @module dsh-harness-kit/shell-guard
 */

import { evaluateCommandGuard } from './guard.js'

const CROSS_PLATFORM_SHELL_TOOLS = new Set(['bash', 'pwsh'])

function readCommand(value) {
  if (typeof value === 'string') {
    try {
      return readCommand(JSON.parse(value))
    } catch {
      return value
    }
  }
  if (value === null || typeof value !== 'object') return ''
  return typeof value.command === 'string' ? value.command : ''
}

function availableToolsFor(tools, agent) {
  return new Set(tools.getAll(agent).map(tool => tool.name))
}

/**
 * Register pre/post execution listeners for the host shell tools.
 * @param ctx - plugin context providing `tools`.
 * @param guardSettings - normalized `{ mode, allowPatterns }`.
 */
export function applyShellGuard(ctx, guardSettings) {
  if (guardSettings.mode === 'off') return

  const pendingNotes = new Map()
  const offPreExecute = ctx.on('tools/pre-execute', async (exec, next) => {
    if (!CROSS_PLATFORM_SHELL_TOOLS.has(exec.name)) return next()
    const command = readCommand(exec.arguments)
    if (command === '') return next()

    const result = evaluateCommandGuard(command, {
      mode: guardSettings.mode,
      allowPatterns: guardSettings.allowPatterns,
      toolName: exec.name,
      availableTools: availableToolsFor(ctx.tools, exec.agent),
    })
    if (result.action === 'block') {
      return {
        kind: 'deny',
        reason: result.message,
        info: { name: 'POLICY_BLOCKED', code: 'POLICY_BLOCKED', reason: result.message },
      }
    }
    if (result.action === 'note') pendingNotes.set(exec.callId, result.note)
    return next()
  })
  ctx.effect(() => offPreExecute)

  const offPostExecute = ctx.on('tools/post-execute', async (exec, result, next) => {
    const note = pendingNotes.get(exec.callId)
    if (note === undefined) return next()
    pendingNotes.delete(exec.callId)
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    const content = decision.content ?? result.content ?? []
    return { ...decision, content: [...content, { type: 'text', text: `[note: ${note}]` }] }
  })
  ctx.effect(() => offPostExecute)
}
