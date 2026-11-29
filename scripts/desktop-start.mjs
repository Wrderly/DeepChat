import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const load = createRequire(import.meta.url)
const env = { ...process.env }
// 某些终端/IDE 会设置 ELECTRON_RUN_AS_NODE=1，这会让 Electron 退化成 Node，
// 启动时只执行脚本、不创建窗口。启动桌面应用前显式清掉。
delete env.ELECTRON_RUN_AS_NODE

const extraArgs = (process.env.DEEPCHAT_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean)
const electronPath = load('electron')
let fallbackUsed = false
let current = null

const isBreakpointExit = (code) => code !== null && (code >>> 0) === 0x80000003

const start = (args) => {
  const child = spawn(electronPath, ['.', ...args], { stdio: 'inherit', env })
  current = child
  child.on('error', (error) => {
    console.error('Failed to start Electron:', error)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (child !== current) {
      return
    }
    if (process.platform === 'win32' && isBreakpointExit(code) && !fallbackUsed) {
      fallbackUsed = true
      console.warn('Electron 以 0x80000003 退出；用 --no-sandbox --disable-gpu 重试一次。')
      start(['--no-sandbox', '--disable-gpu'])
      return
    }
    if (signal) {
      process.exit(1)
    }
    process.exit(code ?? 0)
  })
}

start(extraArgs)
