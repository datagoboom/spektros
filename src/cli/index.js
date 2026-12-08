// Spektros CLI: a headless client over the same core harness the MCP server
// uses. Its headline command is `scan`, which provisions a target (inject +
// launch + wait), runs the security probe suite, prints a report and tears the
// target down. Exit code is non-zero when a probe fails, so it drops into CI.
import { parseArgs } from 'util'
import process from 'process'
import { randomUUID } from 'crypto'

// The core logs progress via console.log; keep that off stdout so command
// output (and --json) stays clean and pipeable. Real output goes through out().
console.log = (...args) => console.error(...args)
console.warn = (...args) => console.error(...args)
const out = (...a) => process.stdout.write(a.join(' ') + '\n')

import {
  createConfig,
  asar,
  CallHomeServer,
  createControlClient,
  createInjector,
  createLauncher,
  createHarness,
  createSessionStore,
  createProbeRegistry,
  runSuite
} from '../core/index.js'

function buildRuntime() {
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
  const launcher = createLauncher()
  const control = createControlClient()
  const callHome = new CallHomeServer({ host: config.callHomeHost, port: config.callHomePort })
  callHome.on('beacon', (info) => store.upsertBeacon(info))
  const harness = createHarness({ config, injector, launcher, control, callHome, store })
  const probes = createProbeRegistry()
  return { config, store, injector, launcher, control, callHome, harness, probes }
}

const HELP = `spektros - headless Electron security harness

Usage:
  spektros probes
  spektros analyze <app.asar> [--glob <pattern>] [--search <query>]
  spektros scan <app.asar> --command <bin> [--arg <a>]... [options]

scan options:
  --command <bin>    executable to launch (the app binary)      (required)
  --arg <a>          a launch argument (repeatable)
  --env KEY=VAL      an environment variable for the app (repeatable)
  --uuid <id>        pin the session uuid (default generated)
  --isolate          launch with a throwaway --user-data-dir
  --probe <id>       run only this probe (repeatable; default all)
  --timeout <ms>     beacon wait, ms (default 30000)
  --keep             do not deprovision (leave injected and running)
  --json             print raw JSON instead of a table

On headless Linux, wrap the app yourself, e.g. --command xvfb-run --arg <bin>.
`

function printProbeReport(report) {
  const pad = (s, n) => String(s).padEnd(n)
  out(`\n${pad('PROBE', 28)}${pad('SEVERITY', 10)}STATUS  DETAIL`)
  for (const r of report.results) {
    const mark =
      r.status === 'pass' ? 'PASS' : r.status === 'fail' ? 'FAIL' : r.status.toUpperCase()
    out(`${pad(r.id, 28)}${pad(r.severity || '', 10)}${pad(mark, 8)}${r.detail || r.error || ''}`)
  }
  const s = report.summary
  out(
    `\n${s.pass}/${s.total} passed` +
      (s.fail ? `, ${s.fail} failed` : '') +
      (s.error ? `, ${s.error} errored` : '') +
      (s.timeout ? `, ${s.timeout} timed out` : '')
  )
}

async function cmdProbes() {
  const { probes } = buildRuntime()
  for (const p of probes.list()) {
    out(`${p.id}\t[${p.severity}/${p.realm || p.process}]\t${p.title}`)
  }
  return 0
}

async function cmdAnalyze(positionals, values) {
  const asarPath = positionals[0]
  if (!asarPath) throw new Error('analyze needs an <app.asar> path')
  const { tmpDir } = await asar.extractAsarToTmp(asarPath)
  try {
    if (values.search) {
      const res = await asar.searchFiles(tmpDir, values.search, {})
      for (const [file, info] of Object.entries(res.results)) {
        for (const m of info.matches) {
          out(`${file}:${m.line}: ${m.content.trim().slice(0, 160)}`)
        }
      }
      out(`\n${res.totalMatches} match(es) in ${res.fileCount} file(s)`)
    } else {
      const micromatch = (await import('micromatch')).default
      let files = await asar.getFileTree(tmpDir)
      if (values.glob) files = files.filter((f) => micromatch.isMatch(f.relativePath, values.glob))
      for (const f of files) out(`${f.relativePath}\t${f.size}\t${f.type}`)
      out(`\n${files.length} file(s)`)
    }
  } finally {
    await asar.cleanupTmpDir(tmpDir)
  }
  return 0
}

async function cmdScan(positionals, values) {
  const asarPath = positionals[0]
  if (!asarPath) throw new Error('scan needs an <app.asar> path')
  if (!values.command) throw new Error('scan needs --command <bin>')

  const rt = buildRuntime()
  await rt.callHome.start()

  let exitCode = 0
  let provisioned = null
  try {
    const env = {}
    for (const pair of values.env || []) {
      const eq = pair.indexOf('=')
      if (eq < 0) throw new Error(`--env expects KEY=VALUE, got ${pair}`)
      env[pair.slice(0, eq)] = pair.slice(eq + 1)
    }

    console.error(`[spektros] provisioning ${asarPath} via ${values.command}`)
    provisioned = await rt.harness.provision({
      asarPath,
      command: values.command,
      args: values.arg || [],
      env: Object.keys(env).length ? env : null,
      uuid: values.uuid || `scan-${randomUUID().slice(0, 8)}`,
      isolate: !!values.isolate,
      timeout: values.timeout ? Number(values.timeout) : 30000
    })

    if (!provisioned.online) {
      console.error(`[spektros] target did not beacon in: ${provisioned.note || 'unknown'}`)
      if (provisioned.logTail) console.error(provisioned.logTail.join('\n'))
      return 1
    }

    const ids = values.probe && values.probe.length ? values.probe : rt.probes.ids()
    const selected = ids.map((id) => {
      const p = rt.probes.get(id)
      if (!p) throw new Error(`Unknown probe: ${id}`)
      return p
    })
    const target = provisioned.session
    const report = await runSuite(rt.control, target, selected, { timeout: rt.config.jobTimeout })

    if (values.json) {
      out(JSON.stringify({ target: { uuid: provisioned.uuid }, ...report }, null, 2))
    } else {
      printProbeReport(report)
    }
    exitCode = report.summary.ok ? 0 : 2
  } finally {
    if (provisioned && !values.keep) {
      console.error('[spektros] deprovisioning')
      await rt.harness.deprovision({ uuid: provisioned.uuid }).catch((e) => {
        console.error(`[spektros] deprovision error: ${e.message}`)
      })
    } else if (values.keep && provisioned) {
      console.error(
        `[spektros] left running: uuid=${provisioned.uuid} processId=${provisioned.processId}`
      )
    }
    await rt.callHome.stop().catch(() => {})
  }
  return exitCode
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    out(HELP)
    return 0
  }

  const options = {
    glob: { type: 'string' },
    search: { type: 'string' },
    command: { type: 'string' },
    arg: { type: 'string', multiple: true },
    env: { type: 'string', multiple: true },
    uuid: { type: 'string' },
    probe: { type: 'string', multiple: true },
    timeout: { type: 'string' },
    isolate: { type: 'boolean' },
    keep: { type: 'boolean' },
    json: { type: 'boolean' }
  }
  const { positionals, values } = parseArgs({ args: rest, options, allowPositionals: true })

  switch (command) {
    case 'probes':
      return cmdProbes()
    case 'analyze':
      return cmdAnalyze(positionals, values)
    case 'scan':
      return cmdScan(positionals, values)
    default:
      console.error(`Unknown command: ${command}\n`)
      out(HELP)
      return 1
  }
}

main()
  .then((code) => process.exit(code || 0))
  .catch((error) => {
    console.error(`[spektros] error: ${error.message}`)
    process.exit(1)
  })
