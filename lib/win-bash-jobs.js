/**
 * Bridge between `win_bash` subprocesses and DSH's `ctx.jobs` (`JobRegistry`).
 *
 * Allows `run_in_background: true` and `promoteOnTimeout` while keeping the
 * underlying `ctx.subprocess.spawn` stream readers (`readFrom`) connected to
 * the job output ring.
 *
 * @module dsh-harness-kit/win-bash-jobs
 */

/**
 * Expose live `stdout` and `stderr` stream readers as `JobOutputSource[]`.
 * @param getHandle - lazy getter returning the spawned subprocess handle once ready.
 */
export function createProcessSources(getHandle) {
  return ['stdout', 'stderr'].map(channel => ({
    channel,
    read(fromByte) {
      const live = getHandle()
      const res = live?.collected?.[channel]?.readFrom?.(fromByte)
      if (res === undefined || res === null) {
        return { text: '', nextOffset: fromByte, lossy: false }
      }
      return {
        text: typeof res.text === 'string' ? res.text : '',
        nextOffset: typeof res.nextOffset === 'number' ? res.nextOffset : fromByte,
        lossy: res.lossy === true,
        ...(typeof res.spillPath === 'string' ? { spillPath: res.spillPath } : {}),
      }
    },
  }))
}

/**
 * Render consuming ring chunks in the same stdout-then-`[stderr]` order as
 * DSH's built-in shell tools so `job_output` reads seamlessly after promotion.
 */
export function ringDelta(chunks = []) {
  const out = chunks.filter(chunk => chunk?.channel !== 'stderr').map(chunk => chunk?.text ?? '').join('')
  const err = chunks.filter(chunk => chunk?.channel === 'stderr').map(chunk => chunk?.text ?? '').join('')
  const separator = out.length > 0 && !out.endsWith('\n') ? '\n' : ''
  return out + (err.length > 0 ? `${separator}[stderr]\n${err}` : '')
}

/**
 * Format the initial consuming read captured when a foreground call promotes.
 */
export function formatPromotedOutput(read) {
  const delta = ringDelta(read?.chunks ?? [])
  if (read?.lossy !== true) return delta
  const spillPaths = Array.isArray(read?.job?.output?.spillPaths) ? read.job.output.spillPaths : []
  const spillText = spillPaths.length > 0 ? spillPaths.join(', ') : '(unavailable)'
  const notice = `[some output was dropped from memory; full output: ${spillText}]`
  return delta.length > 0
    ? `${delta}${delta.endsWith('\n') ? '' : '\n'}${notice}`
    : notice
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Register and start a `win_bash` subprocess inside `ctx.jobs`.
 * `done` never rejects so it satisfies the `JobHooks.done` contract.
 */
export function startWinBashJob(jobs, ctx, options) {
  const {
    argv,
    cwd,
    env,
    label,
    maxOutputBytes,
    maxSpillBytes,
    graceMs,
    exec,
  } = options

  let handle
  let stopped
  let spawnFailure
  let settled

  const id = jobs.start({
    kind: 'bash',
    label: label || 'bash',
    ...(exec?.callId && exec?.rootCallId
      ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId } }
      : {}),
    ...(exec?.agent?.id !== undefined ? { owner: exec.agent.id } : {}),
    output: createProcessSources(() => handle),
    run() {
      const controller = new AbortController()
      const done = (async () => {
        try {
          handle = ctx.subprocess.spawn({
            argv,
            cwd,
            stdio: {
              stdin: 'ignore',
              stdout: { maxBytes: maxOutputBytes, spill: { maxBytes: maxSpillBytes } },
              stderr: { maxBytes: maxOutputBytes, spill: { maxBytes: maxSpillBytes } },
            },
            graceMs,
            signal: controller.signal,
            env,
          })
        } catch (error) {
          spawnFailure = error
          const killed = controller.signal.aborted
          return { status: killed ? 'killed' : 'failed', detail: errorMessage(error) }
        }

        let outcome
        let engineError
        try {
          outcome = await handle.done
        } catch (error) {
          engineError = errorMessage(error)
        }

        const exitCode = typeof outcome?.exitCode === 'number' ? outcome.exitCode : null
        const exitSignal = typeof outcome?.signal === 'string' && outcome.signal !== '' ? outcome.signal : null
        settled = { handle, exitCode, exitSignal, engineError }

        if (engineError !== undefined) {
          return { status: 'failed', detail: engineError }
        }
        if (exitSignal !== null || controller.signal.aborted) {
          return {
            status: 'killed',
            detail: exitSignal !== null ? `signal: ${exitSignal}` : 'killed before exit',
          }
        }
        return {
          status: 'completed',
          detail: `exit code: ${exitCode ?? 0}`,
          exitCode: exitCode ?? 0,
        }
      })()

      return {
        cancel(reason) {
          if (controller.signal.aborted) return
          stopped = reason
          controller.abort(reason)
        },
        done,
      }
    },
  })

  return {
    id,
    getHandle: () => handle,
    getStopped: () => stopped,
    getSpawnFailure: () => spawnFailure,
    getSettled: () => settled,
  }
}

/**
 * Wait on a registered foreground job until settlement or `timeoutMs` expiry.
 * Promotes live processes on expiry instead of killing them.
 */
export async function waitForegroundJob(jobs, started, options) {
  const { timeoutMs, cwd, graceMs, exec } = options
  const owner = exec?.agent?.id

  const stopAndRemove = async (reason) => {
    try {
      jobs.kill(started.id, owner, reason)
      const view = await jobs.wait(started.id, graceMs + 1_000, owner)
      if (view.status !== 'running' && view.status !== 'stopping') {
        jobs.remove(started.id, owner)
      }
    } catch {
      // Best-effort cleanup during abort/preparation timeout.
    }
  }

  let view
  try {
    view = await jobs.wait(started.id, timeoutMs, owner, exec?.signal)
  } catch {
    await stopAndRemove('tool call aborted')
    return { kind: 'aborted' }
  }

  if ((view.status === 'running' || view.status === 'stopping') && started.getHandle() === undefined) {
    await stopAndRemove('timed out during preparation')
    return { kind: 'timed_out_before_spawn' }
  }

  if (view.status === 'running' || view.status === 'stopping') {
    const read = jobs.read(started.id, owner)
    return {
      kind: 'promoted',
      status: 'running',
      jobId: started.id,
      cwd,
      timeoutMs,
      output: formatPromotedOutput(read),
    }
  }

  jobs.remove(started.id, owner)
  const spawnFailure = started.getSpawnFailure()
  if (spawnFailure !== undefined) {
    return { kind: 'spawn_failed', error: spawnFailure }
  }

  const settled = started.getSettled()
  return {
    kind: 'settled',
    handle: settled?.handle ?? started.getHandle(),
    exitCode: settled?.exitCode ?? (typeof view.exitCode === 'number' ? view.exitCode : null),
    exitSignal: settled?.exitSignal ?? null,
    engineError: settled?.engineError,
    stopped: started.getStopped(),
  }
}
