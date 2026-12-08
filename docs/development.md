# 开发工作流

> 更新时间：2026-12-06  
> 适用版本：0.4.5  
> 配套文档：[桌面版交接文档](handover.md)、[桌面端实现方案](desktop.md)

这份文档是日常开发的“怎么做”：环境、命令、调试、打包、发布和常见故障。架构和模块职责见 [handover.md](handover.md)。

## 1. 环境准备

### 1.1 必需

| 工具 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | 22.12+，建议 24 | CI 使用 Node 24；README 写 22+ |
| pnpm | **10.15.0** | 不要用 pnpm 12 装桌面依赖，Windows 上会栈溢出 |
| Git | 任意较新版本 | 仓库同时有 SSH remote 和 upstream |
| Windows | 10/11 x64 | 桌面打包只在 Windows 验证；macOS/Linux 配置未验证 |

可选：

- Android：构建验证以 CI 为准（[android.yml](../.github/workflows/android.yml)，见 §3.3、§7.3）。只有需要在本机复现 CI 失败时，才装 JDK 21、Android SDK Platform 36、Build Tools 36.0.0 并配置 `ANDROID_HOME`。
- 本机安装包测试：Windows 桌面会话（不是纯无头会话），用于托盘/通知/安装器。

### 1.2 首次安装

```sh
corepack enable
corepack prepare pnpm@10.15.0 --activate

pnpm install --frozen-lockfile --node-linker=hoisted
```

为什么固定 `--node-linker=hoisted`：

- `electron-builder` 的 pnpm 收集器在 isolated 布局下会在 `.pnpm/...` 里找不到包；
- CI 的 Pages/Android/Windows 工作流全部使用 hoisted；
- 本地和 CI 必须一致，否则会出现“本地能构建、CI 找不到模块”。

如果 Electron 二进制没有安装：

```sh
node node_modules/electron/install.js
```

国内网络可临时设置：

```sh
# PowerShell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
pnpm install --frozen-lockfile --node-linker=hoisted
```

不要把这些镜像地址写进仓库默认配置。

### 1.3 安装失败排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `thread '<unknown>' ... overflowed its stack` | pnpm 12 在 Windows 安装大量包时栈溢出 | 改用 pnpm 10.15.0 |
| `ENOENT ... rename 'release\win-unpacked\electron.exe' -> 'DeepChat.exe'`，且 `node_modules/electron/dist` 为空 | pnpm 12 不读 `package.json` 的 `pnpm.onlyBuiltDependencies`，安装时跳过了 Electron 的 postinstall | `node node_modules/electron/install.js`（可先设 `ELECTRON_CACHE` 用本地缓存）后重新 `pnpm desktop:pack` |
| `ERR_PNPM_PACKAGE_MANAGER_REMOVE_MODULES_DIR` | 旧 `node_modules/.pnpm` 被占用或 ACL 异常 | 关闭占用进程；把 `node_modules` 改名备份后重装，不要直接删到一半 |
| 双击 `start.bat` 报「依赖安装失败」 | pnpm 12 不读 `package.json` 的 `pnpm.onlyBuiltDependencies`，只认 `pnpm-workspace.yaml` 的 `allowBuilds`；清单更新后会先跑 `pnpm install`，未放行的构建脚本（如 `electron-winstaller`）让安装以 `ERR_PNPM_IGNORED_BUILDS` 退出 | 在 `pnpm-workspace.yaml` 的 `allowBuilds` 里加对应包（仓库现为 electron / esbuild / electron-winstaller）。`start.ps1` 现在只警告、不阻断启动，依赖缺失时才真正退出 |
| `Module not found` 大量出现 | `node_modules` 被不完整安装破坏 | 用 pnpm 10 + hoisted 重装；参考 `node_modules.broken/` 的处理方式 |
| Electron 启动即崩 | 缺少 Electron 二进制，或 `%APPDATA%` 不可写 | 执行 `node node_modules/electron/install.js`；开发态设置 `DEEPCHAT_USER_DATA_DIR` |
| `spawn EPERM` | 受限终端/沙箱禁止子进程管道 | 在普通终端运行；DSH 下用 `danger-full-access`，不要改产品代码 |

`node_modules.broken/` 是历史备份目录，已被 `.gitignore` 忽略；确认新依赖可用后再自行删除。

## 2. 仓库约定

### 2.1 生成物与提交边界

不要提交：

- `node_modules/`、`node_modules.broken/`
- `dist/`、`desktop-dist/`、`release/`
- `.cache/`、`.pnpm-store*/`、`.tools/`
- `*.log`
- Android keystore / `keystore.properties`
- 任何 API Key、token、`.env`

可以提交：

- `pnpm-lock.yaml`
- `build/` 白名单文件：`icon.png`、`icon.ico`、`rcedit.exe`、`rcedit.LICENSE.txt`、`tray.png`、`trayTemplate.png`、`entitlements.mac.plist`
- `docs/` 下的文档

### 2.2 TypeScript 与 lint

- 两个 tsconfig：`tsconfig.json`（Web）和 `desktop/tsconfig.json`（main/preload/shared），必须分别检查。
- 严格模式开启：`noUnusedLocals`、`noUnusedParameters`、`noImplicitReturns`、`useUnknownInCatchVariables` 等。
- NodeNext 下相对导入要写 `.js` 后缀，即使源文件是 `.ts`/`.tsx`。
- oxlint 规则较严：禁止 `any`、非空断言、`console`（`src/` 内）、循环依赖、默认导出（配置文件的豁免除外）。
- 提交前跑 `pnpm format`，但要检查它是否改动了无关文件。

## 3. 日常开发

### 3.1 Web

```sh
pnpm dev        # rspack dev server，默认 http://localhost:8090
pnpm type
pnpm lint
pnpm build      # 输出 dist/
```

`rspack.config.ts` 默认把 `__API_ORIGIN__` 注入为 `https://api.deepseek.com`；需要本地代理时改 `createConfig({ apiOrigin, devServer })`，不要把代理地址提交进默认配置。

### 3.2 桌面开发

```sh
pnpm desktop:dev
```

`scripts/desktop-dev.mjs` 会：

1. 如果 `http://127.0.0.1:8090` 没启动，先启动 rspack dev server；
2. 用 esbuild 的 watch 模式构建 `desktop-dist/main.cjs` 和 `preload.cjs`；
3. 启动 Electron，加载 `DEEPCHAT_DEV_URL`（默认 `http://127.0.0.1:8090`）。

开发态行为：

- 主进程/preload 改动会重新构建，但 **Electron 不会自动重启**；改主进程后手动重启。
- 渲染层改动由 rspack HMR 处理。
- 默认 profile 在 `.cache/desktop-profile`。
- 默认跳过单实例锁，避免受限终端命名管道失败。
- 首次以 `0x80000003` 退出时，脚本自动用 `--no-sandbox --disable-gpu` 重试一次。

常用环境变量：

| 变量 | 作用 |
| --- | --- |
| `DEEPCHAT_DEV_URL` | 指定开发服务器地址 |
| `DEEPCHAT_ELECTRON_ARGS` | 追加 Electron 参数，例如 `--inspect=9229` |
| `DEEPCHAT_DEVTOOLS=1` | 自动打开 DevTools；打包版默认关闭 |
| `DEEPCHAT_DEBUG_LOG=1` | 主进程写 `electron-main.log` |
| `DEEPCHAT_USER_DATA_DIR` | 开发 profile 目录；必须是可写路径 |
| `DEEPCHAT_DISABLE_SINGLE_INSTANCE=1` | 跳过单实例锁，仅开发用 |

用生产构建预览桌面外壳：

```sh
pnpm build
pnpm desktop:build
pnpm desktop:start
```

`desktop:start` 会清掉继承的 `ELECTRON_RUN_AS_NODE`；如果 IDE/终端设置了这个变量，Electron 会退化成 Node，只执行脚本、不创建窗口。

### 3.3 Android

Android 的构建验证**以 CI 为准**：[`android.yml`](../.github/workflows/android.yml) 在推送 `main`、打 `v*` tag 或手动 dispatch 时，于 `ubuntu-latest` 上安装 JDK 21、SDK Platform 36、Build Tools 36.0.0，执行 `pnpm build` → `cap sync android` → `./gradlew assembleRelease`，上传 `deepchat-v<version>.apk`。

本机只做快速检查，能发现资源路径、插件注册、Capacitor 配置类问题：

```sh
pnpm build
pnpm android:sync
```

- 本机没有 JDK 21 + SDK 36 时不要跑 `./gradlew assembleRelease`：Gradle 会卡在下载发行版或在配置阶段报找不到 SDK。
- 推送后到 Actions 确认 `Android APK` 工作流通过，才算 Android 端验证完成；CI 失败时再按 §1.1 装齐本机工具链复现。
- 本地无签名配置时，Gradle 会用 debug 签名；只能自测，不能覆盖正式包。
- 正式签名材料只放在 GitHub Secrets，不要提交 `android/app/*.jks` 或 `android/keystore.properties`。
- `versionCode` 由 `package.json` 的 semver 推导；发版前先改 `version`。
- `cap sync` 会重写 `android/capacitor.settings.gradle`（Capacitor 插件路径），这是生成物；与当前改动无关时不要提交，用 `git checkout -- android/capacitor.settings.gradle` 还原。

## 4. 质量门禁

提交前至少：

```sh
pnpm type
pnpm type:desktop
pnpm lint
pnpm build
pnpm desktop:build
```

桌面相关改动再加：

```sh
pnpm desktop:pack
```

涉及窗口/托盘/通知/更新的改动，必须实际启动 Electron 验证。当前没有自动化测试框架；不要假设 `type`+`lint` 覆盖了运行时行为。

三端的验证口径：

- **Web**：`pnpm type`、`pnpm lint`、`pnpm build`。
- **桌面**：`pnpm type:desktop`、`pnpm desktop:build`；涉及打包/依赖时加 `pnpm desktop:pack`。注意 [`desktop.yml`](../.github/workflows/desktop.yml) 只在打 tag 或手动 dispatch 时运行，推送 `main` 不会验证安装包；想在不发版的情况下让 CI 验证桌面打包，用 `workflow_dispatch` 手动跑一次。
- **Android**：本机跑 `pnpm android:sync` 即可；APK 构建由 [`android.yml`](../.github/workflows/android.yml) 在每次推送 `main` 时完成，推送后确认该工作流通过（见 §3.3）。

### 4.1 手动回归矩阵（桌面）

| 场景 | 检查 |
| --- | --- |
| 启动 | `desktop:dev` 能打开窗口；生产 `app://deepchat/` 能加载 |
| 聊天 | 新建会话、流式回复、停止、重试、附件上传 |
| 落盘 | 流式中关窗，重开最后一段内容仍在 |
| 导出 | 系统保存对话框、取消、失败提示、ZIP 可被导入 |
| 托盘 | 开启关闭到托盘、关窗隐藏、托盘/快捷键恢复、退出 |
| 设置 | 修改后立即生效；重启后保留 |
| 通知 | 回复完成/失败、点击定位会话、关闭开关后不再弹 |
| 更新 | 安装版检查/下载/安装向导；便携版只检查新版本 |
| 外链 | `https` 进系统浏览器；`file:`/`javascript:` 被拦截 |

## 5. 调试

### 5.1 主进程日志

```sh
# PowerShell
$env:DEEPCHAT_DEBUG_LOG = "1"
pnpm desktop:dev
```

日志写到启动目录的 `electron-main.log`，包含启动、协议/网络桥注册、窗口加载、更新检查和异常。生产排障目前没有固定日志目录，这是已知 P4 项。

最小 Electron 探针：

```sh
pnpm desktop:probe
```

它会启动一个 640×400 的空白窗口，加载 `data:text/html`，把过程写到 `electron-probe.log`，1 秒后退出。用来区分“Electron 本身起不来”和“DeepChat 启动逻辑有问题”。

### 5.2 渲染层/主进程调试

```sh
# 渲染层 CDP（desktop:start 读取 DEEPCHAT_ELECTRON_ARGS，不转发 pnpm 的 -- 参数）
$env:DEEPCHAT_ELECTRON_ARGS = "--remote-debugging-port=9223"
pnpm desktop:start

# 主进程 inspector（需要和上一条同时用时，把参数写进同一个变量）
$env:DEEPCHAT_ELECTRON_ARGS = "--inspect=9229"
pnpm desktop:start
```

- 渲染层：`http://127.0.0.1:9223/json` 找 target，用 CDP `Runtime.evaluate`。
- 主进程：`chrome://inspect` 或 Node inspector 连接 9229；可在 console 里 `require('electron')` 检查 `BrowserWindow`、`Tray`、`globalShortcut`。
- 打包版默认关闭 DevTools；需要时设 `DEEPCHAT_DEVTOOLS=1`，验证完再关掉。

### 5.3 受限终端/沙箱

以下现象不是产品 bug，是终端沙箱限制：

| 现象 | 处理 |
| --- | --- |
| Electron 以 `0x80000003` 或 Mojo 管道 `拒绝访问 (0x5)` 退出 | 用普通桌面终端；DSH 下用 `danger-full-access` |
| 启动时 Electron 初始化 session 崩溃 | 把 `DEEPCHAT_USER_DATA_DIR` 指到工作区内 |
| 单实例锁命名管道失败 | 开发态 `DEEPCHAT_DISABLE_SINGLE_INSTANCE=1` |
| 安装版更新下载 `EPERM ... deepchat-updater\pending` | 把 `LOCALAPPDATA`/`APPDATA`/`TEMP` 指到工作区内再启动 |
| 保存对话框拒绝写 `Downloads` | 保存到工作区；这是沙箱令牌限制 |
| NSIS 报 `!tempfile: Unable to create temporary file!` | 把 `TEMP`/`TMP` 指到工作区内 |
| `git push` 报 `Access to the path '\\.\pipe\LOCAL\dotnet_…' is denied` | 沙箱不允许 git 子进程使用命名管道；用 `danger-full-access` 重试，不是 SSH/remote 配置问题 |

### 5.4 通知

测试环境可能 `Notification.isSupported() === false`，这时不会弹系统 toast。不要用 mock 结果代替发布验收；应在普通 Windows 桌面安装版上确认通知中心、点击跳转和关闭开关。

## 6. 打包

### 6.1 快速检查（不生成安装器）

```sh
pnpm desktop:pack
```

输出 `release/win-unpacked/`，可直接运行 `DeepChat.exe`。适合检查图标、asar 内容、版本和启动错误。

打包时 `afterPack` 钩子（`scripts/after-pack.cjs`）会用 `build/rcedit.exe` 给 `DeepChat.exe` 写入 `build/icon.ico` 和版本资源；这是安装版快捷方式图标与应用图标一致的关键。

### 6.2 生成安装包

```sh
# PowerShell：本机 NSIS 需要工作区内的临时目录
$env:TEMP = "$PWD\.cache\tmp"
$env:TMP = "$PWD\.cache\tmp"
$env:ELECTRON_BUILDER_CACHE = "$PWD\.cache\electron-builder"
pnpm desktop:dist
```

输出（版本号随 `package.json`）：

- `release/DeepChat-<version>-win-x64-setup.exe`
- `release/DeepChat-<version>-win-x64-portable.exe`
- `release/DeepChat-<version>-win-x64-setup.exe.blockmap`
- `release/latest.yml`

当前 0.4.3 安装包约 117 MB，portable 约 117 MB，属于可接受范围。

`package-desktop.mjs` 会在打包期间隐藏 `package.json.dependencies`，结束后恢复。打包失败后务必检查：

```sh
git diff -- package.json
```

如果 dependencies 为空，说明恢复逻辑被绕过；不要提交这个状态。历史 bug 已由 `fdb1152` 修复，但新增打包脚本改动时要保留 `try/finally`。

### 6.3 安装包/便携版手动验证

安装到隔离目录（不会污染系统安装）：

```powershell
$p = Start-Process -FilePath "release\DeepChat-0.4.3-win-x64-setup.exe" `
  -ArgumentList "/S", "/D=D:\Project\DeepSeekChat\DeepSeekChat\.cache\installed-deepchat" `
  -PassThru -Wait
$p.ExitCode
```

注意：`/D=` 必须是最后一个参数，路径不要加引号；某些终端下 `Start-Process -Wait` 可能挂起，可改用 .NET `ProcessStartInfo`（`UseShellExecute=false`）。

便携版：

```powershell
.\release\DeepChat-0.4.3-win-x64-portable.exe
```

验证点：版本、托盘、设置、导出、关窗落盘。便携版数据在 exe 同级 `data/`，删除该目录等于清空本地数据。

### 6.4 自动更新手动验证

需要两个版本：

1. 安装旧版（例如 0.4.0）到隔离目录。
2. 发布新版（例如 0.4.3），确认 GitHub `latest.yml` 指向新版。
3. 启动旧版，等待自动检查或点“检查更新”。
4. 确认下载、`update-downloaded`、安装向导、重启后版本变化。

受限终端下要重定向更新缓存目录：

```powershell
$env:LOCALAPPDATA = "$PWD\.cache\localappdata"
$env:APPDATA = "$PWD\.cache\appdata"
$env:TEMP = "$PWD\.cache\tmp"
$env:TMP = "$PWD\.cache\tmp"
```

注意：NSIS `oneClick:false`，`quitAndInstall()` 会打开安装向导，这是当前产品行为，不是失败。

## 7. 发布流程

### 7.1 发布前检查

- [ ] `package.json` 的 `version` 已提升。
- [ ] `README.md` / `README.zh-CN.md` 的下载链接和版本说明已更新。
- [ ] `docs/desktop.md` 的进度块、资产名、限制说明已更新。
- [ ] `pnpm type`、`type:desktop`、`lint`、`build`、`desktop:build` 全绿。
- [ ] `pnpm desktop:pack` 能启动；必要时本机安装一次。
- [ ] 推送后 `Android APK` 工作流通过；必要时手动 dispatch 桌面打包工作流（Android/桌面安装包的构建验证以 CI 为准）。
- [ ] 上一版本的自动更新路径已实测，或明确记录未测原因。
- [ ] 工作区没有不该提交的密钥、安装包、日志。

### 7.2 提交与打 tag

```sh
git status
git add <files>
git commit -m "feat(desktop): ..."
git push origin main

git tag -a v0.4.3 -m "DeepChat 0.4.3"
git push origin v0.4.3
```

当前仓库直接在 `main` 提交；多人协作时建议用 feature branch + PR，但仍要保持 tag 从已通过的 `main` 打出。

### 7.3 CI 与 Release

推送 tag 后：

- [`desktop.yml`](../.github/workflows/desktop.yml)（`Build Windows desktop`）构建 Windows 安装包并上传 artifact；tag 时用 `gh release create/upload` 附加资产。
- [`android.yml`](../.github/workflows/android.yml)（`Android APK`）构建 APK；tag 时附加 APK。
- [`pages.yml`](../.github/workflows/pages.yml)（`Deploy GitHub Pages`）在 `main` 推送时部署网页版。

触发范围不同，别把“推送了 main”当成三端都验证过：

- `pages.yml`、`android.yml` 在推送 `main` 时就会运行；其中 Android APK 构建成功即 Android 端验证通过。
- `desktop.yml` 只在 `v*` tag 或手动 `workflow_dispatch` 时运行。不发版但想验证桌面打包，到 Actions 手动触发一次。
- 三个工作流都固定 pnpm 10.15.0 + hoisted + Node 24，本地命令要与之对齐。

检查：

```sh
# 本地没有 gh 时，用网页打开 Actions/Release
https://github.com/Wrderly/DeepChat/actions
https://github.com/Wrderly/DeepChat/releases
```

Release 必须包含：

- `*-setup.exe`
- `*-portable.exe`
- `*.blockmap`
- `latest.yml`
- `deepchat-v<version>.apk`

`latest.yml` 缺失会导致安装版自动更新失效。

### 7.4 发布后

1. 用上一版本安装版走一次真实升级。
2. 更新 README 的下载链接（如果发布前没做）。
3. 给 Release 补一段人工发布说明；当前 CI 只生成 `Full Changelog`。
4. 记录已知限制（未签名、通知 toast、非静默安装）。
5. 如果自动更新有问题，优先发一个更高 patch 版本修复，不要移动已发布 tag。

### 7.5 回滚

- 代码回滚：`git revert` 后发新 patch，不要强推 `main`。
- Release 回滚：把有问题的 Release 标记为 pre-release，或发布一个更高版本；不要删除唯一可用的 `latest.yml`。
- 自动更新回滚：`latest.yml` 指向旧版本会被 electron-updater 视为降级并拒绝；正确做法是发一个包含修复的更高版本。

## 8. CI 说明

### 8.1 统一约束

- pnpm 10.15.0。
- `pnpm install --frozen-lockfile --node-linker=hoisted`。
- Node 24。
- Actions 固定 SHA（至少桌面工作流如此）；升级 action 时同步更新注释里的版本号。

### 8.2 常见 CI 失败

| 失败点 | 原因 | 修复 |
| --- | --- | --- |
| `Set up job` 找不到 action | action SHA 写错 | 用 `git ls-remote` 核对 tag 对应 SHA |
| `Install dependencies` 栈溢出 | pnpm 12 | 改 10.15.0 |
| `Module not found` | isolated/hoisted 不一致 | 加 `--node-linker=hoisted` |
| `winCodeSign` 符号链接失败 | Windows 权限 | `signAndEditExecutable:false`；exe 图标/版本资源由 `afterPack` + `build/rcedit.exe` 写入 |
| electron-builder 找不到 `@types/katex` | pnpm collector + hoisted | `package-desktop.mjs` 打包期间隐藏 dependencies |
| 缺 `GH_TOKEN` | 构建阶段尝试发布 | `--publish never`，发布交给 workflow |
| Pages/Android 安装失败 | 两个工作流仍用 pnpm 12 | 统一 10.15 + hoisted |
| Electron 下载失败 | 网络/缓存 | 显式 `node node_modules/electron/install.js`，设置 `ELECTRON_CACHE` |

### 8.3 查看构建日志

桌面工作流在 `Build installers` 步骤把输出 tee 到 `build-installers.log`，失败时用 `::error::` 打印最后一段。下载 artifact 或在 Actions 日志里搜索 `⨯` 定位 electron-builder 错误。

## 9. 常见改动怎么做

### 9.1 新增桌面设置项

1. `desktop/shared/ipc.ts`：`DesktopSettings` 加字段。
2. `desktop/main/settings.ts`：`DEFAULT_DESKTOP_SETTINGS` 和 `sanitizeSettings` 加字段。
3. `desktop/main/integration.ts`：在 `applyDesktopSettings()` 应用副作用（如果有）。
4. `desktop/preload/index.ts`：通常不需要改，`setDesktopSettings` 已透传。
5. `src/services/platform/desktop.ts`：同步类型。
6. `SettingsDialog.tsx` + `Settings.module.css` + `zh.ts`/`en.ts`：UI 和文案。
7. 验证持久化、重启恢复、关闭后行为。

### 9.2 新增 IPC 能力

按 [handover.md](handover.md) 第 7.2 节的六步执行，重点是：

- handler 校验 `isTrustedSender`；
- 事件监听返回取消订阅函数；
- 浏览器/Android 无桌面桥时安全降级；
- 两处同构类型同步。

### 9.3 修改自动更新

- 安装版逻辑在 `desktop/main/updates.ts`：`autoUpdater` 事件、手动检查、下载确认。
- 便携版逻辑在同文件 `checkPortableRelease()`：只查 GitHub API，不下载。
- 菜单/设置页只消费 `DesktopCheckResult`；不要在 UI 重复弹“无更新”对话框。
- 改完必须用真实“旧版→新版”流程验证，不能只看类型。

### 9.4 修改窗口/托盘/退出

- 关窗逻辑在 `desktop/main/window.ts` 的 `close` 事件。
- 托盘退出必须走 `integration.ts` 的 `quitApplication()`，先 flush 再 `beginQuit()`。
- 不要在 `window.ts` 直接 import `tray.ts`，会形成循环；用 `setCanHideToTray()` 注入。
- 修改后验证：关闭到托盘、托盘恢复、退出落盘、macOS 例外（如可测）。

### 9.5 升级 Electron / electron-builder

1. 查 Electron 版本与 Node/Chromium 兼容性。
2. 更新 `electron`、`electron-builder`、`electron-updater`。
3. 重新生成 lockfile，确保 `electron`/`esbuild` 的 postinstall 被允许。
4. 跑类型/lint/打包；检查 `app://`、网络桥、托盘、通知、自动更新。
5. 安装包大小和启动时间明显变化时，记录到发布说明。

## 10. 提交与协作

- 提交信息用现有前缀：`feat(desktop):`、`fix(desktop):`、`docs:`、`ci:`。
- 一个提交只做一件事；打包脚本/版本号/文档尽量分开。
- 提交前 `git status` 确认没有 `release/`、日志、密钥。
- 不要修改已发布 tag；修复走新 patch。
- 文档改动同步更新中英文 README（如果涉及用户可见行为）。

## 11. 快速排障表

| 现象 | 先检查 |
| --- | --- |
| 窗口打不开 | `desktop-dist/main.cjs` 是否存在；`ELECTRON_RUN_AS_NODE` 是否被清掉 |
| 页面白屏 | `app://deepchat/` 是否加载；CSP 是否拦截；`did-fail-load` 日志 |
| 请求失败/CORS | 是否走 `desktopFetch`；主进程网络桥是否注册；URL 是否 http/https |
| 流式中断 | 网络桥超时/大小限制；`AbortSignal` 是否传到主进程 |
| 关窗丢消息 | `__deepchatFlush` / `flushChatPersistence` 是否执行；3 秒超时是否触发 |
| 托盘点了没反应 | 图标是否存在；`closeToTray` 是否被回退为 false；主窗口是否被销毁 |
| 通知不弹 | `Notification.isSupported()`；窗口是否聚焦；设置是否关闭；sessionId 是否为空 |
| 更新检查失败 | `latest.yml` 是否存在；Release 是否 latest；GitHub API 是否可达 |
| 安装包启动报错 | 安装目录是否可写；portable 是否放在只读目录；asar 是否完整 |
| CI 打包失败 | 先看 `build-installers.log` 的 `⨯` 行；再核对 pnpm/hoisted/Electron dist |

---

改完流程或命令后，请同步更新本文件；不要只把命令留在终端历史里。
