import { spawn } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const probePath = path.resolve('scripts/desktop-probe.cjs')
const logPath = path.resolve('electron-probe.log')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

rmSync(logPath, { force: true })

const extraArgs = (process.env.DEEPCHAT_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean)
const isBreakpointExit = (code) => code !== null && (code >>> 0) === 0x80000003

const run = (args) =>
  new Promise((resolve) => {
    const child = spawn(electronPath, [probePath, ...args], { stdio: 'inherit', env })
    child.on('error', (error) => {
      console.error('Failed to start Electron:', error)
      resolve(1)
    })
    child.on('exit', (code, signal) => {
      if (signal) {
        resolve(1)
        return
      }
      resolve(code ?? 0)
    })
  })

const firstCode = await run(extraArgs)
let finalCode = firstCode
if (process.platform === 'win32' && isBreakpointExit(firstCode)) {
  console.warn('探测到 0x80000003，使用 --no-sandbox --disable-gpu 重试一次。')
  finalCode = await run(['--no-sandbox', '--disable-gpu'])
}

try {
  console.log('--- electron-probe.log ---')
  console.log(readFileSync(logPath, 'utf8'))
} catch {
  console.log('(electron-probe.log 未生成)')
}
process.exit(finalCode)
