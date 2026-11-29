import path from 'node:path'

/**
 * 主进程和 preload 共用 CLI 参数。这里调用 esbuild 的 CLI，而不是 JS API：
 * esbuild 的 JS 服务通过管道与子进程通信，在部分受限/沙箱环境会 EPERM；
 * CLI 走 stdio inherit，桌面构建在本地和 CI 都更稳。
 */
export const esbuildCliPath = () => path.resolve('node_modules', 'esbuild', 'bin', 'esbuild')

export const desktopBuildArgs = (entry, outfile, sourcemap) => [
  '--bundle',
  '--platform=node',
  '--format=cjs',
  '--target=node22',
  '--external:electron',
  '--log-level=info',
  entry,
  `--outfile=${outfile}`,
  ...(sourcemap ? [`--sourcemap=${sourcemap}`] : []),
]
