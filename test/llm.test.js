'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { ApiLLM, MockLLM, ApiError, isAbortError, normalizeApiUsage, parseErrorResponse } = require('../src/llm');

function makeConfig(baseUrl, overrides = {}) {
  return {
    baseUrl,
    apiKey: 'test-key',
    model: 'test-model',
    version: '0.0.0-test',
    maxOutputTokens: 256,
    requestTimeoutMs: 10000,
    maxRetries: 0,
    ...overrides,
  };
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/v1`;
  try {
    await fn(url, server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve(null);
      }
    });
  });
}

const SSE_HEADERS = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' };

test('normalizeApiUsage handles OpenAI and cache fields', () => {
  assert.deepEqual(
    normalizeApiUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 40 },
    }),
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, totalTokens: 120, calls: 1, estimated: false }
  );
  assert.equal(normalizeApiUsage({ input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 2 }).cacheReadTokens, 2);
  assert.equal(normalizeApiUsage(null), null);
  assert.equal(normalizeApiUsage({ foo: 1 }), null);
});

test('parseErrorResponse extracts messages and retryability', () => {
  const rate = parseErrorResponse(429, JSON.stringify({ error: { message: 'slow down', code: 'rate_limit' } }));
  assert.equal(rate.retryable, true);
  assert.match(rate.message, /HTTP 429/);
  const quota = parseErrorResponse(429, JSON.stringify({ error: { message: 'quota exceeded', code: 'insufficient_quota' } }));
  assert.equal(quota.retryable, false);
  const auth = parseErrorResponse(401, 'nope');
  assert.match(auth.message, /AMUBUFF_API_KEY/);
  assert.equal(auth.retryable, false);
});

test('ApiLLM streams SSE content, tool calls and usage', async () => {
  let seenBody = null;
  let seenAuth = null;
  await withServer(
    async (req, res) => {
      seenAuth = req.headers.authorization;
      seenBody = await readBody(req);
      res.writeHead(200, SSE_HEADERS);
      const chunks = [
        { choices: [{ delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'lo' }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'wr', arguments: '{"pa' } }] }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'ite', arguments: 'th":"a.txt"}' } }] }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'read', arguments: '{"path":"b.txt"}' } }] }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_tokens_details: { cached_tokens: 5 } } },
      ];
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (url) => {
      const llm = new ApiLLM(makeConfig(url));
      const deltas = [];
      const result = await llm.streamChat({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'write', parameters: { type: 'object' } } }],
        onDelta: (d) => deltas.push(d),
      });
      assert.equal(seenAuth, 'Bearer test-key');
      assert.equal(seenBody.model, 'test-model');
      assert.equal(seenBody.stream, true);
      assert.equal(seenBody.stream_options.include_usage, true);
      assert.equal(seenBody.tools.length, 1);
      assert.equal(seenBody.max_tokens, 256);
      assert.equal(deltas.join(''), 'Hello');
      assert.equal(result.content, 'Hello');
      assert.deepEqual(result.toolCalls, [
        { id: 'call_1', name: 'write', arguments: '{"path":"a.txt"}' },
        { id: 'call_2', name: 'read', arguments: '{"path":"b.txt"}' },
      ]);
      assert.equal(result.finishReason, 'tool_calls');
      assert.equal(result.usage.inputTokens, 50);
      assert.equal(result.usage.outputTokens, 10);
      assert.equal(result.usage.cacheReadTokens, 5);
      assert.equal(result.usageEstimated, false);
    }
  );
});

test('ApiLLM retries without stream_options when the provider rejects it', async () => {
  const bodies = [];
  await withServer(
    async (req, res) => {
      const body = await readBody(req);
      bodies.push(body);
      if (body.stream_options) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
        return;
      }
      res.writeHead(200, SSE_HEADERS);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    },
    async (url) => {
      const llm = new ApiLLM(makeConfig(url));
      const result = await llm.streamChat({ messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(result.content, 'ok');
      assert.equal(bodies.length, 2);
      assert.ok(bodies[0].stream_options);
      assert.equal(bodies[1].stream_options, undefined);
    }
  );
});

test('ApiLLM accepts a non-streaming JSON response and estimates missing usage', async () => {
  let seenBody = null;
  await withServer(
    async (req, res) => {
      seenBody = await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'plain answer', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"*"}' } }] }, finish_reason: 'tool_calls' }],
        })
      );
    },
    async (url) => {
      const llm = new ApiLLM(makeConfig(url));
      const deltas = [];
      const result = await llm.streamChat({ messages: [{ role: 'user', content: 'hi' }], onDelta: (d) => deltas.push(d) });
      assert.equal(seenBody.stream, true);
      assert.equal(result.content, 'plain answer');
      assert.deepEqual(deltas, ['plain answer']);
      assert.equal(result.toolCalls[0].name, 'glob');
      assert.equal(result.usageEstimated, true);
      assert.ok(result.usage.inputTokens > 0);
      assert.ok(result.usage.outputTokens > 0);
      assert.equal(result.usage.estimated, true);
    }
  );
});

test('ApiLLM retries retryable HTTP errors and surfaces the final success', async () => {
  let calls = 0;
  await withServer(
    async (req, res) => {
      await readBody(req);
      calls++;
      if (calls === 1) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temporary failure' } }));
        return;
      }
      res.writeHead(200, SSE_HEADERS);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    },
    async (url) => {
      const retries = [];
      const llm = new ApiLLM(makeConfig(url, { maxRetries: 1 }));
      const result = await llm.streamChat({
        messages: [{ role: 'user', content: 'hi' }],
        onRetry: (m) => retries.push(m),
      });
      assert.equal(result.content, 'recovered');
      assert.equal(calls, 2);
      assert.equal(retries.length, 1);
    }
  );
});

test('ApiLLM does not retry 401 responses and includes a helpful hint', async () => {
  let calls = 0;
  await withServer(
    async (req, res) => {
      await readBody(req);
      calls++;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unauthorized', code: 'invalid_api_key' } }));
    },
    async (url) => {
      const llm = new ApiLLM(makeConfig(url, { maxRetries: 2 }));
      await assert.rejects(
        () => llm.streamChat({ messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err instanceof ApiError && err.status === 401 && /AMUBUFF_API_KEY/.test(err.message)
      );
      assert.equal(calls, 1);
    }
  );
});

test('ApiLLM abort signal rejects with an abort error', async () => {
  let serverRes = null;
  await withServer(
    async (req, res) => {
      await readBody(req);
      serverRes = res;
      res.writeHead(200, SSE_HEADERS);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`);
      // Never finish until the client aborts.
    },
    async (url) => {
      const controller = new AbortController();
      const llm = new ApiLLM(makeConfig(url));
      const p = llm.streamChat({ messages: [{ role: 'user', content: 'hi' }], signal: controller.signal });
      setTimeout(() => controller.abort(), 80);
      await assert.rejects(p, (err) => isAbortError(err));
      if (serverRes) serverRes.destroy();
      const pre = new AbortController();
      pre.abort();
      await assert.rejects(() => llm.streamChat({ messages: [], signal: pre.signal }), (err) => isAbortError(err));
    }
  );
});

test('ApiLLM.complete parses JSON, usage and errors', async () => {
  let mode = 'ok';
  await withServer(
    async (req, res) => {
      const body = await readBody(req);
      if (mode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'summary text' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37 },
          })
        );
      } else if (mode === 'empty') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '   ' } }] }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
      }
    },
    async (url) => {
      const llm = new ApiLLM(makeConfig(url));
      const ok = await llm.complete({ messages: [{ role: 'user', content: 'summarize' }], maxTokens: 123 });
      assert.equal(ok.content, 'summary text');
      assert.equal(ok.usage.inputTokens, 30);
      assert.equal(ok.usage.outputTokens, 7);
      mode = 'empty';
      await assert.rejects(() => llm.complete({ messages: [] }), /空の応答/);
      mode = 'error';
      await assert.rejects(() => llm.complete({ messages: [] }), /upstream exploded/);
    }
  );
});

test('MockLLM: deterministic keyless tool planning and follow-up summaries', async () => {
  const llm = new MockLLM({ env: { AMUBUFF_MOCK_DELAY_MS: '0' } });
  const tools = [
    { type: 'function', function: { name: 'read' } },
    { type: 'function', function: { name: 'write' } },
    { type: 'function', function: { name: 'edit' } },
    { type: 'function', function: { name: 'bash' } },
    { type: 'function', function: { name: 'task' } },
  ];
  const first = await llm.streamChat({ messages: [{ role: 'user', content: 'read package.json' }], tools });
  assert.equal(first.toolCalls.length, 1);
  assert.equal(first.toolCalls[0].name, 'read');
  assert.deepEqual(JSON.parse(first.toolCalls[0].arguments), { path: 'package.json' });

  const edit = await llm.streamChat({ messages: [{ role: 'user', content: 'edit a.txt hello => bye' }], tools });
  assert.equal(edit.toolCalls[0].name, 'edit');
  assert.deepEqual(JSON.parse(edit.toolCalls[0].arguments), { path: 'a.txt', old_string: 'hello', new_string: 'bye' });

  const bash = await llm.streamChat({ messages: [{ role: 'user', content: '!echo hi' }], tools });
  assert.equal(bash.toolCalls[0].name, 'bash');
  assert.equal(JSON.parse(bash.toolCalls[0].arguments).command, 'echo hi');

  const follow = await llm.streamChat({
    messages: [
      { role: 'user', content: 'read package.json' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '1| {"name":"demo"}' },
    ],
    tools,
  });
  assert.equal(follow.toolCalls.length, 0);
  assert.match(follow.content, /file read/);
  assert.match(follow.content, /demo/);

  const unavailable = await llm.streamChat({ messages: [{ role: 'user', content: 'read package.json' }], tools: [{ type: 'function', function: { name: 'glob' } }] });
  assert.equal(unavailable.toolCalls.length, 0);
  assert.match(unavailable.content, /利用できません/);

  const help = await llm.streamChat({ messages: [{ role: 'user', content: 'hello there' }], tools });
  assert.match(help.content, /mock response/i);
  assert.match(help.content, /write hello\.txt/);

  // Read-only subagents fall back to a real glob tool call in mock mode.
  const sub = await llm.streamChat({
    messages: [{ role: 'user', content: 'Review the workspace files and report bugs' }],
    tools: [{ type: 'function', function: { name: 'read' } }, { type: 'function', function: { name: 'grep' } }, { type: 'function', function: { name: 'glob' } }],
  });
  assert.equal(sub.toolCalls[0].name, 'glob');
  const subFollow = await llm.streamChat({
    messages: [
      { role: 'user', content: 'Review the workspace files and report bugs' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'g1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"**/*"}' } }] },
      { role: 'tool', tool_call_id: 'g1', content: 'a.txt\nb.txt' },
    ],
    tools: [{ type: 'function', function: { name: 'read' } }, { type: 'function', function: { name: 'grep' } }, { type: 'function', function: { name: 'glob' } }],
  });
  assert.match(subFollow.content, /a\.txt/);
  assert.match(subFollow.content, /b\.txt/);

  const summary = await llm.complete({ messages: [{ role: 'user', content: 'summarize this conversation please' }] });
  assert.match(summary.content, /モック要約/);
});
