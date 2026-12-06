// In-memory registry of injected apps the MCP server knows about. Populated
// from call-home beacons (the source of truth for a reachable control target:
// ip, port and token) and seeded by inject_hook before the first beacon lands.

const ONLINE_WINDOW_MS = 90000

export function createSessionStore() {
  const sessions = new Map()

  // Merge a call-home beacon into the registry. The call-home server derives
  // ip from the TCP source, so it is already reachable for localhost targets.
  function upsertBeacon(appInfo) {
    if (!appInfo || !appInfo.uuid) return
    const prev = sessions.get(appInfo.uuid) || {}
    sessions.set(appInfo.uuid, {
      ...prev,
      uuid: appInfo.uuid,
      name: appInfo.name ?? prev.name ?? null,
      token: appInfo.token ?? prev.token ?? null,
      ip: appInfo.ip ?? prev.ip ?? null,
      port: appInfo.port ?? prev.port ?? null,
      ipcMonitorPort: appInfo.ipc_monitor_port ?? prev.ipcMonitorPort ?? null,
      activeJobs: appInfo.active_jobs ?? null,
      firstSeen: prev.firstSeen ?? Date.now(),
      lastSeen: appInfo.lastSeen ?? Date.now()
    })
  }

  // Seed a freshly injected hook so the agent can see the uuid/token before the
  // app has been launched and beaconed in.
  function recordInjection(uuid, token) {
    const prev = sessions.get(uuid) || {}
    sessions.set(uuid, {
      ...prev,
      uuid,
      token: token ?? prev.token ?? null,
      injectedAt: Date.now(),
      firstSeen: prev.firstSeen ?? null,
      lastSeen: prev.lastSeen ?? null
    })
  }

  function decorate(s) {
    return { ...s, online: !!s.lastSeen && Date.now() - s.lastSeen < ONLINE_WINDOW_MS }
  }

  function get(uuid) {
    const s = sessions.get(uuid)
    return s ? decorate(s) : null
  }

  function list() {
    return Array.from(sessions.values())
      .map(decorate)
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
  }

  return { upsertBeacon, recordInjection, get, list }
}
