# DeepSeek 网页版的提示词组织与时间注入

> 状态：调研结论（未改动产品代码）。
> 调研日期：2026-12-08（星期二，Asia/Shanghai）。
> 取证方式：官方文档 + 前端产物审计 + API 侧实测，三线交叉验证。
> 复现脚本：`scripts/probe-latest-reminder.mjs`。

## 1. 结论

1. 网页版**不把当前时间写进系统提示词**。每轮对话在 user 消息**紧前面**插入一条独立的元数据消息
   `{"role": "latest_reminder", "content": "<date>,<weekday>,<location>,<platform>,<language>"}`，
   例：`2026-12-08,星期二,Shanghai,Web,中文`。
2. 注入精度只到**日**，不含时分秒。实测模型明确回答「上下文里没有当前时间信息」。
3. 系统提示词由**服务端**持有且极简：头部上下文（当前日期 / 用户位置）+ 工具 schema（如 `search`）。
   前端 bundle 中不存在任何提示词文本。
4. 前端只负责提供**元数据请求头**（平台、语言、时区偏移等），日期本身由服务端按用户时区生成，
   因此客户端无法伪造「今天是几号」。
5. 后端对该消息有**专用解析器与严格校验**（字段数、weekday 与 date 在同一语言下的一致性、
   必须紧跟 user 消息），可据此判定这不是普通文本拼接。

## 2. 契约（来自官方文档）

来源：[User Metadata Marker — DeepSeek API Docs](https://api-docs.deepseek.com/guides/latest_reminder/)

| 字段     | 说明                                                              |
| -------- | ----------------------------------------------------------------- |
| date     | `YYYY-MM-DD`                                                      |
| weekday  | 该日期在 `language` 下的写法，如 `Monday` / `星期一`              |
| location | 可空，可含逗号                                                    |
| platform | `App` 或 `Web`                                                    |
| language | 该语言的自称，如 `English` / `中文`                               |

放置规则与副作用：

- 位置：必须**直接**位于它所修饰的 user 消息之前；每轮可以各有一条。
- 回传：历史轮次的 reminder 可随历史一起回传，省略合法但会降低上下文缓存命中。
- 限制：不能夹在 `tool_use` 与其 `tool_result` 之间；消息内的链接不会被读取；不影响是否触发搜索。
- 兼容性：Messages API 与 Chat Completions 均接受；Responses API 不接受。

## 3. 前端侧证据

审计对象：`https://fe-static.deepseek.com/chat/static/main.cc07410412.js`（1,653,543 B）、
`default-vendors.9cd979ea86.js`（1,039,137 B）。

### 3.1 bundle 里没有提示词

逐串搜索 `该助手为`、`由深度求索`、`今天是`、`Current date`、`system prompt`、`latest_reminder`
——全部零命中；只命中一处与提示词无关的导出功能时间格式化 `dayjs(ts).format("YYYY-MM-DD HH:mm")`。

### 3.2 只发送元数据请求头

```js
// main.cc07410412.js — 每个 API 请求附加
{ "x-client-bundle-id": hash(brand),
  "x-client-platform": "web",          // staticEnv.clientPlatform
  "x-client-version": "2.10.0",
  "x-client-locale": locale,
  "x-client-timezone-offset": 60 * dayjs().utcOffset() }   // 单位：秒
```

这组字段与 reminder 的 `platform` / `language` 对应；`x-client-timezone-offset` 让服务端按用户本地
时区切日（跨零点时区不会拿到错误日期）。前端不发送日期字符串。

### 3.3 相关接口

- `POST /api/v0/chat/completion`（推理主接口，SSE）
- `GET /api/v0/chat/history_messages`（额外带 `x-client-locale`）
- `POST /api/v0/chat/create_pow_challenge`（PoW 风控）

## 4. API 侧实测记录

模型 `deepseek-chat`，脚本 `scripts/probe-latest-reminder.mjs`。

### 4.1 校验器原文报错

```
weekday 'Monday' does not match date 2026-12-08 in language '中文', expected '星期二'.
Expected '<date>,<weekday>,<location>,<platform>,<language>'
(e.g. '2026-11-09,Monday,Singapore,Web,English'): date in YYYY-MM-DD,
weekday of that date in the reminder language, location may be empty,
platform 'App' or 'Web', language a supported native language name.
```

```
latest_reminder must have at least 5 comma-separated fields, got 1.
```

```
a message with role 'latest_reminder' must be immediately followed by a message with role 'user'.
```

三条都属于 `invalid_request_error`（HTTP 400），说明这是服务端的结构化校验，而非自由文本。

### 4.2 行为实验

| # | 输入                                                        | 结果                                   | 结论                             |
| - | ----------------------------------------------------------- | -------------------------------------- | -------------------------------- |
| 1 | reminder `2026-12-08,星期二,Shanghai,Web,中文`               | 「12月8日」                            | 注入生效                         |
| 2 | reminder `2031-03-05,星期三,...`                             | 「3月5日」                             | 伪造的未来日期被采信，日期来自注入 |
| 3 | reminder `2001-09-11,星期二,...`                             | 「9月11日，星期二」                    | 过去日期同样生效                 |
| 4 | 无 reminder                                                 | 「2025年4月5日」/「2026年5月17日」（多次不一致） | 基线：训练先验，且不稳定 |
| 5 | system `今天是2020年1月1日` + reminder `2026-12-08`          | 「1月1日」                             | **system prompt 优先级高于 reminder** |
| 6 | 问「现在几点几分」                                           | 「没有。我的上下文里没有当前时间信息。」 | 只有日期，无钟点                 |
| 7 | 同一 reminder 连问 4 次日期                                  | 星期在「星期二/星期一」间摇摆 3 次     | weekday 非逐字可读，模型自己推算  |
| 8 | 让模型复述「除用户消息外的全部内容」                         | 「你是一个乐于助人的AI助手。」          | 自省不可靠，不能用来反推结构     |

第 5 条是设计上的重要约束：如果既有 system 里写死了日期，reminder 会被压过去。
第 7、8 条说明**不能靠模型自述**判断注入结构，必须看契约与前端产物。

### 4.3 模型看到的形态

- 日期以 ISO 字符串形态可达（`2026-12-08`），但**没有**「今天是……」这样的自然语言句子；
  请求原文复述时模型回答「没有」。
- 位置/平台/语言字段在模型侧能否逐字读到不稳定（同一指标两次询问给出相反答案），
  属于自省噪声，不作结论。

## 5. 系统提示词的整体组织

据 [asgeirtj/system_prompts_leaks 的 DeepSeek 条目](https://opendeep.wiki/asgeirtj/system_prompts_leaks/deepseek)
（截获于 2026-07-14），`deepseek-chat` 的 system prompt 全文极简，只有两块：

```
Current date: 2026-07-14
User location: Iceland
```

加一个 `search` 工具定义：

```json
{ "name": "search",
  "description": "Web search. Split multiple queries with '||'.",
  "parameters": { "type": "object",
    "properties": { "queries": { "type": "string", "description": "query1||query2" } },
    "required": ["queries"],
    "$schema": "http://json-schema.org/draft-07/schema#" } }
```

没有长篇人格设定、安全条款或风格约束——能力靠工具与上下文扩展，不靠堆提示词。
（纯 API 调用的默认 system 是「你是一个乐于助人的AI助手。」）

与 §1 的关系（推断，未直接取证）：system 头部是**会话建立时的一份快照**，`latest_reminder`
是**每轮刷新**的增量；二者可以并存，但实测 system 中若写明日期会压过 reminder（4.2 第 5 条），
所以线上 system 头部若仍带日期，通常与会话起始时间同源，跨天的长会话才会体现差异。

## 6. 对 DeepChat 的实施建议

1. **不要**把日期写进 system prompt：会破坏前缀缓存，且实测优先级会压过 reminder，
   更新日期要重发整段 system。
2. 用独立元数据消息，每轮插在 user 之前；只给日期，时区由主进程按
   `x-client-timezone-offset` 同样的口径换算，避免跨零点错误。
3. 历史 reminder 随历史一起回传（官方文档明确说这样缓存命中更高），但 UI 中不渲染、不计入导出。
4. weekday 由宿主计算并校验，不要依赖模型推算（实测错误率高）。
5. 官方 DeepSeek 通道可直接使用 `role: "latest_reminder"`；其它提供商无此角色时，
   退化为「紧邻 user 的一条 system/用户侧元数据块」，并保持每轮追加的形态。

DeepChat 现状（2026-12）：第 2、3、4、5 条已实现，生成入口在
`src/services/chat/store.ts` 的请求前一刻，组装在 `src/services/chat/reply.ts` 的
`toRequestMessages`，折叠在 `src/services/api/anthropic.ts` 与 `convert.ts`。设置页可关闭整个注入
（`latestReminder`）或只关闭地点（`latestReminderLocation`），见 `docs/model-providers.md`。

## 7. 复现步骤

### 7.1 脚本

```bash
# 读取 DEEPSEEK_API_KEY（或本机 ~/.dsh/.credentials.yaml）
node scripts/probe-latest-reminder.mjs             # 12 个用例全跑
node scripts/probe-latest-reminder.mjs validation  # 只看 400 校验规则（用例 4/5/6）
node scripts/probe-latest-reminder.mjs prior       # 仅基线（无 reminder，用例 9）
node scripts/probe-latest-reminder.mjs platform    # 平台字段取值（用例 11/12）
```

单次全跑约 12 个极短请求；输出为「用例 → HTTP 状态 → 回答或报错」。
第 1、2 行的星期答案不稳定属正常（见 4.2 第 7 条），判定以日期与状态码为准。
要点：`location` 可以为空（用例 10 返回 200），`platform` 只接受 `Web` / `App`（用例 11 发
`Desktop` 得到 `unknown platform 'Desktop'`）。

### 7.2 DevTools

1. 打开 chat.deepseek.com 登录后发一条消息。
2. Network 里选 `POST /api/v0/chat/completion`：
   - Request Headers 可见 `x-client-platform` / `x-client-locale` / `x-client-timezone-offset`；
   - 请求体只有 `chat_session_id` / `parent_message_id` / `prompt` / `thinking_enabled` /
     `search_enabled` 一类字段，**没有 messages 数组、没有 system 字段**。
3. 想验证注入效果：把系统时区改掉再问「今天是几号」，观察是否随本地日期变化。

## 8. 局限与未验证项

- 未登录真实账号，因此**没有**抓到 `chat/completion` 的原始请求体；
  「reminder 由服务端生成」这一结论来自：官方文档自述 + 前端无提示词/无日期拼接 +
  API 校验器行为一致，而非直接抓包。
- 网页端实际 system prompt 的当前版本未取得原文；第 5 节引用的是 2026-07 的公开截获记录，
  可能与今日线上版本有差异。
- 位置字段的实际来源（IP 地理库 / 账号资料）未验证。
- reminder 是否也参与工具选择、搜索触发等内部逻辑，未验证。
