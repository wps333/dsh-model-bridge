#!/usr/bin/env node
/**
 * dsh-model-bridge 纯函数单元测试：Codex Responses API namespace 工具
 * （MCP：mcp__cua_repl / mcp__chrome_devtools 等）的展开与还原。
 *
 * 用法：node test-namespace.mjs
 * 需要能解析 @deepseek-ai/schemastery（在 profile 的 node_modules 里，或在
 * 带 peer 依赖的环境里运行）。
 */

import assert from 'node:assert/strict';
import {
  expandTools,
  toolsToDsh,
  responsesInputToChat,
  chatMessagesToDsh,
  functionCallIdentity,
  searchToolsInCatalog,
  imagePartUrl,
  parseInlineImageDataUrl,
} from './index.js';

let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
console.log('\nnamespace 工具展开');

const cuaNamespace = {
  type: 'namespace',
  name: 'mcp__cua_repl',
  description: 'Run JavaScript in a persistent REPL.',
  tools: [
    {
      type: 'function',
      name: 'js',
      description: 'Run JavaScript code in the REPL.',
      parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    },
    { type: 'function', name: 'js_reset', description: 'Reset the REPL.' },
  ],
};

const chromeNamespace = {
  type: 'namespace',
  name: 'mcp__chrome_devtools',
  tools: [
    { type: 'function', name: 'list_pages', description: 'List open pages.', parameters: { type: 'object', properties: {} } },
  ],
};

test('mcp__cua_repl 子工具拍平成 <namespace>__<name>', () => {
  const out = toolsToDsh([cuaNamespace]);
  assert.deepEqual(out.map((tool) => tool.name), ['mcp__cua_repl__js', 'mcp__cua_repl__js_reset']);
});

test('description 与 parameters 保留，缺失 parameters 用空 object schema', () => {
  const out = toolsToDsh([cuaNamespace]);
  assert.equal(out[0].description, 'Run JavaScript code in the REPL.');
  assert.deepEqual(out[0].parameters, {
    type: 'object',
    properties: { code: { type: 'string' } },
    required: ['code'],
  });
  assert.equal(out[1].description, 'Reset the REPL.');
  assert.deepEqual(out[1].parameters, { type: 'object', properties: {} });
});

test('mcp__chrome_devtools 同样展开', () => {
  const out = toolsToDsh([chromeNamespace]);
  assert.deepEqual(out.map((tool) => tool.name), ['mcp__chrome_devtools__list_pages']);
});

test('expandTools 返回拍平名 → { namespace, name } 映射', () => {
  const { aliases } = expandTools([cuaNamespace, chromeNamespace]);
  assert.deepEqual([...aliases.keys()], [
    'mcp__cua_repl__js',
    'mcp__cua_repl__js_reset',
    'mcp__chrome_devtools__list_pages',
  ]);
  assert.deepEqual(aliases.get('mcp__cua_repl__js'), { namespace: 'mcp__cua_repl', name: 'js' });
  assert.deepEqual(aliases.get('mcp__cua_repl__js_reset'), { namespace: 'mcp__cua_repl', name: 'js_reset' });
  assert.deepEqual(aliases.get('mcp__chrome_devtools__list_pages'), {
    namespace: 'mcp__chrome_devtools',
    name: 'list_pages',
  });
});

test('namespace 里的非 function 子工具（custom）跳过；普通 function 不受影响', () => {
  const out = toolsToDsh([
    { type: 'namespace', name: 'mcp__mixed', tools: [
      { type: 'custom', name: 'freeform' },
      { type: 'function', name: 'ok', description: 'ok', parameters: {} },
    ] },
  ]);
  assert.deepEqual(out.map((tool) => tool.name), ['mcp__mixed__ok']);
});

test('缺少 name 或 tools 的 namespace 被跳过', () => {
  assert.equal(toolsToDsh([
    { type: 'namespace', tools: [{ type: 'function', name: 'x' }] },
    { type: 'namespace', name: 'mcp__empty', tools: [] },
    { type: 'namespace', name: 'mcp__bad', tools: 'not-array' },
  ]), undefined);
});

console.log('\n普通 function 工具保持不变');

const execTool = {
  type: 'function',
  name: 'exec_command',
  description: 'Run a shell command.',
  parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
};

const writeStdinTool = {
  type: 'function',
  function: {
    name: 'write_stdin',
    description: 'Write to stdin of a running session.',
    parameters: { type: 'object', properties: { chars: { type: 'string' } } },
  },
};

test('flat function 与 nested function 形式都保持原名和顺序', () => {
  const { tools, aliases } = expandTools([execTool, cuaNamespace, writeStdinTool]);
  assert.deepEqual(tools.map((tool) => tool.name), [
    'exec_command',
    'mcp__cua_repl__js',
    'mcp__cua_repl__js_reset',
    'write_stdin',
  ]);
  assert.deepEqual(tools[0], {
    name: 'exec_command',
    description: 'Run a shell command.',
    parameters: execTool.parameters,
  });
  assert.deepEqual(tools[3], {
    name: 'write_stdin',
    description: 'Write to stdin of a running session.',
    parameters: writeStdinTool.function.parameters,
  });
  assert.equal(aliases.has('exec_command'), false);
  assert.equal(aliases.has('write_stdin'), false);
});

test('普通 function 的 toolsToDsh 行为与旧版一致', () => {
  assert.equal(toolsToDsh(undefined), undefined);
  assert.equal(toolsToDsh([]), undefined);
  assert.deepEqual(toolsToDsh([execTool]), [{
    name: 'exec_command',
    description: 'Run a shell command.',
    parameters: execTool.parameters,
  }]);
});

console.log('\nResponses function_call / function_call_output 多轮回放');

test('带 namespace 的 function_call 回放时还原为拍平名', () => {
  const chat = responsesInputToChat([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '算一下 1+1' }] },
    { type: 'function_call', call_id: 'call_js', namespace: 'mcp__cua_repl', name: 'js', arguments: '{"code":"1+1"}' },
    { type: 'function_call_output', call_id: 'call_js', output: '2' },
    { type: 'function_call', call_id: 'call_exec', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
    { type: 'function_call_output', call_id: 'call_exec', output: 'hi' },
  ]);

  assert.deepEqual(chat.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant', 'tool']);
  assert.deepEqual(chat[1].tool_calls, [{
    id: 'call_js',
    type: 'function',
    function: { name: 'mcp__cua_repl__js', arguments: '{"code":"1+1"}' },
  }]);
  assert.equal(chat[2].tool_call_id, 'call_js');
  assert.equal(chat[2].content, '2');
  // 普通函数工具回放不带 namespace，名字保持原样
  assert.equal(chat[3].tool_calls[0].function.name, 'exec_command');
  assert.equal(chat[4].tool_call_id, 'call_exec');
});

test('chatMessagesToDsh 把回放转成 DSH tool-call 块并保持 call_id 对齐', () => {
  const chat = responsesInputToChat([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '算一下 1+1' }] },
    { type: 'function_call', call_id: 'call_js', namespace: 'mcp__cua_repl', name: 'js', arguments: '{"code":"1+1"}' },
    { type: 'function_call_output', call_id: 'call_js', output: '2' },
  ]);
  const { messages } = chatMessagesToDsh(chat, { provider: 'workbuddy', model: 'deepseek-v4.1-flash' });

  const assistant = messages.find((message) => message.role === 'assistant');
  const callBlock = assistant.content.find((block) => block.type === 'tool-call');
  assert.equal(callBlock.id, 'call_js');
  assert.equal(callBlock.name, 'mcp__cua_repl__js');
  assert.equal(callBlock.arguments, '{"code":"1+1"}');

  const toolMessage = messages.find((message) => message.role === 'tool');
  assert.equal(toolMessage.toolCallId, 'call_js');
  assert.equal(toolMessage.source.callId, 'call_js');
});

test('chat 形状的 assistant tool_calls 带 namespace 时也拍平', () => {
  const { messages } = chatMessagesToDsh([{
    role: 'assistant',
    content: '',
    tool_calls: [{
      id: 'call_chat_ns',
      type: 'function',
      namespace: 'mcp__cua_repl',
      function: { name: 'js', arguments: '{"code":"1+1"}' },
    }],
  }], { provider: 'workbuddy', model: 'deepseek-v4.1-flash' });
  const callBlock = messages[0].content.find((block) => block.type === 'tool-call');
  assert.equal(callBlock.name, 'mcp__cua_repl__js');
  assert.equal(callBlock.id, 'call_chat_ns');
});

console.log('\n输出身份还原（functionCallIdentity）');

test('命中映射 → namespace + 原始子工具名；普通工具 → 原名且不带 namespace', () => {
  const { aliases } = expandTools([cuaNamespace, execTool]);
  assert.deepEqual(functionCallIdentity('mcp__cua_repl__js', aliases), {
    namespace: 'mcp__cua_repl',
    name: 'js',
  });
  const plain = functionCallIdentity('exec_command', aliases);
  assert.deepEqual(plain, { name: 'exec_command' });
  assert.equal('namespace' in plain, false);
});

console.log('\n工具搜索（按需加载）');

test('搜索支持工具名、namespace 与描述，并限制返回数量', () => {
  const { tools, aliases } = expandTools([execTool, cuaNamespace, chromeNamespace]);
  assert.deepEqual(
    searchToolsInCatalog(tools, aliases, 'chrome', 10).matches.map((tool) => tool.name),
    ['mcp__chrome_devtools__list_pages'],
  );
  assert.deepEqual(
    searchToolsInCatalog(tools, aliases, 'cua js', 10).matches.map((tool) => tool.name),
    ['mcp__cua_repl__js', 'mcp__cua_repl__js_reset'],
  );
  const limited = searchToolsInCatalog(tools, aliases, 'cua', 1);
  assert.equal(limited.matches.length, 1);
  assert.equal(limited.total, 2);
  assert.equal(limited.truncated, true);
});

test('同名工具通过 namespace 区分', () => {
  const nsA = { type: 'namespace', name: 'mcp__alpha', tools: [{ type: 'function', name: 'run', description: 'alpha runner', parameters: {} }] };
  const nsB = { type: 'namespace', name: 'mcp__beta', tools: [{ type: 'function', name: 'run', description: 'beta runner', parameters: {} }] };
  const { tools, aliases } = expandTools([nsA, nsB]);
  assert.deepEqual(tools.map((tool) => tool.name), ['mcp__alpha__run', 'mcp__beta__run']);
  const hit = searchToolsInCatalog(tools, aliases, 'mcp__alpha run', 10).matches;
  assert.deepEqual(hit.map((tool) => tool.name), ['mcp__alpha__run']);
  assert.equal(hit[0].name === 'mcp__beta__run', false);
});

test('搜索无结果返回空匹配', () => {
  const { tools, aliases } = expandTools([execTool, cuaNamespace]);
  const result = searchToolsInCatalog(tools, aliases, 'no-such-tool-xyz', 10);
  assert.equal(result.matches.length, 0);
  assert.equal(result.total, 0);
  assert.equal(searchToolsInCatalog(tools, aliases, '   ', 10).matches.length, 0);
});

console.log('\n图片输入转换');

test('解析内联 data URL；远程 URL 不处理；非法 data URL 返回 null', () => {
  const ok = parseInlineImageDataUrl('data:image/png;base64,aGVsbG8=');
  assert.equal(ok?.mediaType, 'image/png');
  assert.deepEqual([...ok.data], [...Buffer.from('hello')]);
  assert.equal(parseInlineImageDataUrl('data:image/jpg;base64,aGVsbG8=')?.mediaType, 'image/jpeg');
  assert.equal(parseInlineImageDataUrl('https://example.com/a.png'), undefined);
  assert.equal(parseInlineImageDataUrl('data:image/svg+xml;base64,aGVsbG8='), null);
  assert.equal(parseInlineImageDataUrl('data:image/png,raw'), null);
  assert.equal(parseInlineImageDataUrl('data:image/png;base64,'), null);
  assert.equal(imagePartUrl({ type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' }), 'data:image/png;base64,aGVsbG8=');
  assert.equal(imagePartUrl({ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }), 'https://example.com/a.png');
  assert.equal(imagePartUrl({ type: 'text', text: 'hi' }), undefined);
});

test('Responses 与 Chat 的内联图片转换成 DSH image 块且保留顺序', () => {
  const url = 'data:image/png;base64,aGVsbG8=';
  const imageBlock = { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 5, width: 1, height: 1 } };
  const imageBlocks = new Map([[url, imageBlock]]);

  const chat = chatMessagesToDsh([{
    role: 'user',
    content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url } }],
  }], { provider: 'workbuddy', model: 'glm-5.4' }, imageBlocks);
  assert.deepEqual(chat.messages[0].content, [{ type: 'text', text: '看图' }, imageBlock]);

  const replay = responsesInputToChat([{
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: url }],
  }], undefined, imageBlocks);
  const dsh = chatMessagesToDsh(replay, { provider: 'workbuddy', model: 'glm-5.4' }, imageBlocks);
  assert.deepEqual(dsh.messages[0].content, [{ type: 'text', text: '看图' }, imageBlock]);
});

test('没有图片映射时图片被忽略，文本行为与旧版一致', () => {
  const url = 'data:image/png;base64,aGVsbG8=';
  const chat = chatMessagesToDsh([{
    role: 'user',
    content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url } }],
  }], { provider: 'workbuddy', model: 'glm-5.4' });
  assert.deepEqual(chat.messages[0].content, [{ type: 'text', text: '看图' }]);
});

/* ------------------------------------------------------------------ */
console.log(`\n结果：${passed} 项全部通过\n`);
