import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { desktopBuildArgs, esbuildCliPath } from './desktop-esbuild.mjs'

const env = {
  ...process.env,
  ...(existsSync(path.resolve('.tools', 'node_modules', 'electron-updater'))
    ? { NODE_PATH: path.resolve('.tools', 'node_modules') }
    : {}),
}

const targets = [
  ['desktop/main/index.ts', 'desktop-dist/main.cjs'],
  ['desktop/preload/index.ts', 'desktop-dist/preload.cjs'],
]

rmSync('desktop-dist', { recursive: true, force: true })

for (const [entry, outfile] of targets) {
  const result = spawnSync(process.execPath, [esbuildCliPath(), ...desktopBuildArgs(entry, outfile, false)], {
    stdio: 'inherit',
    env,
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}
