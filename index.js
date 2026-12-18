/**
 * dsh-model-bridge — 把 DSH 里已注册的模型暴露成本机 OpenAI 兼容端点。
 *
 * 设计要点（都是从 DSH 的实际 API 形状推出来的，不是猜的）：
 *
 *   · 所有模型调用走 ctx.llm.stream({ provider, model, messages, system, tools, ... })。
 *     本插件从不直接连上游，凭据、重试、token 计量都留在 DSH 里。
 *   · 自己起一个 node:http 服务，而不是用 ctx.webServer.register：
 *     后者是给浏览器壳用的（带 connection/trust 层、SPA 回退），
 *     Codex 这种 CLI 客户端不需要那些，自己起服务边界更干净。
 *   · 只 inject ['llm']。attachments 是可选的（图片落盘），用 ctx.get 探测。
 */

import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import Schema from '@deepseek-ai/schemastery';

export const name = 'dsh-model-bridge';
export const inject = ['llm'];

/** 默认配置。写错的字段会被静默忽略，所以启动日志会打一遍生效值。 */
const DEFAULTS = {
  host: '127.0.0.1',
  port: 8394,
  apiKey: '',
  groupPrefix: 'dsh',
  allowProviders: [],
  allowModels: [],
  maxBodyBytes: 256 * 1024 * 1024,
  modelCacheMs: 30_000,
  // 客户端没传 reasoning_effort 时怎么办：
  //   ''        = 不设（沿用上游自己的默认档，各 provider 不一样）
  //   'highest' = 设成该模型档位表里的最后一档
  defaultReasoningEffort: '',
  // 上面 'highest' 的排除名单，格式 <provider>/<model>。
  // 用来放过那些「默认关思考」或「专门为省钱而存在」的模型。
  reasoningEffortExclude: [],
  // 工具按需加载：关闭时完全沿用原行为（把全部工具定义发给上游）。
  lazyToolsEnabled: false,
  // 首次及后续上游请求都要保留的基础工具。留空 = 所有非 namespace 的普通函数工具；
  // 非空 = 只发送匹配项（支持扁平名、namespace 名、或 namespace__原名的拆分写法）。
  lazyToolsBaseTools: [],
  // search_tools 单次最多返回多少个匹配工具。
  lazyToolsSearchLimit: 10,
  // 一次客户端请求内，最多执行多少次 search_tools。
  lazyToolsMaxSearches: 8,
  // 一次客户端请求内，最多调用多少次上游模型（含第一次和搜索后的追问）。
  lazyToolsMaxUpstreamRequests: 8,
};

/**
 * 配置 schema。声明它之后：
 *   · 插件在设置面板里有了可编辑字段（不再依赖手改 cordis.patch.yml）；
 *   · 激活时按此校验，写错类型会明确报错，而不是被静默忽略。
 *
 * 注意 apiKey 仍然存放在 config 里，而不是 credentials —— 它需要被明文读出来
 * 填到外部客户端（cc-switch 之类），放进 credentials 反而取不回来。它只靠
 * 绑定 127.0.0.1 保护，所以不要把这个服务暴露到回环之外。
 */
export const Config = Schema.object({
  host: Schema.string().default('127.0.0.1')
    .description('监听地址。只建议用回环地址；改成 0.0.0.0 会把网关暴露给局域网。'),
  port: Schema.natural().min(1).max(65535).default(8394)
    .description('监听端口。'),
  apiKey: Schema.string().default('')
    .description('Bearer 口令。任何请求都要带 Authorization: Bearer <该值>；留空则关闭校验。'),
  groupPrefix: Schema.string().default('dsh')
    .description('模型 id 前缀，最终形如 <前缀>/<provider>/<model>。'),
  allowProviders: Schema.array(Schema.string()).default([])
    .description('只暴露这些 provider 的模型；留空 = 全部 provider。'),
  allowModels: Schema.array(Schema.string()).default([])
    .description('在上面的基础上按 <provider>/<model> 精确收窄；留空 = 不额外收窄。'),
  maxBodyBytes: Schema.natural().min(1024).default(256 * 1024 * 1024)
    .description('接受的请求体上限（字节）。'),
  modelCacheMs: Schema.natural().min(0).default(30_000)
    .description('模型目录缓存时长（毫秒）。'),
  defaultReasoningEffort: Schema.union(['', 'highest']).default('')
    .description("客户端没传 reasoning_effort 时的默认档位：'' = 交给上游；'highest' = 该模型能到的最高档。"),
  reasoningEffortExclude: Schema.array(Schema.string()).default([])
    .description("不参与 'highest' 的模型，格式 <provider>/<model> 或裸 <model>。"),
  lazyToolsEnabled: Schema.boolean().default(false)
    .description('工具按需加载：首次只发送基础工具 + 内部 search_tools，搜索命中后再把完整定义加入后续上游请求。'),
  lazyToolsBaseTools: Schema.array(Schema.string()).default([])
    .description('基础工具白名单。留空 = 所有非 namespace 的普通函数工具；非空 = 只发送匹配项（扁平名 / namespace / namespace.原名）。'),
  lazyToolsSearchLimit: Schema.natural().min(1).max(50).default(10)
    .description('search_tools 单次最多返回的工具数量。'),
  lazyToolsMaxSearches: Schema.natural().min(1).max(50).default(8)
    .description('一次客户端请求内 search_tools 的最大调用次数。'),
  lazyToolsMaxUpstreamRequests: Schema.natural().min(1).max(50).default(8)
    .description('一次客户端请求内上游模型调用的最大次数（含首次请求）。'),
});

const SSE_HEADERS = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  // 有些反向代理会缓冲 SSE，这个头让它们别缓冲。
  'x-accel-buffering': 'no',
});

/* ------------------------------------------------------------------ *
 * 日志
 * ------------------------------------------------------------------ */

function makeLog() {
  // 桌面端 stderr 不落文件，写固定路径便于排障；失败不影响主流程。
  const file = join(homedir(), '.dsh', 'dsh-model-bridge.log');
  return (message) => {
    try {
      appendFileSync(file, `[${new Date().toISOString()}] ${message}\n`);
    } catch { /* 日志失败不影响主流程 */ }
  };
}

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

function normalizeConfig(raw) {
  const merged = { ...DEFAULTS, ...(raw !== null && typeof raw === 'object' ? raw : {}) };
  return {
    host: typeof merged.host === 'string' && merged.host !== '' ? merged.host : DEFAULTS.host,
    port: Number.isSafeInteger(merged.port) && merged.port > 0 && merged.port < 65_536 ? merged.port : DEFAULTS.port,
    apiKey: typeof merged.apiKey === 'string' ? merged.apiKey : '',
    groupPrefix: typeof merged.groupPrefix === 'string' && merged.groupPrefix !== ''
      ? merged.groupPrefix
      : DEFAULTS.groupPrefix,
    allowProviders: Array.isArray(merged.allowProviders)
      ? merged.allowProviders.filter((entry) => typeof entry === 'string' && entry !== '')
      : [],
    allowModels: Array.isArray(merged.allowModels)
      ? merged.allowModels.filter((entry) => typeof entry === 'string' && entry !== '')
      : [],
    maxBodyBytes: Number.isSafeInteger(merged.maxBodyBytes) && merged.maxBodyBytes > 0
      ? merged.maxBodyBytes
      : DEFAULTS.maxBodyBytes,
    modelCacheMs: Number.isSafeInteger(merged.modelCacheMs) && merged.modelCacheMs >= 0
      ? merged.modelCacheMs
      : DEFAULTS.modelCacheMs,
    defaultReasoningEffort: merged.defaultReasoningEffort === 'highest' ? 'highest' : '',
    reasoningEffortExclude: Array.isArray(merged.reasoningEffortExclude)
      ? merged.reasoningEffortExclude.filter((entry) => typeof entry === 'string' && entry !== '')
      : [],
    lazyToolsEnabled: merged.lazyToolsEnabled === true,
    lazyToolsBaseTools: Array.isArray(merged.lazyToolsBaseTools)
      ? merged.lazyToolsBaseTools.filter((entry) => typeof entry === 'string' && entry !== '')
      : [],
    lazyToolsSearchLimit: Number.isSafeInteger(merged.lazyToolsSearchLimit)
      && merged.lazyToolsSearchLimit >= 1 && merged.lazyToolsSearchLimit <= 50
      ? merged.lazyToolsSearchLimit
      : DEFAULTS.lazyToolsSearchLimit,
    lazyToolsMaxSearches: Number.isSafeInteger(merged.lazyToolsMaxSearches)
      && merged.lazyToolsMaxSearches >= 1 && merged.lazyToolsMaxSearches <= 50
      ? merged.lazyToolsMaxSearches
      : DEFAULTS.lazyToolsMaxSearches,
    lazyToolsMaxUpstreamRequests: Number.isSafeInteger(merged.lazyToolsMaxUpstreamRequests)
      && merged.lazyToolsMaxUpstreamRequests >= 1 && merged.lazyToolsMaxUpstreamRequests <= 50
      ? merged.lazyToolsMaxUpstreamRequests
      : DEFAULTS.lazyToolsMaxUpstreamRequests,
  };
}

/* ------------------------------------------------------------------ *
 * 错误
 * ------------------------------------------------------------------ */

class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error', headers = undefined) {
    super(message);
    this.status = status;
    this.type = type;
    this.headers = headers;
  }
}

/**
 * 确定性失败不该被客户端重试。`x-should-retry: false` 不是标准头，
 * 但 OpenAI SDK 的 shouldRetry 与 pi-ai 的 isRetryableProviderError 都认。
 * 没有它时，429/413 会被按状态码无条件重试，白烧几轮请求。
 */
const NO_RETRY_HEADERS = Object.freeze({ 'x-should-retry': 'false', 'retry-after': '0' });

/* ------------------------------------------------------------------ *
 * 消息转换：OpenAI wire 形状 → DSH Message
 * ------------------------------------------------------------------ */

const newId = () => randomUUID();

function textBlock(text) {
  return { type: 'text', text: typeof text === 'string' ? text : String(text ?? '') };
}

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * 取出 OpenAI 内容片段里的图片 URL。只识别 input_image / image_url 两种片段
 * （Chat 的 image_url 可以是字符串或 { url }）。
 */
export function imagePartUrl(part) {
  if (part === null || typeof part !== 'object') return undefined;
  if (part.type !== 'input_image' && part.type !== 'image_url') return undefined;
  const raw = part.image_url ?? part.imageUrl ?? part.url;
  if (typeof raw === 'string') return raw;
  if (raw !== null && typeof raw === 'object' && typeof raw.url === 'string') return raw.url;
  return undefined;
}

/**
 * 解析内联图片 data URL（data:image/<type>;base64,...）。
 * 返回值：合法内联图 → { data, mediaType }；非 data URL（如 http/https 远程 URL）
 * → undefined（按约定不处理远程 URL）；data URL 非法/类型不支持 → null。
 */
export function parseInlineImageDataUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('data:')) return undefined;
  const comma = value.indexOf(',');
  if (comma === -1) return null;
  const header = value.slice(5, comma).split(';').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const mediaTypeRaw = header[0] ?? '';
  const isBase64 = header.slice(1).includes('base64');
  if (!isBase64) return null;
  const mediaType = mediaTypeRaw === 'image/jpg' ? 'image/jpeg' : mediaTypeRaw;
  if (!IMAGE_MEDIA_TYPES.has(mediaType)) return null;
  const base64 = value.slice(comma + 1).replace(/\s+/g, '');
  if (base64 === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  let data;
  try {
    data = Buffer.from(base64, 'base64');
  } catch {
    return null;
  }
  if (data.length === 0) return null;
  return { data, mediaType };
}

/** 取出 wire content 里所有文本；非数组按字符串处理。 */
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part !== null && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

/**
 * content → DSH blocks。字符串仍是单个 text 块；数组按原顺序保留图片块
 * （由 imageBlocks: Map<原始 URL, ImageBlock> 提供已保存附件），其余文本合并。
 */
function contentToBlocks(content, imageBlocks = undefined) {
  if (typeof content === 'string') return content === '' ? [] : [textBlock(content)];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  let text = '';
  const flushText = () => {
    if (text !== '') {
      blocks.push(textBlock(text));
      text = '';
    }
  };
  for (const part of content) {
    if (typeof part === 'string') {
      text += part;
      continue;
    }
    if (part === null || typeof part !== 'object') continue;
    const url = imagePartUrl(part);
    if (url !== undefined) {
      const imageBlock = imageBlocks?.get(url);
      if (imageBlock !== undefined) {
        flushText();
        blocks.push(imageBlock);
      }
      continue;
    }
    if (typeof part.text === 'string') text += part.text;
  }
  flushText();
  return blocks;
}

function contentHasImagePart(content) {
  return Array.isArray(content) && content.some((part) => imagePartUrl(part) !== undefined);
}

/**
 * 把 assistant 的 tool_calls 折进同一条消息的 tool-call 块。
 *
 * 为什么必须合在同一条消息里：DSH 的适配器要求 tool-call 与其结果紧邻，
 * 分开写会让上游报「tool result has no matching call」。
 */
function assistantToDsh(raw, source, imageBlocks = undefined) {
  const blocks = contentToBlocks(raw.content, imageBlocks);
  for (const call of Array.isArray(raw.tool_calls) ? raw.tool_calls : []) {
    const fn = call?.function;
    if (fn === null || fn === undefined) continue;
    const rawName = typeof fn.name === 'string' ? fn.name : '';
    blocks.push({
      type: 'tool-call',
      id: typeof call.id === 'string' && call.id !== '' ? call.id : newId(),
      name: typeof call.namespace === 'string' && call.namespace !== ''
        ? namespacedToolName(call.namespace, rawName)
        : rawName,
      // DSH 的 tool-call.arguments 是 JSON 字符串，不是对象。
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  }
  return {
    id: newId(),
    role: 'assistant',
    content: blocks,
    source: { kind: 'model', provider: source.provider, model: source.model },
  };
}

/**
 * OpenAI Chat Completions 的 messages → DSH messages。
 * system/developer 合并成一条 system 提示词（DSH 的 options.system）。
 */
export function chatMessagesToDsh(rawMessages, source, imageBlocks = undefined) {
  const messages = [];
  const systemParts = [];
  for (const raw of Array.isArray(rawMessages) ? rawMessages : []) {
    if (raw === null || typeof raw !== 'object') continue;
    switch (raw.role) {
      case 'system':
      case 'developer':
        systemParts.push(contentToText(raw.content));
        break;
      case 'assistant':
        messages.push(assistantToDsh(raw, source, imageBlocks));
        break;
      case 'tool': {
        const callId = raw.tool_call_id ?? raw.call_id ?? newId();
        const toolBlocks = contentToBlocks(raw.content, imageBlocks);
        messages.push({
          id: newId(),
          role: 'tool',
          content: toolBlocks.length === 0 ? [textBlock('(no output)')] : toolBlocks,
          source: { kind: 'tool', callId },
          toolCallId: callId,
        });
        break;
      }
      default:
        messages.push({
          id: newId(),
          role: 'user',
          content: contentToBlocks(raw.content, imageBlocks),
          source: { kind: 'user' },
        });
        break;
    }
  }
  return { messages, system: systemParts.filter((part) => part !== '').join('\n\n') };
}

/**
 * Responses API 的 input → Chat 形状的 messages，再交给上面那个函数。
 *
 * Responses 把一轮 assistant 输出拆成多个 item：
 *   {type:'message', role:'assistant', content:[...]}
 *   {type:'function_call', call_id, name, arguments}
 *   {type:'function_call_output', call_id, output}
 * function_call 必须与同一轮的 assistant 文本合成一条消息，否则上游看到
 * 一个没有对应调用的 tool result。
 */
export function responsesInputToChat(input, instructions, imageBlocks = undefined) {
  const messages = [];
  if (typeof instructions === 'string' && instructions !== '') {
    messages.push({ role: 'system', content: instructions });
  }
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
    return messages;
  }
  const items = Array.isArray(input) ? input : [];

  /** 当前这条 assistant 消息还没闭合时，把 function_call 挂上去。 */
  let openAssistant = null;

  for (const item of items) {
    if (item === null || typeof item !== 'object') continue;
    const type = item.type ?? (item.role !== undefined ? 'message' : undefined);

    if (type === 'message' || (type === undefined && item.role !== undefined)) {
      const role = item.role ?? 'user';
      const text = contentToText(item.content);
      const content = contentHasImagePart(item.content) ? item.content : text;
      if (role === 'assistant') {
        openAssistant = { role: 'assistant', content, tool_calls: [] };
        messages.push(openAssistant);
      } else {
        messages.push({ role: role === 'developer' ? 'system' : role, content });
        openAssistant = null;
      }
      continue;
    }

    if (type === 'function_call') {
      if (openAssistant === null) {
        // 没有前置文本也要造一条 assistant，否则工具调用无处安放。
        openAssistant = { role: 'assistant', content: '', tool_calls: [] };
        messages.push(openAssistant);
      }
      const rawName = item.name ?? '';
      openAssistant.tool_calls.push({
        id: item.call_id ?? item.id ?? newId(),
        type: 'function',
        function: {
          // Responses 里带 namespace 的 function_call（Codex 的 MCP 工具）回放时
          // 要还原成与 toolsToDsh 相同的拍平名，才能对上下文的工具定义。
          name: typeof item.namespace === 'string' && item.namespace !== ''
            ? namespacedToolName(item.namespace, rawName)
            : rawName,
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
        },
      });
      continue;
    }

    if (type === 'function_call_output') {
      const output = item.output;
      const content = typeof output === 'string'
        ? output
        : (Array.isArray(output) && contentHasImagePart(output) ? output : contentToText(output));
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id ?? item.id ?? newId(),
        content,
      });
      openAssistant = null;
      continue;
    }

    // reasoning 等其它 item 丢弃：上游推理是加密私有载荷，不能回放。
  }

  return messages;
}

/** namespace 子工具拍平后的 DSH 工具名：`<namespace>__<childName>`。 */
function namespacedToolName(namespace, name) {
  return `${namespace}__${name}`;
}

/**
 * 展开 Responses API 里 Codex 发来的 namespace 工具，并产出拍平名到原始
 * `{ namespace, name }` 的映射（供输出还原和回放使用）。
 *
 * Codex 把一个 MCP server 下发成 `{ type: 'namespace', name: 'mcp__cua_repl',
 * tools: [{ type: 'function', name: 'js', parameters: ... }, ...] }`。DSH 只认
 * 扁平 function 工具，所以把每个 function 子工具拍平成 `<namespace>__<name>`，
 * 并保留 description / parameters。其余工具类型（custom 等）维持现状跳过。
 */
export function expandTools(tools) {
  const aliases = new Map();
  if (!Array.isArray(tools)) return { tools: undefined, aliases };
  const out = [];
  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue;
    if (tool.type === 'namespace') {
      const namespace = typeof tool.name === 'string' ? tool.name : '';
      if (namespace === '' || !Array.isArray(tool.tools)) continue;
      for (const child of tool.tools) {
        if (child === null || typeof child !== 'object') continue;
        if (child.type !== undefined && child.type !== 'function') continue;
        const fn = child.function ?? child;
        if (typeof fn?.name !== 'string' || fn.name === '') continue;
        const flatName = namespacedToolName(namespace, fn.name);
        aliases.set(flatName, { namespace, name: fn.name });
        out.push({
          name: flatName,
          description: typeof fn.description === 'string' ? fn.description : '',
          parameters: fn.parameters !== null && typeof fn.parameters === 'object'
            ? fn.parameters
            : { type: 'object', properties: {} },
        });
      }
      continue;
    }
    if (tool.type !== undefined && tool.type !== 'function') continue;
    const fn = tool.function ?? tool;
    if (typeof fn?.name !== 'string' || fn.name === '') continue;
    out.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters !== null && typeof fn.parameters === 'object'
        ? fn.parameters
        : { type: 'object', properties: {} },
    });
  }
  return { tools: out.length > 0 ? out : undefined, aliases };
}

/** OpenAI tools → DSH tools。认 function 形式与 namespace 下的 function 子工具。 */
export function toolsToDsh(tools) {
  return expandTools(tools).tools;
}

/**
 * DSH 返回的拍平工具名 → Responses function_call 的身份字段。
 * 命中 namespace 映射时还原成 `{ namespace, name: 原始子工具名 }`，
 * 普通函数工具返回 `{ name: 原名 }`（不带 namespace）。
 */
export function functionCallIdentity(flatName, toolAliases) {
  const origin = toolAliases.get(flatName);
  if (origin === undefined) return { name: flatName };
  return { namespace: origin.namespace, name: origin.name };
}

/* ------------------------------------------------------------------ *
 * 流累积：DSH StreamChunk → wire 结果
 * ------------------------------------------------------------------ */

export async function collectStream(stream) {
  const result = { text: '', reasoning: '', toolCalls: new Map(), usage: undefined, finish: undefined };
  for await (const chunk of stream) {
    if (chunk === null || typeof chunk !== 'object') continue;
    switch (chunk.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string') result.text += chunk.text;
        break;
      case 'reasoning-delta':
        if (typeof chunk.text === 'string') result.reasoning += chunk.text;
        break;
      case 'tool-call-delta': {
        const id = chunk.id ?? newId();
        const call = result.toolCalls.get(id)
          ?? { id, type: 'function', function: { name: '', arguments: '' } };
        if (typeof chunk.name === 'string' && chunk.name !== '') call.function.name = chunk.name;
        if (typeof chunk.argumentsDelta === 'string') call.function.arguments += chunk.argumentsDelta;
        result.toolCalls.set(id, call);
        break;
      }
      case 'block-end': {
        const block = chunk.block;
        if (block !== null && typeof block === 'object' && block.type === 'tool-call') {
          const id = block.id ?? newId();
          result.toolCalls.set(id, {
            id,
            type: 'function',
            function: {
              name: typeof block.name === 'string' ? block.name : '',
              arguments: typeof block.arguments === 'string'
                ? block.arguments
                : JSON.stringify(block.arguments ?? {}),
            },
          });
        }
        break;
      }
      case 'usage':
        result.usage = chunk.usage;
        break;
      case 'finish':
        result.finish = chunk.reason;
        break;
      default:
        break;
    }
  }
  result.toolCalls = [...result.toolCalls.values()];
  return result;
}

/**
 * 同 collectStream，但额外保留该轮原始 chunks（流式最终轮要按原事件顺序回放，
 * 中间轮则整段丢弃，不向 Codex 泄露内部 search_tools 调用）。
 */
async function collectRound(stream) {
  const result = { text: '', reasoning: '', toolCalls: new Map(), usage: undefined, finish: undefined, chunks: [] };
  for await (const chunk of stream) {
    if (chunk === null || typeof chunk !== 'object') continue;
    result.chunks.push(chunk);
    switch (chunk.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string') result.text += chunk.text;
        break;
      case 'reasoning-delta':
        if (typeof chunk.text === 'string') result.reasoning += chunk.text;
        break;
      case 'tool-call-delta': {
        const id = chunk.id ?? newId();
        const call = result.toolCalls.get(id)
          ?? { id, type: 'function', function: { name: '', arguments: '' } };
        if (typeof chunk.name === 'string' && chunk.name !== '') call.function.name = chunk.name;
        if (typeof chunk.argumentsDelta === 'string') call.function.arguments += chunk.argumentsDelta;
        result.toolCalls.set(id, call);
        break;
      }
      case 'block-end': {
        const block = chunk.block;
        if (block !== null && typeof block === 'object' && block.type === 'tool-call') {
          const id = block.id ?? newId();
          result.toolCalls.set(id, {
            id,
            type: 'function',
            function: {
              name: typeof block.name === 'string' ? block.name : '',
              arguments: typeof block.arguments === 'string'
                ? block.arguments
                : JSON.stringify(block.arguments ?? {}),
            },
          });
        }
        break;
      }
      case 'usage':
        result.usage = chunk.usage;
        break;
      case 'finish':
        result.finish = chunk.reason;
        break;
      default:
        break;
    }
  }
  result.toolCalls = [...result.toolCalls.values()];
  return result;
}

/** 多轮上游 usage 累加：只对 number 字段求和，其余字段保持结构。 */
function addUsage(total, next) {
  if (next === null || typeof next !== 'object') return total;
  if (total === null || typeof total !== 'object') return { ...next };
  const sum = { ...total };
  for (const key of Object.keys(next)) {
    if (typeof next[key] === 'number') sum[key] = (typeof sum[key] === 'number' ? sum[key] : 0) + next[key];
    else if (sum[key] === undefined) sum[key] = next[key];
  }
  return sum;
}

/** 工具定义的 JSON 字符数，只用于诊断日志（不记录内容）。 */
function toolDefsChars(tools) {
  try {
    return JSON.stringify(tools ?? []).length;
  } catch {
    return 0;
  }
}

/**
 * 在完整工具目录里搜索：支持工具名、namespace、原始名、描述，多个词须全部命中。
 * limit 限制单次返回数量；total 是未截断前的命中总数。
 */
export function searchToolsInCatalog(tools, toolAliases, query, limit) {
  const tokens = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { matches: [], total: 0, truncated: false };
  const matched = [];
  for (const tool of tools ?? []) {
    const alias = toolAliases.get(tool.name);
    const haystack = [
      tool.name,
      alias?.namespace ?? '',
      alias?.name ?? '',
      tool.description ?? '',
    ].join('\n').toLowerCase();
    if (tokens.every((token) => haystack.includes(token))) matched.push(tool);
  }
  const picked = matched.slice(0, limit);
  return { matches: picked, total: matched.length, truncated: matched.length > picked.length };
}

/** 桥接内部的 search_tools 工具定义（DSH 工具形状；不是 Codex 的真实工具）。 */
export const SEARCH_TOOLS_NAME = 'search_tools';

function searchToolsDefinition() {
  return {
    name: SEARCH_TOOLS_NAME,
    description: 'Search the full tool catalog for additional tools (for example MCP tools) that are not currently loaded. '
      + 'Provide a query matching a tool name, namespace, or description. Matching tool definitions become available in the tools list on the next turn.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Tool name, namespace, or description keywords to search for.' },
        limit: { type: 'integer', description: 'Maximum number of tools to return.' },
      },
      required: ['query'],
    },
  };
}

/** DSH usage → OpenAI usage。缓存命中两个字段名都写，客户端才不会显示成 0。 */
function usageToOpenAI(usage) {
  if (usage === null || typeof usage !== 'object') return undefined;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cached = usage.cacheReadTokens;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: usage.totalTokens ?? input + output,
    ...(typeof cached === 'number' ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(typeof usage.reasoningTokens === 'number'
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
      : {}),
  };
}

/**
 * DSH usage → Responses API usage。
 *
 * Responses 的字段名与 Chat 不同：`input_tokens` / `output_tokens`，
 * 缓存走 `input_tokens_details.cached_tokens`。用 Chat 的
 * `prompt_tokens` 会让严格校验字段的客户端读不到用量。
 */
function responsesUsageFrom(usage) {
  if (usage === null || typeof usage !== 'object') {
    return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  }
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cached = usage.cacheReadTokens;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: usage.totalTokens ?? input + output,
    ...(typeof cached === 'number' ? { input_tokens_details: { cached_tokens: cached } } : {}),
    ...(typeof usage.reasoningTokens === 'number'
      ? { output_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
      : {}),
  };
}

/**
 * finish.reason → 失败描述。上游失败必须让客户端看见，
 * 不能伪装成「成功但内容为空」。
 */
/** 正常收尾的 finish kind。注意是 `tool-calls`（连字符），不是 `tool_calls`。 */
const OK_FINISH_KINDS = new Set(['stop', 'tool-calls', 'max-tokens']);

function failureOf(reason) {
  if (reason === undefined || reason === null) return undefined;
  if (OK_FINISH_KINDS.has(reason.kind)) return undefined;
  const failure = reason.failure;
  return {
    code: typeof failure?.code === 'string' ? failure.code : String(reason.kind ?? 'error'),
    message: typeof failure?.message === 'string' && failure.message !== ''
      ? failure.message
      : `upstream ${reason.kind ?? 'failed'}`,
  };
}

function finishReasonOf(collected) {
  const reason = collected.finish;
  if (reason?.kind === 'max-tokens') return 'length';
  if (reason?.kind === 'tool-calls' || collected.toolCalls.length > 0) return 'tool_calls';
  return 'stop';
}

/* ------------------------------------------------------------------ *
 * HTTP 辅助
 * ------------------------------------------------------------------ */

function sendJson(res, status, payload, extraHeaders = undefined) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders ?? {},
  });
  res.end(text);
}

function sendError(res, error) {
  const status = error instanceof HttpError ? error.status : 500;
  const type = error instanceof HttpError ? error.type : 'internal_error';
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, status, { error: { message, type, code: status } }, error instanceof HttpError ? error.headers : undefined);
}

async function readJsonBody(req, limitBytes) {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > limitBytes) {
    throw new HttpError(413, `request body too large (limit ${limitBytes} bytes)`, 'invalid_request_error', NO_RETRY_HEADERS);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new HttpError(413, `request body too large (limit ${limitBytes} bytes)`, 'invalid_request_error', NO_RETRY_HEADERS);
    }
    chunks.push(chunk);
  }
  if (total === 0) throw new HttpError(400, 'empty request body');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
}

/* ------------------------------------------------------------------ *
 * 插件
 * ------------------------------------------------------------------ */

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const log = makeLog();

  const allowedHosts = new Set([
    `127.0.0.1:${config.port}`,
    `localhost:${config.port}`,
    `[::1]:${config.port}`,
  ]);

  /* -------------------------- 认证 -------------------------- */

  function authorized(req) {
    if (config.apiKey === '') return true;
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) return false;
    const presented = Buffer.from(header.slice('Bearer '.length), 'utf8');
    const expected = Buffer.from(config.apiKey, 'utf8');
    if (presented.length !== expected.length) return false;
    // 定长比较：字符串 === 会在第一个不同的字节提前返回，是可测的时间侧信道。
    return timingSafeEqual(presented, expected);
  }

  function hostAllowed(req) {
    const host = (req.headers.host ?? '').toLowerCase();
    // 空 Host 只可能来自非常规客户端；有 apiKey 时已由认证把关，放行。
    if (host === '') return true;
    return allowedHosts.has(host);
  }

  /* -------------------------- 模型目录 -------------------------- */

  let catalog = [];
  let catalogAt = 0;
  let catalogInflight = null;

  async function loadCatalog() {
    const allProviders = ctx.llm.listProviders()
      .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
      .filter((id) => typeof id === 'string' && id !== '');

    // allowProviders 先按 provider 过滤，避免去枚举用不上的通道。
    const providerFilter = new Set(config.allowProviders);
    const providers = providerFilter.size === 0
      ? allProviders
      : allProviders.filter((id) => providerFilter.has(id));

    const allow = new Set(config.allowModels);
    const entries = [];
    for (const provider of providers) {
      let models;
      try {
        models = await ctx.llm.listModels(provider);
      } catch (error) {
        log(`listModels(${provider}) failed: ${String(error)}`);
        continue;
      }
      for (const model of models ?? []) {
        if (model === null || typeof model !== 'object') continue;
        const id = typeof model.id === 'string' ? model.id : '';
        if (id === '') continue;
        if (allow.size > 0 && !allow.has(`${provider}/${id}`)) continue;

        let detail = model;
        try {
          detail = await ctx.llm.resolveModelInfo(provider, id);
        } catch { /* 拿不到详情就退回 listModels 给的信息 */ }

        entries.push({
          provider,
          model: id,
          // wireId 必须带上 provider：同一个模型 id 会同时出现在多个 provider 下
          // （例如 deepseek-v4.1-flash 同时在 workbuddy 和 workbuddy-global），
          // 只用 groupPrefix/model 会撞名，导致那条模型解析时变 ambiguous。
          wireId: `${config.groupPrefix}/${provider}/${id}`,
          name: detail?.name ?? model.name ?? id,
          contextWindow: detail?.context?.contextWindow,
          maxTokens: detail?.defaultMaxTokens,
          efforts: Array.isArray(detail?.reasoning?.efforts)
            ? detail.reasoning.efforts
              .map((e) => (typeof e === 'string' ? e : e?.id))
              .filter((x) => typeof x === 'string' && x !== '')
            : [],
          defaultEffort: detail?.reasoning?.defaultEffort,
        });
      }
    }
    catalog = entries;
    catalogAt = Date.now();
    log(`模型目录已刷新：${entries.length} 个（${entries.map((e) => e.wireId).join(', ')}）`);
    return entries;
  }

  function getCatalog() {
    if (catalogInflight !== null) return catalogInflight;
    if (catalogAt !== 0 && Date.now() - catalogAt < config.modelCacheMs) return Promise.resolve(catalog);
    catalogInflight = loadCatalog().finally(() => { catalogInflight = null; });
    return catalogInflight;
  }

  /**
   * 按客户端给的 id 找模型。接受三种写法，从最精确到最宽松：
   *
   *   1. `<prefix>/<provider>/<model>`  —— 唯一，推荐
   *   2. `<provider>/<model>`           —— 也唯一
   *   3. `<prefix>/<model>` 或裸 `<model>` —— 只在全表唯一时才接受
   *
   * 第 3 种是为了兼容「只知道模型名」的客户端；一旦重名就明确报错并给出
   * 两种精确写法，而不是猜一个。
   */
  async function resolveModel(wireId) {
    if (typeof wireId !== 'string' || wireId === '') {
      throw new HttpError(400, 'model is required');
    }
    const entries = await getCatalog();
    const prefix = config.groupPrefix;

    const attempts = [
      (entry) => entry.wireId === wireId,
      (entry) => `${entry.provider}/${entry.model}` === wireId,
      (entry) => entry.wireId === `${prefix}/${wireId}`,
      (entry) => entry.model === wireId,
    ];

    for (const matches of attempts) {
      const hits = entries.filter(matches);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) {
        const options = hits.map((entry) => entry.wireId).join(', ');
        throw new HttpError(
          400,
          `ambiguous model "${wireId}";它出现在多个 provider 下，请用完整写法之一：${options}`,
        );
      }
    }

    throw new HttpError(404, `unknown model "${wireId}"; GET /v1/models lists the available ids`);
  }

  /* -------------------------- 请求构造 -------------------------- */

  /**
   * 「最高档」的取值与约束，两个场景共用：
   *   1. 客户端没传档位；
   *   2. 客户端传了，但传的是该模型档位表里没有的无效值。
   *
   * 档位表由各 provider 的 adapter 声明，数组顺序就是从低到高
   * （`off, minimal, low, medium, high, xhigh, max`），所以最后一档就是该模型能到的最高档。
   * 只在 defaultReasoningEffort === 'highest' 时生效，且跳过排除名单。
   *
   * 返回 undefined 表示「什么都不设」，让上游用它自己的默认值 —— 这与「设成默认档」
   * 不同：豆包这类上游的默认是 off，而不是它档位表里的 default。
   */
  function defaultEffortFor(route) {
    if (config.defaultReasoningEffort !== 'highest') return undefined;
    if (route.efforts.length === 0) return undefined;
    // 排除名单按 <provider>/<model> 精确匹配；也允许只写 model 名，
    // 因为同一个模型名会出现在多个 provider 下，那种情况多半是整体想放过。
    if (config.reasoningEffortExclude.includes(`${route.provider}/${route.model}`)) return undefined;
    if (config.reasoningEffortExclude.includes(route.model)) return undefined;
    return route.efforts[route.efforts.length - 1];
  }

  function buildOptions(route, body, messages, system) {
    const options = {
      provider: route.provider,
      model: route.model,
      messages,
      ...(system === '' ? {} : { system }),
      ...(typeof body.max_tokens === 'number' ? { maxTokens: body.max_tokens } : {}),
      ...(typeof body.max_output_tokens === 'number' ? { maxTokens: body.max_output_tokens } : {}),
      ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
      ...(Array.isArray(body.stop) ? { stop: body.stop } : {}),
    };
    // 推理档位：只接受该模型自己声明的档位。
    //   · 传了合法值        → 用它
    //   · 传了不合法的值    → 回落到「最高档」（同样遵守排除名单；若该模型被排除，
    //                        则退回老行为：不设，让上游用它自己的默认）
    //   · 根本没传          → 用「最高档」（同上，受排除名单约束）
    // 这样客户端把档位写成 MAX / medium 之类的无效值时，至少还能拿到该模型的最强推理，
    // 而不是悄悄退回上游默认（豆包那类上游默认是 off，等于不思考）。
    const requested = typeof body.reasoning_effort === 'string' && body.reasoning_effort !== ''
      ? body.reasoning_effort
      : (typeof body.reasoning?.effort === 'string' ? body.reasoning.effort : undefined);
    const requestedValid = requested !== undefined && route.efforts.includes(requested);
    if (requestedValid) {
      options.reasoningEffort = requested;
    } else {
      const fallback = defaultEffortFor(route);
      if (fallback !== undefined) options.reasoningEffort = fallback;
    }
    // namespace 工具只在 Responses（Codex MCP）里出现，但 chat 也走同一套展开；
    // 返回 alias 表给 Responses 输出把拍平名还原成 namespace + 原始子工具名。
    const expanded = expandTools(body.tools);
    if (expanded.tools !== undefined) options.tools = expanded.tools;
    return { options, toolAliases: expanded.aliases, tools: expanded.tools };
  }

  /* -------------------------- 图片输入 -------------------------- */

  /**
   * 把本轮请求里的内联图片（data:image/...;base64）保存成 DSH 附件，返回
   * Map<原始 data URL, ImageBlock> 供同步的消息转换使用。
   *
   * 远程 http(s) URL 按约定不处理（与旧行为一样忽略）；内联图片非法、过大、
   * 过多时返回明确的 400/413。没有内联图片时不触碰 attachments 服务。
   */
  async function saveInlineImages(contents) {
    const urls = new Set();
    for (const content of contents) {
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        const url = imagePartUrl(part);
        if (url !== undefined) urls.add(url);
      }
    }
    if (urls.size === 0) return new Map();

    const parsedUrls = new Map();
    for (const url of urls) {
      const parsed = parseInlineImageDataUrl(url);
      if (parsed === undefined) continue;
      if (parsed === null) {
        throw new HttpError(400, 'invalid image data URL; expected data:image/<png|jpeg|webp|gif>;base64,...', 'invalid_request_error');
      }
      parsedUrls.set(url, parsed);
    }
    if (parsedUrls.size === 0) return new Map();

    const attachments = ctx.get('attachments');
    if (attachments === undefined) {
      throw new HttpError(400, 'image input is not supported: attachments service is unavailable', 'invalid_request_error');
    }
    let limits;
    try {
      limits = attachments.imageLimits;
    } catch {
      limits = undefined;
    }
    if (limits !== undefined) {
      for (const content of contents) {
        if (!Array.isArray(content)) continue;
        let count = 0;
        let bytes = 0;
        for (const part of content) {
          const url = imagePartUrl(part);
          if (url === undefined) continue;
          const parsed = parsedUrls.get(url);
          if (parsed === undefined) continue;
          count += 1;
          bytes += parsed.data.length;
        }
        if (Number.isFinite(limits.maxImagesPerMessage) && count > limits.maxImagesPerMessage) {
          throw new HttpError(400, `too many images in one message (${count}; limit ${limits.maxImagesPerMessage})`, 'invalid_request_error');
        }
        if (Number.isFinite(limits.maxMessageImageBytes) && bytes > limits.maxMessageImageBytes) {
          throw new HttpError(413, `message images too large (${bytes} bytes; limit ${limits.maxMessageImageBytes})`, 'invalid_request_error');
        }
      }
    }
    const blocks = new Map();
    for (const [url, parsed] of parsedUrls) {
      if (limits !== undefined) {
        if (Number.isFinite(limits.maxImageBytes) && parsed.data.length > limits.maxImageBytes) {
          throw new HttpError(413, `image too large (${parsed.data.length} bytes; limit ${limits.maxImageBytes})`, 'invalid_request_error');
        }
        if (Array.isArray(limits.mediaTypes) && limits.mediaTypes.length > 0 && !limits.mediaTypes.includes(parsed.mediaType)) {
          throw new HttpError(400, `unsupported image media type "${parsed.mediaType}"`, 'invalid_request_error');
        }
      }
      let ref;
      try {
        ref = await attachments.saveImage({ data: parsed.data, mediaType: parsed.mediaType });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new HttpError(400, `image rejected: ${message}`, 'invalid_request_error');
      }
      blocks.set(url, { type: 'image', attachment: ref });
    }
    return blocks;
  }

  function chatImageContents(rawMessages) {
    const values = [];
    for (const raw of Array.isArray(rawMessages) ? rawMessages : []) {
      if (raw !== null && typeof raw === 'object' && Array.isArray(raw.content)) values.push(raw.content);
    }
    return values;
  }

  function responsesImageContents(input) {
    const values = [];
    for (const item of Array.isArray(input) ? input : []) {
      if (item === null || typeof item !== 'object') continue;
      if (Array.isArray(item.content)) values.push(item.content);
      if (Array.isArray(item.output)) values.push(item.output);
    }
    return values;
  }

  /* -------------------------- 工具按需加载 -------------------------- */

  /** 工具是否被 `lazyToolsBaseTools` 显式列为始终发送的基础工具。 */
  function isExplicitBaseTool(tool, toolAliases, configured) {
    const alias = toolAliases.get(tool.name);
    for (const entry of configured) {
      if (entry === tool.name) return true;
      if (alias !== undefined) {
        if (entry === alias.namespace) return true;
        if (entry === `${alias.namespace}.${alias.name}` || entry === `${alias.namespace}/${alias.name}`) return true;
      }
    }
    return false;
  }

  /**
   * 为一次客户端请求建立按需加载状态。
   *
   * 基础工具规则：
   *   · lazyToolsBaseTools 留空 → 所有非 namespace 的普通函数工具（不误伤 Codex 必需工具）
   *   · 非空 → 只发送匹配项（支持扁平名、namespace、namespace.原名、namespace/原名）
   * 历史消息里已经出现过的 tool-call 对应工具，会在首轮就带上定义（回放需要）。
   */
  function createLazyToolState(fullTools, toolAliases, messages, route) {
    if (!Array.isArray(fullTools) || fullTools.length === 0) return undefined;
    const byName = new Map();
    for (const tool of fullTools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
    const configured = config.lazyToolsBaseTools;
    const active = [];
    const activeNames = new Set();
    const addTool = (tool) => {
      if (tool === undefined || activeNames.has(tool.name)) return;
      activeNames.add(tool.name);
      active.push(tool);
    };
    for (const tool of fullTools) {
      const isNamespaced = toolAliases.has(tool.name);
      if (configured.length > 0) {
        if (isExplicitBaseTool(tool, toolAliases, configured)) addTool(tool);
      } else if (!isNamespaced) {
        addTool(tool);
      }
    }
    for (const message of messages) {
      if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue;
        if (typeof block.name === 'string' && byName.has(block.name)) addTool(byName.get(block.name));
      }
    }
    return { fullTools, toolAliases, byName, active, activeNames, route };
  }

  /**
   * 执行一次内部 search_tools 调用。返回给模型的结果文本，并把命中的工具定义
   * 加入 active（下一轮上游请求的 tools 会带上它们）。
   * 结果只包含名称/namespace/描述；完整参数定义通过 tools 列表下发，不塞进文本。
   */
  function runInternalSearch(rawArguments, state) {
    let args;
    try {
      args = JSON.parse(typeof rawArguments === 'string' && rawArguments !== '' ? rawArguments : '{}');
    } catch {
      return { text: JSON.stringify({ error: 'search_tools arguments must be valid JSON, e.g. {"query":"chrome"}.' }), status: 'bad_args', returned: 0, added: 0 };
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return { text: JSON.stringify({ error: 'search_tools arguments must be a JSON object with a non-empty "query".' }), status: 'bad_args', returned: 0, added: 0 };
    }
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query === '') {
      return { text: JSON.stringify({ error: 'search_tools requires a non-empty "query" string (tool name, namespace, or description keywords).' }), status: 'bad_args', returned: 0, added: 0 };
    }
    const configuredLimit = config.lazyToolsSearchLimit;
    const requestedLimit = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : configuredLimit;
    const limit = Math.max(1, Math.min(configuredLimit, requestedLimit));
    const result = searchToolsInCatalog(state.fullTools, state.toolAliases, query, limit);
    const before = state.active.length;
    const toolsOut = result.matches.map((tool) => {
      const alias = state.toolAliases.get(tool.name);
      const wasActive = state.activeNames.has(tool.name);
      if (!wasActive) {
        state.activeNames.add(tool.name);
        state.active.push(tool);
      }
      return {
        name: tool.name,
        namespace: alias === undefined ? null : alias.namespace,
        originalName: alias === undefined ? null : alias.name,
        description: tool.description ?? '',
        alreadyLoaded: wasActive,
      };
    });
    const output = {
      query,
      returned: toolsOut.length,
      totalMatches: result.total,
      truncated: result.truncated,
      tools: toolsOut,
    };
    if (toolsOut.length === 0) {
      output.message = 'No tools matched this query. Try a different tool name, namespace, or description keyword.';
    }
    return {
      text: JSON.stringify(output),
      status: toolsOut.length === 0 ? 'miss' : 'hit',
      returned: toolsOut.length,
      added: state.active.length - before,
    };
  }

  /**
   * 跑完整的上游调用流程：按需加载开启时，把模型对 search_tools 的调用在内部消化，
   * 回填 assistant 的 tool-call 与 tool 结果消息，并把命中的工具定义加入下一轮 tools；
   * 直到某一轮不再出现 search_tools，该轮即最终响应（原文 chunk 保留给流式回放）。
   * 关闭时只跑一轮，行为与改造前完全一致。
   */
  async function runUpstreamRounds(baseOptions, lazyState) {
    if (lazyState === undefined) return collectRound(ctx.llm.stream(baseOptions));

    const route = lazyState.route;
    let messages = [...baseOptions.messages];
    let accumulatedUsage;
    const maxRounds = config.lazyToolsMaxUpstreamRequests;
    const maxSearches = config.lazyToolsMaxSearches;
    const searchDef = searchToolsDefinition();
    log(`lazy-tools start: totalTools=${lazyState.fullTools.length} baseTools=${lazyState.active.length} totalChars=${toolDefsChars(lazyState.fullTools)}`);

    let rounds = 0;
    let searches = 0;
    for (;;) {
      if (rounds >= maxRounds) {
        log(`lazy-tools limit: rounds=${rounds} searches=${searches} status=upstream_limit`);
        throw new HttpError(502, `lazy tools: upstream request limit (${maxRounds}) reached`, 'lazy_tools_limit_error', NO_RETRY_HEADERS);
      }
      rounds += 1;
      const toolsForRound = [...lazyState.active, searchDef];
      const roundOptions = { ...baseOptions, messages, tools: toolsForRound };
      const round = await collectRound(ctx.llm.stream(roundOptions));
      if (round.usage !== undefined) accumulatedUsage = addUsage(accumulatedUsage, round.usage);
      log(`lazy-tools round=${rounds}: tools=${toolsForRound.length} toolChars=${toolDefsChars(toolsForRound)} inputTokens=${round.usage?.inputTokens ?? 0} outputTokens=${round.usage?.outputTokens ?? 0} status=${round.finish?.kind ?? 'none'}`);

      if (failureOf(round.finish) !== undefined) {
        // 失败轮如果已经产生了内部 search_tools 的调用片段，也要从最终回放中剔除，
        // 不能把它当成真实 function_call 暴露给 Codex。
        const searchIds = new Set(
          round.toolCalls.filter((call) => call.function.name === SEARCH_TOOLS_NAME).map((call) => call.id),
        );
        if (searchIds.size > 0) {
          round.toolCalls = round.toolCalls.filter((call) => !searchIds.has(call.id));
          round.chunks = round.chunks.filter((chunk) => {
            if (chunk === null || typeof chunk !== 'object') return true;
            if (chunk.type === 'tool-call-delta' && searchIds.has(chunk.id)) return false;
            if (chunk.type === 'block-end' && searchIds.has(chunk.block?.id)) return false;
            return true;
          });
        }
        round.usage = accumulatedUsage;
        log(`lazy-tools error: rounds=${rounds} searches=${searches} status=upstream_error`);
        return round;
      }
      const searchCalls = round.toolCalls.filter((call) => call.function.name === SEARCH_TOOLS_NAME);
      if (searchCalls.length === 0) {
        round.usage = accumulatedUsage;
        log(`lazy-tools complete: rounds=${rounds} searches=${searches} realToolCalls=${round.toolCalls.length} status=ok`);
        return round;
      }

      const assistantBlocks = [];
      const toolMessages = [];
      for (const call of searchCalls) {
        const callArguments = typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {});
        let resultText;
        if (searches >= maxSearches) {
          resultText = JSON.stringify({
            error: `search_tools limit reached (${maxSearches}) for this request. Use tools already loaded or answer with the information you have.`,
          });
          log(`lazy-tools search: searches=${searches} status=search_limit`);
        } else {
          searches += 1;
          const searchResult = runInternalSearch(callArguments, lazyState);
          resultText = searchResult.text;
          log(`lazy-tools search #${searches}: argsChars=${callArguments.length} returned=${searchResult.returned} added=${searchResult.added} status=${searchResult.status}`);
        }
        assistantBlocks.push({ type: 'tool-call', id: call.id, name: SEARCH_TOOLS_NAME, arguments: callArguments });
        toolMessages.push({
          id: newId(),
          role: 'tool',
          content: [textBlock(resultText)],
          source: { kind: 'tool', callId: call.id },
          toolCallId: call.id,
        });
      }
      // 中间轮只回填 search_tools 的调用与结果；若同轮还有真实工具调用，
      // 不返回给 Codex，模型会在收到搜索结果后的下一轮重新决定。
      messages = [
        ...messages,
        {
          id: newId(),
          role: 'assistant',
          content: assistantBlocks,
          source: { kind: 'model', provider: route.provider, model: route.model },
        },
        ...toolMessages,
      ];
    }
  }

  /* -------------------------- Endpoint: /v1/models -------------------------- */

  async function handleModels(res) {
    const entries = await getCatalog();
    sendJson(res, 200, {
      object: 'list',
      data: entries.map((entry) => ({
        id: entry.wireId,
        object: 'model',
        created: 0,
        owned_by: entry.provider,
        name: entry.name,
        ...(entry.contextWindow === undefined ? {} : { context_length: entry.contextWindow }),
        ...(entry.maxTokens === undefined ? {} : { max_output_tokens: entry.maxTokens }),
        ...(entry.efforts.length === 0 ? {} : {
          reasoning_supported_efforts: entry.efforts,
          ...(entry.defaultEffort === undefined ? {} : { reasoning_default_effort: entry.defaultEffort }),
        }),
      })),
    });
  }

  /* -------------------------- Endpoint: /v1/chat/completions -------------------------- */

  async function handleChatCompletions(req, res, body) {
    const route = await resolveModel(body.model);
    const imageBlocks = await saveInlineImages(chatImageContents(body.messages));
    const { messages, system } = chatMessagesToDsh(body.messages, {
      provider: route.provider,
      model: route.model,
    }, imageBlocks);
    if (messages.length === 0) throw new HttpError(400, 'messages must contain at least one entry');
    const { options, toolAliases, tools } = buildOptions(route, body, messages, system);
    const lazyState = config.lazyToolsEnabled
      ? createLazyToolState(tools, toolAliases, messages, route)
      : undefined;
    const stream = body.stream === true;
    const id = `chatcmpl-${newId().replaceAll('-', '').slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    if (!stream) {
      const collected = await runUpstreamRounds(options, lazyState);
      const failure = failureOf(collected.finish);
      if (failure !== undefined) {
        throw new HttpError(502, `${failure.message} (${failure.code})`, 'upstream_error', NO_RETRY_HEADERS);
      }
      sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model: route.wireId,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: collected.text === '' ? null : collected.text,
            ...(collected.toolCalls.length === 0 ? {} : {
              tool_calls: collected.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: {
                  name: call.function.name,
                  arguments: call.function.arguments === '' ? '{}' : call.function.arguments,
                },
              })),
            }),
          },
          finish_reason: finishReasonOf(collected),
        }],
        usage: usageToOpenAI(collected.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
      return;
    }

    // ---- 流式 ----
    let lazyFinalRound;
    if (lazyState !== undefined) {
      lazyFinalRound = await runUpstreamRounds(options, lazyState);
    }
    res.writeHead(200, SSE_HEADERS);
    const write = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const base = { id, object: 'chat.completion.chunk', created, model: route.wireId };
    write({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });

    let finish = undefined;
    let sawToolCall = false;
    // OpenAI 协议里 tool_calls[].index 是区分不同调用的键；并行调用时必须各给一个。
    const toolCallIndexes = new Map();
    const usage = { input: 0, output: 0, cached: undefined, total: undefined };

    const chunkSource = lazyFinalRound !== undefined ? lazyFinalRound.chunks : ctx.llm.stream(options);
    for await (const chunk of chunkSource) {
      if (chunk === null || typeof chunk !== 'object') continue;
      switch (chunk.type) {
        case 'text-delta':
          if (typeof chunk.text === 'string' && chunk.text !== '') {
            write({ ...base, choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }] });
          }
          break;
        case 'tool-call-delta': {
          sawToolCall = true;
          // 每个 call id 一个稳定的 index。写死 0 会让并行工具调用在客户端
          // 被合并成一个（OpenAI 协议里 index 就是区分不同 tool_call 的键）。
          const callId = chunk.id ?? newId();
          if (!toolCallIndexes.has(callId)) toolCallIndexes.set(callId, toolCallIndexes.size);
          write({
            ...base,
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: toolCallIndexes.get(callId),
                  id: callId,
                  type: 'function',
                  function: {
                    ...(typeof chunk.name === 'string' && chunk.name !== '' ? { name: chunk.name } : {}),
                    arguments: typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '',
                  },
                }],
              },
              finish_reason: null,
            }],
          });
          break;
        }
        case 'usage':
          usage.input = chunk.usage?.inputTokens ?? 0;
          usage.output = chunk.usage?.outputTokens ?? 0;
          usage.cached = chunk.usage?.cacheReadTokens;
          usage.total = chunk.usage?.totalTokens;
          break;
        case 'finish':
          finish = chunk.reason;
          break;
        default:
          break;
      }
    }

    if (lazyFinalRound !== undefined && lazyFinalRound.usage !== undefined) {
      const aggregate = lazyFinalRound.usage;
      usage.input = aggregate.inputTokens ?? usage.input;
      usage.output = aggregate.outputTokens ?? usage.output;
      usage.cached = aggregate.cacheReadTokens ?? usage.cached;
      usage.total = aggregate.totalTokens ?? usage.total;
    }

    const failure = failureOf(finish);
    if (failure !== undefined) {
      // 流已经开始，无法改状态码；用错误事件告诉客户端。
      write({ error: { message: `${failure.message} (${failure.code})`, type: 'upstream_error' } });
      res.end();
      return;
    }

    const reason = finish?.kind === 'max-tokens'
      ? 'length'
      : (finish?.kind === 'tool-calls' || sawToolCall ? 'tool_calls' : 'stop');
    write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: reason }] });
    write({
      ...base,
      choices: [],
      usage: {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.total ?? usage.input + usage.output,
        ...(typeof usage.cached === 'number' ? { prompt_tokens_details: { cached_tokens: usage.cached } } : {}),
      },
    });
    res.write('data: [DONE]\n\n');
    res.end();
  }

  /* -------------------------- Endpoint: /v1/responses -------------------------- */

  function responsesShell(id, model, created, status, output, usage) {
    return {
      id,
      object: 'response',
      created_at: created,
      status,
      model,
      output,
      ...(usage === undefined ? {} : { usage }),
      parallel_tool_calls: false,
      tool_choice: 'auto',
      tools: [],
    };
  }

  async function handleResponses(req, res, body) {
    const route = await resolveModel(body.model);
    const imageBlocks = await saveInlineImages(responsesImageContents(body.input));
    const chatMessages = responsesInputToChat(body.input, body.instructions, imageBlocks);
    const { messages, system } = chatMessagesToDsh(chatMessages, {
      provider: route.provider,
      model: route.model,
    }, imageBlocks);
    if (messages.length === 0) throw new HttpError(400, 'input must contain at least one entry');
    const { options, toolAliases, tools } = buildOptions(route, body, messages, system);
    const lazyState = config.lazyToolsEnabled
      ? createLazyToolState(tools, toolAliases, messages, route)
      : undefined;
    const stream = body.stream === true;
    const responseIdValue = `resp_${newId().replaceAll('-', '').slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    if (!stream) {
      const collected = await runUpstreamRounds(options, lazyState);
      const failure = failureOf(collected.finish);
      if (failure !== undefined) {
        throw new HttpError(502, `${failure.message} (${failure.code})`, 'upstream_error', NO_RETRY_HEADERS);
      }
      const output = [];
      if (collected.text !== '') {
        output.push({
          type: 'message',
          id: `msg_${newId().replaceAll('-', '').slice(0, 24)}`,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: collected.text, annotations: [] }],
        });
      }
      for (const call of collected.toolCalls) {
        output.push({
          type: 'function_call',
          id: `fc_${newId().replaceAll('-', '').slice(0, 24)}`,
          status: 'completed',
          call_id: call.id,
          ...functionCallIdentity(call.function.name, toolAliases),
          arguments: call.function.arguments === '' ? '{}' : call.function.arguments,
        });
      }
      sendJson(res, 200, responsesShell(
        responseIdValue,
        route.wireId,
        created,
        'completed',
        output,
        responsesUsageFrom(collected.usage),
      ));
      return;
    }

    // ---- 流式 ----
    let lazyFinalRound;
    if (lazyState !== undefined) {
      // 中间轮（模型只调 search_tools）整段在内部消化；最终轮的 chunks 保留，
      // 下面按既有事件顺序回放给 Codex。
      lazyFinalRound = await runUpstreamRounds(options, lazyState);
    }
    res.writeHead(200, SSE_HEADERS);
    let sequence = 0;
    const emit = (type, payload) => {
      sequence += 1;
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence, ...payload })}\n\n`);
    };

    emit('response.created', { response: responsesShell(responseIdValue, route.wireId, created, 'in_progress', []) });

    const items = [];
    let textItem;
    let text = '';
    let usage = {};
    let finish;

    const openText = () => {
      if (textItem !== undefined) return;
      textItem = { index: items.length, id: `msg_${newId().replaceAll('-', '').slice(0, 24)}` };
      items.push({ type: 'message', id: textItem.id, status: 'in_progress', role: 'assistant', content: [] });
      emit('response.output_item.added', { output_index: textItem.index, item: items[textItem.index] });
      emit('response.content_part.added', {
        item_id: textItem.id,
        output_index: textItem.index,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
    };

    const toolItems = new Map();
    /** 命中 namespace 映射时把 item 还原成 namespace + 原始子工具名，否则保持原名。 */
    const applyToolIdentity = (item, flatName) => {
      const identity = functionCallIdentity(flatName, toolAliases);
      if (identity.namespace === undefined) delete item.namespace;
      else item.namespace = identity.namespace;
      item.name = identity.name;
    };
    const openTool = (callId, toolName) => {
      let state = toolItems.get(callId);
      if (state !== undefined) return state;
      state = { index: items.length, id: `fc_${newId().replaceAll('-', '').slice(0, 24)}`, callId, name: toolName ?? '', args: '' };
      toolItems.set(callId, state);
      const item = {
        type: 'function_call',
        id: state.id,
        status: 'in_progress',
        call_id: state.callId,
        name: state.name,
        arguments: '',
      };
      if (state.name !== '') applyToolIdentity(item, state.name);
      items.push(item);
      emit('response.output_item.added', { output_index: state.index, item });
      return state;
    };

    const chunkSource = lazyFinalRound !== undefined ? lazyFinalRound.chunks : ctx.llm.stream(options);
    for await (const chunk of chunkSource) {
      if (chunk === null || typeof chunk !== 'object') continue;
      switch (chunk.type) {
        case 'text-delta':
          if (typeof chunk.text === 'string' && chunk.text !== '') {
            openText();
            text += chunk.text;
            emit('response.output_text.delta', {
              item_id: textItem.id,
              output_index: textItem.index,
              content_index: 0,
              delta: chunk.text,
            });
          }
          break;
        case 'tool-call-delta': {
          const callId = chunk.id ?? newId();
          const state = openTool(callId, chunk.name);
          if (typeof chunk.name === 'string' && chunk.name !== '' && state.name === '') {
            state.name = chunk.name;
            applyToolIdentity(items[state.index], chunk.name);
          }
          if (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== '') {
            state.args += chunk.argumentsDelta;
            emit('response.function_call_arguments.delta', {
              item_id: state.id,
              output_index: state.index,
              delta: chunk.argumentsDelta,
            });
          }
          break;
        }
        case 'block-end': {
          const block = chunk.block;
          if (block !== null && typeof block === 'object' && block.type === 'tool-call') {
            const callId = block.id ?? newId();
            const state = openTool(callId, block.name);
            const args = typeof block.arguments === 'string'
              ? block.arguments
              : JSON.stringify(block.arguments ?? {});
            if (typeof block.name === 'string' && block.name !== '') {
              state.name = block.name;
              applyToolIdentity(items[state.index], block.name);
            }
            if (args !== state.args) {
              state.args = args;
              emit('response.function_call_arguments.delta', {
                item_id: state.id,
                output_index: state.index,
                delta: args,
              });
            }
          }
          break;
        }
        case 'usage':
          usage = chunk.usage ?? {};
          break;
        case 'finish':
          finish = chunk.reason;
          break;
        default:
          break;
      }
    }

    if (lazyFinalRound !== undefined && lazyFinalRound.usage !== undefined) {
      // 流式只回放了最终轮，usage 用内部多轮累加值覆盖成一次请求的总用量。
      const aggregate = lazyFinalRound.usage;
      usage = {
        ...usage,
        ...(aggregate.inputTokens === undefined ? {} : { inputTokens: aggregate.inputTokens }),
        ...(aggregate.outputTokens === undefined ? {} : { outputTokens: aggregate.outputTokens }),
        ...(aggregate.totalTokens === undefined ? {} : { totalTokens: aggregate.totalTokens }),
        ...(aggregate.cacheReadTokens === undefined ? {} : { cacheReadTokens: aggregate.cacheReadTokens }),
        ...(aggregate.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: aggregate.cacheWriteTokens }),
        ...(aggregate.reasoningTokens === undefined ? {} : { reasoningTokens: aggregate.reasoningTokens }),
      };
    }

    if (textItem !== undefined) {
      items[textItem.index].status = 'completed';
      items[textItem.index].content = [{ type: 'output_text', text, annotations: [] }];
      emit('response.output_text.done', {
        item_id: textItem.id,
        output_index: textItem.index,
        content_index: 0,
        text,
      });
      emit('response.output_item.done', { output_index: textItem.index, item: items[textItem.index] });
    }
    for (const state of toolItems.values()) {
      items[state.index].status = 'completed';
      items[state.index].arguments = state.args;
      emit('response.function_call_arguments.done', {
        item_id: state.id,
        output_index: state.index,
        arguments: state.args,
      });
      emit('response.output_item.done', { output_index: state.index, item: items[state.index] });
    }

    const failure = failureOf(finish);
    if (failure !== undefined) {
      emit('response.failed', {
        response: {
          ...responsesShell(responseIdValue, route.wireId, created, 'failed', items),
          error: { code: failure.code, message: failure.message },
        },
      });
      res.end();
      return;
    }

    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    emit('response.completed', {
      response: responsesShell(responseIdValue, route.wireId, created, 'completed', items, {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: usage.totalTokens ?? inputTokens + outputTokens,
        ...(typeof usage.cacheReadTokens === 'number'
          ? { input_tokens_details: { cached_tokens: usage.cacheReadTokens } }
          : {}),
      }),
    });
    res.end();
  }

  /* -------------------------- 设置界面用的路由 -------------------------- */

  /**
   * 这两个路由挂在 DSH 自己的 Web 服务上，而不是网关的 8394 —— 设置界面在浏览器里，
   * 走的是 DSH 的源，且用 DSH 的会话鉴权（auth: 'required'），不经过 apiKey。
   *
   *   GET  /plugins/dsh-model-bridge/state   当前配置 + 可选模型目录
   *   POST /plugins/dsh-model-bridge/config  保存配置（走 configEditor）
   */
  const PLUGIN_ROUTE_PREFIX = '/plugins/dsh-model-bridge';

  /**
   * 列出所有 provider 下的全部模型（不受 allowProviders / allowModels 约束），
   * 供界面上的勾选列表使用。同时给出每个模型当前的「是否已暴露」状态。
   */
  async function buildPickerState() {
    const providerIds = ctx.llm.listProviders()
      .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
      .filter((id) => typeof id === 'string' && id !== '');

    const providerFilter = new Set(config.allowProviders);
    const modelAllow = new Set(config.allowModels);
    const excluded = new Set(config.reasoningEffortExclude);

    const providers = [];
    for (const provider of providerIds) {
      let models;
      try {
        models = await ctx.llm.listModels(provider);
      } catch (error) {
        providers.push({ id: provider, error: String(error), models: [] });
        continue;
      }
      const rows = [];
      for (const model of models ?? []) {
        if (model === null || typeof model !== 'object') continue;
        const id = typeof model.id === 'string' ? model.id : '';
        if (id === '') continue;
        // 已暴露 = 通过 provider 白名单（或白名单为空）且通过 model 白名单（或为空）。
        const exposed = (providerFilter.size === 0 || providerFilter.has(provider))
          && (modelAllow.size === 0 || modelAllow.has(`${provider}/${id}`));
        rows.push({
          model: id,
          name: typeof model.name === 'string' ? model.name : id,
          exposed,
          effortExcluded: excluded.has(`${provider}/${id}`) || excluded.has(id),
        });
      }
      rows.sort((a, b) => a.model.localeCompare(b.model));
      providers.push({ id: provider, models: rows });
    }
    providers.sort((a, b) => a.id.localeCompare(b.id));

    return {
      config: {
        host: config.host,
        port: config.port,
        // 回显明文：这个口令要复制到 cc-switch / Codex 之类的客户端里，藏起来就没法用了。
        // 它只靠绑定 127.0.0.1 保护，不是需要保密的密钥。
        apiKey: config.apiKey,
        apiKeySet: config.apiKey !== '',
        groupPrefix: config.groupPrefix,
        allowProviders: config.allowProviders,
        allowModels: config.allowModels,
        maxBodyBytes: config.maxBodyBytes,
        modelCacheMs: config.modelCacheMs,
        defaultReasoningEffort: config.defaultReasoningEffort,
        reasoningEffortExclude: config.reasoningEffortExclude,
        lazyToolsEnabled: config.lazyToolsEnabled,
        lazyToolsBaseTools: config.lazyToolsBaseTools,
        lazyToolsSearchLimit: config.lazyToolsSearchLimit,
        lazyToolsMaxSearches: config.lazyToolsMaxSearches,
        lazyToolsMaxUpstreamRequests: config.lazyToolsMaxUpstreamRequests,
      },
      exposedCount: catalog.length,
      totalCount: providers.reduce((sum, p) => sum + p.models.length, 0),
      providers,
    };
  }

  /**
   * 注册设置路由。webServer 比插件晚挂载（桌面端甚至可能一直不出现），
   * 所以不能在这里直接 ctx.get('webServer') —— 拿到的多半是 undefined。
   * 用嵌套 ctx.inject(['webServer'], ...) 等它就绪后再注册，webServer 晚到
   * 也能补上；始终没有 webServer 时什么也不做，网关本身不受影响。
   */
  function registerSettingsRoutes() {
    ctx.inject(['webServer'], (webCtx) => {
      const webServer = webCtx.webServer;
      if (webServer === undefined) return;

      const disposeState = webServer.register({
        kind: 'prefix',
        path: `${PLUGIN_ROUTE_PREFIX}/state`,
        auth: 'required',
        handler: (req, res) => {
          void (async () => {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: `method ${req.method} not allowed` }));
              return;
            }
            const state = await buildPickerState();
            const body = JSON.stringify(state, null, 2);
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            });
            res.end(body);
          })().catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            log(`state route failed: ${message}`);
            if (!res.headersSent) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            }
            res.end(JSON.stringify({ error: message }));
          });
        },
      });

      const disposeSave = webServer.register({
        kind: 'exact',
        path: `${PLUGIN_ROUTE_PREFIX}/config`,
        auth: 'required',
        handler: (req, res) => {
          void (async () => {
            if (req.method !== 'POST') {
              res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: `method ${req.method} not allowed` }));
              return;
            }
            const payload = await readSettingsBody(req, 1024 * 1024);
            const result = await saveConfig(payload);
            res.writeHead(result.ok ? 200 : 400, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            });
            res.end(JSON.stringify(result));
          })().catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            log(`config route failed: ${message}`);
            if (!res.headersSent) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            }
            res.end(JSON.stringify({ ok: false, error: message }));
          });
        },
      });

      log('设置界面路由已注册（webServer 就绪）');
      webCtx.effect(() => () => {
        disposeState();
        disposeSave();
      }, 'dsh-model-bridge: settings routes');
    });
  }

  /** 读设置页提交的 JSON；体积上限很小，设置不该有几十兆。 */
  function readSettingsBody(req, limit) {
    return new Promise((resolveBody, rejectBody) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          rejectBody(new HttpError(413, 'settings body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (text.trim() === '') {
          resolveBody({});
          return;
        }
        try {
          const parsed = JSON.parse(text);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            rejectBody(new HttpError(400, 'settings body must be a JSON object'));
            return;
          }
          resolveBody(parsed);
        } catch {
          rejectBody(new HttpError(400, 'settings body is not valid JSON'));
        }
      });
      req.on('error', rejectBody);
    });
  }

  /**
   * 保存配置。只接受 Config schema 里声明过的字段；其余字段忽略，避免界面把
   * 未知键写进用户的 cordis.patch.yml。
   *
   * 必须走 configEditor：插件不许自己读写 profile 的 cordis.patch.yml。
   */
  async function saveConfig(payload) {
    const entry = ctx.fiber?.entry;
    if (entry === undefined) {
      return { ok: false, error: '这个 profile 里无法保存配置（找不到 loader entry）' };
    }
    const editor = ctx.get('configEditor');
    if (editor === undefined) {
      return { ok: false, error: '这个 profile 没有 config editor，无法保存配置' };
    }

    const ALLOWED = new Set([
      'host', 'port', 'apiKey', 'groupPrefix', 'allowProviders', 'allowModels',
      'maxBodyBytes', 'modelCacheMs', 'defaultReasoningEffort', 'reasoningEffortExclude',
      'lazyToolsEnabled', 'lazyToolsBaseTools', 'lazyToolsSearchLimit', 'lazyToolsMaxSearches',
      'lazyToolsMaxUpstreamRequests',
    ]);

    const patch = {};
    for (const [key, value] of Object.entries(payload)) {
      if (!ALLOWED.has(key)) continue;
      // apiKeySet 只是界面回显用的布尔，不参与写回。
      patch[key] = value;
    }
    if (Object.keys(patch).length === 0) {
      return { ok: false, error: '没有可保存的字段' };
    }

    try {
      await editor.edit(entry, (current) => ({ ...current, ...patch }));
      log(`配置已保存：${Object.keys(patch).join(', ')}`);
      return { ok: true, saved: Object.keys(patch) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`配置保存被拒绝：${message}`);
      return { ok: false, error: message };
    }
  }

  /* -------------------------- 网关 HTTP 服务 -------------------------- */

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${config.host}:${config.port}`}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    void (async () => {
      if (!hostAllowed(req)) {
        throw new HttpError(421, `host "${req.headers.host ?? ''}" is not allowed`);
      }
      if (!authorized(req)) {
        throw new HttpError(401, 'missing or invalid bearer token', 'authentication_error');
      }

      if (path === '/healthz') {
        const entries = await getCatalog();
        sendJson(res, 200, { ok: true, service: name, models: entries.length });
        return;
      }
      if (path === '/v1/models') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new HttpError(405, `method ${req.method} not allowed`);
        }
        await handleModels(res);
        return;
      }
      if (path === '/v1/chat/completions') {
        if (req.method !== 'POST') throw new HttpError(405, `method ${req.method} not allowed`);
        const body = await readJsonBody(req, config.maxBodyBytes);
        await handleChatCompletions(req, res, body);
        return;
      }
      if (path === '/v1/responses') {
        if (req.method !== 'POST') throw new HttpError(405, `method ${req.method} not allowed`);
        const body = await readJsonBody(req, config.maxBodyBytes);
        await handleResponses(req, res, body);
        return;
      }
      throw new HttpError(404, `no route for ${req.method} ${path}`);
    })().catch((error) => {
      log(`request failed: ${req.method} ${path} -> ${error instanceof Error ? error.message : String(error)}`);
      if (res.headersSent) {
        try { res.end(); } catch { /* 已断开 */ }
        return;
      }
      sendError(res, error);
    });
  });

  // 客户端断开时要能及时释放上游请求。
  server.on('clientError', (_error, socket) => {
    try { socket.destroy(); } catch { /* 已关闭 */ }
  });

  ctx.effect(() => {
    const onError = (error) => log(`server error: ${String(error)}`);
    server.on('error', onError);
    server.listen(config.port, config.host, () => {
      log(`listening on http://${config.host}:${config.port} (auth ${config.apiKey === '' ? 'off' : 'on'}, `
        + `prefix "${config.groupPrefix}", `
        + `allowProviders ${config.allowProviders.length === 0 ? 'all' : config.allowProviders.join(',')}, `
        + `allowModels ${config.allowModels.length === 0 ? 'all' : config.allowModels.join(',')}, `
        + `defaultReasoningEffort ${config.defaultReasoningEffort === '' ? 'upstream' : config.defaultReasoningEffort}`
        + `${config.reasoningEffortExclude.length === 0 ? '' : ` (exclude ${config.reasoningEffortExclude.join(',')})`}, `
        + `lazyTools ${config.lazyToolsEnabled ? 'on' : 'off'})`);
    });
    return () => {
      server.off('error', onError);
      // close() 会等现有连接；SSE 长连接可能挂着，用 closeAllConnections 兜底。
      server.closeAllConnections?.();
      server.close();
    };
  }, 'dsh-model-bridge: http server');

  // 设置界面的两个路由挂在 DSH 自己的 Web 服务上。webServer 晚挂载，
  // registerSettingsRoutes 内部用嵌套 inject 等它；网关本身不依赖它。
  registerSettingsRoutes();
}
