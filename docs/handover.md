# DeepChat 桌面版交接文档

> 更新时间：2026-12-06  
> 适用版本：0.4.3  
> 读者：接手维护、发布和排障的人  
> 设计长文：[desktop.md](desktop.md)。本文只保留接手所需的结论、边界和操作入口；具体实现细节以代码和设计长文为准。

## 1. 一句话概括

DeepChat 是一个**本地优先**的聊天客户端：会话和附件保存在本机 IndexedDB，设置和 API Key 保存在 localStorage，浏览器/桌面壳直接调用模型服务，不需要自建后端。同一套 React 前端同时服务三种形态：

| 形态 | 入口 | 当前状态 |
| --- | --- | --- |
| Web | `dist/`，由 rspack 构建 | 稳定，GitHub Pages 自动部署 |
| Android | Capacitor 壳 `android/` | 稳定，构建可侧载 APK |
| Windows 桌面 | Electron 壳 `desktop/` | v0.4.3 已发布，未签名，NSIS + portable |
| macOS / Linux 桌面 | electron-builder 配置已写 | 未构建、未验证、未发布 |

当前版本为 **0.4.3**，Windows 安装包发布在 [GitHub Release](https://github.com/Wrderly/DeepChat/releases/tag/v0.4.3)。仓库是 public 的 `Wrderly/DeepChat`，fork 自 `deepseek-ai/chat-demo`。

## 2. 当前完成度

### 2.1 已完成

- Web 聊天、模型提供商、流式回复、附件、Markdown/KaTeX/Mermaid、历史导入导出。
- Android 返回键、分享、相册/相机、录音权限和构建发布。
- Electron 窗口、`app://deepchat/` 生产承载、CSP、主进程网络桥、SSE、Abort、FormData 上传。
- 原生保存对话框、分块写盘、关窗/退出前等待会话落盘。
- 托盘、关闭到托盘、开机启动、全局快捷键、桌面设置分组、菜单命令。
- 系统通知：回复完成/失败、点击通知定位会话、设置中可关闭。
- 会话状态栏：生成速度、累计 Token、缓存命中率、上下文占用；输入区底部常驻，移动端预留高度。
- 安装版自动更新：检查、下载、`update-downloaded`、`quitAndInstall()`。
- 便携版：隐藏仅安装版设置，保留“检查新版本”（只打开 GitHub 下载页，不自动替换）。
- Windows CI 打包、GitHub Release 上传、Pages/Android CI 回归修复。

### 2.2 未完成 / 明确降级

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 系统通知真实 toast | 待普通 Windows 确认 | 测试环境 `Notification.isSupported()` 为 `false`，逻辑已用 mock 验证 |
| 启动最小化 | 未实现 | 已降级到 P4，不阻塞 0.4.1 |
| 日志目录 | 未实现 | 目前只有 `DEEPCHAT_DEBUG_LOG=1` 写当前工作目录 |
| 主进程菜单/托盘 i18n | 未实现 | 主进程文案固定中文，渲染层已有中英文 |
| 自动化测试 | 未建立 | 没有测试框架；目前依赖类型检查、lint 和手动矩阵 |
| exe 图标/版本元数据 | 未补 | `signAndEditExecutable:false` 的代价，见 8.2 |
| macOS / Linux 安装包 | 未构建 | 配置保留，未做签名/公证/桌面环境验证 |
| safeStorage / 代理认证 / 深链 / 崩溃恢复 | 未实现 | P4/P5 候选，见第 11 节 |

## 3. 技术栈

| 层 | 选择 | 版本/说明 |
| --- | --- | --- |
| UI | React + TypeScript | React 18.3.1，TypeScript 7.0.2，严格模式 |
| 状态 | Zustand | 4.4.7 |
| 本地数据 | IndexedDB + localStorage | `idb` 8.0.3；库名 `deepchat` |
| Web 构建 | rspack | 2.0.2；`scripts/build-web.mjs` 包一层，兼容 Windows |
| 桌面主进程构建 | esbuild | 0.28.2；输出 `desktop-dist/main.cjs`、`preload.cjs` |
| 桌面运行时 | Electron | 45.5.0 |
| 打包/更新 | electron-builder / electron-updater | 26.0.12 / 6.6.2 |
| Android | Capacitor | 8.6.2 |
| Lint/格式 | oxlint / oxfmt | 1.63.0 / 0.48.0 |
| 包管理 | pnpm | **10.15.0 + hoisted**，不要用 pnpm 12 装桌面依赖 |

README 写的是 Node.js 22+；CI 实际使用 Node 24。桌面本机开发建议 Node 22.12+ 或 24，并与 CI 的 pnpm 版本保持一致。

## 4. 仓库地图

| 路径 | 作用 |
| --- | --- |
| `src/` | React 前端：`app/` 壳、`components/` UI、`services/` 业务与存储、`i18n/` 文案 |
| `desktop/` | Electron 主进程、preload、共享 IPC 类型 |
| `scripts/` | Web/桌面构建、开发启动、打包、诊断脚本 |
| `.github/workflows/` | Pages、Android、Windows 桌面、Android keystore 生成 |
| `docs/` | 设计长文与交接文档 |
| `build/` | 图标、托盘图标、macOS entitlements；只跟踪白名单文件 |
| `android/` | Capacitor 安卓工程 |
| `dist/` | Web 构建产物（忽略） |
| `desktop-dist/` | Electron main/preload bundle（忽略） |
| `release/` | electron-builder 产物（忽略） |
| `electron-builder.yml` | Windows/macOS/Linux 打包配置 |
| `rspack.config.ts` | Web 构建、开发服务器、API origin 注入 |
| `capacitor.config.ts` | Android 壳配置，`webDir: dist`，WebView 从 `https://localhost` 加载 |

需要重点认识的源码：

- [`src/services/api/client.ts`](../src/services/api/client.ts)：所有模型请求的入口；桌面端在这里切到 `desktopFetch`。
- [`src/services/platform/desktop.ts`](../src/services/platform/desktop.ts)：渲染侧桌面桥适配和类型。
- [`src/services/chat/store.ts`](../src/services/chat/store.ts)：聊天状态、持久化队列、`flushChatPersistence()`、通知触发点。
- [`src/services/chat/db.ts`](../src/services/chat/db.ts)：IndexedDB 读写。
- [`desktop/main/index.ts`](../desktop/main/index.ts)：主进程启动顺序。
- [`desktop/shared/ipc.ts`](../desktop/shared/ipc.ts)：主进程/preload 的 IPC 契约。
- [`desktop/preload/index.ts`](../desktop/preload/index.ts)：`contextBridge` 暴露面，必须保持最小。
- [`scripts/package-desktop.mjs`](../scripts/package-desktop.mjs)：打包入口和两个历史兼容处理。

## 5. 运行时架构

### 5.1 进程与数据流

```text
React renderer (sandboxed)
        │  window.deepchatDesktop (preload, contextBridge)
        ▼
Electron main process
  ├─ app://deepchat/ 静态资源 + CSP
  ├─ net.request 网络桥（模型 API、SSE、上传）
  ├─ 原生保存对话框 / 分块写盘
  ├─ 托盘、菜单、快捷键、通知、单实例
  └─ electron-updater / GitHub Releases 查询
```

渲染进程**没有** Node 权限：`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`。所有原生能力都必须经过 preload 的显式方法。

### 5.2 页面承载

- 生产环境加载 `app://deepchat/`，不是 `file://`，也不是本地 HTTP 服务。
- `app://` 在 `app.ready` 之前注册为 `standard + secure`，因此 IndexedDB、localStorage、`getUserMedia` 都能在安全上下文使用。
- HTML 响应动态计算内联脚本 hash 并写入 CSP，不使用 `unsafe-inline`；静态资源按扩展名设置 MIME 和缓存头。
- 主进程只信任 `app://deepchat/` 和开发服务器 `http://127.0.0.1:8090/`、`http://localhost:8090/`（见 [`desktop/main/trust.ts`](../desktop/main/trust.ts)）。

### 5.3 网络桥

模型请求在桌面端不直接用渲染进程的 `fetch`，而是：

1. `client.ts` 的 `request()` 检测到 `isDesktop()`，调用 `desktopFetch()`。
2. `desktopFetch` 把请求头、方法、正文分片通过 IPC 交给主进程。
3. 主进程用 Chromium `net.request` 发请求，把响应头/数据块/结束/错误回传。
4. 渲染侧重新组装成标准 `Response`，保持 `SSE`、`AbortSignal` 和 `FormData` 语义。

关键限制（见 [`desktop/main/netBridge.ts`](../desktop/main/netBridge.ts)）：

- 最多 16 个并发请求；
- 请求体/普通响应上限 128 MB，SSE 响应上限 256 MB；
- 正文按 4 MB 切片，IPC 侧有背压 ack；
- 首包超时 120 秒，空闲超时 600 秒；
- 只允许 `http/https`，拒绝 `file:`、`javascript:`、`data:` 等危险协议。

### 5.4 本地数据与落盘

- localStorage：设置、提供商列表、API Key，键名前缀 `deepchat:`；提供商列表在 `deepchat:providers`。
- IndexedDB：库名 `deepchat`，会话、消息分支、附件原件。
- 状态更新先写 Zustand，再由持久化队列异步写 IndexedDB；写失败会记录错误并允许重试。
- 关窗/退出前主进程执行 `window.__deepchatFlush()`，渲染层调用 `flushChatPersistence()`；最多等待 3 秒，避免无限阻塞退出。
- 桌面窗口状态和桌面设置保存在 `userData/desktop.json`，不是 localStorage。

### 5.5 启动顺序（简化）

1. `registerAppScheme()`：必须在 ready 前注册 `app://`。
2. 处理 portable（`PORTABLE_EXECUTABLE_DIR` → `<exe>/data`）或开发 profile（`DEEPCHAT_USER_DATA_DIR`）。
3. 请求单实例锁；开发态可用 `DEEPCHAT_DISABLE_SINGLE_INSTANCE=1` 跳过。
4. `app.whenReady()`：设置 AppUserModelID、权限处理、协议、网络桥、文件保存。
5. 动态加载 `menu.ts`、`window.ts`，创建窗口并加载 `app://deepchat/` 或开发 URL。
6. 动态加载 `updates.ts`、`integration.ts`，初始化自动更新、托盘、快捷键、IPC。
7. 关窗：先判断退出/托盘，再 flush 后销毁；托盘“退出”走 `quitApplication()`，先 flush 再 `app.quit()`。

## 6. 桌面源码职责

| 文件 | 职责 |
| --- | --- |
| [`desktop/main/index.ts`](../desktop/main/index.ts) | 启动、单实例、portable/dev 数据目录、权限、模块装配 |
| [`desktop/main/window.ts`](../desktop/main/window.ts) | BrowserWindow、`app://`/dev URL 加载、关窗 flush、外链拦截、窗口状态 |
| [`desktop/main/protocol.ts`](../desktop/main/protocol.ts) | `app://` 协议、MIME、缓存头、CSP hash、路径逃逸防护 |
| [`desktop/main/netBridge.ts`](../desktop/main/netBridge.ts) | `net.request` 桥、并发/大小/超时/背压/错误映射 |
| [`desktop/main/fileSave.ts`](../desktop/main/fileSave.ts) | 保存对话框、分块写文件、取消/失败处理 |
| [`desktop/main/settings.ts`](../desktop/main/settings.ts) | `desktop.json`、窗口状态、桌面设置默认值与合并写 |
| [`desktop/main/integration.ts`](../desktop/main/integration.ts) | 设置应用、托盘、开机启动、全局快捷键、IPC handler |
| [`desktop/main/tray.ts`](../desktop/main/tray.ts) | 托盘创建/销毁、菜单、失败回退 |
| [`desktop/main/menu.ts`](../desktop/main/menu.ts) | 自定义文件/编辑/视图/窗口菜单与命令 |
| [`desktop/main/commands.ts`](../desktop/main/commands.ts) | 向 renderer 发送命令、聚焦/恢复窗口、打开会话 |
| [`desktop/main/notifications.ts`](../desktop/main/notifications.ts) | 回复通知、聚焦抑制、点击打开会话 |
| [`desktop/main/updates.ts`](../desktop/main/updates.ts) | electron-updater、便携版 GitHub 查询、手动检查 |
| [`desktop/main/appState.ts`](../desktop/main/appState.ts) | `isQuitting()` / `beginQuit()` |
| [`desktop/main/trust.ts`](../desktop/main/trust.ts) | 可信 URL/发送方判断 |
| [`desktop/preload/index.ts`](../desktop/preload/index.ts) | `window.deepchatDesktop` 暴露面 |
| [`desktop/shared/ipc.ts`](../desktop/shared/ipc.ts) | IPC 类型契约 |
| [`desktop/shared/constants.ts`](../desktop/shared/constants.ts) | `app://deepchat` 常量 |

## 7. IPC 契约与新增能力

### 7.1 现有通道

| 通道 | 方向 | 用途 |
| --- | --- | --- |
| `net:begin` / `net:chunk` / `net:end` / `net:abort` | invoke + send | 网络桥 |
| `net:event` | main → renderer | 响应头/数据/结束/错误 |
| `file:save-begin` / `file:save-chunk` / `file:save-end` / `file:save-abort` | invoke + send | 原生保存 |
| `desktop:info` | invoke | 版本、设置、快捷键状态、能力 |
| `desktop:set-settings` | invoke | 写入并立即应用设置 |
| `desktop:open-data-dir` | invoke | 打开 `userData` |
| `desktop:check-updates` | invoke | 手动检查更新 |
| `desktop:notify` | send | 渲染层请求发通知 |
| `desktop:command` | main → renderer | 新建会话/设置/切换侧栏 |
| `desktop:open-session` | main → renderer | 通知点击后打开会话 |

### 7.2 新增一个桌面能力的顺序

不要只改其中一层，否则类型检查或运行时会对不上：

1. **共享类型**：在 [`desktop/shared/ipc.ts`](../desktop/shared/ipc.ts) 定义 payload/返回值和 `DesktopBridge` 方法。
2. **主进程**：在 [`desktop/main/integration.ts`](../desktop/main/integration.ts) 注册 handler；必须用 `isTrustedSender(event.sender)` 校验。需要窗口/托盘/设置时，调用 `commands.ts`、`window.ts` 等现有模块，不要在 handler 里重复实现。
3. **preload**：在 [`desktop/preload/index.ts`](../desktop/preload/index.ts) 增加最小转发；事件监听必须返回取消订阅函数。
4. **渲染侧类型/适配**：在 [`src/services/platform/desktop.ts`](../src/services/platform/desktop.ts) 增加同构类型和 `window.deepchatDesktop?.` 可选调用；浏览器/Android 必须安全降级。
5. **UI/业务**：在 `src/app/` 或 `src/components/` 接入；文案走 `src/i18n/zh.ts` / `en.ts`。
6. **验证**：`pnpm type`、`pnpm type:desktop`、`pnpm lint`、`pnpm build`、`pnpm desktop:build`；涉及窗口/托盘/通知的再跑一次 Electron 手动验证。

### 7.3 约定

- 主进程只信任可信 origin；不要为了方便把 `isTrustedSender` 去掉。
- 事件监听（`onCommand`、`onOpenSession`、`onNetEvent`）必须清理，避免 React 热更新后重复触发。
- 大正文不要一次性 IPC；沿用 4 MB 分片和 ack 背压。
- 渲染层不要直接 `require`/`fs`；所有文件能力走 `file:save-*`。
- `desktop/shared/ipc.ts` 与 `src/services/platform/desktop.ts` 是两份同构类型，改动必须同步。

## 8. 构建、发布与更新

### 8.1 本地命令

```sh
corepack pnpm@10.15.0 install --frozen-lockfile --node-linker=hoisted
pnpm type
pnpm type:desktop
pnpm lint
pnpm build
pnpm desktop:build
pnpm desktop:pack   # release/win-unpacked，便于快速检查
pnpm desktop:dist   # NSIS + portable
```

详细步骤和 Windows 本机限制见 [development.md](development.md)。

### 8.2 关键打包取舍

- `electronDist: node_modules/electron/dist`：CI 先显式执行 `node node_modules/electron/install.js`，避免 electron-builder 再次下载。
- `win.signAndEditExecutable:false`：未购买代码签名证书，同时绕过 `winCodeSign` 解压时创建 macOS dylib 符号链接失败的问题。代价是 `DeepChat.exe` 保留 Electron 默认图标和 ProductVersion。
- `win.verifyUpdateCodeSignature:false`：只校验 `latest.yml` 的 SHA-512，不做 Windows 代码签名校验。
- `scripts/package-desktop.mjs` 在打包期间临时把 `package.json.dependencies` 置空，绕过 electron-builder 的 pnpm collector 在 hoisted 布局下查找 `.pnpm/...` 失败的问题；`finally` 必须恢复，失败路径也不能 `process.exit`。
- 本机 NSIS 需要把 `TEMP`/`TMP` 指到工作区内，否则可能报 `!tempfile: Unable to create temporary file!`。

### 8.3 CI 工作流

| 工作流 | 触发 | 作用 |
| --- | --- | --- |
| [`desktop.yml`](../.github/workflows/desktop.yml) | tag `v*`、手动 | Windows 类型检查/lint/打包、artifact、tag 时 `gh release` 上传 |
| [`pages.yml`](../.github/workflows/pages.yml) | push `main`、手动 | 类型检查/lint、构建 `dist/`、部署 GitHub Pages |
| [`android.yml`](../.github/workflows/android.yml) | push `main`/tag `v*`、手动 | 构建 APK、artifact、tag 时附加到 Release |
| [`keystore.yml`](../.github/workflows/keystore.yml) | 手动 | 生成 Android keystore 的 base64，一次性使用 |

所有工作流统一使用 **pnpm 10.15.0 + `--node-linker=hoisted`**。不要单独把某一个改回 pnpm 12 或 isolated，否则锁文件/依赖布局会再次分叉。

### 8.4 发布流程

1. 确认 `package.json` 的 `version` 已提升（semver）。
2. 更新 README 下载链接、相关 docs 和发布说明。
3. 本地跑完整质量门禁；桌面改动至少跑 `desktop:pack`，最好本机装一次。
4. 提交并推送 `main`，确认 Pages/Android 绿。
5. 打 annotated tag 并推送：

   ```sh
   git tag -a v0.4.3 -m "DeepChat 0.4.3"
   git push origin v0.4.3
   ```

6. 等 `desktop.yml` 成功；检查 Release 是否包含 setup、portable、blockmap、`latest.yml` 和 APK。
7. 用上一版本安装版实际走一次“检查→下载→安装→重启”，再更新 README。
8. 自动更新的真实升级只能在上一个版本已发布、`latest.yml` 指向新版本后验证。

### 8.5 更新行为

- 安装版：`electron-updater`，启动 5 秒后检查（`autoCheckUpdates` 为 true 时），`autoDownload=false`，用户确认后下载。
- 便携版：不自动更新，只查 `https://api.github.com/repos/Wrderly/DeepChat/releases/latest`，有新版本时打开下载页。
- 开发态：不检查更新，设置页提示“自动更新仅支持安装版”。
- NSIS 使用 `oneClick:false`、`perMachine:false`、允许改安装目录；`quitAndInstall()` 会打开安装向导，**不是完全静默更新**。

## 9. 数据路径与隐私

| 形态 | 数据位置 |
| --- | --- |
| Web | 当前浏览器 origin 对应的 localStorage + IndexedDB |
| Android | WebView `https://localhost` 的存储 |
| Windows 安装版 | `%APPDATA%\DeepChat`（Electron `userData`） |
| Windows 便携版 | `<exe 所在目录>\data` |
| 开发态 | `.cache/desktop-profile`（`DEEPCHAT_USER_DATA_DIR`） |

`desktop.json` 保存窗口 bounds 和桌面设置：`closeToTray`、`launchAtLogin`、`autoCheckUpdates`、`notifications`、`globalShortcut`。默认值：

```json
{
  "closeToTray": false,
  "launchAtLogin": false,
  "autoCheckUpdates": true,
  "notifications": true,
  "globalShortcut": "CommandOrControl+Shift+Space"
}
```

隐私边界：聊天内容、附件、API Key 都留在本机；发送消息、上传附件、语音输入和朗读会把对应内容直接发到用户配置的模型服务。桌面壳没有自建中转服务。

## 10. 已知限制与风险

1. **未签名**：SmartScreen 会提示；没有代码签名证书，不能宣称“无警告安装”。
2. **exe 元数据是 Electron 默认值**：安装器和托盘图标正常，但 `DeepChat.exe` 的文件属性/图标仍是 Electron。需要 `rcedit` + `afterPack` 才能补。
3. **自动更新非静默**：NSIS 安装向导需要用户确认；如果产品要求完全静默，需要改 `oneClick` 或自定义安装参数，并重新评估数据目录/权限。
4. **通知真实 toast 未在本机确认**：当前 DSH 测试环境 `Notification.isSupported()` 为 false；逻辑已 mock 验证，发布前应在普通 Windows 桌面安装版点一次。
5. **没有自动化测试**：类型检查/lint/手动矩阵是唯一门禁；改网络桥、flush、更新逻辑时要格外保守。
6. **日志不落盘到固定目录**：只有 `DEEPCHAT_DEBUG_LOG=1` 时把主进程日志写到启动目录的 `electron-main.log`；生产用户排障不方便。
7. **主进程文案固定中文**：菜单、托盘、原生更新/通知对话框尚未接 i18n；渲染层已有中英文。
8. **没有启动最小化/开机静默启动**：`launchAtLogin` 会注册登录项，但没有“启动后最小化到托盘”的选项。
9. **API Key 明文存 localStorage**：桌面端尚未接 `safeStorage`；这是已知的 P4 安全项。
10. **macOS/Linux 未验证**：配置存在，但未构建、未签名、未做桌面环境测试；不要对用户承诺可用。
11. **DSH 沙箱不是产品环境**：workspace-write 下 Electron 可能因命名管道/Mojo 退出，安装版无法写 `%LOCALAPPDATA%`；这些是测试环境限制，不要写进产品 bug。
12. **`docs/desktop.md` 含方案演进记录**：部分段落是当时的计划语气，实际行为以代码、本文件和最新进度块为准。

## 11. P4 / 后续建议

| 优先级 | 项目 | 说明 |
| --- | --- | --- |
| P1 | 通知真实 toast 验证 | 普通 Windows 安装版，确认通知中心、点击聚焦、关闭开关 |
| P1 | 自动化测试 | 至少覆盖 multipart、header 过滤、flush、更新状态机 |
| P2 | exe 图标/版本元数据 | `rcedit` + `afterPack`，同时保留未签名说明 |
| P2 | 启动最小化 + 日志目录 | 需要新增设置、日志轮转和隐私说明 |
| P2 | 主进程 i18n | 菜单/托盘/对话框接 `app.getLocale()` 或渲染层语言 |
| P3 | safeStorage | API Key 加密；需要迁移旧 localStorage 数据 |
| P3 | 代理认证 / 自签证书 | 企业网络场景 |
| P3 | 深链 / 单实例打开会话 | 需要协议注册和安全校验 |
| P4 | macOS 签名公证 / Linux 包 | 单独排期，不阻塞 Windows |

## 12. 接手第一周建议

1. 读 [development.md](development.md)，按其中的命令装一次依赖并跑 `pnpm type`、`pnpm type:desktop`、`pnpm lint`。
2. 用 `pnpm desktop:dev` 打开窗口，发一条消息，确认流式、停止、附件和导出。
3. 用 `pnpm desktop:dist` 打一次包，安装到隔离目录，确认版本和托盘。
4. 读第 5、6、7 节，找一个小的桌面设置项，按 7.2 的六步走一遍，熟悉 IPC 分层。
5. 发布前按第 8.4 节清单执行；不要跳过“上一版本实际升级”这一项。

## 13. 需要确认的开放问题

- 通知在普通 Windows 桌面是否稳定显示，是否需要 AppUserModelID/开始菜单快捷方式配合。
- 自动更新是否接受“打开安装向导”，还是必须改成静默安装。
- 启动最小化、日志目录、主进程 i18n 是否进入下一版。
- 是否购买代码签名证书；不买则继续保留 SmartScreen 说明。
- macOS/Linux 是否在路线图中；如果要，需要先确定签名、公证和桌面环境测试资源。

---

维护这份文档时，请同步更新“当前完成度”“已知限制”和发布流程中的版本号；不要把一次性调试命令写成长期约定。
