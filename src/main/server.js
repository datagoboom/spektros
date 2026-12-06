import { BrowserWindow } from 'electron'
import { CallHomeServer } from '../core/callhome'

// GUI adapter over the headless call-home server: forward each beacon to every
// renderer window. The server itself has no Electron dependency.
const server = new CallHomeServer({ host: '127.0.0.1', port: 5666 })

server.on('beacon', (appInfo) => {
  BrowserWindow.getAllWindows().forEach((window) => {
    if (!window.isDestroyed()) {
      window.webContents.send('call-home-data', appInfo)
    }
  })
})

export const callHomeServer = server
