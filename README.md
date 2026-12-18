# dsh-model-bridge

Expose the models already registered in **DeepSeek Harness** as a single local
**OpenAI-compatible endpoint**. Codex, cc-switch, and any OpenAI SDK can call it
directly; the models are whatever DSH has in its model picker.

```
Codex / cc-switch / OpenAI SDK
        │  http://127.0.0.1:8394/v1
        ▼
   this plugin (protocol translation + streaming + tool calls)
        │  ctx.llm.stream()
        ▼
   DSH llm service → whatever providers you have hooked up
```

**It holds no accounts, stores no upstream credentials, and never talks to an
upstream itself.** Every request is handed to `ctx.llm.stream()`, so credentials,
retry policy, token accounting, and provider adapters all stay inside DSH.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Liveness check, returns the visible model count |
| GET | `/v1/models` | Model catalog with context window and reasoning efforts |
| POST | `/v1/chat/completions` | OpenAI Chat Completions (streaming, tool calls) |
| POST | `/v1/responses` | OpenAI Responses API (**this is what Codex uses**) |

Model ids look like `dsh/workbuddy/deepseek-v4.1-flash` (`<prefix>/<provider>/<model>`).
A bare id is also accepted as long as it is unique in the catalog.

## Install

```bash
dsh plugin --profile <profile> add dsh-model-bridge
```

Or point it at a local checkout while developing:

```bash
dsh plugin --profile <profile> add "D:\path\to\dsh-model-bridge"
```

## Configuration

Every default can be overridden in your profile's `cordis.patch.yml`, **or from
the plugin's own settings page** — open Settings → Plugins → `dsh-model-bridge`.
The page edits the same values (model exposure, reasoning effort, port, prefix,
access key) and writes them back through the profile's config editor, so you
never have to touch YAML by hand.

```yaml
- insert:
    - id: local-llm-gateway
      name: 'dsh-model-bridge'
      config:
        host: '127.0.0.1'          # loopback only
        port: 8394
        apiKey: 'local-gateway-key'
        groupPrefix: 'dsh'          # → dsh/workbuddy/deepseek-v4.1-flash
        allowProviders: []          # [] = every provider
        allowModels: []             # [] = no extra narrowing
        defaultReasoningEffort: ''  # '' = upstream default; 'highest' = max rung
        reasoningEffortExclude: []  # models exempt from 'highest'
        maxBodyBytes: 268435456     # 256 MiB
        modelCacheMs: 30000         # catalog cache TTL
```

### The settings page

The page lists every model of every provider with a checkbox. What you tick is
what `/v1/models` exposes:

- Tick **all** models of a provider → it is written to `allowProviders`, so models
  that provider adds later appear automatically.
- Tick only **some** → those exact `<provider>/<model>` ids go into `allowModels`,
  a precise allow-list.

Saving restarts the plugin so the new listening config takes effect.

### `allowModels` and `allowProviders`

`allowModels` entries are `<provider>/<model>` and must match `owned_by` + `id`
in `GET /v1/models`. Leaving it empty lists the models of **every** registered
provider — which may include channels you don't want a client to see.

Use `allowProviders` first if you only want to narrow by provider, then
`allowModels` for exact entries. Note that `allowModels` is a flat whitelist: if
you fill it in, every model you want must be listed explicitly, including ones
from other providers.

### `defaultReasoningEffort` and `reasoningEffortExclude`

`GET /v1/models` reports each model's ladder in `reasoning_supported_efforts`
(low → high order) plus `reasoning_default_effort`.

- With `defaultReasoningEffort: 'highest'`, a request that sends **no** effort
  gets the last rung of that model's own ladder.
- An effort that is **explicit but not in that model's ladder** (including a
  case-mismatched value like `MAX`) also falls back to `'highest'`.
- An effort that **is** valid is used as-is.

Ladders differ per provider, so a hard-coded `max` is not portable — some models
only declare `high`. Letting the gateway pick the last rung adapts per model.

`reasoningEffortExclude` exempts models from that fallback, as `<provider>/<model>`
or a bare `<model>`. It is worth using for cheap tiers whose whole point is to
cost less, and for models whose upstream default is "thinking off" where raising
it materially increases token usage and latency.

### `apiKey`

- **On by default** (`local-gateway-key`); every path requires
  `Authorization: Bearer <that value>`.
- Setting it to `''` disables the check, leaving only the loopback binding as
  protection. **Not recommended** on a shared machine.
- It is stored as plain configuration and shown in the settings page, because
  clients such as cc-switch need you to copy the value. It is a shared secret for
  the loopback port, not a credential for an upstream — if you ever expose this
  service beyond loopback, generate a long random value first (the settings page
  has a button for that).

### On-demand tool loading (`lazyToolsEnabled`)

Off by default; when off, the gateway behaves exactly as before. When enabled,
Codex still sends its full tool list, but the first upstream request only carries
the base tools plus a bridge-internal `search_tools`. If the model calls
`search_tools`, the bridge searches the full list locally (tool name, namespace,
or description), returns the matches to the model, and adds those tool
definitions to the tools list of the next upstream request. Real tool calls are
returned to Codex as usual. `search_tools` is never surfaced as a real tool call.

```yaml
lazyToolsEnabled: true
lazyToolsBaseTools: []   # [] = all non-namespace function tools; or list flat names / namespaces
lazyToolsSearchLimit: 10 # max tools returned by one search
lazyToolsMaxSearches: 8  # max search_tools calls per client request
lazyToolsMaxUpstreamRequests: 8  # max upstream model calls per client request
```

Tools already referenced by history messages are included from the first
upstream request; tools loaded by a search stay available for later rounds in
the same request. When a search has no match, the model receives an explicit
no-result message. Exceeding a search or upstream-round limit produces a clear
error instead of looping. Namespace flattening/restoration is unchanged.

## Known limitations

These are deliberate trade-offs or upstream behaviour, not bugs:

- **`max_tokens` may not be honoured upstream.** The gateway passes it through
  faithfully, but in testing one provider channel ignored it entirely. That is an
  upstream limit the gateway cannot compensate for.
- **`reasoning` items in Responses input are dropped.** Upstream reasoning is an
  encrypted private payload and cannot be replayed.
- **Stateless.** `previous_response_id` / `store` are not supported; every turn
  must resend the full history.
- **Image input is inline-only.** `input_image` / `image_url` parts whose URL is a
  `data:image/...;base64,...` value are saved through the `attachments` service and
  passed on as DSH image blocks (requires the attachments service). Remote `http(s)`
  image URLs are ignored and never fetched; image output from tools is not converted
  to attachments. Whether a model accepts the image is up to its upstream provider.
- **The catalog has a 30 s cache** (`modelCacheMs`), so a model added in the
  panel can take up to that long to appear.

## Self-test

```bash
node test.mjs                 # full suite, calls real models
node test.mjs --no-gen        # protocol and auth only, no model calls
node test.mjs --port 8394 --key local-gateway-key
```

Covers: auth (3 cases), error routing, malformed JSON, unknown model, non-streaming,
streaming, tool calls, multi-turn tool round-trips, parallel tool-call index
uniqueness, and Responses non-streaming / tools / streaming event sequence.

## Troubleshooting

Logs go to `~/.dsh/dsh-model-bridge.log`:

```bash
tail -20 ~/.dsh/dsh-model-bridge.log
```

On startup it logs `listening on http://…` with the auth state, prefix, and
whitelists. When the catalog refreshes it logs `模型目录已刷新：N 个（...）` —
**if N is 0, an `allowModels` entry is probably misspelled**, or the provider
behind it is not signed in.

Config changes only take effect when the plugin is re-mounted: toggle it off and
on in the plugin page, or restart DSH.

## License

MIT
