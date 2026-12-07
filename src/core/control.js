// Client for the hook's in-target control server. This is the single correct
// implementation of the hook HTTP contract (GET /info, POST /console,
// GET /result/:jobId), authenticated with the per-app control token. The GUI
// renderer, the MCP server and the CLI all drive targets through this.
//
// A target is { ip, port, token }.

const DEFAULT_TIMEOUT = 10000
const DEFAULT_POLL_INTERVAL = 200

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function baseUrl(target) {
  return `http://${target.ip}:${target.port}`
}

async function request(target, path, { method = 'GET', body, signal } = {}) {
  // Fleet transport: route through the dial-out relay instead of a direct
  // socket. Same control contract, so every verb below works unchanged.
  if (target && target.fleet) {
    const relayed = await target.fleet.send(target.uuid, { method, path, body })
    let parsed
    try {
      parsed = relayed.body ? JSON.parse(relayed.body) : null
    } catch {
      parsed = relayed.body
    }
    if (!relayed.status || relayed.status >= 400) {
      const message = parsed && parsed.error ? parsed.error : `HTTP ${relayed.status || 0}`
      const error = new Error(message)
      error.status = relayed.status || 0
      error.body = parsed
      throw error
    }
    return parsed
  }

  const res = await fetch(`${baseUrl(target)}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-spektros-token': target.token || ''
    },
    body: body ? JSON.stringify(body) : undefined,
    signal
  })

  const text = await res.text()
  let parsed
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }

  if (!res.ok) {
    const message = parsed && parsed.error ? parsed.error : `HTTP ${res.status}`
    const error = new Error(message)
    error.status = res.status
    error.body = parsed
    throw error
  }

  return parsed
}

export function createControlClient() {
  async function info(target) {
    return request(target, '/info')
  }

  // Capability manifest: hook version, contract generation, feature flags,
  // event channels and routes. Lets a caller discover what a target supports
  // before driving it, which matters across a fleet of mixed hook versions.
  async function manifest(target) {
    return request(target, '/manifest')
  }

  // Enumerate the target's execution contexts (the realm graph): main, every
  // webContents (windows, webviews, browserViews, devtools) and their
  // subframes, each with a stable id usable as the `context` of exec/run.
  async function contexts(target, { targets = false } = {}) {
    const res = await request(target, `/contexts${targets ? '?targets=1' : ''}`)
    return res && res.contexts ? res.contexts : res
  }

  // Node children (utilityProcess) that were forked with an inspector port.
  // Each entry's port is a node inspector endpoint a remote CDP client can
  // drive. Empty unless the hook was injected with child inspection enabled.
  async function children(target) {
    return request(target, '/children')
  }

  // Queue code for execution. The hook always base64-decodes the payload, so
  // the code is always encoded here. `process` is the legacy selector
  // (main|renderer); pass options.context to target a specific realm by id and
  // options.world ('main'|'isolated'|<number>) to pick a renderer world.
  // Returns { jobId, status, process, context }.
  async function exec(target, code, process = 'renderer', options = {}) {
    if (!options.context && !['main', 'renderer'].includes(process)) {
      throw new Error('process must be "main" or "renderer"')
    }
    const data = Buffer.from(String(code)).toString('base64')
    const body = { data, process }
    if (options.context) body.context = options.context
    if (options.world !== undefined) body.world = options.world
    return request(target, '/console', { method: 'POST', body })
  }

  // Fetch a job result. A pending job is returned without being consumed;
  // terminal jobs are consumed on read.
  async function result(target, jobId) {
    return request(target, `/result/${jobId}`)
  }

  // Execute code and poll until the job reaches a terminal state or the
  // timeout elapses. Returns the terminal result object.
  async function run(target, code, process = 'renderer', options = {}) {
    const { timeout = DEFAULT_TIMEOUT, pollInterval = DEFAULT_POLL_INTERVAL } = options

    const { jobId } = await exec(target, code, process, options)
    if (!jobId) {
      throw new Error('Hook did not return a jobId')
    }

    const deadline = Date.now() + timeout
    // Poll slightly past the job timeout so a hook-side timeout result is
    // observed rather than reported as a client timeout.
    while (Date.now() <= deadline + pollInterval) {
      const job = await result(target, jobId)
      if (job && job.status && job.status !== 'pending') {
        return job
      }
      await sleep(pollInterval)
    }

    throw new Error(`Timed out waiting for job ${jobId}`)
  }

  // Poll the hook's event bus by cursor: context lifecycle and console output
  // across every realm. channels optionally filters (e.g. ['console']). Hold
  // GET /events/stream directly for SSE push (used by the GUI); over MCP this
  // poll is the right fit.
  async function events(target, { since = 0, channels } = {}) {
    const q = new URLSearchParams()
    q.set('since', String(Number(since) || 0))
    if (channels) q.set('channels', Array.isArray(channels) ? channels.join(',') : String(channels))
    return request(target, `/events?${q.toString()}`)
  }

  // DevTools Protocol passthrough. attach a CDP session to a context (a
  // webContents via its debugger, or main via node inspector), send raw CDP
  // commands, poll buffered CDP events by cursor, and detach. This is the
  // master key: Runtime, Network, Fetch, Debugger, HeapProfiler, Target, etc.
  const cdp = {
    async attach(target, context) {
      return request(target, '/cdp/attach', { method: 'POST', body: { context } })
    },
    async send(target, session, method, params, cdpSession) {
      return request(target, '/cdp/send', {
        method: 'POST',
        body: { session, method, params, cdpSession }
      })
    },
    async events(target, session, since = 0) {
      const q = `session=${encodeURIComponent(session)}&since=${Number(since) || 0}`
      return request(target, `/cdp/events?${q}`)
    },
    async detach(target, session) {
      return request(target, '/cdp/detach', { method: 'POST', body: { session } })
    },
    async sessions(target) {
      return request(target, '/cdp/sessions')
    }
  }

  return { info, manifest, contexts, children, exec, result, run, events, cdp }
}
