#!/usr/bin/env node
/**
 * 网关自测脚本。不依赖外部库，只用 node 内置模块。
 *
 * 用法：
 *   node test.mjs                      # 用默认配置
 *   node test.mjs --port 8394 --key xxx
 *   node test.mjs --no-gen             # 跳过需要真实模型的用例（只测协议/鉴权）
 *
 * 退出码 0 = 全部通过，1 = 有失败。
 */

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 || i + 1 >= args.length ? fallback : args[i + 1];
};
const PORT = Number(argOf('port', 8394));
const KEY = argOf('key', 'local-gateway-key');
const BASE = `http://127.0.0.1:${PORT}`;
const SKIP_GEN = args.includes('--no-gen');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}\n      got: ${JSON.stringify(actual)}\n     want: ${JSON.stringify(expected)}`);
  }
}

function checkTrue(name, condition, detail = '') {
  check(name, Boolean(condition), true);
  if (!condition && detail !== '') console.log(`      ${detail}`);
}

const authHeaders = { authorization: `Bearer ${KEY}` };

async function json(path, init = {}) {
  const response = await fetch(`${BASE}${path}`, init);
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

async function sse(path, payload) {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  return { status: response.status, events: parseSse(text) };
}

/** 解析 SSE：同时支持 `data: {...}` 和 `event: x\ndata: {...}`。 */
function parseSse(text) {
  const events = [];
  for (const block of text.split(/\n\n+/)) {
    if (block.trim() === '') continue;
    let eventName;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) eventName = line.slice(7).trim();
      else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join('\n');
    if (raw === '[DONE]') {
      events.push({ done: true });
      continue;
    }
    try {
      events.push({ event: eventName, data: JSON.parse(raw) });
    } catch {
      events.push({ event: eventName, raw });
    }
  }
  return events;
}

/* ------------------------------------------------------------------ */

async function main() {
  console.log(`\n网关自测 → ${BASE}\n`);

  // ---------- 鉴权 ----------
  console.log('鉴权');
  check('无 token → 401', (await json('/v1/models')).status, 401);
  check('错 token → 401', (await json('/v1/models', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  check('错长度 token → 401', (await json('/v1/models', { headers: { authorization: 'Bearer x' } })).status, 401);

  // ---------- 基础路由 ----------
  console.log('\n基础路由');
  const health = await json('/healthz', { headers: authHeaders });
  check('healthz → 200', health.status, 200);
  check('healthz 报告 ok', health.body?.ok, true);
  check('healthz 带 service 名', typeof health.body?.service, 'string');
  check('未知路由 → 404', (await json('/v1/nope', { headers: authHeaders })).status, 404);
  check('GET 打 chat → 405', (await json('/v1/chat/completions', { headers: authHeaders })).status, 405);

  // ---------- 模型目录 ----------
  console.log('\n模型目录');
  const models = await json('/v1/models', { headers: authHeaders });
  check('models → 200', models.status, 200);
  check('models 是 list', models.body?.object, 'list');
  checkTrue('models 至少一个', Array.isArray(models.body?.data) && models.body.data.length > 0,
    '若为 0：检查 cordis.patch.yml 里的 allowModels 是否与已注册 provider 匹配');
  const first = models.body?.data?.[0];
  checkTrue('模型条目有 id', typeof first?.id === 'string' && first.id !== '');
  checkTrue('模型条目有 owned_by', typeof first?.owned_by === 'string');
  const wireId = first?.id;
  console.log(`      （用模型 ${wireId}）`);

  // ---------- 错误处理 ----------
  console.log('\n错误处理');
  const unknown = await json('/v1/chat/completions', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  check('未知模型 → 404', unknown.status, 404);
  checkTrue('未知模型说明怎么查', String(unknown.body?.error?.message ?? '').includes('/v1/models'));

  const empty = await json('/v1/chat/completions', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ model: wireId, messages: [] }),
  });
  check('空 messages → 400', empty.status, 400);

  const badJson = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: '{not json',
  });
  check('坏 JSON → 400', badJson.status, 400);

  if (SKIP_GEN) {
    console.log('\n（--no-gen：跳过需要真实模型的用例）');
    return report();
  }

  // ---------- Chat Completions ----------
  console.log('\n/v1/chat/completions');
  const simple = await json('/v1/chat/completions', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: wireId,
      messages: [{ role: 'user', content: '只回复两个字：就绪' }],
      stream: false,
    }),
  });
  check('非流式 → 200', simple.status, 200);
  check('非流式 object', simple.body?.object, 'chat.completion');
  checkTrue('非流式有内容', typeof simple.body?.choices?.[0]?.message?.content === 'string'
    && simple.body.choices[0].message.content !== '');
  checkTrue('非流式有 usage', typeof simple.body?.usage?.prompt_tokens === 'number');
  check('finish_reason 是 stop', simple.body?.choices?.[0]?.finish_reason, 'stop');

  const streamed = await sse('/v1/chat/completions', {
    model: wireId,
    messages: [{ role: 'user', content: '数到三' }],
    stream: true,
  });
  check('流式 → 200', streamed.status, 200);
  const chunks = streamed.events.filter((e) => e.data?.object === 'chat.completion.chunk');
  checkTrue('流式有多个 chunk', chunks.length > 1, `实际 ${chunks.length}`);
  check('流式以 [DONE] 收尾', streamed.events.at(-1)?.done, true);
  checkTrue('流式拼出非空文本',
    chunks.map((c) => c.data.choices?.[0]?.delta?.content ?? '').join('').trim() !== '');
  const finalChunk = chunks.find((c) => c.data.choices?.[0]?.finish_reason !== null);
  checkTrue('流式有 finish_reason', finalChunk !== undefined);

  // ---------- 工具调用 ----------
  console.log('\n工具调用（Chat）');
  const toolDef = {
    type: 'function',
    function: {
      name: 'get_weather',
      description: '查询某个城市的当前天气',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    },
  };
  const toolCall = await json('/v1/chat/completions', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: wireId,
      messages: [{ role: 'user', content: '北京现在天气怎么样？用 get_weather 工具查。' }],
      tools: [toolDef],
      stream: false,
    }),
  });
  const calls = toolCall.body?.choices?.[0]?.message?.tool_calls;
  checkTrue('产生 tool_calls', Array.isArray(calls) && calls.length > 0);
  check('finish_reason = tool_calls', toolCall.body?.choices?.[0]?.finish_reason, 'tool_calls');
  if (Array.isArray(calls) && calls.length > 0) {
    const call = calls[0];
    checkTrue('tool_call 有 id', typeof call.id === 'string' && call.id !== '');
    check('tool_call 名字正确', call.function?.name, 'get_weather');
    let parsedArgs;
    try { parsedArgs = JSON.parse(call.function.arguments); } catch { parsedArgs = undefined; }
    checkTrue('tool_call 参数是合法 JSON', parsedArgs !== undefined, `实际: ${call.function.arguments}`);
    checkTrue('参数带 city', parsedArgs?.city !== undefined);

    // 多轮往返：把工具结果喂回去
    const roundtrip = await json('/v1/chat/completions', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: wireId,
        messages: [
          { role: 'user', content: '北京现在天气怎么样？用 get_weather 工具查。' },
          { role: 'assistant', content: null, tool_calls: [call] },
          { role: 'tool', tool_call_id: call.id, content: '{"city":"北京","temp_c":8,"condition":"晴"}' },
        ],
        tools: [toolDef],
        stream: false,
      }),
    });
    check('工具往返 → 200', roundtrip.status, 200);
    const answer = roundtrip.body?.choices?.[0]?.message?.content ?? '';
    checkTrue('工具结果被用上', answer !== '', `内容: ${answer}`);
    check('往返后 finish = stop', roundtrip.body?.choices?.[0]?.finish_reason, 'stop');
  }

  // ---------- 并行工具调用 ----------
  console.log('\n并行工具调用');
  const parallel = await sse('/v1/chat/completions', {
    model: wireId,
    messages: [{ role: 'user', content: '同时查北京和上海的天气，两个都要查。' }],
    tools: [toolDef],
    stream: true,
  });
  const parallelCalls = parallel.events
    .flatMap((e) => e.data?.choices?.[0]?.delta?.tool_calls ?? []);
  const indexes = [...new Set(parallelCalls.map((c) => c.index))];
  const ids = [...new Set(parallelCalls.map((c) => c.id).filter(Boolean))];
  if (ids.length > 1) {
    checkTrue('并行调用 index 不重复', indexes.length === ids.length,
      `indexes=${JSON.stringify(indexes)} ids=${ids.length} 个`);
  } else {
    console.log(`  – 只产生 ${ids.length} 个调用，跳过 index 唯一性检查`);
  }

  // ---------- Responses API ----------
  console.log('\n/v1/responses');
  const respSimple = await json('/v1/responses', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ model: wireId, input: '只回复两个字：就绪', stream: false }),
  });
  check('非流式 → 200', respSimple.status, 200);
  check('object = response', respSimple.body?.object, 'response');
  check('status = completed', respSimple.body?.status, 'completed');
  const outText = (respSimple.body?.output ?? [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .map((part) => part.text ?? '')
    .join('');
  checkTrue('有输出文本', outText.trim() !== '');

  const respTool = await json('/v1/responses', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: wireId,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '北京天气如何？用 get_weather' }] }],
      tools: [{ type: 'function', ...toolDef.function }],
      stream: false,
    }),
  });
  const fnCalls = (respTool.body?.output ?? []).filter((item) => item.type === 'function_call');
  checkTrue('产生 function_call', fnCalls.length > 0);
  if (fnCalls.length > 0) {
    const fc = fnCalls[0];
    checkTrue('function_call 有 call_id', typeof fc.call_id === 'string' && fc.call_id !== '');
    check('function_call 名字', fc.name, 'get_weather');

    const respRoundtrip = await json('/v1/responses', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: wireId,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: '北京天气如何？用 get_weather' }] },
          { type: 'function_call', call_id: fc.call_id, name: fc.name, arguments: fc.arguments },
          { type: 'function_call_output', call_id: fc.call_id, output: '{"city":"北京","temp_c":8,"condition":"晴"}' },
        ],
        tools: [{ type: 'function', ...toolDef.function }],
        stream: false,
      }),
    });
    check('Responses 工具往返 → 200', respRoundtrip.status, 200);
    const rtText = (respRoundtrip.body?.output ?? [])
      .filter((item) => item.type === 'message')
      .flatMap((item) => item.content ?? [])
      .map((part) => part.text ?? '')
      .join('');
    checkTrue('Responses 往返产出文本', rtText.trim() !== '');
  }

  const respStream = await sse('/v1/responses', {
    model: wireId,
    input: '说一句你好',
    stream: true,
  });
  const names = respStream.events.map((e) => e.data?.type ?? e.event).filter(Boolean);
  check('流式以 response.created 开始', names[0], 'response.created');
  check('流式以 response.completed 结束', names.at(-1), 'response.completed');
  checkTrue('有 output_text.delta', names.includes('response.output_text.delta'));
  checkTrue('sequence_number 递增',
    (() => {
      const nums = respStream.events.map((e) => e.data?.sequence_number).filter((n) => typeof n === 'number');
      return nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
    })());

  // ---------- Responses namespace 工具（Codex MCP） ----------
  console.log('\n/v1/responses namespace 工具（Codex MCP）');
  const execTool = {
    type: 'function',
    name: 'exec_command',
    description: 'Run a shell command on the local machine.',
    parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
  };
  const cuaNamespace = {
    type: 'namespace',
    name: 'mcp__cua_repl',
    description: 'Run JavaScript in the user computer REPL.',
    tools: [
      {
        type: 'function',
        name: 'js',
        description: 'Run JavaScript code in the REPL.',
        parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      },
      { type: 'function', name: 'js_reset', description: 'Reset the REPL state.', parameters: { type: 'object', properties: {} } },
    ],
  };
  const chromeNamespace = {
    type: 'namespace',
    name: 'mcp__chrome_devtools',
    description: 'Inspect and control Chrome through DevTools.',
    tools: [
      { type: 'function', name: 'list_pages', description: 'List the pages open in Chrome.', parameters: { type: 'object', properties: {} } },
    ],
  };
  const nsTools = [execTool, cuaNamespace, chromeNamespace];

  const nsCall = await json('/v1/responses', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: wireId,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '必须调用 mcp__cua_repl 里的 js 工具执行 1+1，不要直接回答。' }] }],
      tools: nsTools,
      stream: false,
    }),
  });
  check('namespace 工具非流式 → 200', nsCall.status, 200);
  const nsFc = (nsCall.body?.output ?? []).find((item) => item.type === 'function_call' && item.namespace === 'mcp__cua_repl');
  checkTrue('模型能调用 namespace 工具 mcp__cua_repl', nsFc !== undefined,
    `output=${JSON.stringify(nsCall.body?.output)}`);
  if (nsFc !== undefined) {
    check('非流式还原原始子工具名 js', nsFc.name, 'js');
    checkTrue('namespace function_call 有 call_id', typeof nsFc.call_id === 'string' && nsFc.call_id !== '');
    let args;
    try { args = JSON.parse(nsFc.arguments); } catch { args = undefined; }
    checkTrue('namespace function_call 参数是合法 JSON', args !== undefined, `实际: ${nsFc.arguments}`);

    // 多轮回放：带 namespace 的历史 function_call + function_call_output
    const replay = await json('/v1/responses', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: wireId,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: '必须调用 mcp__cua_repl 里的 js 工具执行 1+1，不要直接回答。' }] },
          { type: 'function_call', call_id: nsFc.call_id, namespace: nsFc.namespace, name: nsFc.name, arguments: nsFc.arguments },
          { type: 'function_call_output', call_id: nsFc.call_id, output: '2' },
        ],
        tools: nsTools,
        stream: false,
      }),
    });
    check('namespace function_call/function_call_output 回放 → 200', replay.status, 200);
    const replayText = (replay.body?.output ?? [])
      .filter((item) => item.type === 'message')
      .flatMap((item) => item.content ?? [])
      .map((part) => part.text ?? '')
      .join('');
    const replayFc = (replay.body?.output ?? []).filter((item) => item.type === 'function_call');
    checkTrue('回放后模型有回答（或继续调用工具）', replayText.trim() !== '' || replayFc.length > 0,
      `output=${JSON.stringify(replay.body?.output)}`);
  }

  const chromeCall = await json('/v1/responses', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: wireId,
      input: '必须调用 mcp__chrome_devtools 里的 list_pages 工具列出当前页面，不要直接回答。',
      tools: nsTools,
      stream: false,
    }),
  });
  const chromeFc = (chromeCall.body?.output ?? []).find((item) => item.type === 'function_call' && item.namespace === 'mcp__chrome_devtools');
  checkTrue('模型能调用 mcp__chrome_devtools__list_pages', chromeFc !== undefined,
    `output=${JSON.stringify(chromeCall.body?.output)}`);
  if (chromeFc !== undefined) check('chrome_devtools 子工具名还原为 list_pages', chromeFc.name, 'list_pages');

  const regCall = await json('/v1/responses', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: wireId,
      input: '只调用 exec_command 工具执行 echo hi，不要调用其它工具，不要直接回答。',
      tools: nsTools,
      stream: false,
    }),
  });
  const regFc = (regCall.body?.output ?? []).find((item) => item.type === 'function_call');
  checkTrue('普通 function 工具 exec_command 仍可调用', regFc?.name === 'exec_command',
    `output=${JSON.stringify(regCall.body?.output)}`);
  checkTrue('普通 function_call 不带 namespace', regFc !== undefined && !('namespace' in regFc),
    `fc=${JSON.stringify(regFc)}`);

  const nsStream = await sse('/v1/responses', {
    model: wireId,
    input: '必须调用 mcp__cua_repl 里的 js 工具执行 1+1，不要直接回答。',
    tools: nsTools,
    stream: true,
  });
  check('namespace 工具流式 → 200', nsStream.status, 200);
  const streamDatas = nsStream.events.map((event) => event.data).filter(Boolean);
  const streamNames = streamDatas.map((data) => data.type).filter(Boolean);
  check('流式以 response.created 开始', streamNames[0], 'response.created');
  check('流式以 response.completed 结束', streamNames.at(-1), 'response.completed');
  checkTrue('流式 sequence_number 递增',
    (() => {
      const nums = streamDatas.map((data) => data.sequence_number).filter((n) => typeof n === 'number');
      return nums.length > 0 && nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
    })());
  const addedFc = streamDatas.find((data) => data.type === 'response.output_item.added' && data.item?.type === 'function_call');
  checkTrue('流式 output_item.added 还原 namespace/name',
    addedFc?.item?.namespace === 'mcp__cua_repl' && addedFc?.item?.name === 'js',
    `item=${JSON.stringify(addedFc?.item)}`);
  const doneFc = streamDatas.find((data) => data.type === 'response.output_item.done' && data.item?.type === 'function_call');
  checkTrue('流式 output_item.done 还原 namespace/name',
    doneFc?.item?.namespace === 'mcp__cua_repl' && doneFc?.item?.name === 'js',
    `item=${JSON.stringify(doneFc?.item)}`);
  const completed = streamDatas.find((data) => data.type === 'response.completed');
  const completedFc = (completed?.response?.output ?? []).find((item) => item.type === 'function_call');
  checkTrue('流式 response.completed 输出含还原后的 function_call',
    completedFc?.namespace === 'mcp__cua_repl' && completedFc?.name === 'js',
    `fc=${JSON.stringify(completedFc)}`);

  const regStream = await sse('/v1/responses', {
    model: wireId,
    input: '必须调用 exec_command 工具执行 echo hi，不要调用其它工具，不要直接回答。',
    tools: [execTool],
    stream: true,
  });
  const regStreamDatas = regStream.events.map((event) => event.data).filter(Boolean);
  const regDoneFc = regStreamDatas.find((data) => data.type === 'response.output_item.done' && data.item?.type === 'function_call');
  checkTrue('普通 function 工具流式输出保持原名且无 namespace',
    regDoneFc?.item?.name === 'exec_command' && !('namespace' in (regDoneFc?.item ?? {})),
    `item=${JSON.stringify(regDoneFc?.item)}`);

  return report();
}

function report() {
  console.log(`\n${'─'.repeat(48)}`);
  console.log(`结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) {
    console.log(`失败项：\n  - ${failures.join('\n  - ')}`);
  }
  console.log('');
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('\n自测脚本自身出错：', error);
  process.exit(1);
});
