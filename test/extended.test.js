'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { withTmpDir, writeFile, mockConfig } = require('./helpers');
const { loadConfig } = require('../src/config');
const { BUILTIN_DESCRIPTORS } = require('../src/tools');
const { Agent } = require('../src/agent');
const { SessionStore } = require('../src/session');
const { App } = require('../src/app');

function ctxFor(dir, config) {
  return {
    cwd: dir,
    config: config || mockConfig(dir),
    signal: undefined,
    todos: [],
    setTodos() {},
    emit() {},
    runSubagent: async () => 'sub',
  };
}

test('BYOK: local base URL needs no API key, remote does', withTmpDir(async (dir) => {
  const local = loadConfig({ cwd: dir, env: { AMUBUFF_BASE_URL: 'http://localhost:11434/v1', AMUBUFF_MODEL: 'qwen3:8b' }, args: {} });
  assert.equal(local.noKey, true);
  assert.equal(local.apiKey, '');
  const llama = loadConfig({ cwd: dir, env: { AMUBUFF_BASE_URL: 'http://127.0.0.1:8080/v1' }, args: {} });
  assert.equal(llama.noKey, true);
  const remote = loadConfig({ cwd: dir, env: { AMUBUFF_BASE_URL: 'https://api.example.com/v1' }, args: {} });
  assert.equal(remote.noKey, false);
  const explicit = loadConfig({ cwd: dir, env: { AMUBUFF_BASE_URL: 'https://api.example.com/v1', AMUBUFF_NO_KEY: '1' }, args: {} });
  assert.equal(explicit.noKey, true);
}));

test('write/edit self-verify reports syntax check result', withTmpDir(async (dir) => {
  const ctx = ctxFor(dir);
  const ok = await BUILTIN_DESCRIPTORS.write.execute({ path: 'a.js', content: 'const x = 1;\n' }, ctx);
  assert.match(ok, /verify: node --check OK/);
  const bad = await BUILTIN_DESCRIPTORS.write.execute({ path: 'b.js', content: 'const = ;\n' }, ctx);
  assert.match(bad, /verify: node --check FAILED/);
  const json = await BUILTIN_DESCRIPTORS.write.execute({ path: 'c.json', content: '{"a":1}\n' }, ctx);
  assert.match(json, /verify: JSON OK/);
}));

test('view_image returns image payload for vision models', withTmpDir(async (dir) => {
  // 1x1 transparent PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(dir, 'x.png'), png);
  const res = await BUILTIN_DESCRIPTORS.view_image.execute({ path: 'x.png' }, ctxFor(dir));
  assert.ok(Array.isArray(res.__amubuff_images));
  assert.match(res.__amubuff_images[0], /^data:image\/png;base64,/);
  await assert.rejects(() => BUILTIN_DESCRIPTORS.view_image.execute({ path: 'x.txt' }, ctxFor(dir)), /Unsupported image/);
}));

test('plan mode restricts tools to read-only; profile readOnly too', withTmpDir(async (dir) => {
  const config = mockConfig(dir);
  const store = new SessionStore(dir);
  const agent = new Agent({ config, session: store.create({ model: 'mock-model' }), store });
  agent.planMode = true;
  const names = agent._toolDefs({}).map((d) => d.function.name);
  assert.ok(names.includes('read'));
  assert.ok(!names.includes('write'));
  assert.ok(!names.includes('bash'));
  agent.planMode = false;
  agent.profile = { name: 'guest', readOnly: true };
  const guestNames = agent._toolDefs({}).map((d) => d.function.name);
  assert.ok(!guestNames.includes('write'));
  assert.ok(!guestNames.includes('bash'));
  assert.ok(guestNames.includes('read'));
}));

test('app slash commands: /plan /memory /skills /profile', withTmpDir(async (dir) => {
  writeFile(dir, '.amubuff/profiles.json', JSON.stringify({
    profiles: { guest: { readOnly: true } },
    routes: [],
  }));
  const config = mockConfig(dir, { AMUBUFF_HOME: path.join(dir, 'home') });
  config.memoryDir = path.join(dir, 'home', 'workspace');
  const store = new SessionStore(dir);
  const app = new App({ config, store, mcp: null });
  await app._handleSlash('/plan on');
  assert.equal(app.agent.planMode, true);
  await app._handleSlash('/plan off');
  assert.equal(app.agent.planMode, false);
  await app._handleSlash('/memory add テスト用の事実');
  await app._handleSlash('/memory テスト');
  const texts = app.entries.map((e) => e.text || '').join('\n');
  assert.match(texts, /テスト用の事実/);
  await app._handleSlash('/skills');
  await app._handleSlash('/profile guest');
  assert.equal(app.agent.profile.name, 'guest');
  assert.equal(app.agent.profile.readOnly, true);
  await app._handleSlash('/export out.jsonl');
  assert.ok(fs.existsSync(path.join(dir, 'out.jsonl')));
}));
