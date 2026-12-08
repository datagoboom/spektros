import { spawn } from 'child_process'
import { EventEmitter } from 'events'
import { randomBytes } from 'crypto'

// Process manager for launched targets. Framework-agnostic: it spawns a
// command, tracks it, keeps a bounded tail of its output and kills the whole
// process group on teardown. Electron apps fork helper processes (gpu, zygote,
// renderers), so children are started detached (as a process-group leader) and
// stopped by signalling the group.

function publicRecord(rec) {
  const copy = { ...rec, running: rec.status === 'running' }
  delete copy.child
  return copy
}

export function createLauncher({ maxLogLines = 300 } = {}) {
  const procs = new Map()
  const emitter = new EventEmitter()

  function killTree(rec, signal) {
    if (!rec.child || !rec.pid) return
    try {
      // Negative pid signals the whole process group of a detached child.
      process.kill(-rec.pid, signal)
    } catch {
      try {
        rec.child.kill(signal)
      } catch {
        // already gone
      }
    }
  }

  function waitExit(rec, timeout) {
    if (rec.status !== 'running') return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        emitter.off('exit', onExit)
        resolve(rec.status !== 'running')
      }, timeout)
      function onExit({ processId }) {
        if (processId !== rec.processId) return
        clearTimeout(timer)
        emitter.off('exit', onExit)
        resolve(true)
      }
      emitter.on('exit', onExit)
    })
  }

  function launch({
    command,
    args = [],
    cwd = null,
    env = null,
    uuid = null,
    meta = {},
    detached = true
  }) {
    if (!command) throw new Error('command is required')

    const processId = randomBytes(6).toString('hex')
    const child = spawn(command, args, {
      cwd: cwd || undefined,
      env: env ? { ...process.env, ...env } : process.env,
      detached,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const rec = {
      processId,
      pid: child.pid,
      command,
      args,
      cwd,
      uuid,
      meta,
      startedAt: Date.now(),
      endedAt: null,
      status: 'running',
      exitCode: null,
      signal: null,
      error: null,
      logs: [],
      child
    }

    const record = (tag, chunk) => {
      const text = chunk.toString()
      for (const line of text.split('\n')) {
        if (line) rec.logs.push(`[${tag}] ${line}`)
      }
      if (rec.logs.length > maxLogLines) rec.logs.splice(0, rec.logs.length - maxLogLines)
    }
    child.stdout.on('data', (c) => record('out', c))
    child.stderr.on('data', (c) => record('err', c))

    child.on('exit', (code, signal) => {
      rec.status = 'exited'
      rec.exitCode = code
      rec.signal = signal
      rec.endedAt = Date.now()
      emitter.emit('exit', { processId, code, signal })
    })
    child.on('error', (err) => {
      rec.status = 'error'
      rec.error = err.message
      rec.endedAt = Date.now()
      emitter.emit('exit', { processId, error: err.message })
    })

    procs.set(processId, rec)
    return publicRecord(rec)
  }

  async function stop(processId, { signal = 'SIGTERM', timeout = 5000 } = {}) {
    const rec = procs.get(processId)
    if (!rec) throw new Error(`No process ${processId}`)
    if (rec.status !== 'running') return publicRecord(rec)

    killTree(rec, signal)
    const exited = await waitExit(rec, timeout)
    if (!exited) {
      killTree(rec, 'SIGKILL')
      await waitExit(rec, 2000)
    }
    // Final group sweep. A wrapper leader (e.g. xvfb-run) can exit on the first
    // signal while the real app it launched (e.g. Electron) lingers as an orphan
    // still in the process group. The tracked child has already exited, so
    // waitExit returned; SIGKILL the group once more to reap those stragglers.
    // ESRCH when the group is already empty is caught by killTree.
    killTree(rec, 'SIGKILL')
    return publicRecord(rec)
  }

  async function stopAll(options) {
    const running = [...procs.values()].filter((r) => r.status === 'running')
    return Promise.all(running.map((r) => stop(r.processId, options).catch(() => null)))
  }

  // Best-effort synchronous group kill for process-exit handlers.
  function killAllSync() {
    for (const rec of procs.values()) {
      if (rec.status === 'running') killTree(rec, 'SIGKILL')
    }
  }

  function get(processId) {
    const rec = procs.get(processId)
    return rec ? publicRecord(rec) : null
  }

  function list() {
    return [...procs.values()].map(publicRecord).sort((a, b) => b.startedAt - a.startedAt)
  }

  function logs(processId, lines = 100) {
    const rec = procs.get(processId)
    if (!rec) throw new Error(`No process ${processId}`)
    return rec.logs.slice(-lines)
  }

  function findByUuid(uuid) {
    for (const rec of procs.values()) {
      if (rec.uuid === uuid && rec.status === 'running') return publicRecord(rec)
    }
    return null
  }

  return {
    launch,
    stop,
    stopAll,
    killAllSync,
    get,
    list,
    logs,
    findByUuid,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter)
  }
}
