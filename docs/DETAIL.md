# 本地大模型网关技术说明

本文说明 `dsh-model-bridge`（原 `@local/dsh-llm-gateway`）的实现。功能与配置用法见
[README](../README.md)。

## 目标与架构

DSH 里通常同时挂着多家模型（官方 DeepSeek、WorkBuddy、豆包等），但 Codex、cc-switch
这类外部工具通常只接受一个 OpenAI 兼容端点。本插件把多供应商复杂度关在网关内部，对外
只呈现一个 `/v1`。

```
Codex / cc-switch / OpenAI SDK
        │ http://127.0.0.1:8394/v1
        ▼
dsh-model-bridge（协议翻译 + 流式 + 工具调用 + 图片输入 + 工具按需加载）
        │ ctx.llm.stream()
        ▼
DSH llm 服务 → provider 适配器
```

它不持有账号、不保存上游凭据、不直接连上游。凭据、重试、token 计量、provider 适配器
全部留在 DSH；请求统一走 `ctx.llm.stream()`。消息里需要的图片会通过 DSH 的
`attachments` 服务保存为附件（`attachments` 缺失时纯文本请求不受影响）。

## 端点与模型目录

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 存活检查，返回当前可见模型数 |
| GET | `/v1/models` | 模型目录，带上下文窗口、输出上限与推理档位 |
| POST | `/v1/chat/completions` | Chat Completions，支持流式与工具调用 |
| POST | `/v1/responses` | Responses API，Codex 用这条 |

- 模型 id 形如 `dsh/workbuddy/deepseek-v4.1-flash`（`<groupPrefix>/<provider>/<model>`）。
  也接受不带前缀的 `<provider>/<model>` 或裸模型名，前提是目录里唯一；重名时明确报
  ambiguous 并列出完整写法。
- 目录由 `ctx.llm.listProviders()` + `ctx.llm.listModels()` 枚举，再通过
  `ctx.llm.resolveModelInfo()` 补充字段。`allowProviders` 先按 provider 过滤，
  `allowModels` 再按 `<provider>/<model>` 精确收窄（二者都是白名单，留空表示不限制）。
- `GET /v1/models` 每条输出 `id`、`object`、`created`、`owned_by`、`name`、
  `context_length`（当前生效的 `context.contextWindow`，已受上游/插件预算影响）、
  `max_output_tokens`（`defaultMaxTokens` 有值时）、`reasoning_supported_efforts`
  与 `reasoning_default_effort`（该模型声明过档位时）。
- 目录有 30 秒缓存（`modelCacheMs`）。

## 协议转换

### Chat Completions → DSH Message

- `system` / `developer` 消息合并为 DSH 的 `options.system` 字符串。
- `assistant` 消息的 `content` 转为 DSH 内容块；`tool_calls` 折进同一条 assistant 消息
  的 `tool-call` 块（`id`、`name`、`arguments`）。分开写会让上游报
  「tool result has no matching call」。
- `role: 'tool'` → DSH `tool` 消息：`source: { kind: 'tool', callId }` 与
  `toolCallId` 保持一致；内容为文本/图片块，空内容回落为 `(no output)`。
- 普通消息的 `content` 支持字符串或内容 part 数组；文本 part 合并，图片 part 按顺序
  保留为 `image` 块。

### Responses API → Chat 形状 → DSH Message

`responsesInputToChat(input, instructions, imageBlocks)` 先把 Responses input 转成
Chat 形状（`chatMessagesToDsh` 再走上面的转换）：

- `message` item：`role` / `content`；`developer` 归为 `system`。含图片 part 时保留
  原 content 数组，纯文本时仍合并为字符串。
- `function_call`：挂到当前轮 assistant 消息的 `tool_calls` 上，保证 tool-call 与结果
  在同一轮。带 `namespace` 的调用按工具拍平规则还原为 `<namespace>__<name>`，供历史
  回放与工具定义匹配。
- `function_call_output`：生成 `role: 'tool'`，`tool_call_id` 取 `call_id`；文本/字符串
  照常传，content 数组里的图片 part 会保留给后续图片转换。
- `reasoning` 等其它 item 丢弃：上游推理是加密私有载荷，不能回放。

### 流式

- Chat：逐 token 的 `chat.completion.chunk`，以 `data: [DONE]` 收尾。
- Responses：完整事件序列 `response.created` → `output_item.added` →
  `output_text.delta` → `output_text.done` → `output_item.done` → `response.completed`，
  带递增的 `sequence_number`；工具调用路径同样按 `function_call_arguments.delta` /
  `done` / `output_item.done` 顺序输出。
- 按需加载开启时，内部搜索轮不向客户端发出任何事件；最终轮按原 chunk 顺序回放，
  因此事件顺序与关闭时一致（代价是流式首事件要等最终轮结束）。

## 工具调用

- 并行调用必须各给独立 `index`（OpenAI 协议里 index 是区分 tool_call 的键；写死 0
  会让客户端合并并行调用）。
- `tool-call-delta` 与 `block-end` 两条路径都处理；后者拿到完整 `arguments`。
- `arguments` 在 DSH 是 JSON 字符串，在 stream 累积中按 delta 拼接，缺失时回退 `{}`。
- 确定性上游失败会带 `x-should-retry: false`，避免客户端无意义重试。

### namespace 工具（Codex MCP）

Codex 在 Responses `tools` 里把每个 MCP server 表示为：

```json
{ "type": "namespace", "name": "mcp__cua_repl",
  "tools": [ { "type": "function", "name": "js", "description": "...", "parameters": {...} } ] }
```

`expandTools(tools)` 将 namespace 下的 function 子工具展开为扁平的普通 function
工具，名称 `<namespace>__<name>`（如 `mcp__cua_repl__js`），保留 `description` 与
`parameters`（缺失时用 `{ type: 'object', properties: {} }`）。`custom` 等非 function
子工具维持跳过。同时返回 `aliases: Map<拍平名, { namespace, name }>`。

Responses 输出时 `functionCallIdentity(flatName, toolAliases)` 把命中映射的
`function_call` 还原为 `namespace` + 原始 `name`；流式各事件（`output_item.added` /
`output_item.done` / `response.completed`）里同步保留。普通 function 工具保持原名且不带
`namespace`。

历史回放时 `responsesInputToChat` 对带 `namespace` 的 `function_call` 按同一规则拍平，
`chatMessagesToDsh` 的 `assistantToDsh` 也处理 Chat 形状 `tool_call.namespace`，
`call_id` 与 `function_call_output` 保持对齐。

## 工具按需加载（`lazyToolsEnabled`，默认关闭）

关闭时完全沿用原有逻辑（全部工具定义一次性发给上游）。开启后（每次客户端请求都在
`buildOptions` / handler 内建立独立的 `lazyState`，不跨请求共享）：

1. 保留完整工具目录（`expandTools` 后的名称、namespace、描述、参数），并为请求生成
   `active` 基础工具列表。
2. 首轮上游请求只发送 `active` 工具 + 桥接内部 `search_tools` 工具定义。
3. 模型调用 `search_tools` 时，`runUpstreamRounds` 不把该调用暴露给 Codex，而是在本地
   用 `searchToolsInCatalog` 搜索完整目录，把结果作为 `tool` 消息回填给上游，并把这些
   工具定义追加到下一轮的 tools 列表；随后继续发起上游请求。
4. 当某一轮不再包含 `search_tools` 调用时，该轮就是最终轮：其文本/真实工具调用按原有
   格式返回给客户端（namespace 还原逻辑不变）。
5. `search_tools` 是保留的内部名：命中它的调用一律内部消化，绝不作为 `function_call`
   返回给 Codex。内部消息用 `role: 'tool'` + 原 `call_id` 与 assistant `tool-call` 对齐。

### 基础工具规则

- `lazyToolsBaseTools` 留空（默认）→ 所有**非 namespace** 的普通 function 工具都作为
  基础工具（避免误伤 Codex 必需的 `exec_command` 等）。
- `lazyToolsBaseTools` 非空 → 只发送匹配项，匹配形式：
  - 拍平名（如 `mcp__cua_repl__js`）
  - namespace（如 `mcp__cua_repl`，命中其全部子工具）
  - `namespace.name` / `namespace/name`（如 `mcp__cua_repl.js`）
- 历史消息里已经出现过的 `tool-call` 块对应工具（按拍平名），在首轮就会带入定义
  （回放所需）；同一请求内搜索加载过的工具在后续轮中保持可用。

### 搜索语义

- `search_tools` 参数：`{ "query": string, "limit"?: number }`；`query` 必填且非空。
- 查询按空白拆词并转小写；每个词都须命中工具名、namespace、原始子工具名或描述之一
  （AND 匹配）。
- `limit` 缺省用 `lazyToolsSearchLimit`，并且不能超过它；`lazyToolsSearchLimit` 默认 10，
  配置范围 1–50。
- 返回给模型的内容是 JSON：`{ query, returned, totalMatches, truncated, tools: [{ name,
  namespace, originalName, description, alreadyLoaded }] }`；无命中时附加明确
  `message: "No tools matched..."`，不静默丢弃。
- 命中工具按顺序加入 `active`，下一次上游请求的 `tools` 里即带上完整 `parameters`；
  工具定义不重复塞进搜索结果文本。

### 限流与循环保护

- `lazyToolsMaxSearches`（默认 8）：单次客户端请求允许执行的搜索次数。超出时该次
  `search_tools` 调用返回明确的错误 tool 结果 `search_tools limit reached (...)`，不
  继续搜索。
- `lazyToolsMaxUpstreamRequests`（默认 8）：单次客户端请求允许发起的上游模型调用
  轮数（含首次和搜索后的追问）。超出时抛出 `HttpError(502, 'lazy tools: upstream
  request limit (N) reached', 'lazy_tools_limit_error')`，非流式直接返回 HTTP 502 错误
  JSON；流式因最终轮尚未开始回放，也是 HTTP 502 JSON。
- 若模型同轮同时调用 `search_tools` 和真实工具，该轮整体作为内部搜索轮处理：只回填
  `search_tools` 的调用与结果，真实工具调用不返回给 Codex，由模型收到搜索结果后下一轮
  重新决定。
- 多轮 usage 按数值字段累加；流式只回放最终轮 chunks，随后用累加值覆盖 usage。
- 若失败轮里产生了 `search_tools` 调用，回放/输出前会剔除对应的 tool-call 与 chunk，
  避免内部调用泄漏。

### 诊断日志

仅在按需加载启用时输出 `lazy-tools ...` 行，例如：

```
lazy-tools start: totalTools=360 baseTools=8 totalChars=500440
lazy-tools round=1: tools=9 toolChars=14013 inputTokens=... outputTokens=... status=tool-calls
lazy-tools search #1: argsChars=43 returned=1 added=1 status=hit
lazy-tools complete: rounds=3 searches=3 realToolCalls=1 status=ok
lazy-tools limit: rounds=2 searches=1 status=upstream_limit
```

只记录工具数量、定义字符数、参数长度、token 用量和执行状态；不记录消息正文、工具参数
内容或凭据。

## 图片输入

仅处理内联 data URL：`data:image/<png|jpeg|webp|gif>;base64,...`（`image/jpg` 归一为
`image/jpeg`）。远程 `http(s)` URL 按约定忽略、不抓取；非法 data URL 与不支持的媒体
类型返回 `400`。

### 转换与保存流程

- `imagePartUrl(part)` 识别 `type: 'input_image'` 与 `type: 'image_url'`；`image_url`
  支持字符串或 `{ url: '...' }`。
- `parseInlineImageDataUrl(url)`：非 `data:` URL → `undefined`（忽略）；非法/非
  base64/不支持的图片类型 → `null`。
- handler 在消息转换前调用 `saveInlineImages(contents)`：
  - 收集 Chat `messages[].content` 数组与 Responses input 各 item 的 `content` /
    `output` 数组里的图片 part；
  - 对每个唯一 data URL，经 `ctx.get('attachments').saveImage({ data, mediaType })`
    保存为 `ImageAttachmentRef`，得到 `ImageBlock = { type: 'image', attachment }`；
  - 返回 `Map<原 data URL, ImageBlock>`，同步转换函数（`chatMessagesToDsh`、
    `responsesInputToChat`）按 URL 取块，保持文本/图片原有顺序；
  - 没有任何内联图片时直接返回空 Map，不调用 `attachments` 服务（纯文本路径不变）；
  - `attachments` 不可用且确有内联图片 → `400`；保存失败 → `400`；
  - 若 `attachments.imageLimits` 可用，校验单图字节数、单消息图片数、单消息总字节数与
    媒体类型，违规返回 `413/400`。
- 已支持等价转换的位置：Chat 的 user/assistant/tool content；Responses 的 message
  content（user、assistant 历史）以及 `function_call_output` 的 content 数组；
  工具输出里显式携带的图片 part 也走同一 `contentToBlocks`。
- 模型是否真正接受图片并由上游返回视觉结果，取决于模型/provider 能力；例如实测
  `dsh/workbuddy/deepseek-v4.1-flash` 的 Responses 与 Chat 均返回正确颜色，而
  `glm-5.4` 在本次上游回复“仅支持文本”。

## 推理档位

- `buildOptions` 读取 `reasoning_effort`（优先）或 `reasoning.effort`。
- 合法档位（属于该模型 `route.efforts`）→ 原样传给 `options.reasoningEffort`。
- 未传，或传了不合法/大小写不匹配的值 → 回落到该模型档位表的最高档
  （`defaultReasoningEffort: 'highest'` 时生效；被 `reasoningEffortExclude` 排除的
  模型不设，交给上游默认）。
- `GET /v1/models` 的 `reasoning_supported_efforts` 列出合法值，
  `reasoning_default_effort` 是上游自己的默认档。

## 设置界面与配置持久化

插件声明了 `Config` schema（Schemastery，含默认值、类型、范围与描述），并在
`plugins.bundle.config` 槽位注册配置面板（按 DSH 规范使用嵌套 `ctx.inject(['webServer'], ...)`
等待 Web 服务晚挂载，而非在 `apply` 时直接探测）。设置面板在 **设置 → 插件 →
dsh-model-bridge**。

面板调用本插件注册在 DSH Web 服务（不是网关 8394）上的会话鉴权路由：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/plugins/dsh-model-bridge/state` | 当前配置（含 apiKey 供复制）+ 全部 provider 的模型清单 |
| POST | `/plugins/dsh-model-bridge/config` | 保存配置 |

- 保存走 `ctx.get('configEditor').edit(ctx.fiber.entry, fn)`，只接受 schema 声明过的
  字段；插件不直接读写用户 profile 的 `cordis.patch.yml`。保存后配置编辑器会重启插件
  以重建监听配置。
- 面板中勾选模型折算规则：某 provider 全选 → 写入 `allowProviders`（以后新增模型自动
  暴露）；只选部分 → 写入 `allowModels`（精确白名单）。
- 模型面板的“DSH 上下文预算”由 WorkBuddy 插件管理，网关只读取 `resolveModelInfo()` 的
  生效 `contextWindow` 并在 `/v1/models` 的 `context_length` 返回，本身不做预算裁剪。

## 安全

- 默认只绑 `127.0.0.1`。
- Bearer token 用 `timingSafeEqual` 定长比较（避免字符串 `===` 的首字节时间侧信道）；
  `apiKey` 为空时关闭认证，仅靠回环绑定。
- Host 头白名单，挡 DNS rebinding。
- 请求体上限 `maxBodyBytes`（默认 256 MiB），超限返回 `x-should-retry: false`。
- 设置路由使用 DSH 会话鉴权（`auth: 'required'`），不经过网关 apiKey；仅回环场景使用。
- 日志不记录消息正文、工具参数内容或凭据；按需加载日志仅记计数/长度/token/状态。

## 验证状态

- `test.mjs`：HTTP 集成测试（全过时共 **69** 项；覆盖鉴权、路由、错误处理、模型目录、
  Chat 流式/非流式、工具调用与多轮往返、并行 index、Responses 流程、namespace 工具
  展开/还原/回放/流式、普通 function 工具回归）。其中工具调用类用例依赖真实模型按提示
  调用工具，可能因模型侧偶发不调用导致单次失败或跳过条件子项；单用例复现均正常。
- `test-namespace.mjs`：纯函数单元测试 **18** 项（namespace 展开、普通 function 不变、
  历史回放、身份映射、工具搜索 name/namespace/description/limit/无结果/同名 namespace
  区分、图片 data URL 解析与 Chat/Responses 转换）。
- 真实模型手工验证：
  - namespace 工具 `mcp__cua_repl / js`、`mcp__chrome_devtools / list_pages` 可被模型
    看到并调用，输出还原正确；
  - 按需加载：4 个工具全量 599 字符 → 首轮 2 个工具 709 字符（含 `search_tools`），
    搜索命中后下一轮 4 个工具 998 字符，真实工具调用返回；搜索未命中、上限（搜索
    超限错误结果、上游轮数 502）、流式事件顺序均验证；
  - 图片：64×64 红色 PNG 经 Responses 与 Chat 发送给
    `dsh/workbuddy/deepseek-v4.1-flash` 均回答“红色”；非法 data URL 返回 400；
  - 历史中带 namespace 的 `function_call` + `function_call_output` 回放成功。

**未覆盖**：完整 Codex 客户端会话中对比开启/关闭按需加载的 462k 字符工具清单、输入
tokens 与压缩行为；真实 Codex 端到端图片上传路径（已用等价 HTTP 请求验证协议转换）。
远程图片 URL 不处理是设计约定，不是缺陷。

## 已知限制

| 限制 | 原因 |
|---|---|
| `max_tokens` 可能不被上游遵守 | 网关如实传给 DSH，但 workbuddy 通道实测忽略它（8 和 500 都产出 160+ tokens） |
| Responses 输入的 `reasoning` 项被丢弃 | 上游推理是加密私有载荷，不能回放 |
| 无状态，不支持 `previous_response_id` / `store` | 每轮重放完整历史 |
| 图片只支持内联 data URL | 远程 http(s) URL 不抓取；工具文本/远程截图不转附件；模型是否支持视觉由上游决定；attachments 服务不可用时带图请求返回 400 |
| `search_tools` 是保留内部名称 | 真实工具若同名在按需加载开启时会冲突 |
| 按需加载同轮混合调用 | `search_tools` 与真实工具同轮时按内部搜索轮处理，真实调用不返回该轮；模型在下一轮重新决定 |
| 流式按需加载缓冲最终轮 | 为保证内部搜索不泄漏，事件顺序不变但首事件更晚 |
| 推理档位回落到最高档 | 传了不合法值时，宁可给最强推理，也不悄悄退回上游默认（某些上游默认等于不思考） |
| 模型目录 30 秒缓存 | 面板新增模型后最多等这么久 |

## 排障与日志

日志文件：`~/.dsh/dsh-model-bridge.log`。

- 启动：`listening on http://127.0.0.1:8394 (auth on, prefix "dsh", allowProviders ...,
  allowModels ..., defaultReasoningEffort ..., lazyTools on|off)`。
- 目录刷新：`模型目录已刷新：N 个（...）`；**N 为 0** 时多半是 `allowModels` 的
  provider/model 拼错，或对应 provider 插件未登录。
- 设置路由注册：`设置界面路由已注册（webServer 就绪）`。
- 按需加载：`lazy-tools start/round/search/complete/limit/error`（只含计数、字符数、
  token、状态）。
- 失败请求：`request failed: ...`，含方法、路径和错误摘要。
- 改完 profile 配置后需要在插件页关掉再打开（或重启 DSH）才会重新监听；从设置面板保存
  会自动重启插件。
