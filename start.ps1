# 一键启动：检查 Node.js 与 pnpm、按需安装依赖、启动开发服务器，并在就绪后打开浏览器。
# 用法：双击仓库根目录的 start.bat，或在仓库根目录执行
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1
[CmdletBinding()]
param(
  # 起始端口；被占用时自动向后顺延
  [int]$Port = 8090,
  # 只启动服务，不打开浏览器
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$MinNodeVersion = [version]'22.12.0'

function Write-Step {
  param([string]$Text)
  Write-Host ''
  Write-Host "==> $Text" -ForegroundColor Cyan
}

function Stop-WithError {
  param([string]$Text)
  Write-Host ''
  Write-Host "[失败] $Text" -ForegroundColor Red
  exit 1
}

# 端口是否已被占用（本机回环连得上即视为占用）
function Test-PortOpen {
  param([int]$PortNumber)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $client.Connect('127.0.0.1', $PortNumber)
    return $true
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

Write-Step '检查运行环境'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Stop-WithError '未找到 Node.js。请先安装 Node.js 22.12 或更高版本：https://nodejs.org/'
}

# 读取 Node.js 版本：先直接捕获输出，再退回临时文件，都不行就跳过版本检查
$nodeVersion = $null
try {
  $rawVersion = (& node -p 'process.versions.node').Trim()
  if ($rawVersion) { $nodeVersion = [version]$rawVersion }
} catch {
  $nodeVersion = $null
}
if (-not $nodeVersion) {
  try {
    $versionFile = Join-Path ([IO.Path]::GetTempPath()) "chat-demo-node-version-$PID.txt"
    Start-Process -FilePath (Get-Command node).Source -ArgumentList '-p', 'process.versions.node' `
      -NoNewWindow -Wait -RedirectStandardOutput $versionFile
    if (Test-Path -LiteralPath $versionFile) {
      $nodeVersion = [version]((Get-Content -LiteralPath $versionFile -Raw).Trim())
      Remove-Item -LiteralPath $versionFile -ErrorAction SilentlyContinue
    }
  } catch {
    $nodeVersion = $null
  }
}
if ($nodeVersion -and $nodeVersion -lt $MinNodeVersion) {
  Write-Host "    当前 Node.js $nodeVersion，低于要求的 $MinNodeVersion，构建可能失败。" -ForegroundColor Yellow
} elseif ($nodeVersion) {
  Write-Host "    Node.js $nodeVersion"
} else {
  Write-Host '    Node.js 已安装'
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Write-Host '    未找到 pnpm，尝试通过 corepack 启用...'
  if (Get-Command corepack -ErrorAction SilentlyContinue) {
    & corepack enable pnpm
  }
  if (-not (Get-Command pnpm -ErrorAction SilentlyContinue) -and (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Host '    corepack 未启用成功，改用 npm 全局安装...'
    & npm install -g pnpm
  }
  if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    Stop-WithError '无法启用 pnpm：请手动执行 npm install -g pnpm 后重试。'
  }
}
Write-Host '    pnpm 就绪'

Write-Step '检查依赖'

$installedMarker = Join-Path $PSScriptRoot 'node_modules\.modules.yaml'
$needInstall = -not (Test-Path -LiteralPath $installedMarker)
if (-not $needInstall) {
  $installedAt = (Get-Item -LiteralPath $installedMarker).LastWriteTimeUtc
  foreach ($name in 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml') {
    $file = Join-Path $PSScriptRoot $name
    if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).LastWriteTimeUtc -gt $installedAt) {
      $needInstall = $true
    }
  }
}

if ($needInstall) {
  Write-Host '    依赖清单有更新，正在安装（可能需要几分钟）...'
  $installError = $null
  try {
    & pnpm install
  } catch {
    $installError = $_.Exception.Message
  }
  if ($LASTEXITCODE -ne 0) {
    # 已经装好的依赖通常仍可用：安装失败只提示，不阻断启动（否则脚本改动、pnpm 版本升级
    # 都会让一键启动直接失败）。首次运行（没有 node_modules）才真正退出。
    if (Test-Path -LiteralPath $installedMarker) {
      Write-Host '    [警告] 依赖安装失败，继续使用现有 node_modules 启动。' -ForegroundColor Yellow
      if ($installError) {
        Write-Host "    $installError" -ForegroundColor Yellow
      }
      Write-Host '    若启动后报模块缺失，请手动执行 pnpm install 查看原因。' -ForegroundColor Yellow
    } else {
      Stop-WithError '依赖安装失败：请检查网络或代理设置，然后重新运行。'
    }
  } else {
    # 安装成功后刷新标记时间，避免清单时间戳一直比标记新、每次启动都白跑一遍安装
    (Get-Item -LiteralPath $installedMarker).LastWriteTime = Get-Date
  }
} else {
  Write-Host '    依赖已安装'
}

Write-Step '准备端口'

$chosenPort = $Port
while ($chosenPort -lt $Port + 50 -and (Test-PortOpen -PortNumber $chosenPort)) {
  $chosenPort += 1
}
if ($chosenPort -ne $Port) {
  Write-Host "    端口 $Port 已被占用，改用 $chosenPort" -ForegroundColor Yellow
}
$url = "http://localhost:$chosenPort"

Write-Step '启动开发服务器'

if (-not $NoBrowser) {
  # 独立进程轮询端口，服务就绪后打开默认浏览器
  $opener = @"
`$deadline = (Get-Date).AddSeconds(180)
while ((Get-Date) -lt `$deadline) {
  `$client = New-Object System.Net.Sockets.TcpClient
  try {
    `$client.Connect('127.0.0.1', $chosenPort)
    Start-Process '$url'
    break
  } catch {
    Start-Sleep -Milliseconds 400
  } finally {
    `$client.Dispose()
  }
}
"@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($opener))
  $hostExe = (Get-Process -Id $PID).Path
  Start-Process -FilePath $hostExe -WindowStyle Hidden `
    -ArgumentList '-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', $encoded
}

Write-Host "    地址：$url" -ForegroundColor Green
Write-Host '    按 Ctrl+C 停止服务。'
Write-Host ''

# 交给 rspack 前台运行，Ctrl+C 可停止；其输出与退出码原样透传
$ErrorActionPreference = 'Continue'
& pnpm exec rspack serve -c rspack.config.ts --port $chosenPort
exit $LASTEXITCODE
