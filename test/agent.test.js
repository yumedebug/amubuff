'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Agent } = require('../src/agent');
const { SessionStore } = require('../src/session');
const { withTmpDir, writeFile, mockConfig } = require('./helpers');

function reply(content, overrides = {}) {
  return {
    content,
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, calls: 1, estimated: false },
    usageEstimated: false,
    ...overrides,
  };
}

function call(name, args, id = 'call_' + name, content = '') {
  return reply(content, {
    toolCalls: [{ id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }],
    finishReason: 'tool_calls',
    usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, calls: 1, estimated: false },
  });
}

class ScriptedLLM {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
    this.completeCalls = [];
    this.completeResult = {
      content: 'SUMMARY: earlier work on widgets',
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, calls: 1, estimated: false },
    };
  }

  async streamChat(opts) {
    this.calls.push(opts);
    return this.handler(opts, this.calls.length);
  }

  async complete(opts) {
    this.completeCalls.push(opts);
    if (this.completeResult instanceof Error) throw this.completeResult;
    return this.completeResult;
  }
}

function makeAgent(dir, handler, { env = {}, onEvent, requestPermission } = {}) {
  const config = mockConfig(dir, { AMUBUFF_MAX_TURNS: '8', ...env });
  const store = new SessionStore(dir);
  const session = store.create({ model: config.model });
  const events = [];
  const llm = new ScriptedLLM(handler);
  const agent = new Agent({
    config,
    session,
    store,
    llm,
    onEvent: (ev) => {
      events.push(ev);
      if (onEvent) onEvent(ev);
    },
    requestPermission,
  });
  return { config, store, session, events, llm, agent };
}

test('agent loop: read tool call, result fed back, final answer, usage and session persisted', withTmpDir(async (dir) => {
  writeFile(dir, 'note.txt', 'alpha\nbeta\n');
  const { session, events, llm, agent, store } = makeAgent(dir, (opts) => {
    const hasToolResult = opts.messages.some((m) => m.role === 'tool');
    if (!hasToolResult) return call('read', { path: 'note.txt' }, 'c1');
    return reply('The note has two lines.');
  });
  const res = await agent.run('read note.txt');
  assert.equal(res.text, 'The note has two lines.');
  assert.equal(res.turns, 2);
  assert.equal(llm.calls.length, 2);
  assert.equal(llm.calls[0].messages[0].role, 'system');
  const toolMsg = llm.calls[1].messages.find((m) => m.role === 'tool');
  assert.match(toolMsg.content, /1\| alpha/);
  assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(session.title, 'read note.txt');
  assert.equal(session.messages[session.messages.length - 1].content, 'The note has two lines.');
  assert.equal(session.usage.calls, 2);
  assert.equal(session.usage.inputTokens, 22);
  assert.equal(session.usage.outputTokens, 9);
  assert.equal(session.usage.totalTokens, 31);
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf('assistant_start') < types.indexOf('tool_call'));
  assert.ok(types.indexOf('tool_call') < types.indexOf('tool_result'));
  assert.ok(types.filter((t) => t === 'assistant_end').length === 2);
  const usageEvents = events.filter((e) => e.type === 'usage');
  assert.equal(usageEvents.length, 2);
  assert.equal(usageEvents[0].cost.amount, 0);
  // Saved session on disk is complete.
  const loaded = store.load(session.id);
  assert.equal(loaded.messages.length, 4);
}));

test('write permission: deny prevents write; always allows later writes in the same category', withTmpDir(async (dir) => {
  writeFile(dir, 'existing.txt', 'original\n');
  const asked = [];
  const decisions = ['no', 'always'];
  const { agent, events } = makeAgent(
    dir,
    (opts, n) => {
      if (n === 1) return call('write', { path: 'out.txt', content: 'hello\n' }, 'w1');
      if (n === 2) return call('edit', { path: 'existing.txt', old_string: 'original', new_string: 'changed' }, 'e1');
      if (n === 3) return call('write', { path: 'out.txt', content: 'hello\n' }, 'w2');
      if (n === 4) return call('write', { path: 'out2.txt', content: 'second\n' }, 'w3');
      return reply('done');
    },
    {
      requestPermission: async (req) => {
        asked.push(req);
        return decisions.shift();
      },
    }
  );
  await agent.run('do writes');
  assert.equal(asked.length, 2, 'always permission must skip later prompts for write/edit');
  assert.equal(asked[0].tool, 'write');
  assert.match(asked[0].preview.diff, /\+hello/);
  assert.equal(asked[1].tool, 'edit');
  assert.match(asked[1].preview.diff, /-original/);
  assert.match(asked[1].preview.diff, /\+changed/);
  assert.equal(fs.existsSync(path.join(dir, 'out.txt')), true);
  assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'hello\n');
  assert.equal(fs.readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'changed\n');
  assert.equal(fs.readFileSync(path.join(dir, 'out2.txt'), 'utf8'), 'second\n');
  const toolCalls = events.filter((e) => e.type === 'tool_call').map((e) => e.id);
  assert.deepEqual(toolCalls, ['w1', 'e1', 'w2', 'w3']);
  const results = events.filter((e) => e.type === 'tool_result');
  assert.equal(results[0].denied, true);
  assert.equal(results[0].ok, false);
  assert.match(results[0].result, /Permission denied/);
  assert.equal(results[1].ok, true);
  const permEvents = events.filter((e) => e.type === 'permission_result');
  assert.deepEqual(permEvents.map((e) => e.decision), ['no', 'always']);
  const previews = events.filter((e) => e.type === 'tool_preview');
  assert.equal(previews.length, 4);
}));

test('invalid JSON args and unknown tools produce error tool results and the loop continues', withTmpDir(async (dir) => {
  const { session, agent, llm } = makeAgent(dir, (opts, n) => {
    if (n === 1) return call('read', '{bad json', 'bad1');
    if (n === 2) return call('nonexistent', { x: 1 }, 'bad2');
    if (n === 3) return call('edit', { path: 'missing.txt', old_string: 'a', new_string: 'b' }, 'bad3');
    return reply('recovered');
  });
  const res = await agent.run('trigger errors');
  assert.equal(res.text, 'recovered');
  assert.equal(llm.calls.length, 4);
  const toolResults = session.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(toolResults[0], /invalid JSON arguments/);
  assert.match(toolResults[1], /unknown tool "nonexistent"/);
  assert.match(toolResults[2], /File not found/);
  assert.equal(fs.existsSync(path.join(dir, 'missing.txt')), false);
}));

test('abort while waiting for permission returns aborted, stops loop and executes nothing', withTmpDir(async (dir) => {
  let resolvePerm;
  const events = [];
  const { agent, llm, session } = makeAgent(
    dir,
    () => call('bash', { command: 'echo should-not-run > nope.txt' }, 'b1'),
    {
      onEvent: (e) => events.push(e),
      requestPermission: () => new Promise((resolve) => (resolvePerm = resolve)),
    }
  );
  const runPromise = agent.run('write a file');
  // Wait until permission is requested.
  for (let i = 0; i < 200 && !resolvePerm; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolvePerm, 'permission should be requested');
  agent.abort();
  await assert.rejects(() => runPromise, (err) => err.name === 'AbortError');
  assert.equal(fs.existsSync(path.join(dir, 'nope.txt')), false);
  assert.ok(events.some((e) => e.type === 'permission_result' && e.decision === 'aborted'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.aborted));
  assert.equal(llm.calls.length, 1);
  assert.ok(session.messages.some((m) => typeof m.content === 'string' && m.content.includes('Aborted')));
}));

test('subagent task runs with restricted tools and reports back to the main agent', withTmpDir(async (dir) => {
  writeFile(dir, 'a.txt', 'A\n');
  writeFile(dir, 'b.txt', 'B\n');
  const events = [];
  const seenToolLists = [];
  const { agent, session } = makeAgent(
    dir,
    (opts) => {
      const names = (opts.tools || []).map((t) => t.function.name);
      seenToolLists.push(names);
      const sys = opts.messages[0].content;
      const isSubagent = !names.includes('task');
      if (!isSubagent) {
        const hasTaskResult = opts.messages.some((m) => m.role === 'tool');
        if (!hasTaskResult) {
          return call('task', { description: 'Explore files', subagent_type: 'explore', prompt: 'List the files' }, 't1');
        }
        return reply('Main done after explore.');
      }
      // Subagent: explore tools only (read/grep/glob) and its own isolated history.
      assert.ok(!names.includes('write') && !names.includes('bash') && !names.includes('task'));
      assert.match(sys, /explore|subagent/i);
      const hasSubResult = opts.messages.some((m) => m.role === 'tool');
      if (!hasSubResult) return call('glob', { pattern: '**/*' }, 'g1');
      const listing = opts.messages.find((m) => m.role === 'tool').content;
      return reply('Subagent found: ' + listing.replace(/\n/g, ', '));
    },
    { onEvent: (e) => events.push(e) }
  );
  const res = await agent.run('explore the repo');
  assert.equal(res.text, 'Main done after explore.');
  const taskResult = session.messages.find((m) => m.role === 'tool' && m.tool_call_id === 't1');
  const files = taskResult.content.replace(/\n/g, ' ').match(/\b[ab]\.txt\b/g) || [];
  assert.deepEqual(files.sort(), ['a.txt', 'b.txt']);
  assert.ok(events.some((e) => e.type === 'subagent_start' && e.subagentType === 'explore'));
  const subEnd = events.find((e) => e.type === 'subagent_end');
  assert.equal(subEnd.ok, true);
  assert.equal(subEnd.turns, 2);
  const subTools = events.filter((e) => e.type === 'tool_call' && e.scope);
  assert.equal(subTools.length, 1);
  assert.equal(subTools[0].name, 'glob');
  assert.equal(subTools[0].scope.subagentType, 'explore');
  assert.equal(subTools[0].scope.description, 'Explore files');
  // Subagent messages are not persisted into the parent session.
  assert.equal(session.messages.filter((m) => m.role === 'tool' && m.tool_call_id === 'g1').length, 0);
}));

test('compactNow summarizes history and replaces old messages with a summary', withTmpDir(async (dir) => {
  const { agent, session, llm, events } = makeAgent(dir, () => reply('unused'), {
    env: { AMUBUFF_CONTEXT_WINDOW: '4096' },
  });
  for (let i = 0; i < 4; i++) {
    session.messages.push({ role: 'user', content: `question ${i}: ` + 'detail '.repeat(60) });
    session.messages.push({ role: 'assistant', content: `answer ${i}: ` + 'response '.repeat(60) });
  }
  const beforeLen = session.messages.length;
  const res = await agent.compactNow();
  assert.equal(res.compacted, true);
  assert.ok(res.afterTokens < res.beforeTokens, `${res.afterTokens} < ${res.beforeTokens}`);
  assert.equal(llm.completeCalls.length, 1);
  assert.ok(session.messages.length < beforeLen);
  assert.match(session.messages[0].content, /^\[Conversation summary/);
  assert.match(session.messages[0].content, /SUMMARY: earlier work on widgets/);
  assert.equal(session.compactions, 1);
  assert.ok(events.some((e) => e.type === 'compaction_start'));
  assert.ok(events.some((e) => e.type === 'compaction_end' && e.ok));
  // Compaction usage was counted.
  assert.equal(session.usage.calls, 1);
  assert.equal(session.usage.inputTokens, 100);
}));

test('compactNow returns compacted=false for empty session and keeps history on summarizer failure', withTmpDir(async (dir) => {
  const { agent, session, llm, events } = makeAgent(dir, () => reply('unused'));
  assert.equal((await agent.compactNow()).compacted, false);
  session.messages.push({ role: 'user', content: 'hello' });
  session.messages.push({ role: 'assistant', content: 'world' });
  session.messages.push({ role: 'user', content: 'again' });
  session.messages.push({ role: 'assistant', content: 'sure' });
  llm.completeResult = new Error('summarizer down');
  const snapshot = JSON.parse(JSON.stringify(session.messages));
  const res = await agent.compactNow();
  assert.equal(res.compacted, false);
  assert.deepEqual(session.messages, snapshot);
  assert.ok(events.some((e) => e.type === 'compaction_end' && e.ok === false));
  assert.ok(events.some((e) => e.type === 'notice' && e.level === 'warn'));
}));

test('calculateCost uses input/output/cacheRead pricing with cached subset', withTmpDir((dir) => {
  const { agent, config } = makeAgent(dir, () => reply('x'));
  config.pricingFromEnv = { input: 2, output: 10, cacheRead: 0.5, source: 'env' };
  const cost = agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 400_000 });
  // uncached 600k * $2 + cached 400k * $0.5 + output 100k * $10 = 1.2 + 0.2 + 1.0 = $2.4
  assert.ok(Math.abs(cost.amount - 2.4) < 1e-9);
  assert.ok(Math.abs(cost.inputCost - 1.4) < 1e-9);
  assert.ok(Math.abs(cost.outputCost - 1.0) < 1e-9);
  assert.equal(cost.pricing.source, 'env');
  config.pricingFromEnv = null;
  config.model = 'totally-unknown-model-xyz';
  const unknown = agent.calculateCost({ inputTokens: 10, outputTokens: 5 });
  assert.equal(unknown.amount, null);
  assert.equal(unknown.pricing, null);
  config.model = 'gpt-4o-mini';
  const builtin = agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
  assert.ok(Math.abs(builtin.amount - 0.75) < 1e-9);
  assert.equal(builtin.pricing.source, 'builtin');
}));

test('rate card and catalog pricing take precedence over builtin values', withTmpDir((dir) => {
  const { agent, config } = makeAgent(dir, () => reply('x'));
  config.pricingFromEnv = null;
  agent.rateCardPricing.set('deepseek/deepseek-v4-flash', { input: 0.096, output: 0.22, cacheRead: 0.024, source: 'rate-card' });
  config.model = 'deepseek/deepseek-v4-flash';
  const cost = agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0 });
  assert.ok(Math.abs(cost.amount - 0.316) < 1e-9);
  assert.equal(cost.pricing.source, 'rate-card');
  agent.catalogPricing.set('custom-model', { input: 3, output: 15, cacheRead: 0.3, source: 'catalog' });
  config.model = 'custom-model';
  assert.equal(agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 0 }).amount, 3);
  // Rate card wins over catalog when both exist.
  agent.rateCardPricing.set('custom-model', { input: 1, output: 1, cacheRead: 1, source: 'rate-card' });
  assert.equal(agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 0 }).pricing.source, 'rate-card');
}));

test('agent refuses to run without a model and while already running', withTmpDir(async (dir) => {
  const { agent, config } = makeAgent(dir, () => reply('ok'));
  config.model = '';
  await assert.rejects(() => agent.run('hi'), /モデルが設定されていません/);
  config.model = 'mock-model';
  let release;
  agent.running = true;
  await assert.rejects(() => agent.run('hi'), /実行中/);
  agent.running = false;
  const p = agent.run('first');
  await assert.rejects(() => agent.run('second'), /実行中/);
  await p;
}));

test('model catalog, rate card ingestion and autoSelectModel work over HTTP', withTmpDir(async (dir) => {
  const http = require('http');
  const { loadConfig } = require('../src/config');
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization || '' });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'text-embedding-3-small', context_length: 8192 },
            { id: 'acme/claude-haiku-4-5', context_length: 100000, pricing: { prompt: '0.000001', completion: '0.000005' } },
            { id: 'acme/gpt-4o-mini', context_length: 128000, input_price_per_million: 0.5, output_price_per_million: 2 },
          ],
        })
      );
      return;
    }
    if (req.url === '/v1/rate-card') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          rows: {
            'acme/rate-model': {
              prompt_rate_per_mtok: 100000,
              completion_rate_per_mtok: 400000,
              prompt_cache_hit_rate_per_mtok: 25000,
              global_multiplier_ppm: 2000000,
            },
          },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const config = loadConfig({
      cwd: dir,
      env: { AMUBUFF_API_KEY: 'sk-local-test', AMUBUFF_BASE_URL: baseUrl },
      args: {},
    });
    const store = new SessionStore(dir);
    const session = store.create({ model: '' });
    const events = [];
    const llm = new ScriptedLLM(() => reply('ok'));
    const agent = new Agent({ config, session, store, llm, onEvent: (e) => events.push(e) });
    const models = await agent.listModels();
    assert.equal(models.length, 3);
    // Auto-select ignores embedding models and prefers gpt-4o-mini.
    const chosen = await agent.autoSelectModel();
    assert.equal(chosen, 'acme/gpt-4o-mini');
    assert.equal(config.model, 'acme/gpt-4o-mini');
    assert.equal(config.contextWindow, 128000);
    assert.equal(session.model, 'acme/gpt-4o-mini');
    assert.ok(events.some((e) => e.type === 'notice' && /自動選択/.test(e.message)));
    // Catalog per-million pricing wins for the chosen model.
    const cost = agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
    assert.ok(Math.abs(cost.amount - 2.5) < 1e-9);
    assert.equal(cost.pricing.source, 'catalog');
    // Rate-card micro-USD/MTok * multiplier (2x here) is converted to USD/MTok.
    agent.setModel('acme/rate-model');
    const rc = agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0 });
    // prompt 0.1 * 2 = $0.2, completion 0.4 * 2 = $0.8
    assert.ok(Math.abs(rc.amount - 1.0) < 1e-9, String(rc.amount));
    assert.equal(rc.pricing.source, 'rate-card');
    const cached = agent.calculateCost({ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 });
    // cache 0.025 * 2 = $0.05
    assert.ok(Math.abs(cached.amount - 0.05) < 1e-9, String(cached.amount));
    // /models used auth; /rate-card is public.
    assert.ok(requests.some((r) => r.url === '/v1/models' && r.auth === 'Bearer sk-local-test'));
    assert.ok(requests.some((r) => r.url === '/v1/rate-card' && r.auth === ''));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}));
