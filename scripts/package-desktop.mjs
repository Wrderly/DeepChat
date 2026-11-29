import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const run = (command, args, env) => {
  const result = spawnSync(command, args, { stdio: 'inherit', env })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    // 不能在这里直接 process.exit：会跳过下面的 finally，把 package.json
    // 永久留在“隐藏 dependencies”的临时状态。
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status ?? 'unknown'}`)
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

// 桌面端入口与渲染进程都已由 esbuild/rspack 打包，运行时不需要 node_modules。
// electron-builder 的 pnpm 依赖收集器无法处理 hoisted 布局，这里在打包期间隐藏
// dependencies，避免它去 .pnpm 路径查找并不存在的包；打包结束后恢复原文件。
const packageJsonPath = path.resolve('package.json')
const originalPackageJson = readFileSync(packageJsonPath, 'utf8')
const packageJson = JSON.parse(originalPackageJson)
const hadDependencies =
  packageJson.dependencies != null && Object.keys(packageJson.dependencies).length > 0

if (hadDependencies) {
  packageJson.dependencies = {}
  writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`)
}

try {
  run(
    process.execPath,
    [cli, '--config', 'electron-builder.yml', '--publish', 'never', ...process.argv.slice(2)],
    env,
  )
} finally {
  if (hadDependencies) {
    writeFileSync(packageJsonPath, originalPackageJson)
  }
}
