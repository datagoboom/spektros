import { mkdirSync, rmSync } from 'fs'
import { join } from 'path'

// Orchestrates the core pieces (injector, launcher, control client, call-home
// session store) into provisioning primitives. Framework-agnostic: the MCP
// server and the future CLI both drive targets through one harness instead of
// reimplementing inject -> launch -> wait -> teardown.
export function createHarness({ config, injector, launcher, control, callHome, store }) {
  // Resolve once a target with this uuid beacons in (confirming its hook
  // control server is live), or reject on timeout.
  function waitForSession(uuid, timeout = 30000) {
    const existing = store.get(uuid)
    if (existing && existing.online) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        callHome.off('beacon', onBeacon)
        reject(new Error(`Timed out waiting ${timeout}ms for a beacon from ${uuid}`))
      }, timeout)
      function onBeacon(info) {
        if (info.uuid !== uuid) return
        clearTimeout(timer)
        callHome.off('beacon', onBeacon)
        resolve(store.get(uuid))
      }
      callHome.on('beacon', onBeacon)
    })
  }

  function resolveProcessId({ processId, uuid }) {
    if (processId) return processId
    if (uuid) {
      const rec = launcher.list().find((r) => r.uuid === uuid)
      if (rec) return rec.processId
    }
    return null
  }

  // Spawn a managed process, optionally with a throwaway profile, and
  // optionally wait for its hook to beacon in.
  async function launch({
    command,
    args = [],
    cwd = null,
    env = null,
    uuid = null,
    isolate = false,
    userDataDir = null,
    waitForBeacon,
    timeout = 30000,
    meta = {}
  }) {
    let profileDir = userDataDir || null
    if (!profileDir && isolate) {
      profileDir = join(config.tmpPath, 'profiles', `${uuid || 'app'}-${Date.now()}`)
    }
    const launchArgs = [...args]
    if (profileDir) {
      mkdirSync(profileDir, { recursive: true })
      launchArgs.push(`--user-data-dir=${profileDir}`)
    }

    const rec = launcher.launch({
      command,
      args: launchArgs,
      cwd: cwd || null,
      env: env || null,
      uuid: uuid || null,
      meta: { ...meta, profileDir }
    })

    const shouldWait = uuid && (waitForBeacon ?? true)
    if (!shouldWait) return { ...rec, waited: false }

    try {
      const session = await waitForSession(uuid, timeout)
      return { ...rec, waited: true, online: true, session }
    } catch (error) {
      return {
        ...rec,
        waited: true,
        online: false,
        beaconTimedOut: true,
        note: error.message,
        logTail: launcher.logs(rec.processId, 20)
      }
    }
  }

  async function stop({ processId, uuid, cleanupProfile = true }) {
    const id = resolveProcessId({ processId, uuid })
    if (!id) throw new Error('No process found for the given processId/uuid')

    const stopped = await launcher.stop(id)

    let profileRemoved = false
    const profileDir = stopped.meta && stopped.meta.profileDir
    if (profileDir && cleanupProfile) {
      try {
        rmSync(profileDir, { recursive: true, force: true })
        profileRemoved = true
      } catch {
        profileRemoved = false
      }
    }
    return { ...stopped, profileRemoved }
  }

  // Inject the hook, launch the app, and wait for it to beacon, in one step.
  // The asar path and its backup are stashed on the process so deprovision can
  // restore the archive on teardown.
  async function provision({
    asarPath,
    command,
    args = [],
    cwd = null,
    env = null,
    uuid = null,
    customTarget = null,
    isolate = false,
    userDataDir = null,
    timeout = 30000,
    enableCallHome = true,
    enableFleet = false,
    fleetHost,
    fleetPort,
    inspectChildren = false,
    inspectBase,
    debugHost,
    debugPort
  }) {
    if (!asarPath) throw new Error('asarPath is required')
    if (!command) throw new Error('command is required')

    const injected = await injector.injectHook({
      asarPath,
      uuid: uuid || undefined,
      customTarget: customTarget || null,
      debugHost: debugHost || config.debugHost,
      debugPort: debugPort || config.debugPort,
      callHomeHost: config.callHomeHost,
      callHomePort: config.callHomePort,
      callHomeInterval: config.callHomeInterval,
      jobTimeout: config.jobTimeout,
      enableCallHome,
      enableFleet,
      fleetHost: fleetHost || config.callHomeHost,
      fleetPort: fleetPort || config.callHomePort,
      inspectChildren,
      inspectBase: inspectBase || 9500
    })

    const launched = await launch({
      command,
      args,
      cwd,
      env,
      uuid: injected.uuid,
      isolate,
      userDataDir,
      waitForBeacon: true,
      timeout,
      meta: {
        asarPath,
        backupPath: injected.backupPath,
        restorePath: injected.injectedPath || asarPath,
        mode: injected.mode
      }
    })

    return {
      uuid: injected.uuid,
      token: injected.token,
      injectedFile: injected.injectedFile,
      mode: injected.mode,
      backupPath: injected.backupPath,
      ...launched
    }
  }

  // Tear a provisioned target down: stop the process group, clean its profile,
  // and restore the asar from the backup provision made.
  async function deprovision({ processId, uuid, restoreAsar = true, cleanupProfile = true }) {
    const stopped = await stop({ processId, uuid, cleanupProfile })

    let asarRestored = false
    const meta = stopped.meta || {}
    const restoreTarget = meta.restorePath || meta.asarPath
    if (restoreAsar && restoreTarget && meta.backupPath) {
      try {
        await injector.restoreBackup(meta.backupPath, restoreTarget)
        asarRestored = true
      } catch {
        asarRestored = false
      }
    }
    return { ...stopped, asarRestored }
  }

  return { waitForSession, launch, stop, provision, deprovision, control }
}
