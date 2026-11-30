const { execFileSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const path = require('node:path')

/**
 * electron-builder 的 afterPack 钩子：给 Windows 应用 exe 写入图标和版本资源。
 *
 * 不走 `win.signAndEditExecutable`，因为该选项会触发 winCodeSign 下载；winCodeSign
 * 里的 macOS dylib 符号链接在没有管理员权限的 Windows 上无法解压。这里直接调用
 * 随仓库提交的 rcedit.exe，只改 PE 资源，不涉及签名。
 */
module.exports = async (context) => {
  if (context.electronPlatformName !== 'win32') {
    return
  }
  const projectDir = context.packager.projectDir
  const appInfo = context.packager.appInfo
  const exePath = path.join(context.appOutDir, `${appInfo.productFilename}.exe`)
  const iconPath = path.join(projectDir, 'build', 'icon.ico')
  const rceditPath = path.join(projectDir, 'build', 'rcedit.exe')

  for (const [label, file] of [
    ['executable', exePath],
    ['icon', iconPath],
    ['rcedit', rceditPath],
  ]) {
    if (!existsSync(file)) {
      throw new Error(`[after-pack] ${label} not found: ${file}`)
    }
  }

  const version = appInfo.shortVersion || appInfo.buildVersion
  const args = [
    exePath,
    '--set-icon',
    iconPath,
    '--set-version-string',
    'FileDescription',
    appInfo.productName,
    '--set-version-string',
    'ProductName',
    appInfo.productName,
    '--set-file-version',
    version,
    '--set-product-version',
    appInfo.shortVersionWindows || appInfo.getVersionInWeirdWindowsForm(),
    '--set-version-string',
    'InternalName',
    appInfo.productFilename,
    '--set-version-string',
    'OriginalFilename',
    '',
  ]

  if (appInfo.copyright) {
    args.push('--set-version-string', 'LegalCopyright', appInfo.copyright)
  }
  if (appInfo.companyName) {
    args.push('--set-version-string', 'CompanyName', appInfo.companyName)
  }

  execFileSync(rceditPath, args, { stdio: 'inherit' })
  process.stdout.write(`[after-pack] patched ${path.basename(exePath)} icon and version resources\n`)
}
