# 会话状态栏（UsageBar）设计方案

> 状态：已实施（P0–P3）。本文档保留为设计与实施记录。
> 适用版本：DeepChat 0.4.2
> 日期：2026-12-06
>
> 实施差异（v1）：速度采用从首个 delta 到当前的累计平均（300ms 刷新，输出 ≥20 token 且持续 ≥500ms 才显示），未做 EMA、3 秒窗口和首 token 延迟；上下文仅在最后一条可见消息是带 usage 的 assistant 时取精确值，否则按可见文本估算并在 tooltip 标注「估算」，不显示 `—`；窗口按会话模型解析；ProviderEditor 仅校验大于 0，未设 10M 上限。

## 1. 结论

在输入区底部常驻一行会话状态栏，展示三组信息：

1. 生成速度（`tok/s`）
2. 本会话累计用量（`tok` + 缓存命中率）
3. 上下文占用（细进度条 + 百分比）

同时移除「内容由 AI 生成，请仔细甄别」提示。状态栏占据原提示的同一行位置，底部只保留一层，输入区总高度不变。统计范围限定为**当前会话的当前分支**，不显示轮次，不提供显示开关。

## 2. 已确认决策

| 决策项     | 结论                                                                 |
| ---------- | -------------------------------------------------------------------- |
| 统计范围   | 本会话当前分支（不含其他分支、不含其他会话）                         |
| 栏位位置   | 输入框正下方，`SessionView` 底部输入容器内                           |
| 轮次       | 不显示                                                               |
| 空闲速度   | 保留本会话上次生成值；刷新页面后显示 `—`                             |
| 上下文窗口 | 内置 DeepSeek 官方模型 1,000,000；自定义提供商可填写，默认 1,000,000 |
| 开关       | 常驻，不提供设置项                                                   |
| 免责声明   | 移除（`SessionView` 与 `Welcome` 两处）                              |
| 移动端     | 保留三段，压缩间距；缓存命中可缩写                                   |

## 3. 视觉与布局

### 3.1 桌面

```
┌────────────────────────────────────────────────────────────┐
│  DeepSeek V4 Pro ▾                                   ↑     │
└────────────────────────────────────────────────────────────┘
      42 tok/s        12.4K tok · 缓存命中 97%      ▮▯▯ 5%
```

### 3.2 移动端（≤430px）

```
┌──────────────────────────────┐
│  DeepSeek V4 Pro ▾     ↑     │
└──────────────────────────────┘
   42 tok/s   12.4K tok · 缓存 97%   ▮ 5%
```

### 3.3 规格

| 项       | 值                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------- |
| 行高     | 16px（字号 11px），上下 padding 6px，盒高 28px                                                            |
| 盒高变量 | 统一使用 `--usage-bar-height: 28px`，避免欢迎页预留与状态栏实际高度漂移                                   |
| 颜色     | `--dsw-alias-label-tertiary`                                                                              |
| 数字字体 | `font-variant-numeric: tabular-nums`，避免刷新时抖动                                                      |
| 组内分隔 | `·`，透明度约 0.45                                                                                        |
| 组间距   | 14px（移动端 10px）                                                                                       |
| 对齐     | 整行居中，跟随输入框宽度                                                                                  |
| 背景     | 透明，继承 `.inputContainer` 的渐变背景                                                                   |
| 换行     | 禁止换行；`white-space: nowrap`                                                                           |
| 进度条   | 32×4px，圆角 2px；轨道 `--dsw-alias-border-l2`，填充 `--dsw-alias-brand-primary`；非零时 `min-width: 2px` |
| 危险态   | 上下文 ≥90% 时文字与填充转为 `--dsw-alias-state-error-primary`                                            |
| 图标     | 默认不加；如需要，用量段可加 12px 的 `IconDataOutline16`                                                  |

### 3.4 与免责声明的关系

- `src/components/session/SessionView.tsx:38-41`：删除 `.caveat` 那行，替换为 `<UsageBar session={session} />`。
- `src/components/session/Welcome.tsx:17`：删除移动端 caveat。
- `src/components/session/SessionView.module.css:52-60`：删除 `.caveat`。
- `src/components/session/Welcome.module.css:58-67`：删除移动端 `.caveat`。
- `src/i18n/zh.ts:3`、`src/i18n/en.ts:5`：删除 `contentCaveat`（确认无其他引用后）。

原 caveat 的盒高正好是 16px 行高 + 上下 6px padding = 28px。状态栏采用同样的盒高，因此 `SessionView` 里移除提示、换成状态栏后，输入框位置和输入区总高度都不变。

但欢迎页需要单独处理，否则首句前后输入框会跳动：

- **移动端会跳**：欢迎页的输入框是吸底的，原来下面垫着同高 28px 的 caveat。如果只删 caveat、不在原位预留空间，首句发送前输入框底边距安全区 0；发送后 `SessionView` 里状态栏占 28px，输入框会**向上跳 28px**。
- **桌面端不会因删 caveat 而跳**：桌面欢迎页本来就是垂直居中布局，caveat 只在移动端渲染；首句后输入框移到底部是既有行为，与本次改动无关。如果希望桌面端也完全不动，需要把欢迎页改成吸底布局，属于另一项设计，不在本方案内。

修正方式（移动端）：

- 在 `src/app/global.css` 增加 `--usage-bar-height: 28px`，状态栏盒高和欢迎页预留都引用它。
- `Welcome.module.css` 移动端 `.welcome` 的 `padding-bottom` 从 `var(--safe-area-bottom)` 改为 `calc(var(--safe-area-bottom) + var(--usage-bar-height))`；欢迎页本身不渲染状态栏。
- 这样欢迎页输入框底边 = 安全区 + 28px，与 `SessionView` 中输入框 + 状态栏的落点一致，首句发送前后不位移。

结论：移动端必须预留这 28px；桌面端不需要额外处理。

## 4. 数据口径

### 4.1 本会话累计用量

```
prompt(turn) = input_tokens + cache_creation_input_tokens + cache_read_input_tokens
total        = Σ prompt(turn) + Σ output_tokens
cacheHitRate = Σ cache_read_input_tokens / Σ prompt(turn)
```

- 只统计 `getVisibleMessages(session)` 返回的当前分支，其他分支不参与。
- 每条有 `usage` 的 assistant 都计入，包括 `stopped` / `error`；只要 `usage` 存在，就代表服务端已经计费。
- 累计用量是「处理量」而不是上下文占用：每一轮的 prompt 都包含历史，因此总量会远大于上下文，这是预期行为。
- `cacheHitRate` 在 prompt 为 0 时为 `null`；显示时四舍五入到整数，`0 < rate < 1%` 显示 `<1%`。

### 4.2 上下文占用

```
used  = 最近一条有 usage 的 assistant 的 prompt + output
ratio = used / contextWindow
```

- 直接使用服务端返回的 usage，不从文本反推；这条 assistant 的 prompt 基本等于下一次请求会发送的量。
- 流式期间 `usage.output_tokens` 仍为 0，用实时估算输出补足，百分比随生成缓慢增长；`message_delta` 到达后改用精确值。
- 只取当前分支上最后一条有 usage 的 assistant；若最后一条没有 usage，则回退到上一条。
- 模型取该条消息的 `message.model`，其次 `session.model`；提供商被删除时窗口回退为默认值。
- 新会话（没有任何 assistant）视为 `used = 0`，显示 `0%`。
- 有 assistant 但全部没有 usage（导入历史、旧数据）时，上下文不可用，显示 `—`，不显示 0%。
- 超过窗口时封顶 100%，并进入危险态。

### 4.3 缓存命中率显示规则

- 内置 DeepSeek（`preset === 'deepseek'`）：只要 prompt > 0 就显示，包括首条消息的 `0%`。
- 自定义提供商：只有观察到缓存读或缓存写（`cache_read > 0 || cache_creation > 0`）时才显示，避免对不支持缓存的提供商永久显示 0%。
- 没有缓存数据时隐藏该子段，只显示 `N tok`。

### 4.4 生成速度

```
最终值 = output_tokens / max(1, (lastDeltaAt - firstDeltaAt) / 1000)
实时值 = 最近 3 秒的估算 token 增量 / 3 秒
估算   = Σ(中文字符 × 1 + 其他字符 × 0.25)
```

- 首 token 延迟单独记录，只出现在 tooltip（`首 token 0.8s`），不常驻。
- 思考内容与正文的 delta 都计入；`signature` 和 citations 不计。
- 每 300ms 发布一次实时值，使用 EMA（α=0.4）平滑；开始生成 500ms 内或估算 token 不足 20 时显示 `—`，避免闪烁。
- 生成结束后用 usage 校正为最终值，并保留在内存中供该会话继续显示；tooltip 标注「上次生成」。
- 刷新页面后实时指标清空，显示 `—`，直到下一次生成。
- 估算误差 ±20% 属正常范围；tooltip 注明「实时估算」，主行不加 `≈`。

### 4.5 必须先修的 usage 口径

`src/services/api/openai.ts:21-26` 当前实现：

```ts
const toUsage = (usage: OpenAIChunk['usage']): MessageUsage => ({
  input_tokens: usage?.prompt_tokens ?? 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
  output_tokens: usage?.completion_tokens ?? 0,
})
```

问题：OpenAI 兼容协议的 `prompt_tokens` 已包含缓存命中，而 `MessageUsage.input_tokens` 的语义是「未命中缓存的输入」。当前实现把缓存 token 同时计入 `input_tokens` 和 `cache_read_input_tokens`。

举例：实际 prompt 10,000、全部命中缓存时，会显示 `input 10,000 + cache_read 10,000 = 20,000`，命中率只有 50%；正确结果应为 `input 0 + cache_read 10,000 = 10,000`，命中率 100%。

修复：

```ts
const toUsage = (usage: OpenAIChunk['usage']): MessageUsage => {
  const prompt = usage?.prompt_tokens ?? 0
  const hit = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0
  const miss = usage?.prompt_cache_miss_tokens ?? Math.max(0, prompt - hit)
  return {
    input_tokens: miss,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: hit,
    output_tokens: usage?.completion_tokens ?? 0,
  }
}
```

同时给 `src/services/api/convert.ts` 里的 `OpenAIChunk.usage` 补充 `prompt_cache_hit_tokens?` 与 `prompt_cache_miss_tokens?`（DeepSeek 的 OpenAI 兼容接口使用这两个字段）。

Anthropic 链路本来就分开上报 `input_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens`，不需要改。

历史数据无法回填；导入会话没有 usage，按 4.2 的规则降级。

## 5. 上下文窗口

内置 DeepSeek 官方模型（`deepseek-flash`、`deepseek-v4-pro`）按 1,000,000 token 设置。官方文档标注两个模型的 context length 均为 1M、最大输出 384K：[Models & Pricing | DeepSeek API Docs](https://api-docs.deepseek.com/quick_start/pricing/)。

类型与默认值：

```ts
// src/services/providers/types.ts
export type ProviderModel = {
  id: string
  name: string
  capabilities: ModelCapability[]
  /** 上下文窗口（token）；缺省按 1_000_000 处理 */
  contextWindow?: number
}
```

```ts
// src/services/providers/constants.ts
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
```

- 两个内置模型显式写入 `contextWindow: DEFAULT_CONTEXT_WINDOW`。
- 解析顺序：提供商内该模型的 `contextWindow`（用户显式填写）→ `DEFAULT_CONTEXT_WINDOW`。
- 已保存的旧提供商记录没有该字段，回退到 1M，不需要迁移。
- `ProviderEditor` 的模型行增加「上下文窗口」数字输入，单位 token，留空等于 1M，范围 1,000–10,000,000；旁边给出提示「自定义模型请按服务商文档填写，默认 1,000,000」。
- 自定义模型如果实际窗口小于 1M，百分比会偏小；可编辑字段和 tooltip 里的 `used / window` 是纠错入口。

## 6. 组件与数据流

```
SSE 事件 → streamReply 循环 → applyEvent（usage 写入 message，落库）
                    ↘ streamMetrics.noteDelta（仅内存，不落库）
渲染：SessionView → UsageBar
  ├─ sumUsage(getVisibleMessages(session))       // 持久化 usage
  ├─ contextUsage(last usage, contextWindow)
  └─ useStreamMetric(session.id)                 // 实时速度与输出估算
```

### 6.1 新增文件

| 文件                                           | 职责                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `src/services/chat/usage.ts`                   | 纯函数：`promptTokens`、`sumUsage`、`contextUsage`、`formatTokens`               |
| `src/services/chat/streamMetrics.ts`           | 内存实时指标：`Map<sessionId, StreamMetric>`、300ms 发布、`useSyncExternalStore` |
| `src/components/statusBar/UsageBar.tsx`        | 三段渲染、tooltip、空态                                                          |
| `src/components/statusBar/UsageBar.module.css` | 状态栏样式                                                                       |

### 6.2 修改文件

| 文件                                                  | 改动                                                  |
| ----------------------------------------------------- | ----------------------------------------------------- |
| `src/components/session/SessionView.tsx:38-41`        | caveat 替换为 `<UsageBar session={session} />`        |
| `src/components/session/SessionView.module.css:52-60` | 删除 `.caveat`                                        |
| `src/components/session/Welcome.tsx:17`               | 删除移动端 caveat                                     |
| `src/components/session/Welcome.module.css:58-67`     | 删除 `.caveat`；移动端 `.welcome` 补 28px 底部预留    |
| `src/app/global.css`                                  | 新增 `--usage-bar-height: 28px`，供状态栏与欢迎页共用 |
| `src/services/chat/store.ts`                          | `streamReply()` 中埋点：开始、delta、usage、结束      |
| `src/services/providers/types.ts:12-18`               | `ProviderModel.contextWindow?`                        |
| `src/services/providers/constants.ts:16-25`           | `DEFAULT_CONTEXT_WINDOW`，内置模型写入 1M             |
| `src/components/settings/ProviderEditor.tsx:370-411`  | 模型行增加上下文窗口输入                              |
| `src/services/api/openai.ts:21-26`                    | usage 归一化修复                                      |
| `src/services/api/convert.ts`                         | `OpenAIChunk.usage` 增加缓存字段                      |
| `src/i18n/zh.ts`、`src/i18n/en.ts`                    | 新增文案；删除 `contentCaveat`                        |

### 6.3 计算骨架

```ts
// src/services/chat/usage.ts
export type UsageTotals = {
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
  total: number
  cacheHitRate: number | null
}

export function promptTokens(usage: MessageUsage): number {
  return usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens
}

export function sumUsage(session: Session): UsageTotals {
  let input = 0
  let cacheWrite = 0
  let cacheRead = 0
  let output = 0
  for (const message of getVisibleMessages(session)) {
    if (message.role !== 'assistant' || !message.usage) continue
    input += message.usage.input_tokens
    cacheWrite += message.usage.cache_creation_input_tokens
    cacheRead += message.usage.cache_read_input_tokens
    output += message.usage.output_tokens
  }
  const prompt = input + cacheWrite + cacheRead
  return {
    input,
    cacheWrite,
    cacheRead,
    output,
    total: prompt + output,
    cacheHitRate: prompt > 0 ? cacheRead / prompt : null,
  }
}

export function formatTokens(value: number): string {
  const n = Math.max(0, value)
  if (n < 1_000) return String(Math.round(n))
  if (n < 1_000_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  }
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}
```

```ts
// src/services/chat/streamMetrics.ts（结构示意）
export type StreamMetric = {
  sessionId: string
  phase: 'connecting' | 'streaming' | 'done' | 'stopped' | 'error'
  startedAt: number
  firstDeltaAt: number | null
  lastDeltaAt: number | null
  estOutput: number
  outputTokens: number
  speed: number | null
  ttft: number | null
}

export const streamMetrics = {
  start(sessionId: string, at: number): void,
  delta(sessionId: string, text: string, at: number): void,
  usage(sessionId: string, outputTokens: number): void,
  finish(sessionId: string, phase: StreamMetric['phase'], at: number): void,
  get(sessionId: string): StreamMetric | undefined,
  subscribe(listener: () => void): () => void,
  getVersion(): number,
}
```

`streamReply` 中的埋点位置：

- 设置 `streaming[sessionId]` 后调用 `streamMetrics.start(sessionId, Date.now())`。
- 循环内 `applyEvent` 之后，遇到 `content_block_delta` 的 `text` / `thinking` 调用 `delta`；遇到 `message_delta` 调用 `usage`。
- `finally` 中根据 `reply.status` 调用 `finish`。
- 删除会话时清理对应指标（可选）。

流式期间的显示值：

```ts
const exactOutput = streamingReply?.usage?.output_tokens ?? 0
const metric = streamMetrics.get(sessionId)
const liveOutput =
  metric?.phase === 'streaming' ? Math.max(exactOutput, metric.estOutput) : exactOutput
// totals.total 已包含 exactOutput（通常为 0），替换成 liveOutput
const totalDisplayed = totals.total - exactOutput + liveOutput
// 上下文同理：used = prompt + liveOutput
```

## 7. 状态矩阵

| 场景                           | 速度                       | 用量                      | 上下文       |
| ------------------------------ | -------------------------- | ------------------------- | ------------ |
| 新会话，尚未发送               | `— tok/s`                  | `0 tok`                   | `0%`         |
| 请求已发出、message_start 未到 | `— tok/s`                  | `0 tok`                   | `0%`         |
| 流式生成中                     | 实时值                     | 增长（prompt + 估算输出） | 增长（估算） |
| 生成完成                       | 最终值，保留               | 精确值                    | 精确值       |
| 用户停止                       | 最终值（有 usage）或估算值 | 已产生的 usage            | 同左         |
| 请求错误（有 message_start）   | `—`                        | 已产生的 prompt           | 同左         |
| 导入历史/旧数据                | `—`                        | `—`                       | `—`          |
| 自定义提供商不返回 usage       | 估算速度                   | `—`                       | `—`          |
| 切换分支                       | 该会话上次速度             | 立即重算                  | 立即重算     |
| 刷新页面                       | `—`                        | 持久化值                  | 持久化值     |
| 删除会话                       | 清理指标                   | —                         | —            |

tooltip（桌面 hover）示例：

```
本会话用量（当前分支）
输入 6,200 · 缓存写入 0 · 缓存命中 5,980
输出 1,120 · 合计 7,320 tok
缓存命中率 96.5%
上下文 7,100 / 1,000,000（5.5%，按最近一次请求估算）
生成速度 42 tok/s（首 token 0.8s · 上次生成）
```

移动端没有 hover，v1 不提供点击浮层；三段核心信息在行内直接可见。

## 8. 性能、文案与无障碍

- `streamMetrics` 每 300ms 才发布一次，不在每个 delta 上触发 React 渲染。
- `sumUsage` 是 O(消息数) 的纯遍历；会话通常只有几十到几百条消息，逐帧重算足够。若后续会话很长，可按 message id + usage 做增量缓存。
- 状态栏组件使用 `useSyncExternalStore` 订阅实时指标；usage 从 props 的 session 读取。
- 文案 key（zh/en 同步）：

```
usageBarSpeed          '{value} tok/s'
usageBarTokens         '{value} tok'
usageBarCacheHit       '缓存命中 {percent}%'
usageBarCacheHitShort  '缓存 {percent}%'
usageBarContext        '{percent}%'
usageBarDetailsTitle   '本会话用量（当前分支）'
usageBarInput          '输入'
usageBarCacheWrite     '缓存写入'
usageBarCacheRead      '缓存命中'
usageBarOutput         '输出'
usageBarTotal          '合计'
usageBarRate           '缓存命中率'
usageBarContextDetail  '上下文 {used} / {window}'
usageBarTtft           '首 token {seconds}s'
usageBarLastSpeed      '上次生成'
usageBarEstimate       '实时估算'
usageBarNoUsage        '该会话未记录用量'
usageBarContextWarn    '上下文接近上限，建议新开对话或压缩历史'
```

- 整行一个 `aria-label`，例如「本会话生成速度 42 token 每秒，累计 12400 token，缓存命中 97%，上下文 5%」；不使用 `aria-live`，避免高频更新打断读屏。
- 上下文 ≥90% 时只变红，不弹提示；tooltip 中加一句「建议新开对话或压缩历史」。

## 9. 实施阶段

| 阶段       | 内容                                                      | 预估     |
| ---------- | --------------------------------------------------------- | -------- |
| P0         | 修复 OpenAI usage 口径；新增 `usage.ts` 与 `formatTokens` | 0.5 天   |
| P1         | 静态状态栏、移除 caveat、欢迎页 28px 预留、布局与 i18n    | 0.5–1 天 |
| P2         | `streamMetrics`、实时速度、流式用量/上下文增长            | 1 天     |
| P3         | `contextWindow` 字段与编辑入口、移动端细节、无障碍        | 0.5–1 天 |
| P4（可选） | 移动端点击浮层、每消息 token 徽标                         | 1 天     |

## 10. 验证清单

- [ ] `pnpm type`
- [ ] `pnpm type:desktop`
- [ ] `pnpm lint`
- [ ] `pnpm build`
- [ ] `pnpm format`
- [ ] 新会话：`0 tok` / `0%` / `— tok/s`
- [ ] 首轮生成：速度从 `—` 变为实时值，完成后定格
- [ ] 第二轮：缓存命中率出现且量级合理
- [ ] 停止、重新生成、错误中断
- [ ] 切换分支后用量与上下文立即变化
- [ ] 导入历史会话：用量与上下文显示 `—`，不显示 0
- [ ] 自定义 OpenAI 提供商：不返回 usage 时只显示估算速度
- [ ] 上下文窗口改为 128,000 后百分比同步变化
- [ ] 390×844、430px、320px 视口不换行、不溢出
- [ ] 桌面 1440px、明暗主题
- [ ] 移除 caveat 后底部高度与原来一致
- [ ] 移动端首句发送前后输入框底边不位移（同一视口坐标/截图对比）
- [ ] 刷新页面后速度回到 `—`，用量仍在

## 11. 风险

- 自定义模型默认 1M 可能与实际窗口不符，百分比偏小；依赖可编辑字段和 tooltip 的 `used / window` 兜底。
- 实时 token 估算有 ±20% 误差；最终值以 usage 为准。
- 部分 OpenAI 兼容服务不返回 usage，状态栏只能显示估算速度。
- 导入历史与旧数据没有 usage，无法回填。
- 修复 usage 口径会改变历史导出中的 `accumulated_token_usage` 统计，需要在导出场景回归一次。
- 欢迎页预留高度若与状态栏实际盒高不同源，首句发送时输入框仍会跳 28px；两边统一引用 `--usage-bar-height`。
- 「常驻」意味着无数据时也会显示 `—`，这是有意的诚实降级；如果后续希望隐藏，再单独讨论。
