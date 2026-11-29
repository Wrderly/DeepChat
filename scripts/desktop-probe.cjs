const fs = require('node:fs')
const path = require('node:path')

const logFile = path.join(process.cwd(), 'electron-probe.log')
const log = (message) => {
  try {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // 探针只用于诊断，日志写不进去时保持静默。
  }
}

log(`probe start: ${process.argv.join(' ')}`)
const { app, BrowserWindow } = require('electron')
log(`electron required: app=${typeof app}`)

app.whenReady().then(() => {
  log('ready')
  const window = new BrowserWindow({ width: 640, height: 400, show: true })
  window.loadURL('data:text/html,<h1>DeepChat probe</h1>')
  window.webContents.once('did-finish-load', () => {
    log('page loaded')
    setTimeout(() => app.quit(), 1000)
  })
})
