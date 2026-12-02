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

import path from 'node:path'

import { detectLeadingCd, evaluateCommandGuard, leadingCdNote } from './guard.js'
import { visibleTools } from './tool-registry.js'

const CROSS_PLATFORM_SHELL_TOOLS = new Set(['bash', 'pwsh'])

function readArguments(value) {
  if (typeof value === 'string') {
    try {
      return readArguments(JSON.parse(value))
    } catch {
      return { command: value, workdir: '', cwd: '' }
    }
  }
  if (value === null || typeof value !== 'object') return { command: '', workdir: '', cwd: '' }
  return {
    command: typeof value.command === 'string' ? value.command : '',
    workdir: typeof value.workdir === 'string' ? value.workdir : '',
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
  }
}

function workdirParamFor(toolDef) {
  const props = toolDef?.parameters?.properties
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return 'workdir'
  if ('workdir' in props) return 'workdir'
  if ('cwd' in props) return 'cwd'
  return null
}

async function resolveShellCwd(ctx, exec, args, pathImpl) {
  const rawWorkdir = (args.workdir || args.cwd).trim()
  if (rawWorkdir !== '' && pathImpl.isAbsolute(rawWorkdir)) {
    return pathImpl.normalize(rawWorkdir)
  }
  const service = ctx.get?.('workingDirectory')
  let sessionDir
  if (typeof service?.ensure === 'function' && exec.agent !== undefined) {
    const dir = await service.ensure(exec.agent, exec.signal)
    if (typeof dir === 'string' && dir !== '') sessionDir = dir
  }
  if (rawWorkdir !== '') {
    return sessionDir === undefined ? undefined : pathImpl.resolve(sessionDir, rawWorkdir)
  }
  return sessionDir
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
    const args = readArguments(exec.arguments)
    const { command } = args
    if (command === '') return next()

    const tools = visibleTools(ctx.tools, exec.agent, exec.toolSet)
    const availableTools = tools === null
      ? null
      : new Set(tools.map(tool => tool?.name).filter(name => typeof name === 'string'))

    const result = evaluateCommandGuard(command, {
      mode: guardSettings.mode,
      allowPatterns: guardSettings.allowPatterns,
      toolName: exec.name,
      availableTools,
    })
    if (result.action === 'block') {
      const reason = [result.message, result.nextAction].filter(Boolean).join(' ')
      return {
        kind: 'deny',
        reason,
        info: { name: 'POLICY_BLOCKED', code: 'POLICY_BLOCKED', reason },
      }
    }

    let cdNote
    if (detectLeadingCd(command) !== undefined) {
      const isWin = process.platform === 'win32'
      const pathImpl = isWin ? path.win32 : path.posix
      const effectiveCwd = await resolveShellCwd(ctx, exec, args, pathImpl)
      if (effectiveCwd !== undefined) {
        const toolDef = tools?.find(tool => tool?.name === exec.name)
        cdNote = leadingCdNote(
          command,
          effectiveCwd,
          exec.name,
          (target, base) => pathImpl.resolve(base, target),
          { caseInsensitive: isWin, workdirParam: workdirParamFor(toolDef) },
        )
      }
    }

    const notes = [cdNote, result.action === 'note' ? result.note : undefined].filter(Boolean)
    if (notes.length > 0) pendingNotes.set(exec, notes.join(' '))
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
