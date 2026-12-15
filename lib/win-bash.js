/**
 * Guarded GNU bash (Git Bash / MSYS2) tool for DeepSeek Harness on Windows.
 *
 * Scope: `danger-full-access` only. Every call checks the session's sandbox
 * policy before validating paths or spawning, and passes raw command strings
 * through the layered anti-false-positive command guard before execution.
 *
 * @module dsh-harness-kit/win-bash
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_TIMEOUT_MS, DEDICATED_FILE_TOOL_RULE, MAX_TIMEOUT_MS } from './config.js'
import { evaluateCommandGuard, leadingCdNote } from './guard.js'
import { availableToolNames } from './tool-registry.js'
import { startWinBashJob, waitForegroundJob } from './win-bash-jobs.js'

const TOOL_NAME = 'win_bash'
const FALLBACK_TOOL_NAME = 'bash'
const WIN_BASH_GUIDANCE_SECTION = 'dsh-harness-kit:win-bash-guidance'
const WIN_BASH_UNAVAILABLE_SECTION = 'dsh-harness-kit:win-bash-unavailable'
const TOOL_BASH_FALLBACK_ORDER = 1000
const GRACE_MS = 3_000
const MAX_OUTPUT_BYTES = 64 * 1024
const MAX_SPILL_BYTES = 64 * 1024 * 1024
/** Windows CreateProcess rejects longer command lines; stay well inside the limit. */
const MAX_COMMAND_LENGTH = 30_000
const FULL_ACCESS = 'danger-full-access'

const SHELL_ENV = Object.freeze({
  TERM: 'dumb',
  NO_COLOR: '1',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C.UTF-8',
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
})

function toolBashSectionOrder(systemPrompt) {
  const order = systemPrompt?.getSectionOrder?.('TOOL_BASH')
  return Number.isFinite(order) ? order : TOOL_BASH_FALLBACK_ORDER
}

/**
 * Keep the phrase `NEVER use this tool for file search`: `patchShellToolSchemas`
 * checks for it so it does not double-append a second ban.
 */
function descriptionFor(settings, hasBackground = false) {
  const guardText = settings.guard.mode === 'block'
    ? ' Pure shell file-viewing commands are blocked before execution unless allowed by guard.allowPatterns.'
    : settings.guard.mode === 'note'
      ? ' Pure shell file-viewing commands are reported with a reminder.'
      : ''
  const lifecycleLine = hasBackground
    ? (settings.promoteOnTimeout !== false
      ? '- Long-running processes: pass `run_in_background: true` for servers, watchers, or async tasks (inspect with `job_output`, stop with `job_kill`). Foreground calls that reach `timeoutMs` move to a background job instead of being killed.'
      : '- Long-running processes: pass `run_in_background: true` for servers and watchers (inspect with `job_output`, stop with `job_kill`); foreground calls kill the whole process tree when `timeoutMs` expires.')
    : '- Foreground only: when `timeoutMs` expires the whole process tree is killed, so servers and watchers started here do not survive the call.'
  return [
    'Run a command in GNU bash (Git Bash / MSYS2) on Windows and return stdout/stderr. Bash syntax, not PowerShell ($VAR, $(cmd), \'...\' quoting).',
    '- Working directory: every call is a fresh shell starting in the session workspace; pass `workdir` to run elsewhere instead of prefixing `cd <dir> &&`.',
    `- NEVER use this tool for file search, content search, or reading/writing/editing files (including inline scripts doing file I/O); use \`glob\`, \`grep\`, \`read\`, \`edit\`, \`write\`, \`apply_patch\` instead. ${DEDICATED_FILE_TOOL_RULE}${guardText}`,
    lifecycleLine,
    '- Output: long stdout/stderr keeps its tail and reports a `spillPath`; read that file with `read`. Do not pipe into head/tail (`npm test | tail` masks failing exit codes).',
    '- Results: `[exit code: N]` is the command\'s own result, not a tool failure. `[CODE; effects: ...; retry: ...]` means the command produced no result; check `effects` before retrying.',
  ].join('\n')
}

const STREAM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'truncated'],
  properties: {
    text: { type: 'string' },
    truncated: { type: 'boolean' },
    spillPath: { type: 'string' },
  },
}

const FAILURE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['code', 'message', 'effectState', 'retry'],
  properties: {
    code: {
      type: 'string',
      enum: [
        'INVALID_ARGUMENT',
        'POLICY_BLOCKED',
        'CANCELLED',
        'EXECUTOR_UNAVAILABLE',
        'SPAWN_FAILED',
        'SUBPROCESS_ERROR',
        'INTERNAL_ERROR',
      ],
    },
    message: { type: 'string' },
    effectState: { type: 'string', enum: ['none', 'unknown'] },
    retry: { type: 'string', enum: ['never', 'after-input-change'] },
    nextAction: { type: 'string' },
  },
}

const FOREGROUND_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'exitCode', 'signal', 'timedOut', 'timeoutMs', 'stdout', 'stderr'],
  properties: {
    status: { type: 'string', enum: ['completed', 'failed'] },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    timedOut: { type: 'boolean' },
    stopped: { type: 'string' },
    timeoutMs: { type: 'number' },
    stdout: STREAM_SCHEMA,
    stderr: STREAM_SCHEMA,
    failure: FAILURE_SCHEMA,
    note: { type: 'string' },
  },
}

const BACKGROUND_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'status', 'jobId', 'cwd'],
  properties: {
    kind: { type: 'string', const: 'background' },
    status: { type: 'string', const: 'running' },
    jobId: { type: 'string' },
    cwd: { type: 'string' },
    note: { type: 'string' },
  },
}

const PROMOTED_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'status', 'jobId', 'cwd', 'timeoutMs', 'output'],
  properties: {
    kind: { type: 'string', const: 'promoted' },
    status: { type: 'string', const: 'running' },
    jobId: { type: 'string' },
    cwd: { type: 'string' },
    timeoutMs: { type: 'number' },
    output: { type: 'string' },
    note: { type: 'string' },
  },
}

const OUTPUT_SCHEMA = {
  oneOf: [FOREGROUND_OUTPUT_SCHEMA, BACKGROUND_OUTPUT_SCHEMA, PROMOTED_OUTPUT_SCHEMA],
}

const KNOWN_ARGUMENTS = ['description', 'command', 'script_path', 'workdir', 'timeoutMs']
const BACKGROUND_ARGUMENTS = [...KNOWN_ARGUMENTS, 'run_in_background']

function buildParameters(settings, hasBackground = false) {
  const defaultTimeout = settings?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const tempDir = os.tmpdir().replaceAll('\\', '/')
  const promote = hasBackground && settings?.promoteOnTimeout !== false
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      description: {
        type: 'string',
        description: 'Clear active-voice description of this command, 5–10 words.',
      },
      command: {
        type: 'string',
        description: 'Bash command to run in `workdir` (do not prefix with `cd`). Provide exactly one of command and script_path.',
      },
      script_path: {
        type: 'string',
        description: `Path to an existing bash script, for long or quoting-heavy scripts (heredocs, backslashes, nested quotes, non-ASCII). Write it outside the repo, e.g. ${tempDir}/dsh-run.sh; drive-less POSIX paths like /tmp/a.sh are rejected. Also accepts D:/repo/run.sh, /d/repo/run.sh, or a path relative to workdir. Provide exactly one of command and script_path.`,
      },
      workdir: {
        type: 'string',
        description: 'Directory to run in; omit for the session workspace. Accepts D:/repo, /d/repo, or a relative path; drive-less POSIX paths such as /tmp are rejected.',
      },
      timeoutMs: {
        type: 'integer',
        description: promote
          ? `Timeout in milliseconds (defaults to ${defaultTimeout}, capped at ${MAX_TIMEOUT_MS}). On expiry, the command moves to a background job instead of being killed.`
          : `Kill the whole process tree after this many milliseconds. Defaults to ${defaultTimeout}; capped at ${MAX_TIMEOUT_MS}. Raise it for long builds or test suites.`,
      },
      ...(hasBackground
        ? {
          run_in_background: {
            type: 'boolean',
            description: 'Run in the background and return a job id immediately (inspect with job_output, stop with job_kill). No timeout applies.',
          },
        }
        : {}),
    },
  }
}

class CallArgumentError extends Error {}
class UnavailableError extends Error {}

/**
 * Register `win_bash` on Windows when `winBashSettings.enabled` is true.
 * @param ctx - nested plugin context providing `tools`, `subprocess`, `systemPrompt`.
 * @param winBashSettings - normalized `settings.winBash`.
 * @param preResolved - optional precomputed `resolveBash` result.
 */
export function applyWinBash(ctx, winBashSettings, preResolved) {
  if (process.platform !== 'win32') {
    ctx.logger?.info?.(`dsh-harness-kit: win_bash is Windows-only, inactive on ${process.platform}.`)
    return
  }
  if (winBashSettings.enabled === false) {
    ctx.logger?.info?.('dsh-harness-kit: win_bash disabled by configuration.')
    return
  }

  const resolved = preResolved ?? resolveBash(winBashSettings)
  if (resolved.error !== undefined) {
    ctx.logger?.warn?.(`dsh-harness-kit: ${resolved.error}`)
    ctx.effect(() => ctx.systemPrompt.section({
      name: WIN_BASH_UNAVAILABLE_SECTION,
      order: toolBashSectionOrder(ctx.systemPrompt),
      interpolate: false,
      text: unavailable(resolved.error),
      retirement: `The instructions from ${WIN_BASH_UNAVAILABLE_SECTION} no longer apply.`,
    }))
    return
  }

  const initialJobs = ctx.get?.('jobs')
  let toolName
  let activeDispose
  for (const candidate of [TOOL_NAME, FALLBACK_TOOL_NAME]) {
    try {
      activeDispose = ctx.tools.register(
        createWinBashDefinition(ctx, resolved.file, winBashSettings, candidate, initialJobs),
      )
      toolName = candidate
      break
    } catch (error) {
      ctx.logger?.warn?.(`dsh-harness-kit: cannot register "${candidate}": ${errorMessage(error)}`)
    }
  }
  if (toolName === undefined) return
  ctx.effect(() => () => {
    activeDispose?.()
    activeDispose = undefined
  })

  if (winBashSettings.enableRunInBackground !== false && initialJobs === undefined && typeof ctx.inject === 'function') {
    ctx.inject(['jobs'], (jobCtx) => {
      const jobs = jobCtx.jobs ?? jobCtx.get?.('jobs')
      if (jobs === undefined) return
      activeDispose?.()
      activeDispose = undefined
      const unregister = ctx.tools.register(
        createWinBashDefinition(jobCtx, resolved.file, winBashSettings, toolName, jobs),
      )
      jobCtx.effect(() => () => {
        unregister()
        if (ctx.fiber === undefined || ctx.fiber?.state === 2) {
          try {
            activeDispose = ctx.tools.register(
              createWinBashDefinition(ctx, resolved.file, winBashSettings, toolName, undefined),
            )
          } catch {
            // Ignore if tools service is already torn down.
          }
        }
      })
    })
  }

  if (ctx.get?.('sandboxPolicy') === undefined) {
    ctx.logger?.warn?.('dsh-harness-kit: sandboxPolicy service is not registered; calls will be refused until full access can be verified.')
  }
  if (/[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(resolved.file)) {
    ctx.logger?.warn?.(`dsh-harness-kit: resolved raw MSYS binary (${resolved.file}); non-login shells may lack /usr/bin ahead of System32 unless PATH is configured. Prefer Git\\bin\\bash.exe.`)
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: WIN_BASH_GUIDANCE_SECTION,
    order: toolBashSectionOrder(ctx.systemPrompt),
    interpolate: false,
    text: () => {
      const hasBackground = winBashSettings.enableRunInBackground !== false && ctx.get?.('jobs') !== undefined
      return guidance(toolName, winBashSettings, hasBackground)
    },
    retirement: `The instructions from ${WIN_BASH_GUIDANCE_SECTION} no longer apply.`,
  }))
  ctx.logger?.info?.(`dsh-harness-kit: registered "${toolName}" -> ${resolved.file} (${resolved.source}).`)
}

/**
 * Resolve the Git Bash / MSYS2 executable.
 */
export function resolveBash(settings = {}, env = process.env, platform = process.platform) {
  const configured = typeof settings.bashPath === 'string' ? settings.bashPath.trim() : ''
  if (configured !== '') {
    const file = path.win32.normalize(configured)
    if (!isFile(file)) return { error: `bashPath is not an existing file: ${file}` }
    if (isWslBashLauncher(file, env, platform)) {
      return { error: `bashPath points at the WSL launcher, not Git Bash: ${file}` }
    }
    return { file, source: 'config' }
  }

  if (platform !== 'win32') return { error: `no bash resolver for platform ${platform}` }

  for (const file of wellKnownCandidates(env)) {
    if (isFile(file) && !isWslBashLauncher(file, env, platform)) return { file, source: 'well-known' }
  }
  for (const file of pathCandidates(env)) {
    if (isFile(file) && !isWslBashLauncher(file, env, platform)) return { file, source: 'PATH' }
  }
  return {
    error: 'no Git Bash found. Install Git for Windows, or set winBash.bashPath to its bin\\bash.exe.',
  }
}

export function wellKnownCandidates(env = process.env) {
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files'
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const localAppData = env.LOCALAPPDATA ?? env.LocalAppData ?? ''
  const userProfile = env.USERPROFILE ?? ''
  const scoopRoot = env.SCOOP ?? (userProfile === '' ? '' : path.win32.join(userProfile, 'scoop'))
  const programData = env.ProgramData ?? env.PROGRAMDATA ?? 'C:\\ProgramData'

  const candidates = [
    path.win32.join(programFiles, 'Git', 'bin', 'bash.exe'),
    path.win32.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    path.win32.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    localAppData === '' ? '' : path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
    scoopRoot === '' ? '' : path.win32.join(scoopRoot, 'apps', 'git', 'current', 'bin', 'bash.exe'),
    scoopRoot === '' ? '' : path.win32.join(scoopRoot, 'shims', 'bash.exe'),
    path.win32.join(programData, 'chocolatey', 'bin', 'bash.exe'),
    'C:\\tools\\msys64\\usr\\bin\\bash.exe',
    'C:\\msys64\\usr\\bin\\bash.exe',
  ]
  return dedupe(candidates.filter(candidate => candidate !== ''))
}

export function pathCandidates(env = process.env) {
  const value = env.Path ?? env.PATH ?? ''
  const entries = value.split(path.win32.delimiter)
    .map(entry => entry.trim().replace(/^"+|"+$/g, '').trim())
    .filter(entry => entry !== '')
  return dedupe(entries.flatMap(entry => {
    const direct = path.win32.join(entry, 'bash.exe')
    if (path.win32.basename(entry).toLowerCase() !== 'cmd') return [direct]
    return [
      direct,
      path.win32.join(entry, '..', 'bin', 'bash.exe'),
      path.win32.join(entry, '..', 'usr', 'bin', 'bash.exe'),
    ]
  }))
}

export function isWslBashLauncher(file, env = process.env, platform = process.platform) {
  if (platform !== 'win32') return false
  const normalize = value => path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase()
  const candidate = normalize(file)
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR
  if (typeof systemRoot === 'string' && systemRoot.trim() !== '') {
    for (const relative of ['System32', 'Sysnative', 'SysWOW64']) {
      if (candidate === normalize(path.win32.join(systemRoot, relative, 'bash.exe'))) return true
    }
  }
  const aliasRoot = env.LOCALAPPDATA ?? env.LocalAppData
  return typeof aliasRoot === 'string' && aliasRoot.trim() !== ''
    && candidate === normalize(path.win32.join(aliasRoot, 'Microsoft', 'WindowsApps', 'bash.exe'))
}

function resolveWindowsPath(raw, cwd, field) {
  const candidate = toWindowsPath(raw)
  if (/^[A-Za-z]:(?![\\/])/.test(candidate)) {
    throw new CallArgumentError(`${field} is drive-relative: ${raw}. Use ${candidate[0].toUpperCase()}:\\... instead.`)
  }
  if (/^[\\/]/.test(candidate) && !candidate.startsWith('\\\\') && !/^[A-Za-z]:/.test(candidate)) {
    throw new CallArgumentError(`${field} is a drive-less path: ${raw}. Use D:/repo or /d/repo.`)
  }

  const hasBase = typeof cwd === 'string' && cwd !== ''
  if (!path.win32.isAbsolute(candidate)) {
    if (!hasBase) {
      throw new CallArgumentError(`${field} is relative and the session has no workspace directory: ${raw}`)
    }
    return path.win32.normalize(path.win32.resolve(cwd, candidate))
  }
  return path.win32.normalize(candidate)
}

export function resolveWorkdir(raw, cwd) {
  if (raw !== undefined && typeof raw !== 'string') {
    throw new CallArgumentError('workdir must be a string.')
  }
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') {
    if (typeof cwd !== 'string' || cwd === '') {
      throw new CallArgumentError('no workdir was given and the session has no workspace directory; pass workdir.')
    }
    return path.win32.normalize(cwd)
  }
  return resolveWindowsPath(value, cwd, 'workdir')
}

function toWindowsPath(value) {
  const match = /^\/(?:cygdrive\/)?([A-Za-z])(?=\/|$)/.exec(value)
  if (match === null) return value
  const rest = value.slice(match[0].length)
  return `${match[1].toUpperCase()}:${rest === '' ? '/' : rest}`
}

export function assertDirectory(dir) {
  let stat
  try {
    stat = fs.statSync(dir, { throwIfNoEntry: false })
  } catch (error) {
    throw new CallArgumentError(`workdir is not accessible: ${dir} (${errorMessage(error)})`)
  }
  if (stat === undefined) throw new CallArgumentError(`workdir does not exist: ${dir}`)
  if (!stat.isDirectory()) throw new CallArgumentError(`workdir is not a directory: ${dir}`)
  return dir
}

/**
 * Build the `win_bash` tool definition.
 */
export function createWinBashDefinition(ctx, bash, settings, toolName = TOOL_NAME, jobs = ctx?.get?.('jobs')) {
  const enableRunInBackground = settings?.enableRunInBackground ?? true
  const normalizedSettings = {
    timeoutMs: settings?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    extraGuidance: settings?.extraGuidance ?? '',
    enableRunInBackground,
    promoteOnTimeout: (settings?.promoteOnTimeout ?? true) && enableRunInBackground,
    disablePwsh: settings?.disablePwsh ?? true,
    guard: settings?.guard ?? { mode: 'block', allowPatterns: [] },
  }
  const hasBackground = normalizedSettings.enableRunInBackground && jobs !== undefined
  return {
    name: toolName,
    description: descriptionFor(normalizedSettings, hasBackground),
    parameters: buildParameters(normalizedSettings, hasBackground),
    output: {
      schema: OUTPUT_SCHEMA,
      presentationMeta,
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    presentCall,
    presentResult,
    async execute(args, exec) {
      return runCall(ctx, bash, normalizedSettings, toolName, args, exec, jobs)
    },
  }
}

function collectProcessEnv(ctx, exec) {
  const shellEnv = ctx?.get?.('shellEnv')
  if (typeof shellEnv?.collect !== 'function') return SHELL_ENV
  try {
    const collected = shellEnv.collect(exec)
    if (collected !== null && typeof collected === 'object' && !Array.isArray(collected)) {
      return { ...collected, ...SHELL_ENV }
    }
  } catch (error) {
    ctx?.logger?.warn?.(`dsh-harness-kit: shellEnv.collect failed, using default env: ${errorMessage(error)}`)
  }
  return SHELL_ENV
}

function unavailableNextAction(settings) {
  return settings.disablePwsh !== false
    ? 'Run this session in danger-full-access mode (or set winBash.disablePwsh: false to keep pwsh).'
    : 'Use pwsh for this command, or run it from a danger-full-access session.'
}

async function runCall(ctx, bash, settings, toolName, args, exec, registeredJobs) {
  const requested = args !== null && typeof args === 'object' ? args.timeoutMs : undefined
  const timeoutMs = requested === undefined
    ? settings.timeoutMs
    : (typeof requested === 'number' && Number.isFinite(requested) && Math.floor(requested) >= 1
      ? Math.min(Math.floor(requested), MAX_TIMEOUT_MS)
      : undefined)
  if (timeoutMs === undefined) {
    return failure(refusal('INVALID_ARGUMENT', 'timeoutMs must be a positive number (>= 1).'), settings.timeoutMs)
  }
  if (exec.signal?.aborted === true) {
    return failure(refusal('CANCELLED', 'the call was cancelled before it started.', { retry: 'never' }), timeoutMs)
  }

  try {
    const jobs = registeredJobs ?? ctx?.get?.('jobs')
    const hasBackground = settings.enableRunInBackground && jobs !== undefined
    assertKnownArguments(args, hasBackground, settings.enableRunInBackground)
    const source = readSource(args)
    refuseUnlessFullAccess(ctx, exec)
    const cwd = assertDirectory(resolveWorkdir(args.workdir, await sessionDirectory(ctx, exec)))

    let guardResult = { action: 'allow' }
    let scriptFile
    const guardOptions = {
      mode: settings.guard.mode,
      allowPatterns: settings.guard.allowPatterns,
      toolName,
      ...(settings.guard.mode === 'off'
        ? {}
        : { availableTools: availableToolNames(ctx.tools, exec.agent, exec.toolSet) }),
    }
    if (source.command !== undefined) {
      guardResult = evaluateCommandGuard(source.command, guardOptions)
      if (guardResult.action === 'block') {
        return failure(refusal('POLICY_BLOCKED', guardResult.message, {
          effectState: 'none',
          retry: 'after-input-change',
          nextAction: guardResult.nextAction,
        }), timeoutMs)
      }
    } else {
      scriptFile = assertScript(source.scriptPath, cwd)
      let scriptText
      try {
        scriptText = fs.readFileSync(scriptFile, 'utf8')
      } catch (error) {
        throw new CallArgumentError(`script_path is not readable: ${scriptFile} (${errorMessage(error)})`)
      }
      guardResult = evaluateCommandGuard(scriptText, guardOptions)
      if (guardResult.action === 'block') {
        return failure(refusal('POLICY_BLOCKED', `${guardResult.message} (script: ${scriptFile})`, {
          effectState: 'none',
          retry: 'after-input-change',
          nextAction: guardResult.nextAction,
        }), timeoutMs)
      }
    }

    const notes = [
      source.command === undefined ? undefined : leadingCdNote(source.command, cwd, toolName, resolveWindowsPath),
      guardResult.action === 'note' ? guardResult.note : undefined,
    ].filter(Boolean)
    const noteText = notes.length > 0 ? notes.join(' ') : undefined
    const withNote = value => (noteText !== undefined && value?.failure === undefined ? { ...value, note: noteText } : value)

    const argv = source.command !== undefined
      ? [bash, '-c', source.command]
      : [bash, '--', toBashPath(scriptFile)]
    const env = collectProcessEnv(ctx, exec)

    if (args.run_in_background === true) {
      let started
      try {
        started = startWinBashJob(jobs, ctx, {
          argv,
          cwd,
          env,
          label: callTitle(args) || 'bash',
          maxOutputBytes: MAX_OUTPUT_BYTES,
          maxSpillBytes: MAX_SPILL_BYTES,
          graceMs: GRACE_MS,
          exec,
        })
      } catch (error) {
        const retry = error?.code === 'JOB_LIMIT_REACHED' ? 'after-input-change' : 'never'
        return failure(refusal('EXECUTOR_UNAVAILABLE', errorMessage(error), { retry }), timeoutMs)
      }
      return withNote({ kind: 'background', status: 'running', jobId: started.id, cwd })
    }

    if (hasBackground && settings.promoteOnTimeout) {
      let started
      try {
        started = startWinBashJob(jobs, ctx, {
          argv,
          cwd,
          env,
          label: callTitle(args) || 'bash',
          maxOutputBytes: MAX_OUTPUT_BYTES,
          maxSpillBytes: MAX_SPILL_BYTES,
          graceMs: GRACE_MS,
          exec,
        })
      } catch (error) {
        ctx?.logger?.warn?.(`dsh-harness-kit: job registration refused, falling back to deadline kill: ${errorMessage(error)}`)
      }
      if (started !== undefined) {
        const outcome = await waitForegroundJob(jobs, started, { timeoutMs, cwd, graceMs: GRACE_MS, exec })
        if (outcome.kind === 'aborted') {
          return failure(refusal('CANCELLED', 'the call was cancelled while running.', {
            effectState: 'unknown',
            retry: 'never',
          }), timeoutMs)
        }
        if (outcome.kind === 'timed_out_before_spawn') {
          return withNote(withStatus({
            exitCode: null,
            signal: null,
            timedOut: true,
            timeoutMs,
            stdout: { text: '', truncated: false },
            stderr: { text: '', truncated: false },
          }))
        }
        if (outcome.kind === 'promoted') {
          return withNote(outcome)
        }
        if (outcome.kind === 'spawn_failed') {
          return failure(refusal('SPAWN_FAILED', `cannot start bash: ${errorMessage(outcome.error)}`, {
            retry: 'never',
            nextAction: 'bash could not be started; this is an installation or bashPath problem, not a command problem.',
          }), timeoutMs)
        }
        return withNote(finalizeSubprocessResult(
          outcome.handle,
          outcome.exitCode,
          outcome.exitSignal,
          false,
          timeoutMs,
          outcome.engineError,
          false,
          outcome.stopped,
        ))
      }
    }

    const result = await spawnBash(ctx, argv, cwd, timeoutMs, exec, env)
    return withNote(result)
  } catch (error) {
    if (error instanceof CallArgumentError) return failure(refusal('INVALID_ARGUMENT', error.message), timeoutMs)
    if (error instanceof UnavailableError) {
      return failure(refusal('EXECUTOR_UNAVAILABLE', error.message, {
        retry: 'never',
        nextAction: unavailableNextAction(settings),
      }), timeoutMs)
    }
    return failure(refusal('INTERNAL_ERROR', `the bash tool failed before the command could run: ${errorMessage(error)}`, {
      effectState: 'unknown',
      retry: 'never',
      nextAction: 'This is a plugin defect; do not repeat the same call unchanged.',
    }), timeoutMs)
  }
}

function assertKnownArguments(args, hasBackground = false, enableRunInBackground = true) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new CallArgumentError('arguments must be an object.')
  }
  const accepted = hasBackground ? BACKGROUND_ARGUMENTS : KNOWN_ARGUMENTS
  const unknown = Object.keys(args).filter(key => !accepted.includes(key))
  if (unknown.length > 0) {
    const hints = []
    if (unknown.includes('run_in_background')) {
      hints.push(
        enableRunInBackground === false
          ? 'run_in_background is disabled by configuration (winBash.enableRunInBackground: false).'
          : 'This tool runs in the foreground only and has no background mode.',
      )
    } else if (unknown.includes('sandbox_permissions') || unknown.includes('justification')) {
      hints.push('This tool has no per-call permission arguments; the session policy decides whether it runs.')
    }
    hints.push(`accepted arguments: ${accepted.join(', ')}.`)
    const label = unknown.length === 1 ? 'unknown argument' : 'unknown arguments'
    throw new CallArgumentError(`${label}: ${unknown.join(', ')}. ${hints.join(' ')}`)
  }
  if (args.description !== undefined && typeof args.description !== 'string') {
    throw new CallArgumentError('description must be a string.')
  }
  if (args.workdir !== undefined && typeof args.workdir !== 'string') {
    throw new CallArgumentError('workdir must be a string.')
  }
  if (hasBackground && args.run_in_background !== undefined && typeof args.run_in_background !== 'boolean') {
    throw new CallArgumentError('run_in_background must be a boolean.')
  }
}

function readSource(args) {
  const hasCommand = args.command !== undefined
  const hasScript = args.script_path !== undefined
  if (!hasCommand && !hasScript) {
    throw new CallArgumentError('provide command or script_path.')
  }
  if (hasCommand && hasScript) {
    throw new CallArgumentError('provide exactly one of command and script_path, not both.')
  }

  let command
  if (hasCommand) {
    if (typeof args.command !== 'string') throw new CallArgumentError('command must be a string.')
    if (args.command.trim() === '') throw new CallArgumentError('command must not be empty.')
    if (args.command.length > MAX_COMMAND_LENGTH) {
      throw new CallArgumentError(
        `command is ${args.command.length} characters; Windows rejects command lines over ${MAX_COMMAND_LENGTH}. `
        + 'Write the script to a file and pass it as script_path.',
      )
    }
    command = args.command
  }

  let scriptPath
  if (hasScript) {
    if (typeof args.script_path !== 'string') throw new CallArgumentError('script_path must be a string.')
    const trimmed = args.script_path.trim()
    if (trimmed === '') throw new CallArgumentError('script_path must not be empty.')
    scriptPath = trimmed
  }

  return { command, scriptPath }
}

function assertScript(script, cwd) {
  const absolute = resolveWindowsPath(script, cwd, 'script_path')
  let stat
  try {
    stat = fs.statSync(absolute, { throwIfNoEntry: false })
  } catch (error) {
    throw new CallArgumentError(`script_path is not accessible: ${absolute} (${errorMessage(error)})`)
  }
  if (stat === undefined) throw new CallArgumentError(`script_path is not an existing file: ${absolute}`)
  if (!stat.isFile()) throw new CallArgumentError(`script_path is not a file: ${absolute}`)
  return absolute
}

function toBashPath(file) {
  return file.replaceAll('\\', '/')
}

function refuseUnlessFullAccess(ctx, exec) {
  const service = ctx.get('sandboxPolicy')
  if (typeof service?.resolve !== 'function') {
    throw new UnavailableError(
      `this tool runs only in ${FULL_ACCESS}; the host sandboxPolicy service is unavailable, so full access cannot be verified.`,
    )
  }
  const policy = service.resolve({ session: exec.agent?.session })
  if (policy?.mode === FULL_ACCESS) return
  const mode = typeof policy?.mode === 'string' && policy.mode !== '' ? `"${policy.mode}"` : 'unknown'
  throw new UnavailableError(
    `this tool runs only in ${FULL_ACCESS}; the session sandbox is ${mode}.`,
  )
}

async function sessionDirectory(ctx, exec) {
  const service = ctx.get('workingDirectory')
  if (service === undefined || service === null || exec.agent === undefined) return undefined
  const dir = await service.ensure(exec.agent, exec.signal)
  return typeof dir === 'string' && dir !== '' ? dir : undefined
}

async function spawnBash(ctx, argv, cwd, timeoutMs, exec, env = SHELL_ENV) {
  const timeoutController = new AbortController()
  let timeoutFired = false
  const timer = setTimeout(() => {
    timeoutFired = true
    timeoutController.abort()
  }, timeoutMs)
  timer.unref?.()
  const signal = exec.signal === undefined
    ? timeoutController.signal
    : AbortSignal.any([exec.signal, timeoutController.signal])

  let handle
  try {
    handle = ctx.subprocess.spawn({
      argv,
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
        stderr: { maxBytes: MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
      },
      graceMs: GRACE_MS,
      signal,
      env,
    })
  } catch (error) {
    clearTimeout(timer)
    return failure(refusal('SPAWN_FAILED', `cannot start bash: ${errorMessage(error)}`, {
      retry: 'never',
      nextAction: 'bash could not be started; this is an installation or bashPath problem, not a command problem.',
    }), timeoutMs)
  }

  let outcome
  let engineError
  try {
    outcome = await handle.done
  } catch (error) {
    engineError = errorMessage(error)
  } finally {
    clearTimeout(timer)
  }

  const exitCode = typeof outcome?.exitCode === 'number' ? outcome.exitCode : null
  const exitSignal = typeof outcome?.signal === 'string' && outcome.signal !== '' ? outcome.signal : null
  const cancelledByCaller = exec.signal?.aborted === true
  const timedOut = timeoutFired && !cancelledByCaller

  return finalizeSubprocessResult(handle, exitCode, exitSignal, timedOut, timeoutMs, engineError, cancelledByCaller)
}

function finalizeSubprocessResult(
  handle,
  exitCode,
  exitSignal,
  timedOut,
  timeoutMs,
  engineError,
  cancelledByCaller = false,
  stopped = undefined,
) {
  const stdoutRead = readStream(handle?.collected?.stdout, 'stdout')
  const stderrRead = readStream(handle?.collected?.stderr, 'stderr')
  const errorParts = [engineError, stdoutRead.error, stderrRead.error].filter(Boolean)
  const combinedError = errorParts.join('; ')

  let failurePayload
  if (cancelledByCaller && (exitCode !== 0 || exitSignal !== null || combinedError !== '')) {
    const detail = combinedError !== '' ? ` (${combinedError})` : ''
    failurePayload = refusal('CANCELLED', `the call was cancelled while running.${detail}`, {
      effectState: 'unknown',
      retry: 'never',
    })
  } else if (combinedError !== '') {
    failurePayload = refusal('SUBPROCESS_ERROR', combinedError, { effectState: 'unknown', retry: 'never' })
  }

  return withStatus({
    exitCode,
    signal: exitSignal,
    timedOut,
    ...(stopped !== undefined ? { stopped } : {}),
    timeoutMs,
    stdout: stdoutRead.stream,
    stderr: stderrRead.stream,
    ...(failurePayload === undefined ? {} : { failure: failurePayload }),
  })
}

function readStream(reader, label) {
  let value
  try {
    value = reader?.readFrom?.(0)
  } catch (error) {
    return {
      stream: { text: '', truncated: false },
      error: `${label} read failed: ${errorMessage(error)}`,
    }
  }
  if (value === undefined || value === null) return { stream: { text: '', truncated: false } }
  return {
    stream: {
      text: typeof value.text === 'string' ? value.text : '',
      truncated: value.lossy === true,
      ...(typeof value.spillPath === 'string' ? { spillPath: value.spillPath } : {}),
    },
  }
}

function refusal(code, message, options = {}) {
  return {
    code,
    message,
    effectState: options.effectState ?? 'none',
    retry: options.retry ?? 'after-input-change',
    ...(options.nextAction === undefined ? {} : { nextAction: options.nextAction }),
  }
}

function failure(payload, timeoutMs) {
  return withStatus({
    exitCode: null,
    signal: null,
    timedOut: false,
    timeoutMs,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
    failure: payload,
  })
}

function withStatus(value) {
  const completed = value.exitCode === 0
    && value.timedOut !== true
    && value.signal === null
    && value.stopped === undefined
    && value.failure === undefined
  return { status: completed ? 'completed' : 'failed', ...value }
}

/**
 * Render one result for the model.
 */
export function renderResult(value) {
  if (value === null || typeof value !== 'object') return '(no result)'
  if (value.kind === 'background') {
    const parts = [`started background job ${value.jobId}`]
    if (typeof value.note === 'string' && value.note !== '') parts.push(`[note: ${value.note}]`)
    return parts.join('\n')
  }
  if (value.kind === 'promoted') {
    const parts = []
    const out = typeof value.output === 'string' ? value.output.trimEnd() : ''
    if (out !== '') parts.push(out)
    parts.push(`[still running after ${value.timeoutMs}ms; moved to background job ${value.jobId}]`)
    if (typeof value.note === 'string' && value.note !== '') parts.push(`[note: ${value.note}]`)
    return parts.join('\n')
  }
  const parts = []
  const stdout = typeof value.stdout?.text === 'string' ? value.stdout.text : ''
  const stderr = typeof value.stderr?.text === 'string' ? value.stderr.text : ''
  const failurePayload = value.failure !== null && typeof value.failure === 'object' ? value.failure : undefined
  if (stdout.trimEnd() !== '') parts.push(stdout.trimEnd())
  if (stderr.trim() !== '') parts.push(`[stderr]\n${stderr.trimEnd()}`)
  if (parts.length === 0 && failurePayload === undefined) parts.push('(no output)')
  for (const stream of ['stdout', 'stderr']) {
    const entry = value[stream]
    if (entry?.truncated === true) {
      parts.push(`[${stream} truncated; full output: ${typeof entry.spillPath === 'string' ? entry.spillPath : 'unavailable'}]`)
    }
  }
  if (failurePayload !== undefined) {
    const nextAction = typeof failurePayload.nextAction === 'string' && failurePayload.nextAction !== ''
      ? ` ${failurePayload.nextAction}`
      : ''
    parts.push(`[${failurePayload.code}; effects: ${failurePayload.effectState}; retry: ${failurePayload.retry}] ${failurePayload.message}${nextAction}`)
  }
  if (value.timedOut === true) parts.push(`[timed out after ${value.timeoutMs}ms; the whole process tree was stopped]`)
  if (typeof value.stopped === 'string' && value.stopped !== '') parts.push(`[stopped: ${value.stopped}]`)
  if (typeof value.signal === 'string' && value.signal !== '') parts.push(`[killed by signal: ${value.signal}]`)
  if (typeof value.exitCode === 'number') parts.push(`[exit code: ${value.exitCode}]`)
  if (typeof value.note === 'string' && value.note !== '') parts.push(`[note: ${value.note}]`)
  return parts.join('\n')
}

function callTitle(args) {
  const command = typeof args?.command === 'string' ? args.command.trim() : ''
  const script = typeof args?.script_path === 'string' ? args.script_path.trim() : ''
  const raw = command !== '' ? command : script !== '' ? `bash ${script}` : ''
  if (raw === '') return ''
  const lines = raw.split(/\r?\n/)
  const firstLine = lines[0].trim()
  const hasMore = lines.slice(1).some(line => line.trim() !== '')
  const titled = hasMore ? `${firstLine} ...` : firstLine
  return titled.length > 160 ? `${titled.slice(0, 157)}...` : titled
}

function presentCall(args) {
  const title = callTitle(args)
  if (title === '') return undefined
  const description = typeof args?.description === 'string' ? args.description.trim() : ''
  if (args?.run_in_background === true) {
    return {
      card: 'generic',
      title,
      kind: 'execute',
      rawInput: title,
      ...(description !== '' ? { content: [{ type: 'text', text: description }] } : {}),
    }
  }
  const view = { card: 'terminal', title }
  if (description !== '') view.description = description
  const workdir = typeof args?.workdir === 'string' ? args.workdir.trim() : ''
  if (workdir !== '') view.cwd = workdir
  return view
}

function presentationMeta(_args, value) {
  if (value?.kind === 'background' || value?.kind === 'promoted') {
    return {
      job: { kind: value.kind, jobId: value.jobId },
      ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
    }
  }
  const exitCode = typeof value?.exitCode === 'number' ? value.exitCode : null
  const signal = typeof value?.signal === 'string' && value.signal !== '' ? value.signal : null
  if (value?.timedOut === true && exitCode === 0) {
    return { terminal: { exitCode: null, signal: signal ?? 'TIMEOUT' } }
  }
  return { terminal: { exitCode, signal } }
}

function presentResult(args, result) {
  const output = Array.isArray(result?.content)
    ? result.content
      .map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .filter(text => text !== '')
      .join('\n')
    : ''
  const isBackground = args?.run_in_background === true
    || result?.value?.kind === 'background'
    || result?.value?.kind === 'promoted'
    || result?.meta?.job !== undefined
  if (isBackground) {
    const view = { card: 'generic' }
    if (output !== '') {
      view.content = [{ type: 'text', text: `\`\`\`console\n${output.replace(/\n+$/, '')}\n\`\`\`` }]
    }
    return view
  }
  const view = { card: 'terminal' }
  if (output !== '') view.output = output
  const exitCode = result?.meta?.terminal?.exitCode
  const signal = result?.meta?.terminal?.signal
  if (typeof exitCode === 'number') view.exitCode = exitCode
  else if (typeof signal === 'string' && signal !== '') view.signal = signal
  return view
}

function guidance(toolName, settings, hasBackground = false) {
  let lead
  if (settings.disablePwsh !== false) {
    lead = hasBackground
      ? `\`${toolName}\` is the primary shell on Windows (\`danger-full-access\` sessions), running GNU bash (Git Bash / MSYS2) over the Windows filesystem for builds, tests, git operations, bash scripts, and background jobs (\`run_in_background: true\`).`
      : `\`${toolName}\` is the primary shell on Windows (\`danger-full-access\` sessions), running GNU bash (Git Bash / MSYS2) over the Windows filesystem for foreground builds, tests, git operations, and bash scripts.`
  } else {
    lead = hasBackground
      ? `\`${toolName}\` runs GNU bash (Git Bash / MSYS2) over the Windows filesystem in \`danger-full-access\` sessions. Prefer \`${toolName}\` over \`pwsh\` for POSIX shell commands, builds, tests, git operations, bash scripts, and background jobs; reserve \`pwsh\` for PowerShell-specific tasks.`
      : `\`${toolName}\` runs GNU bash (Git Bash / MSYS2) over the Windows filesystem in \`danger-full-access\` sessions. Prefer \`${toolName}\` over \`pwsh\` for foreground POSIX shell commands, builds, tests, git operations, and bash scripts; reserve \`pwsh\` for background jobs or PowerShell-specific tasks.`
  }
  const lines = [
    `### \`${toolName}\` on Windows`,
    '',
    lead,
    '- MSYS paths: native Windows programs (`node`, `python`, `cmd`, etc.) do not understand `/d/repo`; pass relative paths or `D:/repo`, and quote paths with spaces. Prefix `MSYS_NO_PATHCONV=1` when passing slash-prefixed arguments to native binaries (`cmd /c`, `openssl -subj /CN=...`, `docker run -v /host:/container`).',
  ]
  if (settings.extraGuidance !== '') lines.push('', settings.extraGuidance)
  return lines.join('\n')
}

function unavailable(error) {
  return [
    `### \`${TOOL_NAME}\` is unavailable on this host`,
    '',
    `Git Bash is unavailable, so this bundle did not register \`${TOOL_NAME}\`: ${error}`,
    'Use `pwsh` for shell work, and do not describe bash commands as having run.',
  ].join('\n')
}

function isFile(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

function dedupe(values) {
  const seen = new Set()
  return values.filter(value => {
    const key = value.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
