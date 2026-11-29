import { existsSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const run = (command, args, env) => {
  const result = spawnSync(command, args, { stdio: 'inherit', env })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

const env = {
  ...process.env,
  ...(existsSync(path.resolve('.tools', 'node_modules', 'electron-updater'))
    ? { NODE_PATH: path.resolve('.tools', 'node_modules') }
    : {}),
}

run(process.execPath, ['scripts/build-web.mjs'], env)
run(process.execPath, ['scripts/build-desktop.mjs'], env)

const candidates = [
  path.resolve('node_modules', 'electron-builder', 'out', 'cli', 'cli.js'),
  path.resolve('.tools', 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js'),
]
const cli = candidates.find((candidate) => existsSync(candidate))
if (!cli) {
  console.error('electron-builder is not installed. Run pnpm install first.')
  process.exit(1)
}

run(process.execPath, [cli, '--config', 'electron-builder.yml', ...process.argv.slice(2)], env)
