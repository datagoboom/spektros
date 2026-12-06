import express from 'express'
import { EventEmitter } from 'events'

// Receives beacons from injected apps and emits them. Adapters (GUI, MCP)
// subscribe to the 'beacon' event instead of the server reaching into a UI.
export class CallHomeServer extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 5666 } = {}) {
    super()
    this.host = host
    this.port = port
    this.app = express()
    this.server = null
    this.setupMiddleware()
    this.setupRoutes()
  }

  setupMiddleware() {
    this.app.use(express.json({ limit: '2mb' }))
    this.app.use(express.urlencoded({ extended: true, limit: '2mb' }))

    this.app.use((req, res, next) => {
      res.header('Access-Control-Allow-Origin', '*')
      res.header('Access-Control-Allow-Headers', 'Content-Type')
      res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
      next()
    })
  }

  setupRoutes() {
    this.app.post('/call-home', (req, res) => {
      const data = req.body || {}

      const clientIp =
        req.ip ||
        req.connection?.remoteAddress ||
        req.socket?.remoteAddress ||
        req.connection?.socket?.remoteAddress

      const ipv4Address = !clientIp
        ? 'unknown'
        : clientIp === '::1'
          ? '127.0.0.1'
          : clientIp === '::ffff:127.0.0.1'
            ? '127.0.0.1'
            : clientIp.replace(/^::ffff:/, '')

      const appInfo = {
        uuid: data.uuid,
        name: data.app_name,
        token: data.token || null,
        lastSeen: Date.now(),
        timestamp: data.timestamp,
        active_jobs: data.active_jobs,
        ip: ipv4Address,
        port: data.port,
        ipc_monitor_port: data.ipc_monitor_port || null,
        console_port: data.console_port || null
      }

      console.log(`📞 Call-home received from ${appInfo.name} (${appInfo.uuid}) at ${ipv4Address}`)

      this.emit('beacon', appInfo)

      return res.status(200).json({ success: true, received: Date.now() })
    })

    this.app.get('/health', (req, res) => {
      res.json({ status: 'healthy', timestamp: Date.now() })
    })
  }

  start() {
    return new Promise((resolve, reject) => {
      if (this.server && this.server.listening) {
        console.log(`Call Home Server already running on port ${this.port}`)
        resolve(this.port)
        return
      }

      this.server = this.app.listen(this.port, this.host, () => {
        console.log(`✅ Call Home Server running on ${this.host}:${this.port}`)
        resolve(this.port)
      })

      this.server.once('error', (err) => {
        console.error(`❌ Failed to start Call Home Server:`, err)
        reject(err)
      })
    })
  }

  stop() {
    return new Promise((resolve) => {
      if (this.server && this.server.listening) {
        this.server.close(() => {
          console.log('🛑 Call Home Server stopped')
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

  getPort() {
    return this.port
  }

  setPort(newPort) {
    this.port = newPort
  }
}
