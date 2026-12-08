// Drive a running Electron app: enumerate its execution contexts and run code
// in the main process and a renderer. Shows the lower-level pieces under scan()
// (harness + control client) for scripted, interactive use.
//
//   npm i spektros
//   node run-code.mjs /path/to/app.asar
import { createSpektros } from 'spektros'

const APP = process.argv[2] || './myapp/resources/app.asar'
const ELECTRON = process.env.ELECTRON_PATH || 'electron'

const s = createSpektros({ callHomePort: 5667 })
await s.start() // start the call-home server before provisioning

// Inject the hook, launch the app, and wait for it to beacon in.
const prov = await s.harness.provision({
  asarPath: APP,
  command: 'xvfb-run',
  args: ['-a', ELECTRON, APP, '--no-sandbox'],
  uuid: 'example-run-code',
  isolate: true,
  timeout: 45000
})

if (!prov.online) {
  console.error('app never beaconed:', prov.note)
  await s.dispose()
  process.exit(1)
}

const target = prov.session

// Run a line of code in a context; `run` returns a terminal job.
const evalIn = async (code, where) => {
  const job = await s.control.run(target, code, where)
  return job.status === 'completed' ? job.result : `[${job.status}] ${job.error}`
}

try {
  // Every addressable execution context (main, each window, each frame).
  const contexts = await s.control.contexts(target)
  console.log('contexts:', contexts.map((c) => c.id).join(', '))

  // Submitted code is run as a function body, so return the value you want.
  // Main process (Node): read the Electron version.
  console.log('main  electron version =', await evalIn('return process.versions.electron', 'main'))

  // Renderer (page world): read the document title and URL.
  console.log('rend  document.title   =', await evalIn('return document.title', 'renderer'))
  console.log('rend  location.href    =', await evalIn('return String(location.href)', 'renderer'))
} finally {
  // Stop the app and restore the app files the injector backed up.
  await s.harness.deprovision({ uuid: prov.uuid })
  await s.dispose()
}
