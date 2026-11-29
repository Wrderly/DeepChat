import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const isWindows = process.platform === 'win32'
const bin = path.resolve('node_modules', '.bin', isWindows ? 'rspack.cmd' : 'rspack')
const cli = path.resolve('node_modules', '@rspack', 'cli', 'bin', 'rspack.js')

if (!existsSync(bin) && !existsSync(cli)) {
  console.error('rspack CLI not found; run pnpm install first')
  process.exit(1)
}

rmSync('dist', { recursive: true, force: true })
const result = existsSync(bin)
  ? spawnSync(bin, ['build', '-c', 'rspack.config.ts'], {
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'production' },
      shell: isWindows,
    })
  : spawnSync(process.execPath, [cli, 'build', '-c', 'rspack.config.ts'], {
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'production' },
    })

if (result.error) {
  console.error(result.error)
  process.exit(1)
}
process.exit(result.status ?? 1)
