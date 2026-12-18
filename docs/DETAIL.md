# 本地大模型网关

把 DeepSeek Harness 里已经接好的模型，用一个本机 OpenAI 兼容端点暴露出来。

## 它解决什么

DSH 里通常同时挂着好几家模型（官方 DeepSeek、WorkBuddy、各种聚合通道），
但 Codex、cc-switch 这类外部工具有的只接受**一个** OpenAI 兼容端点。
这个插件把多供应商那层复杂度关在网关内部，对外只呈现一个 `/v1`。

它不持有账号、不保存上游凭据、也不直接连上游：每个请求都通过
`ctx.llm.stream()` 交回 DSH，所以凭据、重试策略、token 计量、
供应商适配器全部留在 DSH 里。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 存活检查，返回当前可见模型数 |
| GET | `/v1/models` | 模型目录，带上下文窗口与推理档位 |
| POST | `/v1/chat/completions` | Chat Completions，支持流式与工具调用 |
| POST | `/v1/responses` | Responses API，Codex 用这条 |

模型 id 形如 `dsh/workbuddy/deepseek-v4.1-flash`（`<前缀>/<provider>/<模型>`）。
也接受不带前缀的裸 id，只要它在目录里唯一。

## 已实现

**协议翻译**

- Chat Completions 的 `messages` → DSH Message，`system`/`developer` 合并成系统提示词
- `tool_calls` 折进同一条 assistant 消息的 tool-call 块（分开写会让上游报
  "tool result has no matching call"）
- `role: tool` → DSH tool 消息，保留 `tool_call_id`
- Responses 的 `input` 数组 → Chat 形状，其中同轮的 `function_call` 与 assistant
  文本合并，否则上游看到没有对应调用的工具结果

**流式**

- Chat：逐 token 的 `chat.completion.chunk`，以 `data: [DONE]` 收尾
- Responses：完整事件序列 `response.created` → `output_item.added` →
  `output_text.delta` → `output_text.done` → `output_item.done` → `response.completed`，
  带递增的 `sequence_number`

**工具调用**

- 并行调用各给一个独立的 `index`（OpenAI 协议里 index 是区分不同 tool_call 的键，
  写死 0 会让客户端把它们合并成一个）
- `tool-call-delta` 与 `block-end` 两条路径都处理，后者用于拿到完整参数
- Codex Responses 的 namespace 工具（MCP server，如 `mcp__cua_repl`、`mcp__chrome_devtools`）
  展开为 `<namespace>__<name>` 的普通 function 工具下发；返回 `function_call` 时还原
  `namespace` + 原始 `name`，历史回放（`function_call` / `function_call_output`）按同一规则拍平
- `lazyToolsEnabled`（默认关闭）：开启后首次上游请求只发送基础工具 + 内部 `search_tools`；
  模型搜索命中后把完整定义加入下一轮上游请求的 tools 列表。`search_tools` 的调用与结果在
  桥接内部消化，不会作为 `function_call` 返回给 Codex；流式下只回放最终轮的上游 chunk，
  事件顺序不变。历史消息里已调用过的工具会自动带入定义；`lazyToolsBaseTools` 留空时基础工具
  为所有非 namespace 普通函数工具，非空时只取匹配项（扁平名 / namespace / `namespace.原名`）。
  搜索 / 上游调用次数受 `lazyToolsSearchLimit`、`lazyToolsMaxSearches`、
  `lazyToolsMaxUpstreamRequests` 限制；诊断日志只记数量、字符数、token 用量与状态。

**推理档位**

- 优先用客户端传的档位，前提是它在该模型自己声明的举位表里
- 没传，或传了不合法/大小写不匹配的值，回落到该模型档位表的最高一档
  （受 `reasoningEffortExclude` 约束；被排除的模型不设，交给上游默认）
- `GET /v1/models` 的 `reasoning_supported_efforts` 列出合法值，
  `reasoning_default_effort` 是上游自己的默认档

**安全**

- 默认只绑 `127.0.0.1`
- Bearer token 用 `timingSafeEqual` 定长比较（字符串 `===` 会在第一个不同的字节
  提前返回，是可测的时间侧信道）
- Host 头白名单，挡 DNS rebinding
- 确定性失败（请求体超限）带 `x-should-retry: false`，避免客户端无意义重试

## 验证状态

`node test.mjs` 全部 50 项通过，覆盖：

- 鉴权：无 token / 错 token / 错长度 token
- 基础路由：healthz、未知路由、方法不允许
- 模型目录：结构、条目字段
- 错误处理：未知模型、空 messages、坏 JSON
- Chat：非流式、流式、`[DONE]`、`finish_reason`
- 工具调用：产生 tool_calls、参数合法 JSON、多轮往返、并行 index 唯一
- Responses：非流式、function_call、多轮往返、流式事件序列、sequence_number 递增

**已验证**：内联 data URL 图片经 `/v1/responses` 与 `/v1/chat/completions` 送入
支持视觉的模型可正确识别；远程 http(s) URL 仍按约定忽略，不做抓取。

## 已知限制

| 限制 | 原因 |
|---|---|
| `max_tokens` 可能不被上游遵守 | 网关如实传给 DSH，但 workbuddy 通道实测忽略它（8 和 500 都产出 160+ tokens） |
| Responses 输入的 `reasoning` 项被丢弃 | 上游推理是加密私有载荷，不能回放 |
| 无状态，不支持 `previous_response_id` / `store` | 每轮重放完整历史 |
| 图片只支持内联 data URL | `input_image` / `image_url` 的 `data:image/...;base64` 会经 attachments 保存为 DSH 图片块；远程 http(s) URL 不处理（忽略），工具返回的图片不转附件；模型本身是否支持视觉由上游决定 |
| 推理档位回落到最高档 | 传了不合法值时，宁可给最强推理，也不悄悄退回上游默认（某些上游默认等于不思考） |
| 模型目录 30 秒缓存 | 面板新增模型后最多等这么久 |

## 配置界面

插件声明了 `Config` schema（Schemastery），并在 `plugins.bundle.config` 槽位注册了
配置面板，可在 **设置 → 插件 → dsh-model-bridge** 直接编辑，不必手改 YAML。

面板与两个只读/写入路由配合，路由挂在 DSH 的 Web 服务上（不是网关的 8394），
使用 DSH 会话鉴权：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/plugins/dsh-model-bridge/state` | 当前配置 + 全部 provider 的模型清单 |
| POST | `/plugins/dsh-model-bridge/config` | 保存配置 |

保存走 `ctx.get('configEditor').edit(entry, fn)`，只接受 schema 里声明过的字段。
插件不直接读写 profile 的 `cordis.patch.yml` —— 那个文件属于用户，含其它插件的
`insert` 行和 `!!js` 表达式。保存后插件会重启以重建监听配置。

**模型勾选的折算规则**：

- 某 provider 的模型**全选** → 写入 `allowProviders`，该 provider 之后新增的模型自动暴露
- 只选**部分** → 写入 `allowModels`，形成精确白名单

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖插件行，或在设置面板里改（二者等价）：

```yaml
- insert:
    - id: local-llm-gateway
      name: 'dsh-model-bridge'
      config:
        host: '127.0.0.1'
        port: 8394
        apiKey: 'local-gateway-key'
        groupPrefix: 'dsh'
        allowModels:
          - 'workbuddy/deepseek-v4.1-flash'
```

`allowModels` 留空会把所有已注册 provider 的模型都列出来。
格式必须是 `<provider>/<model>`，与 `/v1/models` 里的 `owned_by` + `id` 对应。

## 排障

日志：`~/.dsh/dsh-model-bridge.log`

- 启动时打 `listening on http://…`，含 auth 状态、前缀、白名单
- 模型目录刷新时打 `模型目录已刷新：N 个（...）`
- **N 为 0 时**，多半是 `allowModels` 的 provider/model 名字写错了

改完配置后需要在插件页关掉再打开（或重启 DSH）才会重新监听。
