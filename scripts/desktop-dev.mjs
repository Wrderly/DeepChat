import { spawn, spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { desktopBuildArgs, esbuildCliPath } from './desktop-esbuild.mjs'

const load = createRequire(import.meta.url)
const isWindows = process.platform === 'win32'
const devUrl = process.env.DEEPCHAT_DEV_URL ?? 'http://127.0.0.1:8090'

const watchers = []
let stopping = false
let server
let electron
let sandboxFallbackUsed = false

const extraElectronArgs = (process.env.DEEPCHAT_ELECTRON_ARGS ?? '')
  .split(/\s+/)
  .filter(Boolean)

const isBreakpointExit = (code) => code !== null && (code >>> 0) === 0x80000003

const kill = (child) => {
  if (!child || child.killed || child.pid === undefined) {
    return
  }
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
    return
  }
  child.kill('SIGTERM')
}

const shutdown = (code) => {
  if (stopping) {
    return
  }
  stopping = true
  kill(electron)
  kill(server)
  for (const watcher of watchers) {
    kill(watcher)
  }
  process.exit(code)
}

process.on('SIGINT', () => {
  shutdown(0)
})
process.on('SIGTERM', () => {
  shutdown(0)
})

const reachable = async () => {
  try {
    const response = await fetch(devUrl, { signal: AbortSignal.timeout(1000) })
    return response.ok
  } catch {
    return false
  }
}

const waitForServer = async () => {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (await reachable()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`rspack dev server did not start at ${devUrl}`)
}

const waitForFile = async (file) => {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`desktop bundle was not created: ${file}`)
}

const startDesktopWatchers = () => {
  rmSync('desktop-dist', { recursive: true, force: true })
  const targets = [
    ['desktop/main/index.ts', 'desktop-dist/main.cjs'],
    ['desktop/preload/index.ts', 'desktop-dist/preload.cjs'],
  ]
  for (const [entry, outfile] of targets) {
    const watcher = spawn(
      process.execPath,
      [esbuildCliPath(), ...desktopBuildArgs(entry, outfile, 'inline'), '--watch=forever'],
      { stdio: 'inherit' }
    )
    watchers.push(watcher)
    watcher.on('error', (error) => {
      console.error(`Failed to watch ${entry}:`, error)
      shutdown(1)
    })
    watcher.on('exit', (code, signal) => {
      if (!stopping) {
        console.error(`esbuild watcher exited (${signal ?? code ?? 'unknown'})`)
        shutdown(1)
      }
    })
  }
}

const start = async () => {
  if (!(await reachable())) {
    const bin = path.resolve('node_modules', '.bin', isWindows ? 'rspack.cmd' : 'rspack')
    if (!existsSync(bin)) {
      throw new Error(`rspack CLI not found at ${bin}; run pnpm install first`)
    }
    console.log('starting rspack dev server...')
    server = spawn(bin, ['serve', '-c', 'rspack.config.ts'], {
      stdio: 'inherit',
      shell: isWindows,
      env: { ...process.env, NODE_ENV: 'development' },
    })
    server.on('error', (error) => {
      console.error('Failed to start rspack dev server:', error)
      shutdown(1)
    })
    server.on('exit', (code, signal) => {
      if (!stopping) {
        console.error(`rspack dev server exited (${signal ?? code ?? 'unknown'})`)
        shutdown(1)
      }
    })
    await waitForServer()
  } else {
    console.log(`using existing dev server at ${devUrl}`)
  }

  startDesktopWatchers()
  await waitForFile('desktop-dist/main.cjs')
  await waitForFile('desktop-dist/preload.cjs')
  console.log('desktop bundle ready; watching main/preload (restart Electron after changes)')

  const electronPath = load('electron')
  const electronEnv = {
    ...process.env,
    DEEPCHAT_DEV_URL: devUrl,
    DEEPCHAT_DEBUG_LOG: process.env.DEEPCHAT_DEBUG_LOG ?? '1',
    DEEPCHAT_DISABLE_SINGLE_INSTANCE:
      process.env.DEEPCHAT_DISABLE_SINGLE_INSTANCE ?? '1',
    DEEPCHAT_USER_DATA_DIR:
      process.env.DEEPCHAT_USER_DATA_DIR ??
      path.join(path.resolve(import.meta.dirname, '..'), '.cache', 'desktop-profile'),
  }
  delete electronEnv.ELECTRON_RUN_AS_NODE

  const startElectron = (args) => {
    const child = spawn(electronPath, ['.', ...args], {
      stdio: 'inherit',
      env: electronEnv,
    })
    electron = child
    child.on('error', (error) => {
      console.error('Failed to start Electron:', error)
      shutdown(1)
    })
    child.on('exit', (code, signal) => {
      if (stopping || electron !== child) {
        return
      }
      // 部分 Windows 显卡/沙箱环境下 Chromium 子进程以 STATUS_BREAKPOINT 退出。
      // 先按原参数启动；只在这种启动崩溃时降级一次，避免默认关闭沙箱。
      if (process.platform === 'win32' && isBreakpointExit(code) && !sandboxFallbackUsed) {
        sandboxFallbackUsed = true
        console.warn(
          `Electron 以 0x80000003 退出，疑似 Windows GPU/沙箱兼容问题；用 --no-sandbox --disable-gpu 重试一次。`,
        )
        startElectron(['--no-sandbox', '--disable-gpu'])
        return
      }
      console.log(`Electron exited (${signal ?? code ?? 'unknown'})`)
      shutdown(code ?? 0)
    })
  }

  startElectron(extraElectronArgs)
}

start().catch((error) => {
  console.error(error)
  shutdown(1)
})
