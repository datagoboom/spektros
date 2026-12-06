import { join } from 'path'
import { tmpdir } from 'os'

// Default runtime configuration for the headless core. Electron, CLI and MCP
// adapters each supply their own paths; everything else has a sane default.
export function createConfig(overrides = {}) {
  const userDataPath = overrides.userDataPath || join(tmpdir(), 'spektros')

  return {
    userDataPath,
    payloadsPath: overrides.payloadsPath || join(userDataPath, 'payloads'),
    backupsPath: overrides.backupsPath || join(userDataPath, 'backups'),
    tmpPath: overrides.tmpPath || join(userDataPath, 'tmp'),

    callHomeHost: overrides.callHomeHost || '127.0.0.1',
    callHomePort: overrides.callHomePort || 5666,

    debugHost: overrides.debugHost || '127.0.0.1',
    debugPort: overrides.debugPort || 10100,
    callHomeInterval: overrides.callHomeInterval || 60000,
    jobTimeout: overrides.jobTimeout || 10000
  }
}
