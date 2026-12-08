# 桌面端实现方案（Electron）

> 当前版本：0.4.5（桌面版；0.4.0 为桌面首发，0.3.0 为相册选择器）  
> 现状基线：0.4.5 为当前版本；0.4.2、0.4.3、0.4.4 已发布；设计起点为 0.2.0 / main `1c61e73`，`pnpm dev` 端口 8090，产物 `dist/`  
> 配套文档：接手说明 [handover.md](handover.md)、日常工作流 [development.md](development.md)
> 参考：Electron 安全清单、`protocol.handle` / `net.request` 文档、electron-builder 与 electron-updater

## 0. 结论

用 **Electron 外壳 + `app://deepchat` 自定义协议 + 主进程网络桥**，把现有 Web 前端原样装进桌面：

- **外壳用 Electron**：渲染层就是 Chromium，SSE、`FormData`、`AbortController`、IndexedDB、`getUserMedia` 的行为与现在的浏览器完全一致；主进程能直接做系统代理、文件保存、托盘、更新。团队只写 TypeScript，不引入 Rust/Swift 工具链。
- **页面走 `app://deepchat`**：`standard + secure` 的自定义 scheme 才有稳定的 origin，localStorage / IndexedDB 才能跨版本保留，录音才处于 secure context；同时不占端口、不需要本地 HTTP 服务。
- **网络走主进程**：只改 `src/services/api/client.ts` 的 `request()` 一个入口，桌面下转成 IPC，由主进程用 `net.request` 发出。请求不经过渲染进程的 CORS，自定义提供商不再需要服务端配 CORS，SSE 仍是逐块流式。
- **文件走原生**：导出 ZIP 用保存对话框 + 分块写盘；附件仍用 `<input type="file">` 和拖拽；附件预览保持 blob 新窗口/下载。
- **退出前落盘**：现有 `bindChatPersistence` 只把写事务排进队列，不等 IndexedDB 真正写完；桌面新增可 await 的 `flushChatPersistence()`，关窗/退出时经 IPC 等待（最多 3 秒）。
- **桌面能力**：应用菜单、托盘、窗口位置记忆、单实例、外链系统浏览器、系统通知、自动更新、开机启动、打开数据目录。
- **两种分发形态**：Windows 首发用 NSIS 安装版（自动更新）+ portable 单 exe（群友解压即用，数据放在 exe 同级 `data/`）；安装版与 portable 版共用同一套 `app://` 数据格式。

| 类型 | 内容 |
| --- | --- |
| 新增 | `desktop/main/*`、`desktop/preload/*`、`desktop/shared/ipc.ts`、`src/services/platform/desktop.ts`、`electron-builder.yml`、`build/` 图标资源、桌面 CI、`docs/desktop.md` |
| 改动 | `src/services/api/client.ts`（注入桌面 fetch）、`src/services/platform/shareFile.ts`（四态）、`src/services/chat/store.ts` + `db.ts`（可 await 的落盘）、`SettingsDialog`（桌面分组）、`src/index.html`（主题引导脚本外置）、`package.json`、`tsconfig.json`、`.oxlintrc.json`、`README*` |
| 不改 | 聊天协议、消息渲染、IndexedDB schema、附件上传队列、Android/Capacitor 链路、现有 i18n 结构 |

选择这组方案的关键原因：**桌面端真正要解决的只有三件事——稳定的 origin、能绕开 CORS 且保留流式的网络层、退出时不丢数据。** 其余都是壳层能力。

## 1. 现状

### 1.1 三种运行形态

| 形态 | 页面来源 | 网络 | 文件 | 现状 |
| --- | --- | --- | --- | --- |
| Web | `dist/` 静态托管（GitHub Pages） | 浏览器 `fetch`，受 CORS 约束 | `<a download>` / `shareFile` | 已发布 |
| Android | Capacitor WebView 加载 `dist/` | WebView `fetch`，受 CORS 约束 | 原生 `Filesystem` + `Share` | 0.3.0 |
| Desktop | 本方案 | 主进程 `net.request` | 保存对话框 + 分块写盘 | 本文 |

### 1.2 现状盘点

| 关注点 | 现状 | 位置 | 桌面影响 |
| --- | --- | --- | --- |
| 页面 | 单页静态产物，`publicPath:'auto'`，已为 `file://` 的相对路径做过处理 | `rspack.config.ts` | 自定义协议直接复用 `dist/`，无需改构建 |
| 主题首帧 | `index.html` 内联脚本读 localStorage 并设置背景 | `src/index.html:25-44` | 严格 CSP 下内联脚本会被拦，需要外置 |
| 数据 | `localStorage`（`deepchat:*`）+ IndexedDB（库名 `deepchat`，`DB_VERSION=11`） | `src/services/providers/store.ts`、`src/services/chat/db.ts` | 必须固定 origin，否则老数据“消失” |
| 网络 | 全仓只有两处 `fetch`，业务全部经 `request()` | `src/services/api/client.ts:62-76` | 唯一注入点，改造面小 |
| 流式 | `readServerSentEvents(response.body)`，逐事件解析 | `src/services/api/sse.ts` | 桥必须保留 `ReadableStream` 语义与 abort |
| 上传 | `FormData`（`/files`、`/v1/tools/asr`） | `src/services/attachments.ts`、`speech.ts` | 桥要能序列化 `FormData`，不能只支持 JSON |
| 导出 | `shareFile()`（仅原生）否则 `<a download>` | `src/services/platform/shareFile.ts`、`SettingsDialog.tsx:626-674` | 桌面应改成保存对话框，避免落到“下载”目录 |
| 语音 | `getUserMedia` + `AudioContext`，16 kHz WAV | `src/services/speech/recorder.ts` | 需要 secure context 与麦克风权限 |
| 外链 | `target="_blank"` / `window.open` | `src/components/markdown/Link.tsx`、`CitationLink.tsx` | 桌面应交给系统浏览器 |
| 附件预览 | blob URL 新窗口（PDF/图片）或 `download` | `src/components/files/useFileView.ts` | 需放行 blob 新窗口，PDF 需 PDF viewer |
| 快捷键 | 只有输入框/弹窗内的局部按键 | `ChatInput.tsx`、`Modal.tsx` 等 | 全局菜单与快捷键是新增能力 |
| 退出落盘 | `pagehide/visibilitychange` 触发 flush，但不等待 IndexedDB 写完 | `src/services/chat/store.ts:241-267` | 桌面关窗可能丢最后一条回复 |
| 构建 | `build` 脚本是 `rm -rf` + `NODE_ENV=` 的 POSIX 写法 | `package.json` | Windows 原生 shell 下直接失败 |
| 分发 | Pages + Android CI，无桌面流水线 | `.github/workflows/pages.yml` | 需新增桌面构建/签名/发布 |

### 1.3 六个必须解决的问题

1. **origin 与持久化**：`file://` 是非 standard scheme，localStorage/IndexedDB 行为不可靠；`http://localhost` 的端口一旦变化就是新 origin。必须使用固定的 `app://deepchat`。
2. **CORS 与自定义提供商**：现有实现依赖服务端允许跨域。桌面不能靠关闭 `webSecurity` 解决，否则等于把渲染进程的浏览器安全模型拆掉。
3. **流式、上传、取消**：桥不能把 SSE 变成“攒完再返回”，也不能只支持 JSON；否则深度思考、停止生成、附件上传都会退化。
4. **退出落盘**：`persist()` 返回 `void`，`db.saveSession()` 的 promise 被丢弃；关窗时进程退出会截断写事务。
5. **原生能力**：保存对话框、托盘、菜单、单实例、外链、通知、更新、麦克风权限。
6. **Windows 构建**：`rm -rf` 和 `NODE_ENV=production` 在 `cmd`/PowerShell 下不可用，桌面构建必须跨平台。

### 1.4 约束

- 继续使用 strict TypeScript 与 oxlint（`no-console`、`import/no-default-export`、`no-explicit-any`、`no-non-null-assertion`）。
- 不引入自建服务器；模型请求仍由客户端直接发出，桌面只是换了一条本机网络路径。
- 同一份 `src/` 同时服务 Web、Android、Desktop，不为桌面 fork 业务组件。
- 渲染进程不新增运行时依赖；Electron 相关依赖只出现在 devDependencies，主进程依赖在构建时打进 bundle。
- 当前仓库没有测试框架，桌面端需要至少补上网络桥与落盘路径的自动化测试。
- 0.3.0 的相册选择器已经占用版本号，桌面首发用 **0.4.0**。

## 2. 目标与非目标

### 2.1 目标

- **首发 Windows 10/11 x64**；同一套代码在 P3 接入 macOS 12+（arm64/x64）与 Linux（AppImage/deb）。
- 功能与 Web 对齐：会话、分支、编辑、多提供商、流式/思考/搜索、附件、语音、朗读、Markdown/KaTeX/Mermaid、导入导出、主题与语言。
- 桌面增量：安装包、应用菜单、托盘、窗口记忆、单实例、外链系统浏览器、系统通知、自动更新、开机启动、打开数据目录。
- 离线可用（模型请求除外）；所有会话与附件继续只存本机，不做账号、不做云同步、不加遥测。
- 冷启动 3 秒内可交互（中端 Windows 机器），空闲内存 < 300 MB，安装包 < 120 MB。
- 退出/崩溃后可恢复到最后一次成功写入；流式中断的回复下次启动标记为 stopped（沿用 `settleInterrupted`）。

### 2.2 非目标

- 多窗口、多标签、账号体系、云同步、团队空间。
- 改变聊天协议或消息存储 schema；桌面端不引入新的消息格式。
- 内置浏览器、网页抓取代理、插件系统。
- 移动端改动；Android 继续走 Capacitor。
- v1 不自绘标题栏、不做全局快速输入浮窗、不做本地模型推理。
- 不把 API Key 迁移到系统钥匙串（可作为 P4 的安全增强，见 9.5）。

### 2.3 验收口径

1. 断网时启动，历史会话、附件、设置全部可读；恢复网络后可继续发消息。
2. 同一份 `userData` 连续启动 20 次，会话不重复、不丢失、不出现“空库”。
3. 发送一条长回复，流式过程中点“停止”，再关闭应用；重开后该回复为 stopped，已生成内容完整。
4. 自定义一个不返回 CORS 头的 OpenAI 协议提供商，桌面端可正常拉模型列表并对话。
5. 导出 500 MB 会话 ZIP 到任意目录，进度可见，完成后文件可被重新导入。
6. 从旧版本安装包升级，会话、附件、API Key、提供商配置全部保留。

## 3. 方案对比

### 3.1 外壳：Electron vs Tauri 2 vs 其他

| 维度 | Electron | Tauri 2 | NW.js |
| --- | --- | --- | --- |
| 渲染一致性 | Chromium，和 Web/Android 基本一致 | 各平台 WebView（WebView2/WKWebView/WebKitGTK），行为有差异 | Chromium |
| SSE / 流式 | 原生 `fetch` + `ReadableStream`，主进程 `net.request` 也成熟 | 前端 fetch 受 CORS；Rust 侧流式要自己写事件桥 | 可用但生态老化 |
| `FormData` / 大文件 | 原生支持 | 需要 Rust command 手写 multipart | 原生支持 |
| 包体 | 80–120 MB | 5–15 MB | 80–100 MB |
| 原生能力 | 菜单/托盘/更新/协议/权限齐全 | 齐全，但部分要写 Rust | 齐全 |
| 团队成本 | 纯 TS，最低 | 需要 Rust + 平台工具链 | 低但维护风险高 |
| 结论 | **选它** | 包体是硬指标时再评估 | 不选 |

选 Electron 的关键原因是**流式与上传的确定性**：现有代码大量依赖 `response.body` 的增量读取、`AbortController` 和 `FormData`；Electron 的渲染层就是 Chromium，不需要为桌面重写这些路径。Tauri 的包体优势真实存在，但它把网络与文件都推到 Rust 侧，等于重写一遍 `client.ts` 的语义，且三平台 WebView 差异会引入新的兼容矩阵。若后续包体成为硬指标，可做一次 3 天 spike（只验证 SSE、FormData、IndexedDB、录音四项），再决定是否迁移；本方案不把 Tauri 作为并行实现。

### 3.2 页面承载：`file://` vs `app://` vs `localhost`

| 方案 | origin 稳定性 | localStorage/IndexedDB | secure context | 端口冲突 | 结论 |
| --- | --- | --- | --- | --- | --- |
| `file://` | 路径变化即变 | 不可靠，Chromium 对 file 的存储策略特殊 | 否 | 无 | 不选 |
| `http://localhost:随机端口` | 端口变化即变 | 可用但 origin 随端口漂移 | 是 | 有 | 不选 |
| `http://localhost:固定端口` | 固定 | 可用 | 是 | 有（被占用就换端口→origin 变） | 不选 |
| `app://deepchat` | **固定** | 可用（standard scheme） | 是（secure） | 无 | **选它** |

`app://` 的代价是 origin 一旦发布就不能改：改 host 等于换库，用户数据会“消失”。因此把 `APP_ORIGIN = 'app://deepchat'` 写成常量，任何改动都要走数据迁移评审。

### 3.3 网络：直连 vs 关安全开关 vs 主进程桥

| 方案 | CORS | 流式 | 安全性 | 改动量 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 渲染进程直接 `fetch` | 仍受 CORS | 原生 | 好 | 0 | 自定义提供商不可用，不选 |
| `webSecurity:false` | 绕过 | 原生 | **差**，等于关掉同源策略 | 1 行 | 不选 |
| 用 `webRequest` 改响应头 | 只对简单请求有效，预检仍失败 | 原生 | 中 | 中 | 不可靠，不选 |
| 本机反向代理 | 绕过 | 需自己实现流式转发 | 中（多开端口） | 大 | 不选 |
| 主进程 `net.request` + IPC | **绕过** | 逐块转发 | 好（渲染进程仍无 Node） | 中 | **选它** |

桥的边界要写死：只允许 `http:`/`https:`，不带 Cookie，不读本地文件，不转发任意 header，响应大小与请求体都有上限。详见第 6 节。

### 3.4 打包与更新：electron-builder + electron-updater

| 方案 | 安装包 | 自动更新 | 代码签名 | 结论 |
| --- | --- | --- | --- | --- |
| electron-builder + electron-updater | NSIS/DMG/AppImage/deb | 内置，GitHub/Generic/S3 都可 | 支持 | **选它** |
| Electron Forge + Squirrel | 主要 Windows/macOS | Squirrel | 支持 | 生态可以，但 Linux 与多格式配置更碎 |
| 自写 NSIS + 自写更新器 | 要自己维护 | 自己写 | 自己接 | 不选 |

## 4. 总体架构

### 4.1 进程模型

```text
┌───────────────────────────── Electron 主进程 (Node) ─────────────────────────────┐
│ app 生命周期 / 单实例 / 窗口 / 菜单 / 托盘 / 通知 / 更新 / 权限 / 协议 / 网络桥    │
│   ├─ protocol.handle('app')  → 读取 dist/ 静态资源（asar 内）                     │
│   ├─ net.request             → 系统代理 + 无 CORS + 流式响应                      │
│   └─ fs / dialog             → 导出保存、数据目录、日志                           │
└───────────────▲──────────────────────────────────────────────────────────────────┘
                │ contextBridge（白名单 IPC）
┌───────────────┴────────────────────── 渲染进程 (Chromium) ───────────────────────┐
│ React 应用（现有 src/）                                                           │
│   ├─ src/services/api/client.ts  request() → desktopFetch() → IPC                │
│   ├─ src/services/platform/desktop.ts  桌面设置/命令/保存/更新状态                 │
│   └─ IndexedDB / localStorage（origin = app://deepchat）                          │
└──────────────────────────────────────────────────────────────────────────────────┘
```

没有 preload 之外的 Node 暴露；`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`。

### 4.2 一次对话请求的数据流

1. `streamChat()` 调 `request(joinUrl(baseUrl, apiPath), { method:'POST', body: JSON.stringify(...), signal })`。
2. `request()` 检测到 `window.deepchatDesktop`，转给 `desktopFetch()`。
3. `desktopFetch()` 把 URL、method、headers、body 序列化，生成 `requestId`，经 `net:begin` 发给主进程。
4. 主进程校验 URL/方法/header/大小，创建 `net.request`，`chunkedEncoding` 按体积决定；渲染进程分片 `net:chunk`，主进程写入。
5. 主进程收到 `response`，先发 `net:event {type:'head'}`，随后把 `data` 按 8–16 ms 合批发 `{type:'chunk'}`，结束发 `{type:'end'}`。
6. 渲染进程用 `ReadableStream` + `new Response(stream, {status, headers})` 还原成标准 `Response`，`readServerSentEvents()` 无需改动。
7. 用户点“停止”→ `AbortController.abort()` → `desktopFetch` 发 `net:abort` → 主进程 `request.abort()` → 流以 `AbortError` 结束。

### 4.3 目录结构

```text
desktop/
  main/
    index.ts          # 入口、单实例、生命周期
    window.ts         # BrowserWindow、窗口状态、ready-to-show
    protocol.ts       # app:// 静态资源、MIME、CSP、路径校验
    netBridge.ts      # net:begin/chunk/end/abort、超时、错误映射
    menu.ts           # 应用菜单（macOS 角色菜单）
    tray.ts           # 托盘、关闭到托盘
    settings.ts       # desktop.json 读写、窗口状态
    files.ts          # 导出保存、下载目录、打开数据目录
    permissions.ts    # 麦克风/通知
    links.ts          # 外链、blob 新窗口、导航拦截
    updates.ts        # electron-updater
    log.ts            # 文件日志（轮转）
  preload/
    index.ts          # contextBridge 暴露 window.deepchatDesktop
  shared/
    ipc.ts            # 通道名、请求/响应类型（main + renderer + preload 共用）
  tsconfig.json
scripts/
  build-desktop.mjs   # esbuild 打包 main/preload
  build-web.mjs       # 跨平台构建 dist（替换 POSIX build）
  desktop-dev.mjs     # rspack serve + esbuild watch + electron
build/
  icon.png            # 1024×1024，electron-builder 生成 ico/icns
  tray.png            # 托盘图标（Windows 16/32）
  trayTemplate.png    # macOS 模板图标
  entitlements.mac.plist
electron-builder.yml
```

### 4.4 文件清单

| 类型 | 文件 | 说明 |
| --- | --- | --- |
| 新增 | `desktop/main/*` | 主进程 |
| 新增 | `desktop/preload/index.ts` | 白名单桥 |
| 新增 | `desktop/shared/ipc.ts` | 契约与常量 |
| 新增 | `desktop/tsconfig.json` | 主进程 TS 配置 |
| 新增 | `src/services/platform/desktop.ts` | 渲染侧适配 |
| 新增 | `src/theme-boot.js` | 首帧主题（替代内联脚本） |
| 新增 | `scripts/build-desktop.mjs`、`scripts/build-web.mjs`、`scripts/desktop-dev.mjs` | 构建 |
| 新增 | `electron-builder.yml`、`build/*` | 打包资源 |
| 新增 | `.github/workflows/desktop.yml` | Windows 首发构建/发布；macOS/Linux 暂不跑 |
| 新增 | `docs/desktop.md` | 本文 |
| 改动 | `src/services/api/client.ts` | `request()` 注入 `desktopFetch` |
| 改动 | `src/services/platform/shareFile.ts` | 四态返回 |
| 改动 | `src/services/chat/store.ts`、`db.ts` | `flushChatPersistence()` + 待写队列 |
| 改动 | `src/components/settings/SettingsDialog.tsx` | 桌面设置分组 |
| 改动 | `src/index.html`、`rspack.config.ts` | 主题脚本外置 + 复制 |
| 改动 | `package.json`、`tsconfig.json`、`.oxlintrc.json`、`.gitignore` | 脚本/类型/lint/构建产物 |
| 改动 | `README.md`、`README.zh-CN.md` | 桌面开发与构建说明 |
| 不改 | `src/services/chat/*` 业务、`src/components/messages/*`、Android、聊天协议 | 保持三端一致 |

## 5. 主进程设计

### 5.1 启动序列

Windows 上部分显卡驱动（尤其 NVIDIA + WSL2）会让 Chromium 的 GPU 子进程以 `0x80000003` 退出，主进程随之 `FATAL`。聊天界面不依赖 3D，主进程在 `ready` 前默认关闭硬件加速，`DEEPCHAT_ENABLE_GPU=1` 可显式恢复：

```ts
if (process.platform === 'win32' && process.env.DEEPCHAT_ENABLE_GPU !== '1') {
  app.disableHardwareAcceleration()
}
```

```ts
// desktop/main/index.ts（结构示意；path/fs 来自 node:path / node:fs）
// portable 版：electron-builder 会设置 PORTABLE_EXECUTABLE_DIR
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR
if (portableDir) {
  const dataDir = path.join(portableDir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  app.setPath('userData', dataDir)
  app.setPath('sessionData', dataDir)
}

app.setAppUserModelId('com.wrderly.deepchat')          // Windows 通知/任务栏
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}])

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()

app.on('second-instance', (_event, argv) => {
  focusMainWindow()
  handleDeepLink(argv)
})

app.whenReady().then(async () => {
  await setupSettings()          // desktop.json + 窗口状态
  registerAppProtocol()          // protocol.handle('app')
  registerIpc()                  // 网络桥 / 设置 / 保存 / 更新
  setupMenu()
  setupTray()
  setupPermissions()
  createMainWindow()
  setupAutoUpdater()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (!mainWindow) createMainWindow()   // macOS 点 Dock 重建窗口
})

app.on('before-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  quitting = true
  void flushAllWindows(3000).finally(() => app.quit())
})
```

要点：

- `registerSchemesAsPrivileged` 必须在 `ready` 之前，且只能调用一次。
- portable 版必须在 `ready` 前把 `userData`/`sessionData` 指到 `<exe目录>/data`；否则 portable 仍会把会话写进 `%APPDATA%`，复制 exe 就带不走数据。先 `mkdirSync(dataDir)`：只读 U 盘/Program Files 下会直接抛错，弹窗让用户换目录后退出，不要带着只读路径继续跑。
- 单实例锁要在建窗之前；第二次启动只聚焦已有窗口，并把命令行里的深链交给它。
- `before-quit` 先 flush 再真正退出；`flushAllWindows` 失败/超时也要放行，不能把应用卡死。

### 5.2 窗口

| 选项 | 值 | 理由 |
| --- | --- | --- |
| `width` / `height` | 1280 × 800（按工作区夹取） | 1366×768 屏也能放下 |
| `minWidth` / `minHeight` | 960 × 600 | 低于 960 就进入移动布局，桌面不需要 |
| `show` | `false`，`ready-to-show` 后显示 | 避免白屏闪烁 |
| `backgroundColor` | 跟随 `nativeTheme.shouldUseDarkColors`：`#151517` / `#ffffff` | 与 `index.html` 首帧一致 |
| `autoHideMenuBar` | Windows/Linux `true` | 保留 Alt 唤出，界面更干净 |
| `title` | `DeepChat` | 页面 title 会覆盖，先给默认值 |
| `webPreferences.nodeIntegration` | `false` | 安全基线 |
| `webPreferences.contextIsolation` | `true` | 安全基线 |
| `webPreferences.sandbox` | `true` | 渲染进程沙箱 |
| `webPreferences.webSecurity` | `true` | **不关** |
| `webPreferences.preload` | `desktop-dist/preload.cjs` | 唯一桥 |
| `webPreferences.plugins` | `true` | 让 Chromium 内置 PDF viewer 可用（附件预览） |
| `webPreferences.backgroundThrottling` | `false` | 关闭到托盘后流式仍能继续 |
| `webPreferences.devTools` | `!app.isPackaged` 或 `DEEPCHAT_DEVTOOLS=1` | 生产默认关闭 |

窗口状态（位置/大小/最大化）存 `desktop.json`；恢复时用 `screen.getAllDisplays()` 校验是否仍在可见工作区，不在则居中。监听 `resize`/`move`/`maximize`/`unmaximize`，300 ms 防抖写入。

`ready-to-show` 之外再加一个 3 秒兜底：若页面 `did-fail-load`，显示错误对话框（重试/退出），而不是留一个空白窗口。

### 5.3 `app://` 协议

```ts
// desktop/main/protocol.ts（结构示意）
const APP_ORIGIN = 'app://deepchat'

protocol.handle('app', async (request) => {
  const url = new URL(request.url)
  if (url.host !== 'deepchat') return new Response('Not Found', { status: 404 })

  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return new Response('Bad Request', { status: 400 })
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html'
  if (pathname.includes('\0')) return new Response('Bad Request', { status: 400 })

  const distDir = path.join(app.getAppPath(), 'dist')
  const filePath = path.resolve(distDir, `.${pathname}`)
  const relative = path.relative(distDir, filePath)
  const safe = relative && !relative.startsWith('..') && !path.isAbsolute(relative)
  if (!safe) return new Response('Forbidden', { status: 403 })

  let response: Response
  try {
    response = await net.fetch(pathToFileURL(filePath).toString())
  } catch {
    return new Response('Not Found', { status: 404 })
  }
  if (!response.ok) return response

  const headers = new Headers(response.headers)
  headers.set('Content-Type', mimeFor(filePath))
  // theme-boot.js 是固定文件名（不带 hash），必须和 HTML 一起禁缓存
  const noCache = pathname === '/index.html' || pathname === '/theme-boot.js'
  headers.set('Cache-Control', noCache
    ? 'no-cache'
    : 'public, max-age=31536000, immutable')
  if (pathname.endsWith('.html')) headers.set('Content-Security-Policy', CSP)

  return new Response(response.body, { status: response.status, headers })
})
```

要点：

- **路径逃逸**用 `path.relative` 判断，`decodeURIComponent` 可能抛错，必须 try/catch；拒绝 `\0`。
- MIME 表至少覆盖：`html/js/mjs/css/json/svg/png/jpg/jpeg/gif/webp/woff/woff2/ttf/ico/wasm/map/txt`；未知回退 `application/octet-stream`。
- `index.html` 与固定文件名的 `theme-boot.js` 不缓存，带 hash 的静态资源长缓存；rspack 的其余文件名已带 `[contenthash:8]`。
- 生产读取 `asar` 内的 `dist/`：`app.getAppPath()` 在打包后指向 `app.asar`，`net.fetch(file://…/app.asar/dist/...)` 由 Electron 的 file 协议处理；开发态指向仓库根。若某个平台/版本对 asar 内 `file:` 支持不完整，退回 `fs.createReadStream(filePath)` + `Readable.toWeb()` 返回 `Response`，行为等价。
- 开发态不注册协议，直接 `loadURL(process.env.DEEPCHAT_DEV_URL ?? 'http://localhost:8090')`；生产 `loadURL('app://deepchat/')`。
- 可选优化：Electron 新版提供实验性的 `protocol.registerSource()`，静态目录可直接交给网络层、不占主线程；v1 先用稳定的 `handle`，不作为依赖。

### 5.4 网络桥

见第 6 节；这里只列 IPC 通道与生命周期：

| 通道 | 方向 | 作用 |
| --- | --- | --- |
| `net:begin` | invoke | 校验并创建 `net.request`，返回 `{ok}` 或错误 |
| `net:chunk` | invoke | 写入请求体分片（≤4 MB），返回 ack 作为背压 |
| `net:end` | send | 结束请求体 |
| `net:abort` | send | 取消请求 |
| `net:event` | main→renderer | `head` / `chunk` / `end` / `error` |

每个 `requestId` 只允许一个活动请求；窗口销毁时清理该窗口的全部请求（abort + 删除映射）。

### 5.5 菜单与快捷键

| 菜单 | 项 | 快捷键 | 行为 |
| --- | --- | --- | --- |
| 文件 | 新建会话 | `CmdOrCtrl+N` | 发 `new-chat` |
| 文件 | 设置 | `CmdOrCtrl+,` | 发 `open-settings`；桌面设置从设置侧栏进入 |
| 文件 | 检查更新 | — | `checkForUpdates(true)`，无更新/失败弹框 |
| 文件 | 退出 | Windows `Alt+F4` | `quitApplication()`：flush 后退出，绕过 close-to-tray |
| 编辑 | 撤销/重做/剪切/复制/粘贴/全选 | 系统角色 | `role: 'editMenu'` |
| 视图 | 切换侧边栏 | `CmdOrCtrl+B` | 发 `toggle-sider` |
| 视图 | 重新加载/开发者工具/缩放/全屏 | 系统角色 | `role` 交给 Chromium |
| 窗口 | 最小化/缩放/关闭 | 系统角色 | `role: 'windowMenu'` |

- macOS 用 `role: 'appMenu'`，Windows 使用同一模板去掉应用菜单；`appMenu` 的退出保持系统行为。
- 当前菜单与托盘文案固定中文；渲染进程语言切换尚未同步到主进程，属于后续 i18n 收尾项。
- 菜单只发“命令”，不直接操作 React 状态；渲染侧用 `onCommand()` 分发（见 7.5）。
- 导出、打开数据目录、关于等项不在主菜单；导出在设置→数据，数据目录在设置→桌面端。
- 全局快捷键：`CommandOrControl+Shift+Space` 显示/隐藏窗口，`globalShortcut.register` 失败时在设置里显示“被占用”，不静默失败；可在桌面设置中清空或改写。

### 5.6 托盘与关闭行为

- 默认 `closeToTray = false`：点关闭 = 退出（先 flush）；这是 `desktop.json` 的默认值，无需首次提示。
- 开启后：`win.on('close')` 阻止默认并 `hide()`；托盘菜单含“显示主窗口 / 新建会话 / 设置 / 退出”，左键托盘图标切换显示/隐藏。
- `appState.ts` 的 `isQuitting()`/`beginQuit()` 区分“用户退出”和“关闭窗口”，避免托盘退出时又被拦回。
- 托盘图标创建失败（图标缺失、Linux 缺少 libappindicator 等）时强制关闭 `closeToTray`，并记录日志；不能让用户点了关闭却找不到窗口。
- 托盘“退出”与菜单“退出”共用 `quitApplication()`：先 `flushMainWindow()`（最多 3 秒），再 `beginQuit()` + `app.quit()`。
- macOS 不套用“关闭到托盘”：关闭窗口走系统惯例（销毁窗口、应用留在 Dock），`activate` 时重建。

### 5.7 文件保存、下载与拖拽

**导出（ZIP）**

1. 渲染进程 `exportHistory()` 得到 `{name, blob}`。
2. 调 `desktop.saveFile({ suggestedName: name, size: blob.size })`。
3. 主进程 `dialog.showSaveDialog({ defaultPath: path.join(app.getPath('downloads'), name), filters:[{name:'ZIP', extensions:['zip']}] })`。
4. 用户确认后返回 `{status:'ok', path}`；渲染进程用 `blob.stream().getReader()` 按 4 MB 发 `desktop:write-file-chunk`，主进程 `fs.createWriteStream` 写入；结束发 `desktop:end-file`，主进程 `close` 并返回字节数。
5. 取消返回 `{status:'canceled'}`，UI 不提示错误；失败返回 `{status:'error', message}`，UI 才显示 `historyExportFailed`。
6. 写盘过程中取消：主进程销毁流并删除半成品文件，避免留下损坏 ZIP。

**下载（附件“下载”链接）**

- `<a download={name}>` 触发 `will-download`；`item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) })`。
- `done` 状态为 `completed` 时可选提示；`canceled` 不提示。
- 不在 `will-download` 里自动打开文件，避免执行下载内容。

**拖拽**

- 现有 `ChatInput` 的 drop 逻辑不改；窗口级 `will-navigate` 拦截 `file://`，防止把文件拖到输入框外时整页跳转到本地文件。
- 拖入非附件类型仍由现有校验提示。

### 5.8 外链、权限与导航

```ts
// desktop/main/links.ts（结构示意）
contents.setWindowOpenHandler(({ url }) => {
  if (url.startsWith('blob:')) {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: false, contextIsolation: true, sandbox: true,
          webSecurity: true, plugins: true, // PDF viewer
        },
      },
    }
  }
  if (isSafeExternalUrl(url)) void shell.openExternal(url)
  return { action: 'deny' }
})

contents.on('will-navigate', (event, url) => {
  if (!isAppUrl(url)) event.preventDefault()
})
```

- `isSafeExternalUrl` 只允许 `http:`/`https:`/`mailto:`；其余（`javascript:`、`data:`、`file:`、自定义 scheme）一律拒绝。
- blob 新窗口用于 `useFileView` 的图片/PDF 预览；`rel="noreferrer"` 已带 noopener，子窗口无 preload、无 Node。PDF 依赖 `plugins:true` 的 Chromium viewer，需在 Windows/macOS/Linux 三端手测。
- 权限：`session.defaultSession.setPermissionRequestHandler` 只放行本应用 origin 的 `media`（且 `mediaTypes` 只含 `audio`）；`setPermissionCheckHandler` 对同一条件返回 true、其余 false，避免有的 API 绕过 request 回调。macOS 首次录音前 `systemPreferences.askForMediaAccess('microphone')`，拒绝后设置里给“打开系统设置”的说明。
- 通知权限：Windows 依赖 AppUserModelID + 开始菜单快捷方式（NSIS 会创建）；macOS 首次 `new Notification()` 时由系统询问。
- `webContents.session.setSpellCheckerEnabled(false)`（可选）：聊天输入不需要系统拼写红线。

### 5.9 生命周期与数据落盘

```ts
// 关窗/退出共用
async function flushAllWindows(timeoutMs: number) {
  const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
  await Promise.race([
    Promise.all(wins.map((w) =>
      w.webContents.executeJavaScript('window.__deepchatFlush?.()', true).catch(() => {}),
    )),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ])
}
```

- 渲染侧 `window.__deepchatFlush` 由 `src/services/platform/desktop.ts` 的 `registerFlushHandler()` 安装；`main.tsx` 在启动时把 `flushChatPersistence` 注册进去，`desktop.ts` 本身不 import `store.ts`（避免循环依赖）。
- `flushChatPersistence()` 做两件事：先 `save()`（把 `streamFlushes` 里的增量 flush 并 `persist`），再 `await db.flushPendingWrites()`（等待已排队的 `saveSession` 事务结束）。
- 3 秒超时后继续退出，并在日志里记一条 `flush timeout`；下一次启动 `settleInterrupted` 会把中断的回复标成 stopped。
- 崩溃（renderer gone / 进程被杀）无法保证最后一次流式增量；已提交的事务不受影响。

### 5.10 单实例、通知与深链

- 单实例：`requestSingleInstanceLock()`；第二次启动聚焦窗口，若窗口在托盘则 `show()`。
- 通知：窗口未聚焦且回复完成/失败时，由 `src/services/chat/store.ts` 的 `streamReply` 在收尾处调用 `notifyReply`；主进程 `desktop/main/notifications.ts` 再检查 `Notification.isSupported()`、`notifications` 设置与窗口焦点，标题用会话名、正文截断后发送。点击通知会显示窗口并通过 `desktop:open-session` 跳到对应会话。设置里可关。
- 深链：`deepchat://chat/<sessionId>`。Windows 从 `second-instance` 的 `argv` 取，macOS 监听 `open-url`；只接受合法 ID，找不到会话就忽略。P3 再做，不阻塞首发。

### 5.11 自动更新

- 安装版用 `electron-updater`，`autoDownload = false`、`autoInstallOnAppQuit = true`；启动 5 秒后检查一次。`autoCheckUpdates=false` 时只在设置/菜单里手动检查。
- 发布源用 GitHub Releases（`electron-builder.yml` 的 `publish`）；私有仓库需要 token，不建议把 token 放进客户端——如果仓库不公开，改用自建 generic 更新源（静态 HTTPS 目录）。
- 状态机：`idle → checking → available → downloading(percent) → downloaded(重启安装) → error`；当前实现用主进程对话框反馈，尚未把状态推给渲染层。
- 安装版：发现新版本后询问是否下载；下载完成后再询问是否重启安装。NSIS 使用 `oneClick:false`，`quitAndInstall()` 默认不是静默安装，所以“立即重启”后会打开安装向导，用户还需在向导里确认用户范围/安装位置；这不是无人值守更新。
- 便携版：不能自动替换自身，设置页隐藏“开机启动/自动检查更新”；保留“检查新版本”，通过 `https://api.github.com/repos/Wrderly/DeepChat/releases/latest` 比较 `tag_name` 与 `app.getVersion()`，有新版本时弹框并打开下载页，`data/` 保留即可。
- 开发态：不检查更新，手动检查返回 “自动更新仅支持安装版”。
- Windows 更新签名：electron-updater 7 默认 fail-closed，`app-update.yml` 没有 `publisherName` 时会拒绝安装。首发不签名时在 `electron-builder.yml` 设 `win.verifyUpdateCodeSignature:false`，只依赖 `latest.yml` 的 SHA-512；这是有意的取舍，有证书后删掉该开关并配置 publisherName。macOS 若后续发布，仍需签名 + 公证。
- 回滚：electron-updater 不支持自动降级；发布坏版本时尽快发一个更高版本修复，必要时下架 Release。

### 5.12 安全基线

| 项 | 设置 |
| --- | --- |
| Node 暴露 | `nodeIntegration:false`、`contextIsolation:true`、`sandbox:true` |
| 远程模块 | 不使用 `@electron/remote` |
| 页面 | 只加载 `app://deepchat`（生产）；`will-navigate` 拦截一切非本应用 URL |
| 新窗口 | 只放行 `blob:`；http/https/mailto 交给系统浏览器 |
| 权限 | 只放行本 origin 的麦克风；通知按需 |
| CSP | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https:; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'` |
| 网络桥 | scheme 白名单、方法白名单、header 过滤、体积上限、超时、无 Cookie |
| 更新 | 校验 `latest.yml` 的 SHA-512；首发不签名，`verifyUpdateCodeSignature:false`；发布 token 不进客户端 |
| 日志 | 不记录 API Key、Authorization、请求体；只记 method/host/status/耗时/错误码 |
| 本地数据 | 沿用现有明文存储；P4 可评估 `safeStorage` 加密 API Key |

## 6. 网络桥详细设计

### 6.1 注入点

`src/services/api/client.ts` 目前是：

```ts
export async function request(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (error) {
    if (init?.signal?.aborted) throw error
    throw new ApiError('network', ...)
  }
}
```

改成：

```ts
import { desktopFetch, isDesktop } from '../platform/desktop'

const doFetch: typeof fetch = isDesktop ? desktopFetch : fetch

export async function request(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await doFetch(url, init)
  } catch (error) {
    if (init?.signal?.aborted) throw error
    throw new ApiError('network', ...)
  }
}
```

全仓另外一处 `fetch` 是 `albumPicker.ts` 读原生缓存文件，桌面不走这条路径，不用改。`client.ts` 的 `uploadFile` 仍用 `FormData`，由桥统一序列化；`streamChat`、`fetchProviderModels`、`verifyApiKey`、`deleteFile`、`speech` 都不需要改。

### 6.2 契约

```ts
// desktop/shared/ipc.ts
export type NetBegin = {
  requestId: string
  url: string
  method: string
  headers: [string, string][]
  contentType?: string
  contentLength?: number
  /** 仅用于日志，不含查询串里的敏感值 */
  label?: string
}

export type NetEvent =
  | { requestId: string; type: 'head'; status: number; statusText: string; headers: [string, string][] }
  | { requestId: string; type: 'chunk'; bytes: Uint8Array }
  | { requestId: string; type: 'end' }
  | { requestId: string; type: 'error'; code: NetErrorCode; message: string }

export type NetErrorCode =
  | 'invalid-url' | 'invalid-method' | 'too-large' | 'busy'
  | 'network' | 'timeout' | 'aborted' | 'proxy-auth' | 'response-too-large'

export type DesktopCommand = 'new-chat' | 'open-settings' | 'open-data-settings' | 'toggle-sider'

export type SerializedBody = {
  contentType?: string
  size?: number
  chunks: AsyncIterable<Uint8Array>
}
```

### 6.3 渲染侧 `desktopFetch`

职责：把 `fetch` 的输入序列化成桥能吃的形式，再把事件还原成 `Response`。

```ts
export async function desktopFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const bridge = window.deepchatDesktop
  if (!bridge) throw new Error('desktop bridge unavailable')

  // client.ts 只传 (url, init)。若传入 Request，只取它的元数据；
  // 不要读 input.body（那是已锁定的 Web 流），body 一律以 init.body 的原始值为准。
  const base = input instanceof Request ? input : null
  const url = base ? base.url : String(input)
  const method = (init?.method ?? base?.method ?? 'GET').toUpperCase()
  const headers = new Headers(init?.headers ?? base?.headers)
  if (base?.body && init?.body === undefined) {
    throw new Error('Request body must be passed via init.body')
  }
  const body = await serializeBody(init?.body)          // 见 6.4
  if (body.contentType && !headers.has('Content-Type')) headers.set('Content-Type', body.contentType)

  const requestId = crypto.randomUUID()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let settled = false
  let unsubscribe = () => {}
  let removeAbort = () => {}
  let resolveResponse!: (response: Response) => void
  let rejectResponse!: (error: Error) => void
  const responsePromise = new Promise<Response>((resolve, reject) => {
    resolveResponse = resolve
    rejectResponse = reject
  })

  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c },
    cancel() { void bridge.netAbort(requestId) },
  })

  const cleanup = () => {
    unsubscribe()
    removeAbort()
  }
  const fail = (message: string) => {
    if (settled) return
    settled = true
    const error = new Error(message)
    rejectResponse(error)            // head 之前：让 await desktopFetch 抛
    controller?.error(error)         // head 之后：让 body reader 抛
    cleanup()
  }
  const onAbort = () => {
    void bridge.netAbort(requestId)
    fail('aborted')
  }

  // 先订阅、再 netBegin，避免极快响应在订阅前到达
  unsubscribe = bridge.onNetEvent((event) => {
    if (event.requestId !== requestId || settled) return
    if (event.type === 'head') {
      const noBody = method === 'HEAD' || [204, 205, 304].includes(event.status)
      resolveResponse(new Response(noBody ? null : stream, {
        status: event.status,
        statusText: event.statusText,
        headers: new Headers(event.headers),
      }))
    } else if (event.type === 'chunk') {
      controller?.enqueue(event.bytes)
    } else if (event.type === 'end') {
      settled = true
      controller?.close()
      cleanup()
    } else {
      fail(event.message)
    }
  })

  if (init?.signal?.aborted) {
    onAbort()
    return responsePromise
  }
  init?.signal?.addEventListener('abort', onAbort, { once: true })
  removeAbort = () => init?.signal?.removeEventListener('abort', onAbort)

  try {
    const begin = await bridge.netBegin({
      requestId, url, method, headers: [...headers.entries()],
      contentType: body.contentType, contentLength: body.size,
    })
    if (!begin.ok) throw new Error(begin.message)
    for await (const chunk of body.chunks) await bridge.netChunk(requestId, chunk)
    bridge.netEnd(requestId)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
    void bridge.netAbort(requestId)
  }

  return responsePromise
}
```

实现注意：

- 必须在 `netBegin` **之前**注册 `onNetEvent`，否则极快的响应会丢事件。
- `Request` 会把 `init.body` 变成 `ReadableStream`，不要直接读它；用 `init.body` 的原始值序列化，或把 `Request` 的 body 读成 `ArrayBuffer` 后再分片（见 6.4）。
- 响应头用 `new Headers(event.headers)`；`statusText` 可能为空。
- `204/205/304` 或 `HEAD` 不建 body：`new Response(null, { status, headers })`，并忽略后续 chunk。
- `response.body` 的取消要同时 `bridge.netAbort`，避免主进程请求悬挂。
- 所有路径都要 `cleanup()`：移除 abort 监听、退订事件、删除 requestId。
- 错误发生在 `head` 之前 → reject `Error`；之后 → `controller.error()`，让 `readServerSentEvents` 的 reader 抛出。

### 6.4 请求体序列化

| body | 处理 |
| --- | --- |
| `undefined` / `null` | 不写 body，`netEnd` 直接结束 |
| `string` | `TextEncoder` 编码，单块 |
| `URLSearchParams` | `toString()` 后按 string |
| `FormData` | 手写 multipart，生成 `Blob`，再按 4 MB 切片 |
| `Blob` / `File` | 按 4 MB 切片 |
| `ArrayBuffer` / `TypedArray` | 转 `Uint8Array` 切片 |
| `ReadableStream` | 不支持，抛 `invalid-body`（现有代码不使用） |

multipart 的边界与字段：

```ts
const boundary = `----DeepChat${crypto.randomUUID()}`
const parts: BlobPart[] = []
for (const [name, value] of form.entries()) {
  parts.push(`--${boundary}\r\n`)
  if (typeof value === 'string') {
    parts.push(`Content-Disposition: form-data; name="${escapeName(name)}"\r\n\r\n${value}\r\n`)
  } else {
    parts.push(
      `Content-Disposition: form-data; name="${escapeName(name)}"; filename="${escapeName(value.name)}"\r\n`,
      `Content-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`,
      value,
      '\r\n',
    )
  }
}
parts.push(`--${boundary}--\r\n`)
const blob = new Blob(parts)
```

`contentType` 设为 `multipart/form-data; boundary=...`；`contentLength` 用 `blob.size`。`FormData` 里的 `File` 通过 `Blob` 组合是零拷贝引用，不会把 64 MB 立刻复制到内存；只有切片读取的 4 MB 块会临时存在。

### 6.5 主进程 `net.request`

```ts
// desktop/main/netBridge.ts（结构示意）
const request = net.request({ method, url, useSessionCookies: false })
request.chunkedEncoding = contentLength === undefined || contentLength > 1_048_576

for (const [name, value] of headers) {
  if (isAllowedRequestHeader(name)) request.setHeader(name, value)
}
if (contentType) request.setHeader('Content-Type', contentType)

request.on('redirect', () => request.followRedirect())
request.on('login', (_authInfo, callback) => callback()) // 代理需要认证：取消并报 proxy-auth
request.on('response', (response) => {
  send({ type: 'head', status: response.statusCode, statusText: response.statusMessage,
    headers: flattenHeaders(response.headers) })
  response.on('end', () => { flushChunks(); send({ type: 'end' }) })
  response.on('data', (chunk) => enqueueChunk(chunk))   // 官方文档要求 end 先于 data 注册
  response.on('aborted', () => sendError('aborted'))
  response.on('error', (error) => sendError('network', error.message))
})
request.on('error', (error) => sendError(mapNetError(error)))
request.on('abort', () => sendError('aborted'))
```

要点：

- `net.request` 走 Chromium 网络栈：系统代理、PAC、WPAD、企业代理都能用；这是它相对 Node `http` 的主要优势。
- `useSessionCookies: false`，不把渲染进程的 Cookie 带出去；也不依赖响应的 `Set-Cookie`。
- `Content-Length` 是 Electron 的受限 header，不能手动设；小 body 让 Chromium 自行缓冲，大 body 开 `chunkedEncoding`。
- `'redirect'` 事件里同步 `followRedirect()`；自己计数，超过 5 次中止并报 `network`。
- `'login'` 事件用于代理认证；v1 直接 `callback()` 取消并报 `proxy-auth`，设置页提示“代理需要认证，请改用系统代理白名单/无认证代理”。不要在主进程里存代理密码。
- 响应 chunk 合批：16 ms 或 64 KB 先到者触发；SSE 的 `data:` 很小，合批能显著降低 IPC 次数，16 ms 对“逐字输出”的感知可以忽略。
- 响应大小上限 128 MB（非 SSE）／256 MB（SSE 累计）；超过则 abort 并报 `response-too-large`，防止异常服务端打爆内存。
- 连接超时 120 s（到 `head`），空闲超时 10 min（两次 chunk 之间）；SSE 的“深度思考”可能长时间无输出，不能设太短。

### 6.6 取消、背压与并发

- 取消：`request.abort()`；主进程同时清理 chunk 缓冲、移除映射；渲染侧 `controller.error(new DOMException('Aborted','AbortError'))`，`request()` 看到 `signal.aborted` 后原样抛出，沿用现有“停止生成”逻辑。
- 背压：`request.write()` 没有返回值/`drain` 事件；用 4 MB 分片 + `await` 每个 `netChunk` 的 invoke ack 作为节流（每片一次往返），避免一次性把 64 MB 全塞进 IPC。响应侧如果渲染进程处理慢，主进程在 `webContents.send` 后不等待，靠合批和上限兜底；不做无限缓存。
- 并发：同一窗口最多 16 个活动请求；超过报 `busy`。上传队列本身限 3 并发，聊天/模型列表/语音互不阻塞。
- 临时文件：不需要。请求体直接写入 `ClientRequest`，响应直接转发；避免磁盘清理与半成品文件。

### 6.7 错误映射

| 场景 | 桥返回 | 渲染侧表现 |
| --- | --- | --- |
| URL 非 http/https、含非法字符 | `invalid-url` | `ApiError('network')`，设置页提示检查 Base URL |
| 方法不在 GET/POST/PUT/PATCH/DELETE/HEAD | `invalid-method` | 同上 |
| body 超 64 MB | `too-large` | 附件上传前已有 64 MB 校验，这里是兜底 |
| DNS/连接失败/证书错误 | `network` + 原始 message | 沿用现有网络错误提示 |
| 代理要求认证 | `proxy-auth` | 设置页提示代理认证限制 |
| 到响应头超时 | `timeout` | 提示“请求超时”，可重试 |
| 用户停止/切换会话 | `aborted` | 不提示；按现有 stopped 逻辑处理 |
| 响应超限 | `response-too-large` | 提示响应异常 |

证书错误不做“忽略”开关：自签证书应导入系统信任库，否则等于给中间人开门。

### 6.8 安全边界

- 只允许 `http:`/`https:`；不允许 `file:`、`app:`、`data:`、`blob:`、`ftp:`。
- 不转发 `Cookie`、`Host`、`Content-Length`、`Connection`、`Upgrade`、`TE`、`Trailer` 等受限/敏感 header；`Authorization`、`x-api-key`、`anthropic-*` 放行。
- 不跟随跨 scheme 重定向；`http→https` 允许，`https→http` 拒绝并报 `network`（防止降级）。
- 不读取本地文件；导出/保存是独立通道，必须由用户手势触发保存对话框。
- IPC sender 校验：只接受主窗口的 `webContents`；请求 ID 必须属于该窗口且未结束。
- 日志只记 `method host pathname status duration errorCode`，查询串与 header 不落盘。

### 6.9 回退开关

`DEEPCHAT_NET_BRIDGE=0` 时 `isDesktop` 仍为真，但 `request()` 走渲染进程 `fetch`；用于快速定位“是桥的问题还是 API 的问题”。生产默认开启，设置页不暴露。

## 7. Web 层改造

### 7.1 平台检测

新增 `src/services/platform/desktop.ts`：

```ts
import type { DesktopCommand } from '../../../desktop/shared/ipc'

export const isDesktop = typeof window !== 'undefined' && !!window.deepchatDesktop
export type { DesktopCommand }

function bridge() {
  const value = window.deepchatDesktop
  if (!value) throw new Error('desktop bridge unavailable')
  return value
}

export function onCommand(handler: (command: DesktopCommand) => void): () => void {
  return isDesktop ? bridge().onCommand(handler) : () => {}
}

export async function saveExportFile(name: string, blob: Blob): Promise<'saved'|'canceled'|'failed'> {
  if (!isDesktop) return 'failed'
  const api = bridge()
  const target = await api.saveFile({ suggestedName: name, size: blob.size })
  if (target.status !== 'ok') return target.status === 'canceled' ? 'canceled' : 'failed'
  const reader = blob.stream().getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) await api.writeFileChunk(target.token, value)
    }
    await api.endFile(target.token)
    return 'saved'
  } catch {
    await api.abortFile(target.token).catch(() => {})
    return 'failed'
  }
}
```

`isDesktop` 不复用 `Capacitor.isNativePlatform()`：桌面不是 Capacitor，两个判断互不影响。

### 7.2 `shareFile` 四态

```ts
export type ShareResult = 'shared' | 'canceled' | 'unsupported' | 'failed'

export async function shareFile(blob: Blob, name: string): Promise<ShareResult> {
  if (isDesktop) {
    const result = await saveExportFile(name, blob)
    return result === 'saved' ? 'shared' : result
  }
  if (!Capacitor.isNativePlatform()) return 'unsupported'
  try {
    // ... 现有 Filesystem.writeFile + Share.share 逻辑
    // Capacitor 的 Share.share 在用户取消时通常也 resolve，无法可靠区分，
    // 因此 Android 只能返回 shared；真正的 canceled 只来自桌面保存对话框。
    return 'shared'
  } catch {
    return 'failed'
  }
}
```

`SettingsDialog` 的 `ExportHistory` 改成：

```ts
const { name, blob } = await exportHistory()
const result = await shareFile(blob, name)
if (result === 'shared' || result === 'canceled') return
if (result === 'failed') {
  setHistoryExportFailed()
  return
}
// 仅 Web 的 unsupported 才走浏览器兜底：objectURL + <a download>
```

这样桌面导出走保存对话框，浏览器/Android 行为不变；Android 分享失败不再被误当成“浏览器不支持”而回退到无效的 `<a download>`。

### 7.3 可 await 的落盘

`src/services/chat/db.ts` 增加待写队列：

```ts
const pendingWrites = new Set<Promise<unknown>>()

export function saveSession(session: Session, files: StoredFile[]): Promise<void> {
  const task = (async () => { /* 现有事务 */ })()
  pendingWrites.add(task)
  void task.finally(() => pendingWrites.delete(task)).catch(() => {})
  return task
}

export async function flushPendingWrites(): Promise<void> {
  await Promise.allSettled([...pendingWrites])
}
```

`src/services/chat/store.ts`：

```ts
let flushHandler: (() => Promise<void>) | null = null

export function bindChatPersistence(): () => void {
  const save = () => { /* 现有 flush + persist 逻辑 */ }
  flushHandler = async () => {
    save()
    await db.flushPendingWrites()
  }
  // ... 现有 visibilitychange/pagehide 注册
}

export async function flushChatPersistence(): Promise<void> {
  await flushHandler?.()
}
```

`desktop.ts` 里安装 `window.__deepchatFlush` 时**不要 import `store.ts`**，否则会形成 `store.ts → latestReminder.ts → desktop.ts → store.ts` 的循环。改成注册式：

```ts
// src/services/platform/desktop.ts
let flushHandler: (() => Promise<void>) | null = null

export function registerFlushHandler(handler: () => Promise<void>) {
  flushHandler = handler
  window.__deepchatFlush = handler
}
```

```ts
// src/main.tsx（在 initChat 之后、任何退出动作之前）
if (isDesktop) registerFlushHandler(flushChatPersistence)
```

主进程关闭窗口时调用 `window.__deepchatFlush?.()`；`flushChatPersistence` 在 `bindChatPersistence` 之前是空操作，所以注册顺序不敏感。

注意 `persist()` 现在仍是 `void`，不改它的签名，避免波及所有调用点；只让 `db.saveSession` 返回 promise 并进入队列。

### 7.4 桌面设置

在 `SettingsDialog` 增加 `desktop` 分组，仅在 `isDesktop` 时显示：

| 字段 | 类型 | 默认 | 行为 |
| --- | --- | --- | --- |
| 关闭窗口时最小化到托盘 | boolean | false | `closeToTray`；非 macOS 且托盘可用时生效 |
| 开机启动 | boolean | false | `app.setLoginItemSettings`，仅安装版显示/写入；Linux 后续补 autostart |
| 自动检查更新 | boolean | true | 启动 5 秒后检查；仅安装版显示，关掉后只允许手动检查 |
| 系统通知 | boolean | true | 窗口未聚焦时，回复完成/失败后发送；点击跳到对应会话 |
| 全局快捷键 | string \| null | `CommandOrControl+Shift+Space` | 清空即注销；注册失败时设置页显示“被占用” |
| 打开数据目录 | action | — | `shell.openPath(app.getPath('userData'))` |
| 当前版本 / 检查更新 | action | — | 安装版手动检查更新；便携版显示“检查新版本”，查询 GitHub 后打开下载页；开发态提示仅安装版支持 |

主进程 `DesktopInfo` 返回 `capabilities.launchAtLogin`、`capabilities.autoUpdate` 与 `updateMode`（`auto`/`check-only`/`none`），设置页据此隐藏便携版不可用的项，而不是只把开关置灰。

设置读写经 `getDesktopSettings()` / `setDesktopSettings(patch)`；主进程保存到 `desktop.json` 并与窗口状态合并写。渲染侧 `DesktopSection` 先乐观更新，IPC 返回后再以主进程结果覆盖，失败回滚并 toast。设置修改立即应用托盘、开机启动与全局快捷键；菜单无需重建。

“启动时最小化”“打开日志目录”仍属于后续项；系统通知已实现，可在桌面设置里关闭。

新增 i18n 键（zh/en 各一份，使用 `desktopSettings*` 前缀和 `settingDialogAsideDesktopOptionLabel`）；保持 `src/i18n/index.ts` 的 key 联合类型，漏翻会在 `tsc` 报错。

### 7.5 菜单命令

`desktop.ts` 暴露 `onCommand`；`App.tsx` 挂载时注册：

```ts
useEffect(() => {
  const bridge = window.deepchatDesktop
  if (!bridge) return
  return bridge.onCommand((command) => {
    if (command === 'new-chat') {
      newChat()
      closeMobileSider()
    } else if (command === 'open-settings') {
      openSettings('general')
    } else if (command === 'open-desktop-settings') {
      openSettings('desktop')
    } else if (command === 'toggle-sider') {
      setSiderCollapsed(!useSettings.getState().siderCollapsed)
    }
  })
}, [])
```

`newChat()` 是同步 action；切会话时现有逻辑会 `stopReadAloud`、关搜索面板，不需要在命令层重复。菜单/托盘命令先由主进程 `sendCommand()` 显示并聚焦窗口，再发 `desktop:command`，避免命令发给隐藏页面。

### 7.6 首帧主题与 CSP

`index.html` 的内联脚本在严格 CSP 下会被拦。把它抽成 `src/theme-boot.js`（纯 JS、无 import），在 `<head>` 里用普通 `<script src="./theme-boot.js"></script>` 引入：

- 普通脚本在解析时同步执行，仍在首帧前设置背景，不闪白。
- `CopyRspackPlugin` 增加 `{ from: 'src/theme-boot.js', to: 'theme-boot.js' }`；`publicPath:'auto'` 下相对路径在 `app://` 与 Pages 子路径都能解析。
- CSP 由主进程在 `app://` 的 HTML 响应头注入，不改 Web/Android 的 HTML；Web 端仍保持现状。`connect-src` 含 `https:`，是为了让 `DEEPCHAT_NET_BRIDGE=0` 的调试回退仍能直连模型 API；它不放宽 CORS，只放宽 CSP。
- 内联 `<style>` 保留，CSP 的 `style-src` 已允许 `'unsafe-inline'`（Mermaid 也需要）。
- Mermaid 11 的少数图类型可能用 `new Function`；若严格 CSP 下渲染失败，优先调 Mermaid 的 `securityLevel` 或用 sandbox iframe，不要全局加 `'unsafe-eval'`。

### 7.7 其他小改动

- `src/services/chat/latestReminder.ts` 的平台字段改为注册式：默认 `'Web'`，桌面端在 `src/main.tsx` 里 `setReminderPlatform('App')`。这样上下文里的平台更准确，同时避免 `store.ts → latestReminder.ts → desktop.ts` 的循环依赖（与 `registerFlushHandler` 同一套路）。注意服务端只接受 `'App'` 与 `'Web'` 两个值，发 `'Desktop'` 会被 400 拒绝（`unknown platform 'Desktop'`，见 `scripts/probe-latest-reminder.mjs` 用例 11/12）。
- `src/components/files/useFileView.ts` 不需要改：桌面放行 blob 新窗口与 `download` 属性。
- `src/services/platform/backButton.ts` 不需要改：非 Capacitor 原生平台直接 no-op。
- `src/app/App.tsx` 的 `isMobile` 断点 768 保留；桌面最小宽度 960，正常不会进入移动布局。

### 7.8 类型与 lint

- 新增 `desktop/tsconfig.json`：`target ES2022`、`module ESNext`、`moduleResolution Bundler`、`strict`、`noEmit`、`types:["node"]`；`include:["**/*.ts"]`。
- 根 `tsconfig.json` 的 `include` 加 `desktop/shared`（渲染侧要 import 契约类型）；`type` 脚本改成同时跑两份配置，或新增 `type:desktop` 并让 CI 两个都跑。
- `.oxlintrc.json` 增加 `desktop/**` 的 overrides：关闭 `no-console`（主进程日志需要），其余规则保持；`import/no-default-export` 继续生效，主进程模块用命名导出。
- `src/services/platform/desktop.ts` 的全局声明放同文件 `declare global`，避免新增 `.d.ts` 的 include 问题。

## 8. 构建与发布

### 8.1 依赖

| 包 | 位置 | 用途 |
| --- | --- | --- |
| `electron` | devDependencies | 运行时（打包时由 electron-builder 下载对应版本） |
| `electron-builder` | devDependencies | NSIS/DMG/AppImage/deb |
| `electron-updater` | devDependencies | 自动更新（构建时打进主进程 bundle） |
| `esbuild` | devDependencies | 打包 main/preload（已在 rspack 依赖树中，显式声明） |

不新增渲染进程依赖。`electron-updater` 虽然是运行时库，但因为主进程是 bundle 的，放 devDependencies 不会出现在 asar 的 `node_modules` 里。

pnpm 默认拦截 postinstall，需要显式允许 Electron 的下载脚本与 esbuild 的二进制安装。pnpm 10 读 `package.json` 的 `pnpm.onlyBuiltDependencies`，pnpm 11/12 已改为 `pnpm-workspace.yaml` 的 `allowBuilds`；仓库两者都保留：

```json
"pnpm": {
  "onlyBuiltDependencies": ["electron", "esbuild", "electron-winstaller"]
}
```

```yaml
allowBuilds:
  electron: true
  esbuild: true
  electron-winstaller: true
```

`electron-winstaller` 是 `electron-builder` 打 NSIS 安装包时用到的传递依赖，它的安装脚本要选 7-Zip 的架构；漏掉它会让 `pnpm install` 直接以 `ERR_PNPM_IGNORED_BUILDS` 退出。

国内网络可设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 与 `ELECTRON_BUILDER_BINARIES_MIRROR`；不写进仓库默认值。

### 8.2 开发

```json
"scripts": {
  "build": "node scripts/build-web.mjs",
  "desktop:dev": "node scripts/desktop-dev.mjs",
  "desktop:build": "node scripts/build-desktop.mjs",
  "desktop:start": "node scripts/desktop-start.mjs",
  "type:desktop": "tsc -p desktop/tsconfig.json"
}
```

已加 `desktop:pack` / `desktop:dist`；`desktop:dist:win` 由 CI 的 Windows runner 承担。

P0 已补 `main`；`author` 在 P3 打 deb 前补（其邮箱是 deb 的 maintainer 字段，不能用占位值发布）：

```json
{
  "main": "desktop-dist/main.cjs",
  "author": { "name": "DeepChat", "email": "maintainer@example.com" }
}
```

`main` 指向的 `desktop-dist/` 由 `desktop:build` 生成；`desktop:start` 前必须先构建，否则 `electron .` 找不到入口。

`scripts/desktop-dev.mjs`：

1. 若 `http://127.0.0.1:8090` 不可用，启动 `node_modules/.bin/rspack serve -c rspack.config.ts`（Windows 走 `.cmd`，`shell:true`）。
2. 轮询 `http://127.0.0.1:8090` 直到可连接（最多 60 s）。
3. 为 main / preload 各跑一个 `esbuild` CLI `--watch=forever` 进程，输出 `desktop-dist/main.cjs`、`desktop-dist/preload.cjs`；用 CLI 而不是 JS `context()`，因为 JS 服务通过管道与子进程通信，在受限环境会 `EPERM`。
4. 等两个 `.cjs` 出现后 `spawn(electronPath, ['.'], { env: { ...process.env, DEEPCHAT_DEV_URL }, stdio:'inherit' })`；spawn 前删除继承来的 `ELECTRON_RUN_AS_NODE`，否则 Electron 会退化成 Node。
5. 任一子进程退出 → 杀掉其余进程；Ctrl+C 同样清理。

开发脚本还会为受限终端/沙箱做三项兜底：把 Chromium profile 指到仓库内 `.cache/desktop-profile`（`DEEPCHAT_USER_DATA_DIR`），跳过单实例锁（`DEEPCHAT_DISABLE_SINGLE_INSTANCE=1`，因为部分 Windows 沙箱禁止命名管道），以及首次以 `0x80000003` 退出时自动用 `--no-sandbox --disable-gpu` 重试一次。这三项只作用于 `desktop:dev`；打包后的应用仍使用系统 `userData`、单实例锁和正常沙箱。

主进程改动后需要重启 Electron（esbuild 只重建文件，不自动重启）；如需要，可加 `electron` 的 `--inspect` 与 nodemon 式重启，作为 P2 的可选体验。

### 8.3 跨平台构建

把 `build` 改成：

```json
"build": "node scripts/build-web.mjs"
```

`scripts/build-web.mjs`：

```js
import { rmSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const isWindows = process.platform === 'win32'
const bin = path.resolve('node_modules', '.bin', isWindows ? 'rspack.cmd' : 'rspack')
rmSync('dist', { recursive: true, force: true })
const result = spawnSync(bin, ['build', '-c', 'rspack.config.ts'], {
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production' },
  shell: isWindows,
})
process.exit(result.status ?? 1)
```

这样 Windows 原生 PowerShell/cmd、macOS、Linux CI 都能跑；`pages.yml` 里的 `pnpm build` 不受影响。`start.ps1` 里如果调用 `pnpm build` 也一并受益。

`scripts/build-desktop.mjs` 用 esbuild CLI 打包（不走 JS API，避免受限环境下管道 `EPERM`）：

```js
import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { desktopBuildArgs, esbuildCliPath } from './desktop-esbuild.mjs'

const targets = [
  ['desktop/main/index.ts', 'desktop-dist/main.cjs'],
  ['desktop/preload/index.ts', 'desktop-dist/preload.cjs'],
]

rmSync('desktop-dist', { recursive: true, force: true })

for (const [entry, outfile] of targets) {
  const result = spawnSync(process.execPath, [esbuildCliPath(), ...desktopBuildArgs(entry, outfile, false)], {
    stdio: 'inherit',
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
```

- `.cjs` 是显式的 CommonJS，不受根 `package.json` 的 `"type":"module"` 影响；Electron 的 `main` 与 preload 都按 CJS 加载最稳。
- preload 在 `sandbox:true` 下只能 require `electron` 与少数内置模块；bundle 后没有其他 require，满足限制。
- `sourcemap` 只给开发；生产不带 `.map`，避免泄露源码路径。
- 主进程依赖（`electron-updater`、`electron-log` 若采用）全部打进 bundle，asar 里不需要 `node_modules`。

### 8.4 `electron-builder.yml`

```yaml
appId: com.wrderly.deepchat
productName: DeepChat
copyright: Copyright © 2026 DeepChat
directories:
  buildResources: build
  output: release
files:
  - dist/**/*
  - desktop-dist/**/*
  - package.json
  - LICENSE
  - "!node_modules/**/*"
extraResources:
  - from: build/tray.png
    to: tray.png
  - from: build/trayTemplate.png
    to: trayTemplate.png
asar: true
compression: maximum
npmRebuild: false
nodeGypRebuild: false

win:
  target:
    - target: nsis
      arch: [x64]
    - target: portable
      arch: [x64]
  icon: build/icon.png
  artifactName: ${productName}-${version}-win-${arch}.${ext}
  verifyUpdateCodeSignature: false   # 首发不签名；有证书后删除
nsis:
  oneClick: false
  perMachine: false
  allowToChangeInstallationDirectory: true
  createDesktopShortcut: true
  createStartMenuShortcut: true
  shortcutName: DeepChat
  deleteAppDataOnUninstall: false
portable:
  artifactName: ${productName}-${version}-win-${arch}-portable.${ext}

mac:
  target:
    - target: dmg
      arch: [arm64, x64]
    - target: zip
      arch: [arm64, x64]
  category: public.app-category.productivity
  icon: build/icon.png
  hardenedRuntime: true
  entitlements: build/entitlements.mac.plist
  entitlementsInherit: build/entitlements.mac.plist
  extendInfo:
    NSMicrophoneUsageDescription: DeepChat 需要使用麦克风进行语音输入。
  artifactName: ${productName}-${version}-mac-${arch}.${ext}
dmg:
  artifactName: ${productName}-${version}-mac-${arch}.${ext}

linux:
  target: [AppImage, deb]
  category: Utility
  icon: build/icon.png
  maintainer: DeepChat <maintainer@example.com>   # 发布前替换
  artifactName: ${productName}-${version}-linux-${arch}.${ext}

publish:
  provider: github
  owner: Wrderly
  repo: DeepChat
  releaseType: release
```

注意：

- `package.json` 目前没有 `author`；`deb` 的 `maintainer` 必填。发布前补 `author`（含邮箱），或在 `linux.maintainer` 显式给出。
- `files` 里排除 `node_modules` 后，用 `pnpm desktop:pack` 检查 `release/win-unpacked/resources/app.asar` 的 `npx asar list`，确认没有把 React/Capacitor 的依赖打进去；如果 electron-builder 仍强制包含 production deps，改用“只含 `main`/`version` 的 staging `package.json` + `directories.app`”方案。
- `perMachine:false` 是 per-user 安装，默认装到 `%LOCALAPPDATA%\Programs\DeepChat`，不需要管理员权限；自动更新也按 per-user 工作。用户数据不在这里，而在 `%APPDATA%\DeepChat`。
- `portable` 是单 exe，运行时自解压到临时目录；electron-builder 设置 `PORTABLE_EXECUTABLE_DIR`，主进程据此把 `userData` 指到 exe 同级 `data/`。它不支持 electron-updater，更新方式是下载新 exe 覆盖、保留 `data/`。
- `verifyUpdateCodeSignature:false` 只对首发未签名构建成立；它会把 opt-out 写进 `app-update.yml`，更新时不再校验 Authenticode，只校验 SHA-512。拿到证书后应删除该行，并配置 `win.sign.publisherName`。
- macOS 的 `zip` 是 electron-updater 的更新包，`dmg` 是给人下载的；两个都要。
- `icon.png` 用现有品牌蓝 `#3B82F6` + 白色对话气泡/鲸尾的 1024×1024 版本；electron-builder 会生成 `.ico`/`.icns`。仓库外的 `icon-preview/` 里有设计稿，正式资产提交到 `build/`。
- 托盘图标单独放 `build/tray.png`，已在上面的 `extraResources` 映射到 `resources/tray.png`；macOS 另放 `build/trayTemplate.png`，运行时 `setTemplateImage(true)`。

### 8.5 代码签名与公证

| 平台 | 变量 | 说明 |
| --- | --- | --- |
| Windows | `CSC_LINK` / `CSC_KEY_PASSWORD` | OV/EV 证书；EV 硬件令牌在 CI 里麻烦，优先 OV 或 Azure Trusted Signing |
| macOS | `CSC_LINK` / `CSC_KEY_PASSWORD` | Developer ID Application `.p12` |
| macOS 公证 | `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` | electron-builder 的 `notarize` 使用 |
| GitHub 发布 | `GH_TOKEN` | 只放在 CI secrets，不进客户端 |

`build/entitlements.mac.plist` 最小内容（Electron 的 V8 JIT 与麦克风都需要）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.device.audio-input</key>
  <true/>
</dict>
</plist>
```

未签名的 Windows 包会触发 SmartScreen；未公证的 macOS 包会被 Gatekeeper 拦。

**首发决定：Windows 不买证书、不签名。** 这不影响程序功能，也不影响“只给群友用”的合法性，但有三类实际影响：

| 影响 | 不签名时 | 签名后 |
| --- | --- | --- |
| SmartScreen | 新 exe 首次运行弹“Windows 已保护你的电脑”，要点“更多信息 → 仍要运行” | 有声誉积累期，但通常可直接运行 |
| 杀软误报 | 未签名 + 新哈希，个别安全软件可能隔离 | 明显减少，但不保证为零 |
| 自动更新 | electron-updater 7 无 `publisherName` 会 fail-closed；必须 `verifyUpdateCodeSignature:false`，只校验 SHA-512 | 可校验发布者，更新链路更完整 |

证书本身是 **Windows Authenticode 代码签名证书**（OV 或 EV），不是“发布许可证”：自用/群发可以没有；它的作用是让 Windows 和用户确认“这个 exe 是谁签的、有没有被改过”。2023 年起 OV/EV 私钥都要求硬件令牌或云 HSM，CI 里通常用 Azure Trusted Signing 或云签名服务，年费大致 OV 两三百到五六百美元、EV 更高；macOS 则是 Apple Developer Program（$99/年）+ Developer ID Application 证书 + 公证。Linux 的 AppImage/deb 没有强制证书。

因此首发建议：**不签名，Release 里附 SHA-256，安装说明写清 SmartScreen 绕过步骤；更新用 `verifyUpdateCodeSignature:false`。** 等群友规模变大、或出现杀软误报，再补 OV 证书。macOS 首发不做；将来要做时必须签名 + 公证，否则 Gatekeeper 会直接拦。

### 8.6 CI

首发只做 Windows，workflow 是 `.github/workflows/desktop.yml`：

```yaml
name: Build Windows desktop
on:
  push:
    tags: ['v*']
  workflow_dispatch:
permissions:
  contents: write
jobs:
  windows:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with: { version: 10.15.0 }  # pnpm 12 在 Windows 安装期会栈溢出
      - uses: actions/setup-node@v4
        with: { node-version: 24, cache: pnpm }
      - run: pnpm install --frozen-lockfile --node-linker=hoisted
      - name: Ensure Electron distribution
        shell: bash
        env:
          ELECTRON_CACHE: ${{ github.workspace }}/.cache/electron
        run: |
          node node_modules/electron/install.js
          test -f node_modules/electron/dist/electron.exe
      - run: pnpm type
      - run: pnpm type:desktop
      - run: pnpm lint
      - run: pnpm desktop:dist
      - uses: actions/upload-artifact@v4
        with:
          name: deepchat-windows
          path: |
            release/*-setup.exe
            release/*-portable.exe
            release/*.blockmap
            release/latest*.yml
      - if: startsWith(github.ref, 'refs/tags/v')
        shell: bash
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          gh release create "${GITHUB_REF_NAME}" release/*.exe release/*.blockmap release/latest*.yml \
            --title "DeepChat ${GITHUB_REF_NAME}" --generate-notes
```

- 首次发布前先 `workflow_dispatch` 跑一次，确认 `-setup.exe`、`-portable.exe`、`latest.yml` 与 `.blockmap` 都齐；再打 `v0.4.2` 标签。
- tag 触发时 `desktop:dist` 产出安装包，随后 `gh release create` 上传；如果 Release 已存在，命令会失败，需删掉同名 Release 或改成 `gh release upload --clobber`。
- macOS/Linux 暂不构建；等 Windows 首发稳定后，把 8.4 的 mac/linux target 拆成独立 matrix job，macOS 仍需 Developer ID + 公证。
- `electron-builder` 的自动更新元数据 `latest.yml` 必须随 Release 一起上传，否则 `electron-updater` 找不到更新。
- 版本号从 `package.json` 读；`desktop:dist` 固定追加 `--publish never`，发布动作交给 workflow 的 `gh`，避免构建阶段因缺少 `GH_TOKEN` 失败。
- CI 用 pnpm 10 + hoisted 布局安装；`electron-builder.yml` 显式设置 `electronDist: node_modules/electron/dist`，不再让打包器重新下载 Electron。
- `win.signAndEditExecutable: false` 绕过 `winCodeSign` 在 Windows 上创建 macOS 符号链接失败的问题；exe 的图标/版本资源改由 `afterPack` 钩子（`scripts/after-pack.cjs`）调用仓库内的 `build/rcedit.exe` 写入，安装后的快捷方式不再显示 Electron 默认图标。
- 桌面入口与渲染进程都已 bundle，打包期间 `scripts/package-desktop.mjs` 临时隐藏 `package.json.dependencies`，避开 electron-builder 的 pnpm 收集器在 hoisted 布局下找不到 `.pnpm/...` 的问题；结束（含失败）后恢复原文件。
- 本机打 NSIS 时需把 `TEMP`/`TMP` 指到工作区内，否则 `makensis` 会报 `!tempfile: Unable to create temporary file!`；CI 的 `%TEMP%` 正常，无需设置。

### 8.7 构建预算

| 项 | 目标 |
| --- | --- |
| `pnpm build`（Web） | < 20 s |
| `pnpm desktop:build`（main/preload） | < 2 s |
| 单平台安装包 | < 120 MB |
| 全矩阵 CI（Windows 发布 + macOS/Linux 构建） | < 15 min（含 Electron 下载缓存） |
| 冷启动到可交互 | < 3 s |

### 8.8 分发形态、安装后的文件与迁移

Windows 首发产出两个资产：

| 资产 | 形态 | 数据位置 | 自动更新 | 适用 |
| --- | --- | --- | --- | --- |
| `DeepChat-0.4.5-win-x64-setup.exe` | NSIS 安装包 | `%APPDATA%\DeepChat` | 支持 | 默认给群友 |
| `DeepChat-0.4.5-win-x64-portable.exe` | 单文件便携版 | `<exe目录>\data` | 不支持，手动覆盖 exe | U 盘、免安装、整包迁移 |

**NSIS 安装后**（per-user，默认路径；用户可在安装时改目录）：

```text
%LOCALAPPDATA%\Programs\DeepChat\
  DeepChat.exe
  Uninstall DeepChat.exe
  resources\
    app.asar
    app-update.yml
    tray.png
    trayTemplate.png
  locales\
  *.dll / *.pak / *.bin / *.dat       # Electron 运行时
```

**用户数据不在安装目录**，而在：

```text
%APPDATA%\DeepChat\
  desktop.json                        # 桌面设置与窗口状态
  IndexedDB\app_deepchat_0.indexeddb.leveldb
  Local Storage\leveldb
  Session Storage\
  logs\main.log
```

`userData` 下可能还有 `Cache`、`Code Cache`、`GPUCache`、`Crashpad` 等，都是可再生的缓存，迁移时可以不带。

**直接复制安装后的文件夹到另一台机器**：程序本身通常能启动（Electron 运行时已包含，不需要装 Node/Chrome；要求 x64、Windows 10+），但这不是“完整迁移”：

- 会话、附件、API Key、提供商配置、桌面设置都在 `%APPDATA%\DeepChat`，不会跟着安装目录走；只复制程序目录 = 一台全新的空应用。
- 注册表里的卸载项、开始菜单/桌面快捷方式、文件关联、自动更新元数据都不会跟着走；NSIS 的更新器按安装位置/注册表工作，复制后的目录不保证能自动更新。
- 未签名 exe 在新机器上仍会触发 SmartScreen；路径若在 `Program Files` 等只读位置，用户数据仍写 `%APPDATA%`，但程序自身更新会失败。
- 复制 `%APPDATA%\DeepChat` 必须在应用完全退出后做，LevelDB 有锁，运行中复制可能得到损坏的库。

因此：

- **要给群友“开包即用”**：发 `portable.exe`，让对方把 exe 和同目录 `data\` 一起复制；主进程按 `PORTABLE_EXECUTABLE_DIR` 把数据放在 `data/`，换机器后会话、Key、设置都在。
- **只想搬程序**：复制 NSIS 安装目录即可启动，但数据要另拷 `%APPDATA%\DeepChat`，且不要指望卸载/更新入口还在。
- **只搬数据**：优先用应用内“导出全部”ZIP，在新机器导入；比直接拷 LevelDB 安全。
- **跨架构**：首发只有 x64；Windows ARM64 不能直接跑 x64 包（除非系统模拟），不要把它当作通用分发格式。

## 9. 数据、迁移与隐私

### 9.1 路径

| 平台 | `app.getPath('userData')` |
| --- | --- |
| Windows | `%APPDATA%\DeepChat` |
| macOS | `~/Library/Application Support/DeepChat` |
| Linux | `~/.config/DeepChat` |

IndexedDB 在 `userData/IndexedDB/app_deepchat_0.indexeddb.leveldb`（Chromium 内部命名，不保证跨版本不变）；localStorage 在 `userData/Local Storage/leveldb`。备份应通过应用内 ZIP 导出，而不是直接拷贝这两个目录。

portable 版是例外：`PORTABLE_EXECUTABLE_DIR` 存在时，`userData` 是 `<exe目录>\data`，不是上表；安装版仍用上表。两种形态的 origin 都是 `app://deepchat`，数据格式一致，但 `data/` 与 `%APPDATA%` 不会自动互相同步。

### 9.2 origin 与迁移

- 生产 origin 固定 `app://deepchat`；**永远不要改 host 或 scheme**。
- 开发态 `http://127.0.0.1:8090` 是另一个 origin，开发数据与生产数据天然隔离；可以在开发时用 `DEEPCHAT_USER_DATA` 指定独立目录，避免污染本机正式数据。
- Web/Android 与 Desktop 的数据互不自动迁移；需要时用 ZIP 导出/导入（现有链路）。
- 从 0.4.0 起的桌面版本必须保持 origin 不变；若未来要换 scheme，先做“读取旧 origin → 写入新 origin”的一次性迁移页，再切换。

### 9.3 备份与卸载

- 应用内“导出全部”生成 ZIP，格式仍是 v3；导出包含会话 JSON 与可用图片原件，不含 API Key。
- 卸载默认保留 `userData`（`deleteAppDataOnUninstall:false`）；重装后数据还在。
- portable 版没有卸载器：删除 exe 与同级 `data/` 即彻底删除；只删 exe 会留下 `data/` 里的会话与 Key。
- “删除全部”沿用现有逻辑，清空会话/原件/草稿并停止生成；桌面端额外清理 `desktop.json` 里的窗口状态没必要，保留即可。

### 9.4 日志

- 主进程日志写 `userData/logs/main.log`，单文件 2 MB 轮转，保留 3 份。
- 只记：启动/退出、协议注册失败、窗口状态异常、网络桥错误码、更新状态、flush 超时。
- 不记：请求体、响应体、Authorization、API Key、完整 URL 的查询串。
- 设置页提供“打开日志目录”，方便用户反馈问题。

### 9.5 隐私边界

- 无遥测、无崩溃上报；更新检查会访问 GitHub Releases（可在设置里关闭自动检查）。
- 模型请求仍由本机直接发往用户配置的 Base URL；桌面端不经过任何中转服务器。
- Markdown 里的远程图片会由 Chromium 直接加载（CSP 允许 `https:`），这会暴露 IP；与 Web 行为一致，不额外代理。
- API Key 仍存 localStorage（明文）。P4 可评估 `safeStorage`：只加密 provider 的 `apiKey` 字段，启动时解密注入内存，不改变导出格式（导出本就不含 Key）。这是一次独立的安全增强，不放进首发。

## 10. 边界情况

| 场景 | 处理 |
| --- | --- |
| 首次启动、无 API Key | 沿用现有引导；设置→提供商 |
| 完全离线 | 历史/附件/设置可读；发送时网络错误，可重试；不阻塞启动 |
| 自定义提供商不返回 CORS 头 | 桌面走主进程，不受影响；Web 仍会失败（预期） |
| 自签证书 / 企业 MITM | 报证书错误；引导把根证书装进系统信任库；不提供“忽略证书” |
| 代理需要认证 | 报 `proxy-auth`；提示改用无认证代理或系统白名单 |
| 麦克风被系统拒绝 | 设置页提示 + 打开系统设置；录音按钮禁用 |
| 导出目标不可写/磁盘满 | 保存对话框阶段或写盘阶段报错；删除半成品；toast |
| 导出 ZIP > 4 GB | 现有 ZIP32 限制；提前提示“数据过大，建议分批导出”，不生成损坏文件 |
| 关窗时仍在流式生成 | 先 flush 当前增量，再退出；下次启动标记 stopped |
| 更新下载中断 | 保留旧版本；下次启动重试；设置页显示错误 |
| 应用被移到只读目录/权限不足 | 启动时检测 `userData` 可写；不可写则弹窗并退出，避免半可用状态 |
| 多显示器拔插 | 恢复窗口时校验 bounds，不可见则居中 |
| 高 DPI 缩放 | 用 `screen` 的 DIP 坐标；不写死像素 |
| 输入法组合输入 | 现有 `isComposing` 逻辑保留；菜单快捷键不绑定 Enter |
| 文件拖到输入框外 | `will-navigate` 拦截 `file://`，不整页跳转 |
| 第二实例/深链 | 聚焦已有窗口；未知会话 ID 忽略 |
| Linux 托盘不可用 | 创建失败则强制 `closeToTray=false`，避免“窗口消失” |
| macOS 未公证 | Gatekeeper 拦截；发布前完成公证，或在文档里给 `xattr` 临时绕过说明（不推荐） |
| Windows SmartScreen | 签名后仍可能有声誉积累期；发布说明里给“更多信息→仍要运行”指引 |
| Windows 首次启动以 `0x80000003` 退出 | 某些显卡/沙箱组合下 Chromium GPU 子进程 STATUS_BREAKPOINT；`desktop:dev` 自动用 `--no-sandbox --disable-gpu` 重试一次，打包版可加同名启动参数，不默认关闭沙箱 |
| 受限终端无法写 `%APPDATA%` | Electron 初始化 session 时可能 `0xC0000005`；开发指向 `.cache/desktop-profile`，生产要求 `userData` 可写，启动时给出明确错误而不是半可用 |
| 受限沙箱禁止命名管道 | 单实例锁 `requestSingleInstanceLock()` 可能直接中止进程；开发跳过，生产在正常桌面会话使用 |
| 系统睡眠/唤醒 | SSE 可能断流；现有错误/重试逻辑处理，不自动重发 |
| IndexedDB 损坏/被清理 | 启动时打不开库则提示“数据目录异常”，给导出/重置入口；不自动删库 |
| 旧版本数据升级 | `DB_VERSION` 迁移沿用现有逻辑；桌面不额外改 schema |

## 11. 测试

### 11.1 自动化

仓库目前没有测试框架。桌面端至少补三类：

1. **纯函数单测**（建议 `vitest`，仅 devDependency）：
   - multipart 序列化：字段名/文件名转义、空文件、多个文件、UTF-8 文件名。
   - header 过滤：`Cookie`/`Content-Length` 被丢弃，`Authorization`/`x-api-key` 保留。
   - URL 校验：`file:`/`javascript:`/`data:` 拒绝，`http(s)` 放行。
   - 窗口 bounds 校验：越界/负坐标/不在任何 display 时居中。
   - 更新状态机：checking→available→downloading→downloaded→error。
2. **桥集成测试**（Node `http` 起假服务 + Electron 主进程模块）：
   - 200 JSON、401 JSON、SSE 逐事件、慢响应、连接中断、abort 中途取消。
   - `FormData` 上传（含 10 MB 文件）字段与文件字节一致。
   - 响应超限、请求超限、超时。
3. **Electron E2E**（Playwright `_electron`，仅 CI 的桌面 job）：
   - 启动到可交互；新建会话、发消息（假 API）、收到流式回复。
   - 重启后会话仍在；关窗时 flush 生效（在流式中关窗，重开检查 stopped + 内容）。
   - 菜单“新建会话”、外链交给系统浏览器（mock `shell.openExternal`）。
   - `app://` 路径逃逸返回 403/404。
   - 导出保存对话框（mock dialog）写出的 ZIP 可被现有导入逻辑读取。

`pnpm type` 与 `pnpm lint` 必须覆盖 `desktop/**`；CI 的 desktop job 在打包前跑单测，E2E 可作为 nightly 或 tag 前手跑。

### 11.2 手动矩阵

| 平台 | 版本 | 必测 |
| --- | --- | --- |
| Windows 11 x64 | 23H2+ | 安装/卸载、SmartScreen、通知、托盘、麦克风、导出、更新 |
| Windows 10 x64 | 22H2 | 同上（Electron 最低支持范围内） |
| macOS 14 arm64 | — | 公证、Gatekeeper、Dock、麦克风 TCC、PDF 预览 |
| macOS 13 x64 | — | 同上 |
| Ubuntu 22.04 | GNOME | AppImage/deb、托盘、麦克风、PDF |
| 1366×768 / 100% 缩放 | — | 最小窗口、设置弹窗不溢出 |
| 4K / 200% 缩放 | — | 图标/菜单/弹窗清晰 |
| 无网络 / 代理 / 自签证书 | — | 错误文案与重试 |

### 11.3 安全测试

- 在渲染进程执行 `require('fs')`、`process`、`window.open('file:///...')`，确认全部不可用/被拦。
- 构造 `app://deepchat/../../secret`、`%2e%2e%2f`、`%00`，确认 403/400。
- 构造恶意 Markdown 链接 `javascript:`、`data:text/html`，确认不打开。
- 用假提供商指向 `http://127.0.0.1:...` 之外的地址，确认只允许 http/https。
- 检查打包产物：`asar list` 无源码 map、无 node_modules、无测试文件。

### 11.4 性能

- 冷启动：空库/1 万条消息/500 MB 附件三种数据量各测 5 次。
- 流式：1 万字回复的 IPC 次数与主进程 CPU；合批后应显著低于逐 chunk。
- 内存：空闲 10 分钟、连续 20 轮对话、导出 500 MB 后不持续增长。

## 12. 实施拆分

| 阶段 | 内容 | 主要文件 | 验收 |
| --- | --- | --- | --- |
| **P0 骨架**（2–3 天） | Electron 依赖、main/preload 最小窗口、开发脚本、菜单骨架；开发态加载 `http://127.0.0.1:8090`，现有 Web 功能可用 | `desktop/main/index.ts`、`desktop/main/window.ts`、`desktop/preload/index.ts`、`scripts/desktop-dev.mjs`、`package.json` | `pnpm desktop:dev` 打开窗口；新建会话/流式对话正常；窗口尺寸记忆 |
| **P1 承载与网络**（3–5 天） | `app://` 协议、CSP、网络桥（begin/chunk/end/abort、FormData、SSE、超时、错误映射）、`client.ts` 注入、`desktop.ts` 桥、路径逃逸与安全测试 | `protocol.ts`、`netBridge.ts`、`shared/ipc.ts`、`src/services/platform/desktop.ts`、`src/services/api/client.ts` | 打包/未打包都能加载 `app://`；自定义无 CORS 提供商可对话；停止生成、附件上传、语音 ASR 正常；刷新后数据仍在 |
| **P2 原生体验与落盘**（3–5 天） | 可 await 落盘、关窗/退出 flush、保存对话框导出、下载、外链、blob 预览、麦克风权限、菜单命令、桌面设置分组、托盘、单实例、通知 | `store.ts`、`db.ts`、`shareFile.ts`、`SettingsDialog.tsx`、`menu.ts`、`tray.ts`、`permissions.ts`、`files.ts` | 流式中关窗不丢已生成内容；导出走保存对话框；外链进系统浏览器；设置项即时生效 |
| **P3 打包发布**（4–6 天） | `electron-builder.yml`、图标、Windows 首发 CI（NSIS + portable）、未签名发布与 SmartScreen 说明、`verifyUpdateCodeSignature:false`、自动更新、开机启动、日志；macOS/Linux 配置保留但不阻塞 | `electron-builder.yml`、`build/*`、`scripts/build-*.mjs`、`.github/workflows/desktop.yml`、`updates.ts` | Windows 安装/卸载/升级通过；portable 复制 exe + `data/` 后可用；0.4.0-beta 能从 beta.1 更新；macOS/Linux 至少能构建 |
| **P4 增强**（可选） | 全局快捷键与快速输入、`safeStorage` 加密 Key、代理认证、Linux 开机启动、崩溃恢复提示、`protocol.registerSource` 优化 | 按需 | 单独评审，不阻塞 0.4.0 |

依赖关系：P1 依赖 P0 的窗口与构建；P2 的 flush 依赖 P1 的 IPC 基础设施；P3 依赖 P1/P2 稳定后再冻结 origin 与包名。P4 不进入首发。

**当前进度（2026-12-06）**

- **P0 完成**：`desktop:dev`/`desktop:start` 窗口可启动，窗口尺寸写入 `desktop.json`；受限终端下的 `%APPDATA%`、单实例锁、GPU 首崩已有开发态兜底（见 10 边界表）。
- **P1 完成**：生产加载 `app://deepchat/`，CSP 用内联脚本 hash 而非 `unsafe-inline`；主进程 `net.request` 桥已覆盖流式 SSE、Abort、FormData 上传；用户已验证窗口、流式回复、图片附件与中断回复。
- **P2 完成**：保存对话框 + 分块写盘、`shareFile` 四态、`SettingsDialog` 导出接入、`flushChatPersistence` 与关窗 3 秒等待已实现，并已由用户验证“导出/导入、取消、关窗后最后一段回复仍在”；外链改系统浏览器、麦克风权限按 origin + audio 放行已实现。
- **托盘/桌面设置/菜单命令已完成**：`desktop/main/{appState,commands,tray,integration}.ts` 与 `settings.ts` 的 `closeToTray`/开机启动/自动检查更新/全局快捷键持久化；`SettingsDialog` 新增桌面端分组；菜单与托盘命令经 `desktop:command` 交给 `App.tsx`。已实测：设置页显示、关闭到托盘与托盘恢复、全局快捷键 `Ctrl+Shift+Space`、设置重启后恢复、关闭托盘后正常退出；菜单项“设置”可打开设置。系统通知已接入回复完成/失败路径并可在设置中关闭，主进程用 `Notification.isSupported()` 把关；当前测试环境不支持通知，真实 toast 需在普通 Windows 桌面验证。启动最小化、日志目录与主进程 i18n 尚未实现。
- **便携版设置收敛**：`DesktopInfo` 增加 `capabilities`/`updateMode`；便携版隐藏“开机启动”“自动检查更新”，保留“检查新版本”（查询 GitHub 最新 Release，有新版本时打开下载页）；开发态仍提示自动更新仅安装版。已用 `PORTABLE_EXECUTABLE_DIR` 模拟验证设置页与提示框。
- **P3 安装包验证通过**：`electron-builder.yml`（NSIS + portable、`verifyUpdateCodeSignature:false`、`electronDist`、`signAndEditExecutable:false`）、`build/icon.png`、`build/tray*.png`、`build/entitlements.mac.plist`、`desktop/main/updates.ts`（electron-updater，仅打包版且非 portable 启用）与 `scripts/package-desktop.mjs` 已提交；`.github/workflows/desktop.yml` 只跑 Windows，tag 时用 `gh release` 上传安装包与 `latest.yml`。CI run 8（`c2d16c8`）已成功产出 `DeepChat-0.4.0-win-x64-setup.exe`、`-portable.exe`、`.blockmap`、`latest.yml`，artifact 约 234 MB；本机也用工作区内 `TEMP` 完整生成同名产物。用户已验证安装包可正常安装/启动；0.4.0→0.4.1 的自动更新已在真实安装版上验证：发现 0.4.1、下载 setup.exe、`update-downloaded` 弹框、安装向导完成后应用版本变为 0.4.1。
- **配套 CI 回归已修复**：`pages.yml` 与 `android.yml` 原先固定 pnpm 12.6.0，和桌面链路的 pnpm 10 + hoisted 布局不一致，`Install dependencies` 失败。统一为 pnpm 10.15.0 + `--node-linker=hoisted` 后，Pages run `46293131107` 与 Android run `46293130905` 均成功。
- **v0.4.0 已发布**：[Release](https://github.com/Wrderly/DeepChat/releases/tag/v0.4.0) 已上传 `DeepChat-0.4.0-win-x64-setup.exe`、`-portable.exe`、`.blockmap`、`latest.yml` 与 `deepchat-v0.4.0.apk`；tag 触发的 Windows run `46293882796`、Android run `46293882781` 均成功；后续 0.4.1 已用于自动更新实测。
- **v0.4.1 已发布**：[Release](https://github.com/Wrderly/DeepChat/releases/tag/v0.4.1) 新增系统通知（回复完成/失败、点击定位会话、设置可关闭），修正便携版设置能力与检查新版本，并修复打包失败时 `package.json` 未恢复的问题。Windows run `46299498012` 成功；0.4.0→0.4.1 自动更新已实测下载、安装向导和重启后版本升级。当前测试环境 `Notification.isSupported()` 为 false，真实系统 toast 仍需在普通 Windows 桌面上确认。启动最小化、日志目录、主进程菜单/托盘 i18n 放入 P4。
- **v0.4.2 修复安装版图标**：`afterPack`（`scripts/after-pack.cjs`）用 `build/rcedit.exe` 给 `DeepChat.exe` 写入 `build/icon.ico` 与版本资源；`signAndEditExecutable` 保持 false，不再触发 winCodeSign。本机 `desktop:dist` 产出的 setup/portable/解包 exe 图标均为蓝底气泡，版本资源为 0.4.2。
- **v0.4.3 新增会话状态栏**：输入区底部常驻显示生成速度、累计 Token、缓存命中率与上下文占用；移除「内容由 AI 生成，请仔细甄别」提示；修正 OpenAI 兼容接口缓存字段的用量口径，内置 DeepSeek 模型按 1M 上下文窗口计算占用。
- **v0.4.4 补齐自定义提供商能力**：模型可自行调用 `web_search` / `read_url`（客户端工具循环，最多 4 轮、4 路并发、搜索失败重试）；自定义 Anthropic 支持 PDF 内联（需 `document`）；新增「标准 Anthropic / DeepSeek 兼容」模式；`tools` / `vision` 能力门控与旧配置一次性迁移；模型列表拉取兼容 `api.deepseek.com` 根路径且零模型可拉取；多轮 usage 累计；`latest_reminder` 并入用户消息以稳定 system 前缀；归档带 `client_tool`，导入后可还原并回放客户端工具调用。仍未签名。

- **v0.4.5 时间注入可配置**：设置 → 模型参数 → 时间注入，可分别关闭「附带日期」与「附带地点」（默认全开）；关闭只影响新提问，历史轮里已附带的 `latest_reminder` 仍随上下文发送，前缀缓存不受影响；平台名改为按端注册（桌面 `App`、网页 `Web`）。顺带修复 `start.bat`：依赖安装失败时不再中断启动，改用现有 `node_modules` 继续。仍未签名。

> 测试环境说明：从 DSH 的 workspace-write 沙箱终端启动 Electron 时，子进程继承受限令牌，系统保存对话框会拒绝写 `C:\Users\PC\Downloads`（管理员 pwsh 不受此限制）。这是沙箱行为，不是应用缺陷；正常从 Explorer 启动或保存到工作区目录即可。

## 13. 风险与回退

| 风险 | 影响 | 缓解 | 回退 |
| --- | --- | --- | --- |
| Electron 大版本升级引入回归 | 启动/渲染异常 | 固定大版本，按月小版本升级；CI 跑 E2E | 回退到上一个 Electron 版本 |
| `app://` origin 变更导致数据“消失” | 高 | 常量 + 评审 + 迁移测试 | 保留旧 scheme 读取页，做一次性迁移 |
| 网络桥破坏流式/上传 | 高 | 契约测试 + 假 SSE 服务 + `DEEPCHAT_NET_BRIDGE=0` | 临时回退渲染进程 fetch（仅桌面调试） |
| CORS 绕过带来安全面 | 中 | 只允许 http/https、header 过滤、无 Cookie、无文件读、CSP | 关闭桥，恢复受限直连 |
| pnpm + electron-builder 打包异常 | 中 | 显式 `esbuild` bundle；`files` 排除 node_modules；打包后 `asar list` 检查 | 改用 staging `package.json` / `pnpm deploy` |
| 首发不签名导致 SmartScreen/杀软误报 | 中 | Release 附 SHA-256；安装说明给“更多信息→仍要运行”；更新用 `verifyUpdateCodeSignature:false` | 补 OV 证书或 Azure Trusted Signing；macOS 发布前必须签名+公证 |
| 自动更新发坏版本 | 高 | beta 通道先发；升级前备份提示；`latest.yml` 审核 | 发更高版本修复；下架 Release |
| 包体 100 MB+ 不可接受 | 中 | 压缩、去 map、按需资源 | 评估 Tauri spike（需重写网络/文件层） |
| Linux 托盘/桌面差异 | 低 | 托盘失败禁用 closeToTray；AppImage 为主 | 只发 AppImage，deb 后置 |
| 关窗 flush 超时 | 中 | 3 s 上限 + 日志；`settleInterrupted` 兜底 | 强制退出，接受最后一条增量丢失 |
| 旧数据/旧版本升级 | 中 | 不改 schema；origin 不变；升级前导出 | 保留旧安装包，指导用户回退并导入 ZIP |

## 14. 已定项与待确认

已定（2026-11-29）：

1. **首发平台**：Windows x64。macOS/Linux 只保留构建配置，不阻塞 0.4.0。
2. **代码签名**：首发不签名；Windows 用 `verifyUpdateCodeSignature:false` 让未签名更新可用。macOS 后续发布时再补 Apple Developer ID + 公证。
3. **更新托管**：GitHub Releases（`publish` 已指向 `Wrderly/DeepChat`）；tag 构建只由 Windows job 发布资产。
4. **关闭行为**：默认“关闭即退出”；用户可在设置里开启“关闭到托盘”。
5. **包体**：接受 Electron 80–120 MB 的包体；不做 Tauri 并行实现。
6. **分发形态**：NSIS 安装版 + portable 单 exe；portable 数据放 exe 同级 `data/`。

仍需确认：

7. **仓库公开性**：`Wrderly/DeepChat` 是否公开？私有仓库的 Release 需要 token，不能放进客户端；私有场景要单独建公开的 releases 仓库，或改用 generic HTTPS 更新源。这决定自动更新能否按上面的 GitHub 方案直接工作。
8. **应用标识**：`appId` 沿用 `com.wrderly.deepchat`、产品名 `DeepChat` 是否确定？`author`/`maintainer` 邮箱填什么？
9. **全局快捷键**：是否需要 `Ctrl+Shift+Space` 快速唤起？与现有工具冲突时是否允许用户改键？
10. **草稿持久化**：桌面关窗会丢未发送文本（现有 `drafts` 只在内存）。是否要在 0.4.0 一并做 localStorage 草稿？
11. **标题栏**：首发保留系统标题栏，还是做自绘（`titleBarStyle:'hidden'` + 自定义拖拽区）？本文建议首发不做。
12. **API Key 安全**：是否要在 0.4.0 就用 `safeStorage` 加密（会改动 provider 存储读写），还是留到 P4？

## 附录 A：IPC 通道

| 通道 | 类型 | 请求 | 响应 |
| --- | --- | --- | --- |
| `desktop:get-info` | invoke | — | `{version, platform, isPackaged, userDataPath}` |
| `desktop:get-settings` | invoke | — | `DesktopSettings` |
| `desktop:set-settings` | invoke | `Partial<DesktopSettings>` | `DesktopSettings` |
| `desktop:set-locale` | send | `'zh' \| 'en'` | —（重建菜单） |
| `desktop:check-updates` | invoke | — | `{status}` |
| `desktop:open-data-folder` | invoke | — | `void` |
| `desktop:open-logs` | invoke | — | `void` |
| `desktop:save-file` | invoke | `{suggestedName, size}` | `{status:'ok', token, path} \| {status:'canceled'} \| {status:'error', message}` |
| `desktop:write-file-chunk` | invoke | `{token, bytes}` | `void` |
| `desktop:end-file` | invoke | `{token}` | `{bytesWritten}` |
| `desktop:abort-file` | invoke | `{token}` | `void` |
| `net:begin` | invoke | `NetBegin` | `{ok:true}` / `{ok:false, code, message}` |
| `net:chunk` | invoke | `{requestId, bytes}` | `void`（ack 即背压） |
| `net:end` | send | `{requestId}` | — |
| `net:abort` | send | `{requestId}` | — |
| `net:event` | main→renderer | `NetEvent` | — |
| `desktop:command` | main→renderer | `DesktopCommand` | — |
| `desktop:update-state` | main→renderer | `{status, percent?, version?, message?}` | — |

## 附录 B：`desktop.json`

```json
{
  "version": 1,
  "closeToTray": false,
  "launchAtLogin": false,
  "startMinimized": false,
  "notifications": true,
  "autoUpdate": true,
  "globalShortcut": "CommandOrControl+Shift+Space",
  "locale": "zh",
  "window": { "x": 120, "y": 80, "width": 1280, "height": 800, "maximized": false }
}
```

- 读取时逐字段校验，未知字段丢弃，缺失用默认值；写入用“临时文件 + rename”避免半写。
- `window` 的坐标是 DIP；恢复前用 `screen.getAllDisplays()` 校验。
- 该文件不含 API Key、不含会话内容，可以安全地让用户打开数据目录查看。

## 附录 C：关键常量

| 常量 | 值 |
| --- | --- |
| `APP_ORIGIN` | `app://deepchat` |
| `APP_ID` | `com.wrderly.deepchat` |
| 窗口默认/最小 | 1280×800 / 960×600 |
| 请求体上限 | 64 MB（与附件单文件上限一致） |
| 响应上限 | 128 MB（普通）/ 256 MB（SSE 累计） |
| 单窗口并发请求 | 16 |
| 连接超时 / 空闲超时 | 120 s / 10 min |
| IPC 分片 | 4 MB |
| 响应合批 | 16 ms 或 64 KB |
| 退出 flush 超时 | 3 s |
| 日志轮转 | 2 MB × 3 |
| 应用目标版本 | 0.4.3 |
