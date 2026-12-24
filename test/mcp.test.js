'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { McpManager, McpServerClient, parseMcpConfig, qualifyToolName, sanitizeSegment } = require('../src/mcp');
const { withTmpDir, writeFile } = require('./helpers');

const FAKE_SERVER = `'use strict';
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'fake', version: '1.0' }, capabilities: { tools: {} } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { name: 'whoami', description: 'Report env', inputSchema: { type: 'object', properties: {} } },
      { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
      { name: 'slow', description: 'Never answers', inputSchema: { type: 'object', properties: {} } },
    ] } });
  } else if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    if (name === 'echo') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + ((args && args.text) || '') }] } });
    else if (name === 'whoami') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'env:' + (process.env.FAKE_TOKEN || '') }] } });
    else if (name === 'fail') send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'boom from tool' }] } });
    else if (name === 'slow') { /* intentionally never responds */ }
    else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown tool ' + name } });
  } else if (msg.method === 'notifications/initialized') {
    // nothing
  }
});
`;

test('parseMcpConfig handles mcpServers, mcp (OpenCode), servers and disabled in valid configs', withTmpDir((dir) => {
  const cfgPath = path.join(dir, 'mcp.json');
  assert.deepEqual(parseMcpConfig(cfgPath), { servers: [], errors: [] });

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        a: { command: 'node', args: ['x.js'], env: { K: 'V' } },
        b: { command: 'node', args: ['y.js'], disabled: true },
        bad: { type: 'sse', url: 'http://x' },
        'bad name!': { command: 'node' },
      },
    })
  );
  let res = parseMcpConfig(cfgPath);
  assert.equal(res.servers.length, 1);
  assert.deepEqual(res.servers[0], { name: 'a', command: 'node', args: ['x.js'], env: { K: 'V' }, cwd: '' });
  assert.equal(res.errors.length, 2);
  assert.match(res.errors.join('\n'), /unsupported transport "sse"/);
  assert.match(res.errors.join('\n'), /使用できません/);

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ mcp: { local: { type: 'local', command: ['node', 'server.js', '--flag'], environment: { A: 1 } } } })
  );
  res = parseMcpConfig(cfgPath);
  assert.equal(res.servers.length, 1);
  assert.equal(res.servers[0].command, 'node');
  assert.deepEqual(res.servers[0].args, ['server.js', '--flag']);
  assert.deepEqual(res.servers[0].env, { A: '1' });

  fs.writeFileSync(cfgPath, JSON.stringify({ servers: { s: { command: 'node', args: [] } } }));
  assert.equal(parseMcpConfig(cfgPath).servers.length, 1);

  fs.writeFileSync(cfgPath, '{ not json');
  res = parseMcpConfig(cfgPath);
  assert.equal(res.servers.length, 0);
  assert.match(res.errors[0], /JSONが不正/);
}));

test('sanitizeSegment and qualifyToolName produce unique names within the 64-char limit', () => {
  assert.equal(sanitizeSegment('my server!'), 'my_server_');
  assert.equal(sanitizeSegment(''), 'x');
  const used = new Set();
  const n1 = qualifyToolName('srv', 'echo', used);
  assert.equal(n1, 'mcp__srv__echo');
  const n2 = qualifyToolName('srv', 'echo', used);
  assert.notEqual(n2, n1);
  assert.ok(n2.length <= 64);
  const long = qualifyToolName('a'.repeat(40), 'b'.repeat(40), used);
  assert.ok(long.length <= 64);
  assert.match(long, /^[A-Za-z0-9_-]+$/);
});

test('McpManager starts a stdio server, exposes tools, calls them and enforces errors/timeouts', withTmpDir(async (dir) => {
  const serverPath = writeFile(dir, 'fake-mcp-server.js', FAKE_SERVER);
  const configPath = writeFile(
    dir,
    '.amubuff/mcp.json',
    JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [serverPath], env: { FAKE_TOKEN: 'secret123' } } } })
  );
  const manager = new McpManager({ cwd: dir, configPath, timeoutMs: 3000 });
  try {
    await manager.start();
    assert.deepEqual(manager.errors, []);
    assert.equal(manager.notes.length, 1);
    assert.match(manager.notes[0], /MCP "fake" 接続済み \(4 tools/);
    const names = manager.descriptors.map((d) => d.name).sort();
    assert.deepEqual(names, ['mcp__fake__echo', 'mcp__fake__fail', 'mcp__fake__slow', 'mcp__fake__whoami']);
    const echo = manager.descriptors.find((d) => d.name === 'mcp__fake__echo');
    assert.equal(echo.category, 'mcp');
    assert.match(echo.summarize({ text: 'hi' }), /fake\.echo/);
    assert.equal(await echo.execute({ text: 'hello' }, { config: { mcpTimeoutMs: 2000 } }), 'echo:hello');
    assert.equal(await echo.execute({ text: 'ctx' }, { config: {} }), 'echo:ctx');
    const who = manager.descriptors.find((d) => d.name === 'mcp__fake__whoami');
    assert.equal(await who.execute({}, undefined), 'env:secret123');
    const fail = manager.descriptors.find((d) => d.name === 'mcp__fake__fail');
    await assert.rejects(() => fail.execute({}, {}), /boom from tool/);
    const slow = manager.descriptors.find((d) => d.name === 'mcp__fake__slow');
    await assert.rejects(() => slow.execute({}, { config: { mcpTimeoutMs: 100 } }), /timed out/);
    // A closed manager rejects further calls immediately.
    manager.stop();
    await assert.rejects(() => echo.execute({ text: 'later' }, {}), /closed|stopped/);
  } finally {
    manager.stop();
  }
}));

test('McpManager records errors for a bad server command without crashing', withTmpDir(async (dir) => {
  const configPath = writeFile(
    dir,
    '.amubuff/mcp.json',
    JSON.stringify({ mcpServers: { broken: { command: path.join(dir, 'does-not-exist-binary') } } })
  );
  const manager = new McpManager({ cwd: dir, configPath, timeoutMs: 2000 });
  await manager.start();
  assert.equal(manager.descriptors.length, 0);
  assert.equal(manager.errors.length, 1);
  assert.match(manager.errors[0], /MCP "broken"/);
  assert.equal(manager.clients.size, 0);
  manager.stop();
}));

test('McpManager with no config file starts cleanly with no tools', withTmpDir(async (dir) => {
  const manager = new McpManager({ cwd: dir, configPath: path.join(dir, 'missing.json') });
  await manager.start();
  assert.equal(manager.descriptors.length, 0);
  assert.deepEqual(manager.errors, []);
  assert.deepEqual(manager.notes, []);
  manager.stop();
}));

test('McpServerClient reports stderr when a server exits during initialization', withTmpDir(async (dir) => {
  const serverPath = writeFile(dir, 'die.js', "process.stderr.write('fatal startup problem\\n'); process.exit(2);\n");
  const client = new McpServerClient({ name: 'die', command: process.execPath, args: [serverPath], env: {}, cwd: '' }, { cwd: dir, timeoutMs: 2000 });
  await assert.rejects(() => client.start(), /exited \(code=2/);
  assert.match(client.stderrTail, /fatal startup problem/);
  client.stop();
}));
