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
import { availableToolNames } from './tool-registry.js'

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

/**
 * Register pre/post execution listeners for the host shell tools.
 * @param ctx - plugin context providing `tools`.
 * @param guardSettings - normalized `{ mode, allowPatterns }`.
 */
export function applyShellGuard(ctx, guardSettings) {
  if (guardSettings.mode === 'off') return

  const pendingNotes = new WeakMap()
  const offPreExecute = ctx.on('tools/pre-execute', async (exec, next) => {
    if (!CROSS_PLATFORM_SHELL_TOOLS.has(exec.name)) return next()
    const command = readCommand(exec.arguments)
    if (command === '') return next()

    const result = evaluateCommandGuard(command, {
      mode: guardSettings.mode,
      allowPatterns: guardSettings.allowPatterns,
      toolName: exec.name,
      availableTools: availableToolNames(ctx.tools, exec.agent, exec.toolSet),
    })
    if (result.action === 'block') {
      const reason = [result.message, result.nextAction].filter(Boolean).join(' ')
      return {
        kind: 'deny',
        reason,
        info: { name: 'POLICY_BLOCKED', code: 'POLICY_BLOCKED', reason },
      }
    }
    if (result.action === 'note') pendingNotes.set(exec, result.note)
    return next()
  }, { global: true })
  ctx.effect(() => offPreExecute)

  const offPostExecute = ctx.on('tools/post-execute', async (exec, result, next) => {
    const note = pendingNotes.get(exec)
    if (note === undefined) return next()
    pendingNotes.delete(exec)
    const decision = await next()
    if (decision.kind !== 'accept' || result.isError === true) return decision
    if (Object.hasOwn(decision, 'value')) return decision
    const content = decision.content ?? result.content ?? []
    return { ...decision, content: [...content, { type: 'text', text: `[note: ${note}]` }] }
  }, { global: true })
  ctx.effect(() => offPostExecute)
}
