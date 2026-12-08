// Security-scan an Electron app and exit non-zero if any probe fails.
// This is the shape you drop into CI.
//
//   npm i spektros
//   node scan-app.mjs /path/to/app.asar
//
// asarPath may be a packaged app.asar OR an unpacked app directory / main
// script. On headless Linux the app is launched under xvfb-run (it opens a
// window); on a desktop you can pass the electron binary as `command` directly.
import { createSpektros } from 'spektros'

const APP = process.argv[2] || './myapp/resources/app.asar'
const ELECTRON = process.env.ELECTRON_PATH || 'electron'

const s = createSpektros({ callHomePort: 5666 })

try {
  const result = await s.scan({
    asarPath: APP,
    command: 'xvfb-run',
    args: ['-a', ELECTRON, APP, '--no-sandbox'],
    isolate: true, // launch with a throwaway --user-data-dir
    timeout: 45000 // how long to wait for the injected hook to beacon in
    // probeIds: ['context-isolation', 'node-integration'], // optional subset
  })

  if (!result.online) {
    console.error('app never beaconed:', result.note)
    console.error((result.logTail || []).join('\n'))
    process.exit(1)
  }

  const { summary, results } = result.report
  for (const r of results) {
    console.log(`${r.status.toUpperCase().padEnd(8)} ${r.id.padEnd(26)} ${r.detail || r.error || ''}`)
  }
  console.log(`\n${summary.pass}/${summary.total} passed, ${summary.fail} failed`)

  // ok is false when any probe failed, so this gates a pipeline.
  process.exit(summary.ok ? 0 : 2)
} finally {
  await s.dispose() // stop the app process group and the call-home server
}
