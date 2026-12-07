// Remote CDP transport: a harness-side DevTools Protocol client that connects
// directly to an app's browser-level endpoint (exposed by launching with
// --remote-debugging-port --remote-allow-origins=*). Unlike webContents.debugger,
// the browser endpoint supports flattened multi-session CDP, so this is how we
// reach and DRIVE sub-targets the in-process hook cannot: renderer workers,
// service workers, and out-of-process iframes.
//
// The client auto-attaches: on connect it turns on Target.setAutoAttach at the
// browser session and cascades it to every session it attaches, so pages AND
// their nested workers/iframes attach and their sessions are tracked. attach()
// is then just a lookup of the already-pumping session for a targetId (a direct
// Target.attachToTarget on the browser session does NOT yield a working session
// for a worker; it must be auto-attached through its parent page).
//
// Uses the Node global WebSocket and fetch (Node >= 22), so no dependency.

export function createCdpClient() {
  let ws = null
  let connected = false
  let nextId = 0
  const pending = new Map()
  const events = []
  let seq = 0
  const MAX_EVENTS = 5000
  let browser = null
  const sessionByTarget = new Map() // targetId -> sessionId
  const targetBySession = new Map() // sessionId -> targetInfo

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  function pushEvent(method, params, sessionId) {
    seq += 1
    events.push({ seq, method, params, sessionId: sessionId || null, ts: Date.now() })
    if (events.length > MAX_EVENTS) events.shift()
  }

  function rawSend(method, params, sessionId, timeout = 15000) {
    if (!connected) return Promise.reject(new Error('not connected; call connect first'))
    if (!method) return Promise.reject(new Error('method is required'))
    const mid = ++nextId
    const msg = { id: mid, method, params: params || {} }
    if (sessionId) msg.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(mid)
        reject(new Error(`rdp command timed out: ${method}`))
      }, timeout)
      pending.set(mid, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify(msg))
      } catch (e) {
        pending.delete(mid)
        clearTimeout(timer)
        reject(e)
      }
    })
  }

  // Turn on auto-attach for a session (browser session when sessionId is
  // undefined), so its child targets attach and keep pumping.
  function cascadeAutoAttach(sessionId) {
    return rawSend(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      sessionId
    ).catch(() => {})
  }

  function onMessage(data) {
    let msg
    try {
      msg = JSON.parse(data)
    } catch {
      return
    }
    if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else p.resolve(msg.result)
      return
    }
    if (!msg.method) return
    if (msg.method === 'Target.attachedToTarget' && msg.params) {
      const { sessionId, targetInfo } = msg.params
      if (sessionId && targetInfo) {
        sessionByTarget.set(targetInfo.targetId, sessionId)
        targetBySession.set(sessionId, targetInfo)
        cascadeAutoAttach(sessionId) // reach workers/iframes nested under this target
      }
    } else if (msg.method === 'Target.detachedFromTarget' && msg.params) {
      const sid = msg.params.sessionId
      const ti = targetBySession.get(sid)
      if (ti) sessionByTarget.delete(ti.targetId)
      targetBySession.delete(sid)
    }
    pushEvent(msg.method, msg.params, msg.sessionId)
  }

  async function connect({ host = '127.0.0.1', port, timeout = 10000 } = {}) {
    if (!port) throw new Error('port is required (launch the app with --remote-debugging-port)')
    let info
    try {
      const res = await fetch(`http://${host}:${port}/json/version`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      info = await res.json()
    } catch (e) {
      throw new Error(
        `cannot reach the DevTools endpoint at ${host}:${port} (${e.message}). Launch with --remote-debugging-port=${port} --remote-allow-origins=*`
      )
    }
    // A browser endpoint advertises its websocket in /json/version. A node
    // inspector endpoint does not; its target websocket is in /json/list.
    let wsUrl = info.webSocketDebuggerUrl
    let kind = 'browser'
    if (!wsUrl) {
      try {
        const listRes = await fetch(`http://${host}:${port}/json/list`)
        const list = listRes.ok ? await listRes.json() : []
        const t = (Array.isArray(list) ? list : []).find((x) => x.webSocketDebuggerUrl)
        if (t) {
          wsUrl = t.webSocketDebuggerUrl
          kind = 'node'
        }
      } catch {
        // fall through
      }
    }
    if (!wsUrl)
      throw new Error('no webSocketDebuggerUrl at the endpoint (/json/version or /json/list)')
    browser = { product: info.Browser, protocol: info['Protocol-Version'], wsUrl, kind }

    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out opening the DevTools websocket')),
        timeout
      )
      ws = new WebSocket(wsUrl)
      ws.onopen = () => {
        clearTimeout(timer)
        connected = true
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error('DevTools websocket error (try --remote-allow-origins=*)'))
      }
      ws.onclose = () => {
        connected = false
        for (const p of pending.values()) {
          clearTimeout(p.timer)
          p.reject(new Error('DevTools websocket closed'))
        }
        pending.clear()
      }
      ws.onmessage = (ev) => onMessage(ev.data)
    })
    // Only a browser endpoint has child targets to auto-attach; a node
    // inspector is a single target driven directly (no sessionId).
    if (kind === 'browser') await cascadeAutoAttach(undefined)
    return browser
  }

  const send = (method, params, sessionId, timeout) => rawSend(method, params, sessionId, timeout)

  async function getTargets() {
    const r = await send('Target.getTargets')
    return (r && r.targetInfos) || []
  }

  // Return a pumping session for a target. Prefers the auto-attached session
  // (required for workers); falls back to an explicit attach for top-level
  // targets that were not auto-attached.
  async function attach(targetId) {
    if (!targetId) throw new Error('targetId is required')
    for (let i = 0; i < 20; i++) {
      if (sessionByTarget.has(targetId)) return sessionByTarget.get(targetId)
      await sleep(150)
    }
    const r = await send('Target.attachToTarget', { targetId, flatten: true })
    const sid = r && r.sessionId
    if (sid) sessionByTarget.set(targetId, sid)
    return sid
  }

  function getEvents(since) {
    const from = Number(since) || 0
    return { cursor: seq, events: events.filter((e) => e.seq > from) }
  }

  function close() {
    try {
      if (ws) ws.close()
    } catch {
      // ignore
    }
    connected = false
    return { closed: true }
  }

  return {
    connect,
    send,
    getTargets,
    attach,
    events: getEvents,
    close,
    isConnected: () => connected,
    browser: () => browser,
    sessions: () =>
      [...sessionByTarget.entries()].map(([targetId, sessionId]) => ({
        targetId,
        sessionId,
        type: (targetBySession.get(sessionId) || {}).type
      }))
  }
}
