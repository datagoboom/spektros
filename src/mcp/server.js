// Spektros MCP server: exposes the headless core as agent tools over stdio.
//
// The stdio transport owns stdout for JSON-RPC, so the core's chatty logging is
// rerouted to stderr before anything else runs.
console.log = (...args) => console.error(...args)
console.warn = (...args) => console.error(...args)

import { existsSync, mkdirSync, rmSync } from 'fs'
import { resolve, join, sep } from 'path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { v4 as uuidv4 } from 'uuid'

import {
  createConfig,
  asar,
  CallHomeServer,
  createControlClient,
  createInjector,
  createLauncher
} from '../core/index.js'
import { createSessionStore } from './session-store.js'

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

// Resolve once a target with this uuid beacons in (confirming its hook control
// server is live), or reject on timeout.
function waitForSession(uuid, timeout) {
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
      asarPath: z.string().describe('absolute path to the .asar file to inject into'),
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
      enableCallHome: z.boolean().optional().describe('emit call-home beacons (default true)')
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
      enableCallHome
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
        enableCallHome: enableCallHome ?? true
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
  'run_code',
  {
    title: 'Run code',
    description:
      'Execute JavaScript inside a running injected app and return the result. Runs in the renderer by default; use process=main for the main process.',
    inputSchema: {
      ...targetShape,
      code: z.string().describe('JavaScript to execute; its return value is captured'),
      process: z
        .enum(['main', 'renderer'])
        .optional()
        .describe('target process (default renderer)'),
      timeout: z.number().optional().describe('ms to wait for a result (default 10000)')
    }
  },
  tool(async ({ code, process, timeout, ...target }) => {
    const job = await control.run(resolveTarget(target), code, process || 'renderer', {
      timeout: timeout || config.jobTimeout
    })
    return job
  })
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
  tool(
    async ({
      command,
      args = [],
      cwd,
      env,
      uuid,
      isolate,
      userDataDir,
      waitForBeacon,
      timeout
    }) => {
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
        meta: { profileDir }
      })

      const shouldWait = uuid && (waitForBeacon ?? true)
      if (!shouldWait) return { ...rec, waited: false }

      try {
        const session = await waitForSession(uuid, timeout || 30000)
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
  )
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
  tool(async ({ processId, uuid, cleanupProfile }) => {
    let id = processId
    if (!id && uuid) {
      const rec = launcher.findByUuid(uuid)
      if (!rec) throw new Error(`No running process for uuid ${uuid}`)
      id = rec.processId
    }
    if (!id) throw new Error('Provide processId or uuid')

    const before = launcher.get(id)
    const stopped = await launcher.stop(id)

    let profileRemoved = false
    const profileDir = before && before.meta && before.meta.profileDir
    if (profileDir && (cleanupProfile ?? true)) {
      try {
        rmSync(profileDir, { recursive: true, force: true })
        profileRemoved = true
      } catch {
        profileRemoved = false
      }
    }
    return { ...stopped, profileRemoved }
  })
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

// Tear down any launched children on shutdown; they are detached, so without
// this they would outlive the server.
let shuttingDown = false
async function shutdown(code) {
  if (shuttingDown) return
  shuttingDown = true
  await launcher.stopAll().catch(() => {})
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
  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error('[spektros-mcp] ready on stdio')
}

main().catch((error) => {
  console.error(`[spektros-mcp] fatal: ${error.stack || error.message}`)
  process.exit(1)
})
