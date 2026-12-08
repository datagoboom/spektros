// Spektros headless core: framework-agnostic engine shared by the Electron
// GUI, the CLI and the MCP server. No Electron or UI imports live here.

export { createConfig } from './config'
export * as asar from './asar'
export { CallHomeServer } from './callhome'
export { FleetServer } from './fleet'
export { createControlClient } from './control'
export { createCdpTools } from './cdptools'
export { createCdpClient } from './cdpclient'
export { createInjector, templatePayload, generateToken } from './inject'
export { createLauncher } from './launcher'
export { createHarness } from './harness'
export { createSessionStore } from './session'
export { createProbeRegistry, builtinProbes, runProbe, runSuite } from './probes'
export { createScanner, probeRealm } from './scan'
export { createSpektros } from './spektros'
export { default as hook } from './hook'
