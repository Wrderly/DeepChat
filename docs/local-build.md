# 本地构建记录：Windows 桌面安装包

> 记录时间：2026-12-06  
> 适用版本：0.4.2  
> 代码状态：`main` @ `6dfdccc`（构建发生在提交前，工作树内容与提交一致）  
> 本机环境：Windows 10/11 x64；Node `v24.19.0`；pnpm `12.21.0`（实际值，见 §2）；Electron `45.5.0`；electron-builder `26.0.12`  
> 相关文档：[development.md](development.md)（通用开发/打包流程）、[handover.md](handover.md)（架构与发布）、[desktop.md](desktop.md)（桌面实现方案）

本文记录 **2026-12-06 在本机打 Windows 安装包** 的实际方法、步骤和踩坑。通用命令仍以 [development.md](development.md) §6 为准；这里补充“这次到底怎么跑通的”，以及哪些现象是环境限制、哪些是产品行为。

## 1. 结论

- 入口命令：`pnpm desktop:dist`
- 产物目录：`release/`
- 主要产物：`DeepChat-0.4.2-win-x64-setup.exe`（约 117 MB）、`DeepChat-0.4.2-win-x64-portable.exe`（约 117 MB）、`latest.yml`、`.blockmap`、`win-unpacked/`
- 安装包 **未签名**；SmartScreen 可能拦截，首次运行需用户确认
- 本次主要问题：DSH 沙箱 `spawn EPERM`、NSIS 资源下载超时、本机 pnpm 布局与文档建议不一致、安装器“DeepChat 无法关闭”提示
- 构建成功不代表本机 pnpm 12 + isolated 被项目支持；干净环境仍按 pnpm 10.15.0 + hoisted 安装

## 2. 环境与前提

| 项 | 仓库建议 | 本次实际 |
| --- | --- | --- |
| Node.js | 22.12+，建议 24 | v24.19.0 |
| pnpm | 10.15.0 + `--node-linker=hoisted` | 12.21.0 + isolated（见下） |
| Electron | 45.5.0 | 45.5.0 |
| electron-builder | 26.0.12 | 26.0.12 |
| rspack / esbuild | 2.0.2 / 0.28.2 | 同仓库版本 |
| 系统 | Windows 10/11 x64 桌面会话 | Windows x64 桌面会话 |

### 2.1 关于 pnpm 布局的实际情况

本次 `pnpm -v` 为 `12.21.0`，`node_modules/.modules.yaml` 显示：

```yaml
nodeLinker: isolated
packageManager: pnpm@12.21.0
```

这与仓库推荐的 **pnpm 10.15.0 + hoisted** 不一致。打包仍然成功，原因是：

- `dist/` 和 `desktop-dist/` 已经由 rspack / esbuild 打成自包含文件；
- `scripts/package-desktop.mjs` 在打包期间临时清空 `package.json.dependencies`，electron-builder 不需要再收集 `node_modules`。

**不要把这套布局当成新环境的标准做法。** 干净安装或 CI 必须按 [development.md](development.md) §1.2 执行：

```sh
corepack enable
corepack prepare pnpm@10.15.0 --activate
pnpm install --frozen-lockfile --node-linker=hoisted
```

pnpm 12 在 Windows 上安装大量包可能栈溢出；electron-builder 的 pnpm collector 也不适合 isolated 布局。本次只是复用已装好的依赖。

### 2.2 其他前提

- `node_modules/electron/dist/electron.exe` 存在；缺失时执行 `node node_modules/electron/install.js`。
- 能访问 GitHub（electron-builder/NSIS 资源）；国内网络可临时设置镜像，见 §3.3。
- `release/`、`dist/`、`desktop-dist/` 都是构建产物，已在 `.gitignore` 中，不要提交。
- 用 `desktop:pack` 或 `desktop:dist` 重新打包前，关闭从 `release/win-unpacked/` 启动的 DeepChat；安装版在 `Program Files` 中运行一般不会锁住 `release/`，但 `win-unpacked/DeepChat.exe` 会。

## 3. 构建前

### 3.1 安装依赖（干净环境）

```sh
corepack enable
corepack prepare pnpm@10.15.0 --activate
pnpm install --frozen-lockfile --node-linker=hoisted
```

如果 Electron 二进制没有下载：

```sh
node node_modules/electron/install.js
```

### 3.2 质量门禁

```sh
pnpm type          # Web tsc
pnpm type:desktop  # main/preload/shared tsc
pnpm lint          # oxlint src desktop rspack.config.ts scripts
pnpm build         # dist/
```

本次结果：以上命令全部通过；`pnpm lint` 为 0 warnings / 0 errors（171 files）。仓库没有自动化测试框架，`type` + `lint` 不覆盖运行时行为，窗口/托盘/通知/安装器仍需手动验证（见 [development.md](development.md) §4.1）。

### 3.3 环境变量（PowerShell）

本次实际使用了 NSIS 资源镜像来解决下载超时：

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
```

建议同时把临时目录和缓存指到工作区，避免 NSIS 的 `!tempfile` 错误和权限问题：

```powershell
$env:TEMP = "$PWD\.cache\tmp"
$env:TMP = "$PWD\.cache\tmp"
$env:ELECTRON_BUILDER_CACHE = "$PWD\.cache\electron-builder"
```

这些镜像/路径是环境变量，不要写进 `electron-builder.yml` 或提交到仓库。

### 3.4 关闭占用

- 关闭从 `release/win-unpacked/` 启动的 DeepChat。
- 如果只是打安装包、不重写 `win-unpacked`，已安装的 DeepChat 可以继续运行；但安装新包前仍需退出应用，否则安装器会弹“DeepChat 无法关闭”（见 §5.7）。
- 确认 `package.json` 没有未提交的依赖改动：

```sh
git diff -- package.json
```

正常应为空。

## 4. 构建

### 4.1 一键打包

```powershell
$env:TEMP = "$PWD\.cache\tmp"
$env:TMP = "$PWD\.cache\tmp"
$env:ELECTRON_BUILDER_CACHE = "$PWD\.cache\electron-builder"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
pnpm desktop:dist
```

`pnpm desktop:dist` 会依次执行：

1. `node scripts/build-web.mjs`：删除 `dist/`，用 rspack 以 production 构建渲染层；
2. `node scripts/build-desktop.mjs`：删除 `desktop-dist/`，用 esbuild 打包 `desktop/main/index.ts` → `desktop-dist/main.cjs`、`desktop/preload/index.ts` → `desktop-dist/preload.cjs`；
3. `electron-builder --config electron-builder.yml --publish never`：生成 `release/` 下的 NSIS 安装包和 portable。

只做快速检查、不生成安装器：

```sh
pnpm desktop:pack
```

输出 `release/win-unpacked/`，可直接运行 `DeepChat.exe` 检查启动、图标、asar 内容和版本。

### 4.2 分解执行（排查时用）

```sh
pnpm build
pnpm desktop:build
pnpm desktop:pack   # 或 pnpm desktop:dist
```

`package-desktop.mjs` 在调用 electron-builder 前会把 `package.json.dependencies` 临时改为 `{}`，并在 `finally` 中恢复原文。这是为了绕过 electron-builder 的 pnpm collector 在 hoisted 布局下查找 `.pnpm/...` 失败的问题。

**不要在这个过程中强制结束进程。** 如果构建失败，先检查：

```sh
git diff -- package.json
```

若 `dependencies` 为空，说明恢复逻辑被绕过；不要提交这个状态，把 `package.json` 还原后重跑。

### 4.3 afterPack：图标和版本资源

`electron-builder.yml` 设置了：

```yaml
win:
  signAndEditExecutable: false
```

因此 electron-builder 不会走 `winCodeSign`（避免其 macOS dylib 符号链接在 Windows 上解压失败），也不会做代码签名。`afterPack` 钩子 `scripts/after-pack.cjs` 会用仓库内的 `build/rcedit.exe` 给 `DeepChat.exe` 写入：

- `build/icon.ico` 应用图标；
- `ProductName`、`FileDescription`、`FileVersion`、`ProductVersion`、`CompanyName`、`LegalCopyright` 等 PE 版本资源。

这一步只改资源，不涉及签名。安装版快捷方式图标与应用图标一致依赖这个钩子。

### 4.4 本次产物

| 文件 | 大小（字节） | SHA-256 |
| --- | ---: | --- |
| `release/DeepChat-0.4.2-win-x64-setup.exe` | 117,191,230 | `E5B8A88710AFC82C197DCE358302B06FB7757880D046A63BD3B63BF1204C86B1` |
| `release/DeepChat-0.4.2-win-x64-portable.exe` | 116,927,715 | `DEBB9548B4483B30D7C49AA11F819CADC54C8848E5A845D4227ADEA8D2B385AF` |
| `release/DeepChat-0.4.2-win-x64-setup.exe.blockmap` | 124,190 | — |
| `release/latest.yml` | 361 | — |

`latest.yml` 中安装包的 SHA-512：

```text
S4t0olJeOcosUiKx8UECNi6o9TzO0l+1QbIXkTIq7SCXvfNTlWh6heCFW8k1fKMHAyXPZPrlxaAftkMYdEEwXw==
```

版本号来自 `package.json` 的 `version`；本次为 `0.4.2`。构建时间约 2026-12-06 15:25（本机时区）。

## 5. 本次遇到的问题

### 5.1 DSH 沙箱下 `spawn EPERM`

**现象**：在 DSH 的 `workspace-write` 沙箱里执行 `pnpm desktop:dist`，electron-builder 阶段报 `spawn EPERM`，堆栈里能看到 `isPnpmProjectHoisted`。

**原因**：沙箱禁止子进程使用管道；electron-builder 需要 `spawn` pnpm 来检查依赖布局。

**处理**：在普通 Windows 桌面终端运行；在 DSH 中用 `danger-full-access` 重试同一条命令。不要为此改产品代码。

**结论**：环境限制，不是构建脚本 bug。重试后构建继续。

### 5.2 NSIS 资源下载超时

**现象**：electron-builder 在准备 NSIS 时卡住/失败，下载 `nsis-resources-3.4.1.7z` 超时。

**原因**：从 GitHub 下载资源受网络影响。

**处理**：设置 `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/` 后重跑；必要时清空或重设 `ELECTRON_BUILDER_CACHE`。不要把镜像地址写进仓库默认配置。

**结论**：重跑成功。

### 5.3 pnpm 版本/布局与文档不一致

**现象**：`pnpm -v` 为 `12.21.0`，`node_modules/.modules.yaml` 为 `isolated`；仓库文档要求 `10.15.0 + hoisted`。

**原因**：本机依赖是历史安装，本次没有重装。

**处理**：本次复用现有依赖完成打包；换机、清空 `node_modules` 或改依赖后，必须按 §3.1 用 pnpm 10.15.0 + hoisted 重装。

**结论**：构建成功不代表 pnpm 12 + isolated 被支持；不要把这套布局复制到 CI。

### 5.4 `package.json` 依赖被临时清空

**现象**：打包期间 `package.json.dependencies` 变为 `{}`。

**原因**：`package-desktop.mjs` 的兼容处理，用于绕过 electron-builder 的 pnpm collector。

**处理**：不要中途 kill；构建结束后检查 `git diff -- package.json`。脚本的 `try/finally` 会恢复原文；若失败路径绕过了恢复，手动还原后再提交。

**结论**：本次构建后 `git diff -- package.json` 为空，恢复成功。

### 5.5 `oxfmt` 的 `spawn EPERM`

**现象**：在沙箱里执行格式化时报 `Failed to setup external formatter. Error: spawn EPERM`。

**原因**：oxfmt 需要启动外部 formatter 子进程，沙箱不允许。

**处理**：在普通终端执行 `pnpm format`，并检查它是否改动了无关文件；本次没有在沙箱内完成格式化。这不是打包失败。

### 5.6 开发服务器 8090 端口冲突

**现象**：本机 `127.0.0.1:8090` 被本地 LLM 服务占用；`pnpm dev` / `pnpm desktop:dev` 默认也用 8090。

**处理**：直接 `pnpm desktop:start` 加载已构建的 `dist/` + `desktop-dist/`；或临时改 rspack devServer 端口，但不要提交默认配置。

**结论**：与打包无关，但本地调试时容易撞上。

### 5.7 安装器提示“DeepChat 无法关闭”

**现象**：安装到约 40% 时弹出：

```text
DeepChat 无法关闭。
请手动关闭它，然后单击重试以继续。
```

**原因**：NSIS 的 `CHECK_APP_RUNNING` 在安装前会先 `taskkill`，再 `/f` 强杀；两次都失败才弹这个框。常见情况：

- 窗口关了，但 Electron 还有后台/子进程，或退出前 3 秒的 flush 还没结束；
- DeepChat 以管理员身份启动（例如从管理员安装器直接拉起），而这个安装包是 `perMachine: false` 的按用户安装、普通权限，Windows 不允许它杀高权限进程。electron-builder 的 NSIS 模板也专门注释了 “App likely running with elevated permissions”。

**处理**：

1. 任务管理器（需要时以管理员身份）结束所有 `DeepChat.exe`，再点“重试”；
2. 或右键安装包 → **以管理员身份运行**；
3. 或重启后先安装、再打开 DeepChat；
4. 或直接用 portable 版，不需要关闭已安装的应用。

**结论**：不是构建失败，是安装前的进程检查。本次用户的两份 `desktop.json`（`%APPDATA%\DeepChat`、`%APPDATA%\deepchat`）中 `closeToTray` 都是默认 `false`，所以不是“关闭到托盘”设置导致的。

## 6. 验证

本次实际执行并通过：

| 检查 | 结果 |
| --- | --- |
| `pnpm type` | 通过 |
| `pnpm type:desktop` | 通过（2026-12-06） |
| `pnpm lint` | 0 warnings / 0 errors，171 files |
| `pnpm build` | 通过，输出 `dist/` |
| `pnpm desktop:dist` | 通过，输出 §4.4 的产物 |
| `git diff -- package.json` | 空，依赖已恢复 |

额外检查：

- `release/win-unpacked/resources/app.asar` 已确认包含本次 provider 改动（`authRequired` 等）。
- `latest.yml` 的 `sha512` 与 setup 文件一致（值见 §4.4）。
- 可用 `release/win-unpacked/DeepChat.exe` 做一次启动/聊天/附件/托盘手动检查；安装器的手动安装验证见 [development.md](development.md) §6.3。
- 安装包未签名，SmartScreen 提示是预期行为；不要把它当成打包失败。

## 7. 复现清单

- [ ] Node 22.12+（建议 24）；pnpm 10.15.0 + hoisted
- [ ] `pnpm install --frozen-lockfile --node-linker=hoisted`
- [ ] `node_modules/electron/dist/electron.exe` 存在，否则 `node node_modules/electron/install.js`
- [ ] `pnpm type`、`pnpm type:desktop`、`pnpm lint`、`pnpm build` 通过
- [ ] 关闭从 `release/win-unpacked/` 启动的 DeepChat
- [ ] 设置 `TEMP` / `TMP` / `ELECTRON_BUILDER_CACHE`；网络受限时设置 `ELECTRON_BUILDER_BINARIES_MIRROR`
- [ ] `pnpm desktop:dist`（快速检查用 `pnpm desktop:pack`）
- [ ] 确认 `git diff -- package.json` 为空
- [ ] 校验 `release/` 产物大小、`latest.yml`、SHA-256/SHA-512
- [ ] 在普通 Windows 桌面手动启动 `win-unpacked` 或安装一次

## 8. 相关文档

- [development.md](development.md)：环境、日常命令、质量门禁、完整打包/发布/排障流程
- [handover.md](handover.md)：桌面版架构、模块职责、发布边界
- [desktop.md](desktop.md)：桌面端实现方案
- [model-providers.md](model-providers.md)：模型提供商、`authRequired` 与无 Key 服务
- [deepseek-web-prompt.md](deepseek-web-prompt.md)：官方网页版提示词组织与 `latest_reminder` 时间注入
- [README.md](../README.md)：用户安装与构建入口（英文）
