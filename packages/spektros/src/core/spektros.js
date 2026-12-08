// High level convenience entry for scripted use. Wires the headless pieces
// (config, call-home, injector, launcher, control, harness, probes, scanner)
// into one ready object, the same assembly the CLI and MCP server do by hand,
// and adds a one-call scan(). This is the public library surface:
//
//   import { createSpektros } from 'spektros'
//   const s = createSpektros()
//   const { online, report } = await s.scan({ asarPath, command, args })
//   await s.dispose()
//
// The lower level factories stay exported from the package for power users who
// want to assemble their own runtime.
import { randomUUID } from 'crypto'
import { createConfig } from './config'
import { createSessionStore } from './session'
import { createInjector } from './inject'
import { createLauncher } from './launcher'
import { createControlClient } from './control'
import { CallHomeServer } from './callhome'
import { createHarness } from './harness'
import { createProbeRegistry, runSuite } from './probes'
import { createScanner } from './scan'
import { createCdpClient } from './cdpclient'

export function createSpektros(options = {}) {
  const env = typeof process !== 'undefined' ? process.env : {}
  const config = createConfig({
    userDataPath: options.userDataPath || env.SPEKTROS_USER_DATA || undefined,
    callHomeHost: options.callHomeHost || env.SPEKTROS_CALLHOME_HOST || undefined,
    callHomePort:
      options.callHomePort ||
      (env.SPEKTROS_CALLHOME_PORT ? Number(env.SPEKTROS_CALLHOME_PORT) : undefined),
    payloadsPath: options.payloadsPath,
    backupsPath: options.backupsPath,
    tmpPath: options.tmpPath,
    debugHost: options.debugHost,
    debugPort: options.debugPort,
    callHomeInterval: options.callHomeInterval,
    jobTimeout: options.jobTimeout
  })

  const store = createSessionStore()
  const injector = createInjector({
    payloadsPath: config.payloadsPath,
    backupsPath: config.backupsPath
  })
  const launcher = createLauncher()
  const control = createControlClient()
  const callHome = new CallHomeServer({ host: config.callHomeHost, port: config.callHomePort })
  callHome.on('beacon', (info) => store.upsertBeacon(info))
  const harness = createHarness({ config, injector, launcher, control, callHome, store })
  const probes = createProbeRegistry()
  const scanner = createScanner({ control, createCdpClient })

  let callHomeStarted = false

  // Start the call-home server (idempotent). Needed before provisioning so an
  // injected hook can beacon in.
  async function start() {
    if (!callHomeStarted) {
      await callHome.start()
      callHomeStarted = true
    }
    return { host: config.callHomeHost, port: config.callHomePort }
  }

  // Stop every launched process and the call-home server. Call this when done.
  async function dispose() {
    await launcher.stopAll().catch(() => {})
    if (callHomeStarted) {
      await callHome.stop().catch(() => {})
      callHomeStarted = false
    }
  }

  // Provision a target, run the main/renderer probe suite, and (unless keep)
  // tear it down. Returns { online, uuid, processId, report } or, when the hook
  // never beaconed, { online: false, uuid, note, logTail }.
  async function scan({
    asarPath,
    command,
    args = [],
    env: appEnv = null,
    uuid = null,
    isolate = false,
    probeIds = null,
    timeout = 30000,
    keep = false
  }) {
    if (!asarPath) throw new Error('scan requires asarPath')
    if (!command) throw new Error('scan requires command')
    await start()

    const sessionUuid = uuid || `scan-${randomUUID().slice(0, 8)}`
    const provisioned = await harness.provision({
      asarPath,
      command,
      args,
      env: appEnv,
      uuid: sessionUuid,
      isolate,
      timeout
    })

    try {
      if (!provisioned.online) {
        return {
          online: false,
          uuid: sessionUuid,
          note: provisioned.note || 'target did not beacon',
          logTail: provisioned.logTail || []
        }
      }
      const ids = probeIds && probeIds.length ? probeIds : probes.ids()
      const selected = ids.map((id) => {
        const p = probes.get(id)
        if (!p) throw new Error(`Unknown probe: ${id}`)
        return p
      })
      const report = await runSuite(control, provisioned.session, selected, {
        timeout: config.jobTimeout
      })
      return {
        online: true,
        uuid: sessionUuid,
        processId: provisioned.processId,
        report
      }
    } finally {
      if (!keep) {
        await harness.deprovision({ uuid: sessionUuid }).catch(() => {})
      }
    }
  }

  return {
    config,
    store,
    injector,
    launcher,
    control,
    callHome,
    harness,
    probes,
    scanner,
    createCdpClient,
    start,
    dispose,
    scan
  }
}
