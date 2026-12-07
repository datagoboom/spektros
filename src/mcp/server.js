// Spektros MCP server: exposes the headless core as agent tools over stdio.
//
// The stdio transport owns stdout for JSON-RPC, so the core's chatty logging is
// rerouted to stderr before anything else runs.
console.log = (...args) => console.error(...args)
console.warn = (...args) => console.error(...args)

import { existsSync, writeFileSync } from 'fs'
import { resolve, sep } from 'path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { v4 as uuidv4 } from 'uuid'

import {
  createConfig,
  asar,
  CallHomeServer,
  FleetServer,
  createControlClient,
  createInjector,
  createLauncher,
  createHarness,
  createSessionStore,
  createProbeRegistry,
  createCdpTools,
  createCdpClient,
  createScanner,
  runProbe,
  runSuite
} from '../core/index.js'

const config = createConfig({
  userDataPath: process.env.SPEKTROS_USER_DATA || undefined,
  callHomeHost: process.env.SPEKTROS_CALLHOME_HOST || undefined,
  callHomePort: process.env.SPEKTROS_CALLHOME_PORT
    ? Number(process.env.SPEKTROS_CALLHOME_PORT)
    : undefined
})

const store = createSessionStore()
const injector = createInjector({
  payloadsPath: config.payloadsPath,
  backupsPath: config.backupsPath
})
const control = createControlClient()
const launcher = createLauncher()

const callHome = new CallHomeServer({ host: config.callHomeHost, port: config.callHomePort })
callHome.on('beacon', (appInfo) => store.upsertBeacon(appInfo))

const harness = createHarness({ config, injector, launcher, control, callHome, store })
const probes = createProbeRegistry()
const cdptools = createCdpTools(control)

// Remote CDP clients (browser DevTools endpoint), keyed by host:port.
const rdpClients = new Map()
function rdpKey(host, port) {
  return `${host || '127.0.0.1'}:${port}`
}
function getRdp({ host, port }) {
  if (!port) throw new Error('port is required')
  const c = rdpClients.get(rdpKey(host, port))
  if (!c) throw new Error(`no rdp connection for ${rdpKey(host, port)}; call rdp_connect first`)
  return c
}

// Optional fleet dial-out relay: when SPEKTROS_FLEET_PORT is set, dial-out
// hooks register here and are driven over the outbound channel.
let fleet = null
if (process.env.SPEKTROS_FLEET_PORT) {
  fleet = new FleetServer({
    host: config.callHomeHost,
    port: Number(process.env.SPEKTROS_FLEET_PORT)
  })
  fleet.on('register', ({ uuid, token }) => {
    if (token) store.recordInjection(uuid, token)
  })
}
const fleetHost = config.callHomeHost
const fleetPort = fleet ? fleet.port : null

// Result helpers. Everything is returned as pretty JSON text, which is the
// most legible form for an agent reading tool output.
function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}
function fail(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}
function tool(fn) {
  return async (args) => {
    try {
      return ok(await fn(args))
    } catch (error) {
      return fail(error && error.message ? error.message : String(error))
    }
  }
}

function requireAsar(asarPath) {
  if (!asarPath) throw new Error('asarPath is required')
  if (!existsSync(asarPath)) throw new Error(`ASAR not found: ${asarPath}`)
}

// Extract an archive to a temp dir, run fn, always clean up.
async function withExtract(asarPath, fn) {
  requireAsar(asarPath)
  const { tmpDir } = await asar.extractAsarToTmp(asarPath)
  try {
    return await fn(tmpDir)
  } finally {
    await asar.cleanupTmpDir(tmpDir)
  }
}

// Resolve a control target from either a known session uuid or explicit
// coordinates. Explicit fields override the session's when both are present.
function resolveTarget({ uuid, ip, port, token }) {
  // Prefer the fleet dial-out transport when the uuid is registered there and
  // no explicit direct coordinates were given.
  if (uuid && !ip && !port && !token && fleet && fleet.isConnected(uuid)) {
    return fleet.target(uuid)
  }
  if (uuid) {
    const s = store.get(uuid)
    if (!s) {
      throw new Error(
        `No session for uuid ${uuid}. Launch the injected app and wait for its first beacon, or pass ip/port/token.`
      )
    }
    const t = { ip: ip || s.ip, port: port || s.port, token: token || s.token }
    if (!t.ip || !t.port || !t.token) {
      throw new Error(`Session ${uuid} has no ip/port/token yet (not beaconed in).`)
    }
    return t
  }
  if (ip && port && token) return { ip, port, token }
  throw new Error('Provide uuid of a known session, or ip + port + token.')
}

const server = new McpServer({ name: 'spektros', version: '1.0.0' })

const targetShape = {
  uuid: z.string().optional().describe('uuid of a known session (see list_sessions)'),
  ip: z.string().optional().describe('control-server host, overrides the session value'),
  port: z.number().optional().describe('control-server port, overrides the session value'),
  token: z.string().optional().describe('control token, overrides the session value')
}

server.registerTool(
  'server_status',
  {
    title: 'Server status',
    description:
      'Report the MCP server state: call-home listener, data paths and how many sessions are known.',
    inputSchema: {}
  },
  tool(async () => ({
    callHome: {
      host: config.callHomeHost,
      port: config.callHomePort,
      listening: callHome.isRunning()
    },
    userDataPath: config.userDataPath,
    payloadsPath: config.payloadsPath,
    backupsPath: config.backupsPath,
    sessionCount: store.list().length
  }))
)

server.registerTool(
  'list_sessions',
  {
    title: 'List sessions',
    description:
      'List injected apps the server knows about, from call-home beacons. online means a beacon arrived within the last 90s.',
    inputSchema: {}
  },
  tool(async () => ({ sessions: store.list() }))
)

server.registerTool(
  'get_session',
  {
    title: 'Get session',
    description: 'Return the registry entry for one session uuid.',
    inputSchema: { uuid: z.string().describe('session uuid') }
  },
  tool(async ({ uuid }) => {
    const s = store.get(uuid)
    if (!s) throw new Error(`No session for uuid ${uuid}`)
    return s
  })
)

server.registerTool(
  'analyze_asar',
  {
    title: 'Analyze ASAR',
    description:
      'Extract an ASAR and list its files. Optional glob filters the paths. Files are returned relative to the archive root.',
    inputSchema: {
      asarPath: z.string().describe('absolute path to the .asar file'),
      glob: z.string().optional().describe('micromatch glob to filter paths, e.g. **/*.js'),
      limit: z.number().optional().describe('max files to return (default 200)')
    }
  },
  tool(async ({ asarPath, glob, limit = 200 }) =>
    withExtract(asarPath, async (tmpDir) => {
      let files = await asar.getFileTree(tmpDir)
      if (glob) {
        const micromatch = (await import('micromatch')).default
        files = files.filter((f) => micromatch.isMatch(f.relativePath, glob))
      }
      const total = files.length
      const slice = files
        .slice(0, limit)
        .map((f) => ({ path: f.relativePath, size: f.size, type: f.type }))
      return {
        asarPath,
        totalFiles: total,
        returned: slice.length,
        truncated: total > slice.length,
        files: slice
      }
    })
  )
)

server.registerTool(
  'search_asar',
  {
    title: 'Search ASAR',
    description:
      'Extract an ASAR and search its text files. Returns flattened matches (file, line, content).',
    inputSchema: {
      asarPath: z.string().describe('absolute path to the .asar file'),
      query: z.string().describe('search string, or a regex when useRegex is true'),
      useRegex: z.boolean().optional().describe('treat query as a regular expression'),
      matchCase: z.boolean().optional().describe('case-sensitive match'),
      includePatterns: z.array(z.string()).optional().describe('globs to restrict the search to'),
      excludePatterns: z.array(z.string()).optional().describe('globs to skip'),
      maxResults: z.number().optional().describe('max matches per file (default 100)'),
      contextLines: z.number().optional().describe('lines of context around each match')
    }
  },
  tool(async ({ asarPath, query, ...opts }) =>
    withExtract(asarPath, async (tmpDir) => {
      const res = await asar.searchFiles(tmpDir, query, opts)
      const matches = []
      for (const [file, info] of Object.entries(res.results)) {
        for (const m of info.matches) {
          matches.push({
            file,
            line: m.line,
            content: m.content.length > 300 ? m.content.slice(0, 300) + '…' : m.content,
            context: m.context
          })
        }
      }
      return {
        asarPath,
        query,
        totalMatches: res.totalMatches,
        fileCount: res.fileCount,
        matches
      }
    })
  )
)

server.registerTool(
  'read_asar_file',
  {
    title: 'Read ASAR file',
    description: 'Extract an ASAR and return the contents of one file within it.',
    inputSchema: {
      asarPath: z.string().describe('absolute path to the .asar file'),
      relativePath: z.string().describe('path of the file within the archive'),
      maxBytes: z
        .number()
        .optional()
        .describe('truncate content past this many bytes (default 100000)')
    }
  },
  tool(async ({ asarPath, relativePath, maxBytes = 100000 }) =>
    withExtract(asarPath, async (tmpDir) => {
      const resolved = resolve(tmpDir, relativePath)
      if (resolved !== tmpDir && !resolved.startsWith(tmpDir + sep)) {
        throw new Error('relativePath escapes the archive root')
      }
      if (!existsSync(resolved)) throw new Error(`File not found in archive: ${relativePath}`)
      const content = asar.getFileContent(resolved)
      const truncated = content.length > maxBytes
      return {
        relativePath,
        bytes: content.length,
        truncated,
        content: truncated ? content.slice(0, maxBytes) : content
      }
    })
  )
)

server.registerTool(
  'inject_hook',
  {
    title: 'Inject hook',
    description:
      'Inject the Spektros control hook into an ASAR. Returns the session uuid and control token. A backup of the original ASAR is made automatically. The app must be launched manually; it will call home to this server.',
    inputSchema: {
      asarPath: z
        .string()
        .describe(
          'absolute path to the target: an .asar file, or an unpacked app directory / main script (ESM targets are supported via a require shim)'
        ),
      uuid: z.string().optional().describe('session uuid to use (generated when omitted)'),
      customTarget: z
        .string()
        .optional()
        .describe(
          'archive-relative script to inject into, instead of auto-detecting the main script'
        ),
      debugHost: z.string().optional().describe('control-server bind host (default 127.0.0.1)'),
      debugPort: z.number().optional().describe('control-server port (default 10100)'),
      callHomeHost: z.string().optional().describe('call-home host (defaults to this server)'),
      callHomePort: z.number().optional().describe('call-home port (defaults to this server)'),
      enableCallHome: z.boolean().optional().describe('emit call-home beacons (default true)'),
      enableFleet: z
        .boolean()
        .optional()
        .describe('dial out to the fleet relay for NAT-friendly control (default false)'),
      fleetHost: z.string().optional().describe('fleet relay host (defaults to this server)'),
      fleetPort: z.number().optional().describe('fleet relay port (defaults to this server)'),
      inspectChildren: z
        .boolean()
        .optional()
        .describe(
          'patch utilityProcess.fork so node children (e.g. an extension host) open inspectors (default false)'
        ),
      inspectBase: z
        .number()
        .optional()
        .describe('base inspector port for node children (default 9500)')
    }
  },
  tool(
    async ({
      asarPath,
      uuid,
      customTarget,
      debugHost,
      debugPort,
      callHomeHost,
      callHomePort,
      enableCallHome,
      enableFleet,
      fleetHost: fleetHostArg,
      fleetPort: fleetPortArg,
      inspectChildren,
      inspectBase
    }) => {
      requireAsar(asarPath)
      const id = uuid || uuidv4()
      const result = await injector.injectHook({
        asarPath,
        uuid: id,
        customTarget: customTarget || null,
        debugHost: debugHost || config.debugHost,
        debugPort: debugPort || config.debugPort,
        callHomeHost: callHomeHost || config.callHomeHost,
        callHomePort: callHomePort || config.callHomePort,
        callHomeInterval: config.callHomeInterval,
        jobTimeout: config.jobTimeout,
        enableCallHome: enableCallHome ?? true,
        enableFleet: enableFleet ?? false,
        fleetHost: fleetHostArg || fleetHost,
        fleetPort: fleetPortArg || fleetPort || config.callHomePort,
        inspectChildren: inspectChildren ?? false,
        inspectBase: inspectBase || 9500
      })
      store.recordInjection(result.uuid, result.token)
      return {
        uuid: result.uuid,
        token: result.token,
        injectedFile: result.injectedFile,
        backupPath: result.backupPath,
        note: 'Launch the app to activate the hook; it will appear in list_sessions once it beacons.'
      }
    }
  )
)

server.registerTool(
  'inject_payload',
  {
    title: 'Inject payload',
    description:
      'Inject arbitrary code into an ASAR, either inline content or a payload file on disk. Backs up the original.',
    inputSchema: {
      asarPath: z.string().describe('absolute path to the .asar file'),
      content: z.string().optional().describe('inline payload source to inject'),
      payloadPath: z.string().optional().describe('path to a payload file to inject'),
      customTarget: z.string().optional().describe('archive-relative script to inject into')
    }
  },
  tool(async ({ asarPath, content, payloadPath, customTarget }) => {
    requireAsar(asarPath)
    if (!content && !payloadPath) throw new Error('Provide content or payloadPath')
    if (content && payloadPath) throw new Error('Provide only one of content or payloadPath')
    const result = payloadPath
      ? await injector.injectPayload(payloadPath, asarPath, customTarget || null)
      : await injector.injectContent(content, asarPath, customTarget || null)
    return result
  })
)

server.registerTool(
  'list_backups',
  {
    title: 'List backups',
    description: 'List ASAR backups, optionally only those matching a given ASAR path.',
    inputSchema: { asarPath: z.string().optional().describe('filter to backups of this ASAR') }
  },
  tool(async ({ asarPath }) => injector.listBackups(asarPath || null))
)

server.registerTool(
  'restore_backup',
  {
    title: 'Restore backup',
    description: 'Restore an ASAR from a backup. The backup must match the target ASAR.',
    inputSchema: {
      backupPath: z.string().describe('path to the .backup file'),
      asarPath: z.string().describe('absolute path to the .asar file to overwrite')
    }
  },
  tool(async ({ backupPath, asarPath }) => injector.restoreBackup(backupPath, asarPath))
)

server.registerTool(
  'delete_backup',
  {
    title: 'Delete backup',
    description: 'Delete a backup file.',
    inputSchema: { backupPath: z.string().describe('path to the .backup file') }
  },
  tool(async ({ backupPath }) => injector.deleteBackup(backupPath))
)

server.registerTool(
  'app_info',
  {
    title: 'App info',
    description: 'Query the live /info endpoint of an injected, running app.',
    inputSchema: { ...targetShape }
  },
  tool(async (args) => control.info(resolveTarget(args)))
)

server.registerTool(
  'list_node_children',
  {
    title: 'List node children',
    description:
      "List the target's node utilityProcess children that were forked with an inspector port (requires injecting with inspectChildren). Each entry's port is a node inspector endpoint; connect with rdp_connect {port} and drive it with rdp_send Runtime.evaluate to reach that child's Node context (require, process, fs, child_process). This is how the extension host and similar utility children are reached.",
    inputSchema: { ...targetShape }
  },
  tool(async (args) => control.children(resolveTarget(args)))
)

server.registerTool(
  'manifest',
  {
    title: 'Capability manifest',
    description:
      "Fetch a running target's capability manifest: hook version, contract generation, feature flags (contextGraph, isolatedWorlds, cdp, nodeInspector, events), event channels and routes. Check this before driving a target, especially across a fleet of mixed hook versions.",
    inputSchema: { ...targetShape }
  },
  tool(async (args) => control.manifest(resolveTarget(args)))
)

server.registerTool(
  'list_contexts',
  {
    title: 'List contexts',
    description:
      "Enumerate a running target's execution contexts (the realm graph): the node main process, every webContents (windows, webviews, browserViews, devtools, background pages) and their subframes, plus utilityProcess/GPU children (enumerated but not debugger-reachable). Stable ids: main, wc:<id>, wc:<id>/frame:<fid>, proc:<pid>. Pass an id as run_code's context. Set includeTargets to also list CDP worker/service-worker/OOP-iframe targets (id wc:<id>#target:<targetId>) that the Electron enumeration cannot see.",
    inputSchema: {
      ...targetShape,
      includeTargets: z
        .boolean()
        .optional()
        .describe('also enumerate CDP worker / service-worker / OOP-iframe targets')
    }
  },
  tool(async ({ includeTargets, ...target }) => ({
    contexts: await control.contexts(resolveTarget(target), { targets: !!includeTargets })
  }))
)

server.registerTool(
  'run_code',
  {
    title: 'Run code',
    description:
      'Execute JavaScript inside a running injected app and return the result. By default runs in the renderer (focused window); use process=main for the node main process. To target any other realm, pass context (an id from list_contexts, e.g. a webview or iframe) and optionally world (main|isolated|<number>) to run in a renderer isolated world such as the preload/bridge world.',
    inputSchema: {
      ...targetShape,
      code: z.string().describe('JavaScript to execute; its return value is captured'),
      process: z
        .enum(['main', 'renderer'])
        .optional()
        .describe('legacy process selector (default renderer); ignored when context is given'),
      context: z
        .string()
        .optional()
        .describe('context id from list_contexts (main, wc:<id>, wc:<id>/frame:<fid>)'),
      world: z
        .union([z.enum(['main', 'isolated']), z.number()])
        .optional()
        .describe('renderer world: main (page), isolated, or a numeric world id'),
      timeout: z.number().optional().describe('ms to wait for a result (default 10000)')
    }
  },
  tool(async ({ code, process, context, world, timeout, ...target }) => {
    const job = await control.run(resolveTarget(target), code, process || 'renderer', {
      context,
      world,
      timeout: timeout || config.jobTimeout
    })
    return job
  })
)

server.registerTool(
  'get_events',
  {
    title: 'Get events',
    description:
      'Poll the target\'s event bus by cursor. Streams context lifecycle (context.created, context.navigated, context.destroyed, context.gone) and console output from every webContents, so you see new webviews, navigations, crashes and page logs without attaching CDP or polling each realm. Returns events with seq > since and a new cursor; pass channels to filter (e.g. ["console"]).',
    inputSchema: {
      ...targetShape,
      since: z.number().optional().describe('return events with seq greater than this (default 0)'),
      channels: z
        .array(z.string())
        .optional()
        .describe(
          'filter to these channels (console, context.created, context.navigated, context.destroyed, context.gone)'
        )
    }
  },
  tool(async ({ since, channels, ...target }) =>
    control.events(resolveTarget(target), { since: since || 0, channels })
  )
)

server.registerTool(
  'cdp_attach',
  {
    title: 'CDP attach',
    description:
      'Attach a Chrome DevTools Protocol session to a context: a webContents via its debugger, or main via the node inspector. Returns a session id for cdp_send/cdp_events. This is the master key, giving full CDP (Runtime, Network, Fetch, Debugger, HeapProfiler, Profiler, Target, DOM, Page). Only one debugger client may attach to a webContents at a time; detach devtools first if attach fails.',
    inputSchema: {
      ...targetShape,
      context: z
        .string()
        .optional()
        .describe('context id to attach (default main); a wc:<id> or main')
    }
  },
  tool(async ({ context, ...target }) =>
    control.cdp.attach(resolveTarget(target), context || 'main')
  )
)

server.registerTool(
  'cdp_send',
  {
    title: 'CDP send',
    description:
      'Send one raw CDP command on an attached session and return its result. Example: method Runtime.evaluate with params {expression, returnByValue:true}. Enable a domain (e.g. Network.enable, Fetch.enable, Debugger.enable) before expecting its events via cdp_events.',
    inputSchema: {
      ...targetShape,
      session: z.string().describe('session id from cdp_attach'),
      method: z.string().describe('CDP method, e.g. Runtime.evaluate'),
      params: z.record(z.string(), z.any()).optional().describe('CDP command params object'),
      cdpSession: z
        .string()
        .optional()
        .describe(
          'CDP sessionId of a sub-target (worker/OOP-iframe) to route this command into (from Target.attachToTarget). Only valid on a webContents session. NOTE: current Electron does not round-trip sub-session responses via webContents.debugger, so this is best-effort; reliable sub-target execution needs a --remote-debugging-port CDP transport.'
        )
    }
  },
  tool(async ({ session, method, params, cdpSession, ...target }) =>
    control.cdp.send(resolveTarget(target), session, method, params || {}, cdpSession)
  )
)

server.registerTool(
  'cdp_events',
  {
    title: 'CDP events',
    description:
      'Poll buffered CDP events (domain notifications) for a session since a cursor. Returns the events with seq > since and a new cursor; dropped reports events evicted from the bounded buffer. Attach, enable the domain, act, then poll.',
    inputSchema: {
      ...targetShape,
      session: z.string().describe('session id from cdp_attach'),
      since: z.number().optional().describe('return events with seq greater than this (default 0)')
    }
  },
  tool(async ({ session, since, ...target }) =>
    control.cdp.events(resolveTarget(target), session, since || 0)
  )
)

server.registerTool(
  'cdp_detach',
  {
    title: 'CDP detach',
    description:
      'Detach a CDP session and free its buffer. Always detach webContents sessions when done so devtools and other clients can attach.',
    inputSchema: {
      ...targetShape,
      session: z.string().describe('session id from cdp_attach')
    }
  },
  tool(async ({ session, ...target }) => control.cdp.detach(resolveTarget(target), session))
)

server.registerTool(
  'cdp_sessions',
  {
    title: 'CDP sessions',
    description: 'List active CDP sessions on a target with their context, kind and event cursor.',
    inputSchema: { ...targetShape }
  },
  tool(async (args) => control.cdp.sessions(resolveTarget(args)))
)

const rdpShape = {
  host: z.string().optional().describe('DevTools endpoint host (default 127.0.0.1)'),
  port: z.number().describe('the --remote-debugging-port the app was launched with')
}

server.registerTool(
  'rdp_connect',
  {
    title: 'RDP connect',
    description:
      "Connect a CDP client to an app's browser DevTools endpoint (the app must have been launched with --remote-debugging-port=<port> --remote-allow-origins=*). This transport supports flattened multi-session CDP, so unlike the in-hook debugger it can drive sub-targets: renderer workers, service workers, and out-of-process iframes. Use rdp_targets then rdp_attach then rdp_send.",
    inputSchema: { ...rdpShape }
  },
  tool(async ({ host, port }) => {
    const key = rdpKey(host, port)
    let c = rdpClients.get(key)
    if (!c || !c.isConnected()) {
      c = createCdpClient()
      const info = await c.connect({ host: host || '127.0.0.1', port })
      rdpClients.set(key, c)
      return { connection: key, ...info }
    }
    return { connection: key, ...(c.browser() || {}), note: 'already connected' }
  })
)

server.registerTool(
  'rdp_targets',
  {
    title: 'RDP targets',
    description:
      'List all CDP targets from the browser endpoint (pages, iframes, workers, service_workers, shared_workers, browser). Each has a targetId to pass to rdp_attach.',
    inputSchema: { ...rdpShape }
  },
  tool(async ({ host, port }) => ({ targets: await getRdp({ host, port }).getTargets() }))
)

server.registerTool(
  'rdp_attach',
  {
    title: 'RDP attach',
    description:
      'Attach a flattened session to a target (by targetId from rdp_targets) and return its sessionId. Pass that sessionId to rdp_send to run commands inside that realm (e.g. a worker).',
    inputSchema: { ...rdpShape, targetId: z.string().describe('targetId from rdp_targets') }
  },
  tool(async ({ host, port, targetId }) => ({
    sessionId: await getRdp({ host, port }).attach(targetId)
  }))
)

server.registerTool(
  'rdp_send',
  {
    title: 'RDP send',
    description:
      'Send a raw CDP command over the remote transport. Omit sessionId for the browser session; pass a sessionId from rdp_attach to run inside that sub-target (this is what actually reaches worker/iframe execution). Example: Runtime.evaluate with {expression, returnByValue:true}.',
    inputSchema: {
      ...rdpShape,
      method: z.string().describe('CDP method, e.g. Runtime.evaluate'),
      params: z.record(z.string(), z.any()).optional().describe('CDP command params'),
      sessionId: z.string().optional().describe('sub-target sessionId from rdp_attach')
    }
  },
  tool(async ({ host, port, method, params, sessionId }) =>
    getRdp({ host, port }).send(method, params || {}, sessionId)
  )
)

server.registerTool(
  'rdp_events',
  {
    title: 'RDP events',
    description:
      'Poll buffered CDP events received over the remote transport since a cursor (each carries its sessionId). Enable a domain first (e.g. Runtime.enable, Target.setDiscoverTargets).',
    inputSchema: { ...rdpShape, since: z.number().optional().describe('events with seq > since') }
  },
  tool(async ({ host, port, since }) => getRdp({ host, port }).events(since || 0))
)

server.registerTool(
  'rdp_close',
  {
    title: 'RDP close',
    description: 'Close a remote CDP connection.',
    inputSchema: { ...rdpShape }
  },
  tool(async ({ host, port }) => {
    const key = rdpKey(host, port)
    const c = rdpClients.get(key)
    if (c) {
      c.close()
      rdpClients.delete(key)
    }
    return { closed: true, connection: key }
  })
)

server.registerTool(
  'fleet_sessions',
  {
    title: 'Fleet sessions',
    description:
      'List hooks connected over the fleet dial-out relay (uuid, app, last seen, queue depth). Empty when the relay is not enabled (set SPEKTROS_FLEET_PORT). These are driven by uuid like any session; the control transport routes through the relay automatically.',
    inputSchema: {}
  },
  tool(async () => ({
    enabled: !!fleet,
    port: fleet ? fleet.port : null,
    sessions: fleet ? fleet.list() : []
  }))
)

server.registerTool(
  'screenshot',
  {
    title: 'Screenshot',
    description:
      'Capture a screenshot of a webContents via CDP (Page.captureScreenshot). Pass context (a wc:<id> from list_contexts). With outPath the PNG is written to disk and the path returned; otherwise base64 data is returned.',
    inputSchema: {
      ...targetShape,
      context: z.string().describe('webContents context id (wc:<id>)'),
      format: z.enum(['png', 'jpeg']).optional().describe('image format (default png)'),
      fullPage: z.boolean().optional().describe('capture beyond the viewport'),
      outPath: z.string().optional().describe('absolute path to write the image to')
    }
  },
  tool(async ({ context, format, fullPage, outPath, ...target }) => {
    const shot = await cdptools.screenshot(resolveTarget(target), { context, format, fullPage })
    if (outPath) {
      writeFileSync(outPath, Buffer.from(shot.dataBase64, 'base64'))
      return { format: shot.format, bytes: shot.bytes, savedTo: outPath }
    }
    return shot
  })
)

server.registerTool(
  'capture_dom',
  {
    title: 'Capture DOM',
    description:
      "Capture a realm's serialized DOM (document HTML) via CDP. Pass context (a wc:<id>, including a webview). With outPath the HTML is written to disk and the path returned; otherwise the HTML is returned (truncated at maxBytes).",
    inputSchema: {
      ...targetShape,
      context: z.string().describe('webContents context id (wc:<id>)'),
      maxBytes: z.number().optional().describe('truncate past this many bytes (default 2000000)'),
      outPath: z.string().optional().describe('absolute path to write the HTML to')
    }
  },
  tool(async ({ context, maxBytes, outPath, ...target }) => {
    const dom = await cdptools.captureDom(resolveTarget(target), { context, maxBytes })
    if (outPath) {
      writeFileSync(outPath, dom.html)
      return { bytes: dom.bytes, truncated: dom.truncated, savedTo: outPath }
    }
    return dom
  })
)

server.registerTool(
  'intercept_once',
  {
    title: 'Intercept one response',
    description:
      'Arm CDP Fetch interception on a webContents, wait for the first request matching urlPattern, and fulfill it with a response you supply, then return the matched request. This is how you feed the app a mutated or hostile server response and observe its behavior. Call this, then trigger the request (e.g. run_code a fetch in the same context); it returns once the request is intercepted and fulfilled.',
    inputSchema: {
      ...targetShape,
      context: z.string().describe('webContents context id (wc:<id>)'),
      urlPattern: z.string().optional().describe('CDP url pattern to match (default *)'),
      body: z.string().optional().describe('response body to return'),
      responseCode: z.number().optional().describe('HTTP status to return (default 200)'),
      responseHeaders: z
        .array(z.object({ name: z.string(), value: z.string() }))
        .optional()
        .describe('response headers (default Content-Type: text/plain)'),
      timeout: z.number().optional().describe('ms to wait for a matching request (default 15000)')
    }
  },
  tool(async ({ context, urlPattern, body, responseCode, responseHeaders, timeout, ...target }) =>
    cdptools.interceptOnce(resolveTarget(target), {
      context,
      urlPattern: urlPattern || '*',
      fulfill: { body, responseCode, responseHeaders },
      timeout: timeout || 15000
    })
  )
)

server.registerTool(
  'launch_app',
  {
    title: 'Launch app',
    description:
      'Spawn an injected app as a managed child process and (by default) wait until its hook beacons in. Pass the uuid returned by inject_hook. The process group is tracked so it can be torn down cleanly. Set isolate or userDataDir to run with a throwaway profile (appends --user-data-dir). Returns a processId; on a beacon timeout the process is left running with its log tail for diagnosis.',
    inputSchema: {
      command: z.string().describe('executable to run, e.g. the app binary'),
      args: z.array(z.string()).optional().describe('command arguments'),
      cwd: z.string().optional().describe('working directory'),
      env: z.record(z.string(), z.string()).optional().describe('extra environment variables'),
      uuid: z
        .string()
        .optional()
        .describe('session uuid from inject_hook; required to wait for a beacon'),
      isolate: z
        .boolean()
        .optional()
        .describe('run with a fresh throwaway --user-data-dir (Electron apps)'),
      userDataDir: z.string().optional().describe('explicit --user-data-dir to pass and clean up'),
      waitForBeacon: z
        .boolean()
        .optional()
        .describe('wait for the uuid to beacon before returning (default true when uuid is set)'),
      timeout: z.number().optional().describe('ms to wait for the beacon (default 30000)')
    }
  },
  tool(async (args) => harness.launch({ ...args, timeout: args.timeout || 30000 }))
)

server.registerTool(
  'stop_app',
  {
    title: 'Stop app',
    description:
      'Terminate a launched process group (SIGTERM then SIGKILL) by processId or uuid. Optionally remove the throwaway profile created at launch.',
    inputSchema: {
      processId: z.string().optional().describe('processId from launch_app'),
      uuid: z.string().optional().describe('session uuid of a launched process'),
      cleanupProfile: z
        .boolean()
        .optional()
        .describe('delete the launch-time --user-data-dir (default true)')
    }
  },
  tool(async ({ processId, uuid, cleanupProfile }) =>
    harness.stop({ processId, uuid, cleanupProfile: cleanupProfile ?? true })
  )
)

server.registerTool(
  'list_processes',
  {
    title: 'List processes',
    description: 'List launched processes and their state (running, exited or errored).',
    inputSchema: {}
  },
  tool(async () => ({
    processes: launcher.list().map((p) => {
      const summary = { ...p }
      delete summary.logs
      return summary
    })
  }))
)

server.registerTool(
  'get_process_logs',
  {
    title: 'Get process logs',
    description: 'Return the captured stdout/stderr tail of a launched process.',
    inputSchema: {
      processId: z.string().describe('processId from launch_app'),
      lines: z.number().optional().describe('how many trailing lines (default 100)')
    }
  },
  tool(async ({ processId, lines }) => ({
    processId,
    logs: launcher.logs(processId, lines || 100)
  }))
)

server.registerTool(
  'provision',
  {
    title: 'Provision target',
    description:
      'Inject the hook, launch the app, and wait for it to beacon in, in one step. Returns the uuid, control token, backup path and processId. The asar and its backup are remembered so deprovision can restore the archive. isolate runs with a throwaway --user-data-dir.',
    inputSchema: {
      asarPath: z
        .string()
        .describe(
          'absolute path to the target: an .asar file, or an unpacked app directory / main script (ESM supported)'
        ),
      command: z.string().describe('executable to launch (the app binary)'),
      args: z.array(z.string()).optional().describe('command arguments'),
      cwd: z.string().optional().describe('working directory'),
      env: z.record(z.string(), z.string()).optional().describe('extra environment variables'),
      uuid: z.string().optional().describe('session uuid to use (generated when omitted)'),
      customTarget: z
        .string()
        .optional()
        .describe('archive-relative script to inject into, instead of auto-detecting'),
      isolate: z.boolean().optional().describe('run with a fresh throwaway --user-data-dir'),
      userDataDir: z.string().optional().describe('explicit --user-data-dir to pass and clean up'),
      enableFleet: z
        .boolean()
        .optional()
        .describe('inject a dial-out hook that registers with the fleet relay (default false)'),
      inspectChildren: z
        .boolean()
        .optional()
        .describe(
          'open node inspectors on utilityProcess children (e.g. an extension host); default false'
        ),
      inspectBase: z
        .number()
        .optional()
        .describe('base inspector port for node children (default 9500)'),
      timeout: z.number().optional().describe('ms to wait for the beacon (default 30000)')
    }
  },
  tool(async (args) => {
    requireAsar(args.asarPath)
    return harness.provision({
      ...args,
      fleetHost: fleet ? fleetHost : undefined,
      fleetPort: fleet ? fleetPort : undefined
    })
  })
)

server.registerTool(
  'deprovision',
  {
    title: 'Deprovision target',
    description:
      'Tear down a provisioned target: stop the process group, remove its throwaway profile, and restore the asar from the backup provision made. Address by processId or uuid.',
    inputSchema: {
      processId: z.string().optional().describe('processId from provision/launch_app'),
      uuid: z.string().optional().describe('session uuid of a provisioned target'),
      restoreAsar: z
        .boolean()
        .optional()
        .describe('restore the asar from its backup (default true)'),
      cleanupProfile: z
        .boolean()
        .optional()
        .describe('delete the launch-time --user-data-dir (default true)')
    }
  },
  tool(async ({ processId, uuid, restoreAsar, cleanupProfile }) =>
    harness.deprovision({
      processId,
      uuid,
      restoreAsar: restoreAsar ?? true,
      cleanupProfile: cleanupProfile ?? true
    })
  )
)

server.registerTool(
  'list_probes',
  {
    title: 'List probes',
    description: 'List the available security probes (id, title, severity, target process).',
    inputSchema: {}
  },
  tool(async () => ({ probes: probes.list() }))
)

server.registerTool(
  'run_probe',
  {
    title: 'Run probe',
    description:
      'Run a single security probe against a running target (by uuid or ip/port/token) and return its verdict.',
    inputSchema: {
      ...targetShape,
      probeId: z.string().describe('probe id from list_probes')
    }
  },
  tool(async ({ probeId, ...target }) => {
    const probe = probes.get(probeId)
    if (!probe) throw new Error(`Unknown probe: ${probeId}`)
    return runProbe(control, resolveTarget(target), probe, { timeout: config.jobTimeout })
  })
)

server.registerTool(
  'run_suite',
  {
    title: 'Run suite',
    description:
      'Run a suite of security probes against a running target and return a pass/fail report. Omit probeIds to run all probes.',
    inputSchema: {
      ...targetShape,
      probeIds: z.array(z.string()).optional().describe('probe ids to run; omit for all probes')
    }
  },
  tool(async ({ probeIds, ...target }) => {
    const ids = probeIds && probeIds.length ? probeIds : probes.ids()
    const selected = ids.map((id) => {
      const p = probes.get(id)
      if (!p) throw new Error(`Unknown probe: ${id}`)
      return p
    })
    return runSuite(control, resolveTarget(target), selected, { timeout: config.jobTimeout })
  })
)

const scanner = createScanner({ control, createCdpClient })

server.registerTool(
  'run_realm_suite',
  {
    title: 'Run realm suite',
    description:
      'Run the probe suite across every execution realm of a target: the node main process, each window renderer, each web worker, and each node utilityProcess child. main and renderer run over the hook; worker realms require the app launched with --remote-debugging-port (pass rdpPort); node-child realms require injecting with inspectChildren (discovered from GET /children). Each probe runs in its declared realm against every matching instance. Returns per-realm verdicts; info-severity probes do not gate summary.ok.',
    inputSchema: {
      ...targetShape,
      probeIds: z.array(z.string()).optional().describe('probe ids to run; omit for all probes'),
      rdpPort: z
        .number()
        .optional()
        .describe('browser --remote-debugging-port, enables worker realms'),
      rdpHost: z.string().optional().describe('host for the remote transports (default 127.0.0.1)')
    }
  },
  tool(async ({ probeIds, rdpPort, rdpHost, ...target }) => {
    const resolved = resolveTarget(target)
    const ids = probeIds && probeIds.length ? probeIds : probes.ids()
    const selected = ids.map((id) => {
      const p = probes.get(id)
      if (!p) throw new Error(`Unknown probe: ${id}`)
      return p
    })
    let nodeChildren = []
    try {
      const ch = await control.children(resolved)
      nodeChildren = (ch && ch.children) || []
    } catch {
      nodeChildren = []
    }
    let rdp = null
    try {
      if (rdpPort) {
        rdp = createCdpClient()
        await rdp.connect({ host: rdpHost || '127.0.0.1', port: rdpPort })
      }
      return await scanner.runRealmSuite(resolved, selected, {
        rdp,
        nodeChildren,
        rdpHost: rdpHost || '127.0.0.1',
        timeout: config.jobTimeout
      })
    } finally {
      if (rdp) {
        try {
          rdp.close()
        } catch {
          // ignore
        }
      }
    }
  })
)

// Tear down any launched children on shutdown; they are detached, so without
// this they would outlive the server.
let shuttingDown = false
async function shutdown(code) {
  if (shuttingDown) return
  shuttingDown = true
  await launcher.stopAll().catch(() => {})
  if (fleet) await fleet.stop().catch(() => {})
  for (const c of rdpClients.values()) {
    try {
      c.close()
    } catch {
      // ignore
    }
  }
  process.exit(code)
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('exit', () => launcher.killAllSync())

async function main() {
  try {
    await callHome.start()
  } catch (error) {
    console.error(`[spektros-mcp] call-home failed to start: ${error.message}`)
    console.error('[spektros-mcp] continuing; live sessions will be unavailable')
  }
  if (fleet) {
    try {
      await fleet.start()
      console.error(`[spektros-mcp] fleet relay on ${config.callHomeHost}:${fleet.port}`)
    } catch (error) {
      console.error(`[spektros-mcp] fleet relay failed to start: ${error.message}`)
    }
  }
  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error('[spektros-mcp] ready on stdio')
}

main().catch((error) => {
  console.error(`[spektros-mcp] fatal: ${error.stack || error.message}`)
  process.exit(1)
})
