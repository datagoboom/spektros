import express from 'express'
import { EventEmitter } from 'events'
import { randomBytes } from 'crypto'

// Fleet command relay for dial-out hooks.
//
// A hook behind NAT or a firewall cannot accept inbound control connections, so
// instead it dials out to this server, registers, and long-polls for commands.
// This server queues commands per uuid, hands them to the polling hook, and
// matches the results the hook posts back. The hook relays each command to its
// own loopback control server, so the full control contract (/contexts,
// /console, /cdp/*, /events, ...) works unchanged over the dial-out channel.
//
// send(uuid, {method, path, body}) returns a promise that resolves with the
// hook's { status, body }, so a fleet target plugs straight into the control
// client via its transport swap.
export class FleetServer extends EventEmitter {
  constructor({
    host = '127.0.0.1',
    port = 5676,
    pollHoldMs = 25000,
    commandTimeoutMs = 20000
  } = {}) {
    super()
    this.host = host
    this.port = port
    this.pollHoldMs = pollHoldMs
    this.commandTimeoutMs = commandTimeoutMs
    this.hooks = new Map() // uuid -> { token, info, lastSeen, queue, waiters:Set<res>, pending:Map }
    this.app = express()
    this.server = null
    this._setup()
  }

  _ensure(uuid) {
    let h = this.hooks.get(uuid)
    if (!h) {
      h = { token: null, info: {}, lastSeen: 0, queue: [], waiters: new Set(), pending: new Map() }
      this.hooks.set(uuid, h)
    }
    return h
  }

  _authed(h, token) {
    // Once a token is registered for a uuid, later calls must match it.
    return !h.token || h.token === token
  }

  _flush(h) {
    if (h.queue.length && h.waiters.size) {
      const res = h.waiters.values().next().value
      h.waiters.delete(res)
      if (res._holdTimer) clearTimeout(res._holdTimer)
      const commands = h.queue.splice(0)
      try {
        res.json({ commands })
      } catch {
        // poller gone; requeue so the next poll gets them
        h.queue.unshift(...commands)
      }
    }
  }

  _setup() {
    this.app.use(express.json({ limit: '16mb' }))
    this.app.use((req, res, next) => {
      res.header('Access-Control-Allow-Origin', '*')
      res.header('Access-Control-Allow-Headers', 'Content-Type')
      res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
      next()
    })

    this.app.post('/fleet/register', (req, res) => {
      const { uuid, token, port, app_name: appName } = req.body || {}
      if (!uuid) return res.status(400).json({ error: 'uuid required' })
      const h = this._ensure(uuid)
      if (!this._authed(h, token)) return res.status(401).json({ error: 'token mismatch' })
      h.token = token || h.token
      h.lastSeen = Date.now()
      h.info = { app_name: appName || null, port: port || null }
      this.emit('register', { uuid, token: h.token, port: port || null, app_name: appName || null })
      return res.json({ ok: true })
    })

    this.app.post('/fleet/poll', (req, res) => {
      const { uuid, token } = req.body || {}
      const h = this._ensure(uuid)
      if (!this._authed(h, token)) return res.status(401).json({ error: 'token mismatch' })
      h.lastSeen = Date.now()
      if (h.queue.length) {
        return res.json({ commands: h.queue.splice(0) })
      }
      // hold the poll open until a command arrives or the hold elapses
      h.waiters.add(res)
      res._holdTimer = setTimeout(() => {
        h.waiters.delete(res)
        try {
          res.json({ commands: [] })
        } catch {
          // ignore
        }
      }, this.pollHoldMs)
      res.on('close', () => {
        if (res._holdTimer) clearTimeout(res._holdTimer)
        h.waiters.delete(res)
      })
    })

    this.app.post('/fleet/result', (req, res) => {
      const { uuid, token, results } = req.body || {}
      const h = this._ensure(uuid)
      if (!this._authed(h, token)) return res.status(401).json({ error: 'token mismatch' })
      h.lastSeen = Date.now()
      for (const r of results || []) {
        const p = h.pending.get(r.id)
        if (p) {
          clearTimeout(p.timer)
          h.pending.delete(r.id)
          p.resolve({ status: r.status, body: r.body })
        }
      }
      return res.json({ ok: true })
    })

    this.app.get('/health', (req, res) => res.json({ status: 'healthy', hooks: this.hooks.size }))
  }

  // Queue a command for a connected hook and resolve when its result arrives.
  send(uuid, command, { timeout } = {}) {
    const h = this.hooks.get(uuid)
    if (!h) return Promise.reject(new Error(`no fleet hook registered for ${uuid}`))
    const id = randomBytes(8).toString('hex')
    const full = {
      id,
      method: command.method || 'GET',
      path: command.path,
      body: command.body !== undefined ? command.body : null
    }
    const ms = timeout || this.commandTimeoutMs
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        h.pending.delete(id)
        reject(new Error(`fleet command timed out: ${full.method} ${full.path}`))
      }, ms)
      h.pending.set(id, { resolve, reject, timer })
    })
    h.queue.push(full)
    this._flush(h)
    return p
  }

  isConnected(uuid) {
    const h = this.hooks.get(uuid)
    return !!(h && h.token)
  }

  list() {
    return [...this.hooks.entries()].map(([uuid, h]) => ({
      uuid,
      app_name: h.info.app_name || null,
      port: h.info.port || null,
      lastSeen: h.lastSeen,
      waiting: h.waiters.size,
      queued: h.queue.length,
      pending: h.pending.size
    }))
  }

  // A control-client target that routes through this server by uuid.
  target(uuid) {
    return { fleet: this, uuid }
  }

  start() {
    return new Promise((resolve, reject) => {
      if (this.server && this.server.listening) return resolve(this.port)
      this.server = this.app.listen(this.port, this.host, () => {
        console.log(`✅ Fleet Server running on ${this.host}:${this.port}`)
        resolve(this.port)
      })
      this.server.once('error', (err) => reject(err))
    })
  }

  stop() {
    return new Promise((resolve) => {
      if (this.server && this.server.listening) {
        for (const h of this.hooks.values()) {
          for (const res of h.waiters) {
            try {
              res.json({ commands: [] })
            } catch {
              // ignore
            }
          }
          h.waiters.clear()
        }
        this.server.close(() => {
          this.server = null
          resolve()
        })
      } else {
        resolve()
      }
    })
  }

  isRunning() {
    return !!(this.server && this.server.listening)
  }
}
