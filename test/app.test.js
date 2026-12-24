'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { App, BUILTIN_COMMANDS, formatInt, formatTokens, formatCost, formatPrice } = require('../src/app');
const { SessionStore } = require('../src/session');
const { loadConfig } = require('../src/config');
const { withTmpDir, writeFile, waitFor, mockConfig } = require('./helpers');

function makeApp(dir, { env = {}, session, resumed = false, resumedInfo = null, config, updateRunner } = {}) {
  const cfg = config || mockConfig(dir, env);
  const store = new SessionStore(dir);
  const app = new App({
    config: cfg,
    store,
    session: session || store.create({ model: cfg.model }),
    resumed,
    resumedInfo,
    updateRunner,
  });
  return { cfg, store, app };
}

test('format helpers render tokens, costs and prices', () => {
  assert.equal(formatInt(1234567), '1,234,567');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1500), '1.50k');
  assert.equal(formatTokens(12345), '12.3k');
  assert.equal(formatTokens(2500000), '2.50M');
  assert.equal(formatCost(0), '$0.0000');
  assert.equal(formatCost(0.0025), '$0.002500');
  assert.equal(formatCost(0.25), '$0.2500');
  assert.equal(formatCost(2.5), '$2.50');
  assert.equal(formatCost(null), 'n/a');
  assert.equal(formatPrice(null), '料金情報なし');
  assert.match(formatPrice({ input: 1, output: 2, cacheRead: 0.1, source: 'builtin' }), /組み込み概算/);
  assert.ok(BUILTIN_COMMANDS.includes('help') && BUILTIN_COMMANDS.includes('resume'));
});

test('App.start shows banner, instruction notice and mock notice', withTmpDir(async (dir) => {
  writeFile(dir, 'AGENTS.md', 'Rules here\n');
  writeFile(dir, '.amubuff/commands/ping.md', '---\ndescription: Ping\n---\nread note.txt\n');
  const { app } = makeApp(dir);
  await app.start();
  await app.waitForBackground();
  const texts = app.entries.map((e) => `${e.kind}:${e.text}`).join('\n');
  assert.match(texts, /banner:.*モックモード/);
  assert.match(texts, /instructions:.*AGENTS\.md/);
  assert.match(texts, /commands:.*\/ping/);
  assert.match(texts, /mock:.*モックモード/);
  assert.equal(app.isBusy(), false);
  app.dispose();
}));

test('App submits mock tool flow with permission and updates entries/usage', withTmpDir(async (dir) => {
  writeFile(dir, 'note.txt', 'alpha\n');
  const { app, store, cfg } = makeApp(dir, { env: { AMUBUFF_MOCK_DELAY_MS: '0' } });
  await app.start();
  await app.waitForBackground();

  // read is read-only and completes without asking.
  assert.equal(app.submit('read note.txt'), true);
  await waitFor(() => !app.isBusy(), { label: 'read idle' });
  let tool = app.entries.filter((e) => e.type === 'tool').pop();
  assert.equal(tool.name, 'read');
  assert.equal(tool.status, 'done');
  assert.match(tool.result, /alpha/);
  assert.equal(app.usage.calls, 2);

  // write requires permission; preview is available before execution.
  const asked = [];
  app.onPermissionAsk = (p) => asked.push(p);
  assert.equal(app.submit('write out.txt hello world'), true);
  await waitFor(() => app.pendingPermission, { label: 'permission request' });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].category, 'write');
  assert.equal(app.pendingPermission.tool, 'write');
  assert.match(app.pendingPermission.preview.diff, /\+hello world/);
  assert.equal(fs.existsSync(path.join(dir, 'out.txt')), false, 'must not write before permission');
  assert.equal(app.isBusy(), true);
  assert.equal(app.submit('ignored while busy'), false);

  // Resolve with always: file is written and later writes are auto-approved.
  app.resolvePermission('always');
  await waitFor(() => !app.isBusy(), { label: 'write idle' });
  assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'hello world');
  tool = app.entries.filter((e) => e.type === 'tool').pop();
  assert.equal(tool.name, 'write');
  assert.equal(tool.status, 'done');
  assert.match(tool.result, /Wrote out\.txt/);

  // edit uses sticky permission: no new prompt.
  assert.equal(app.submit('edit out.txt hello => goodbye'), true);
  await waitFor(() => !app.isBusy(), { label: 'edit idle' });
  assert.equal(asked.length, 1, 'sticky always permission should not prompt again');
  assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'goodbye world');
  tool = app.entries.filter((e) => e.type === 'tool').pop();
  assert.equal(tool.name, 'edit');
  assert.match(tool.preview.diff, /-hello world/);
  assert.match(tool.preview.diff, /\+goodbye world/);

  // Session persisted with user + assistant + tool messages and usage.
  const saved = store.load(app.session.id);
  assert.ok(saved.messages.length >= 9);
  assert.equal(saved.usage.calls, app.usage.calls);
  assert.ok(app.cost.amount === 0);
  assert.equal(cfg.model, 'mock-model');
  app.dispose();
}));

test('App resolves denied and aborted permissions without running the tool', withTmpDir(async (dir) => {
  const { app } = makeApp(dir, { env: { AMUBUFF_MOCK_DELAY_MS: '0' } });
  await app.start();
  await app.waitForBackground();
  app.onPermissionAsk = (p) => p.resolve('no');
  app.submit('write denied.txt nope');
  await waitFor(() => !app.isBusy(), { label: 'denied idle' });
  assert.equal(fs.existsSync(path.join(dir, 'denied.txt')), false);
  let tool = app.entries.filter((e) => e.type === 'tool').pop();
  assert.equal(tool.status, 'denied');

  app.onPermissionAsk = () => {};
  app.submit('write aborted.txt later');
  await waitFor(() => app.pendingPermission, { label: 'permission wait' });
  assert.equal(app.abort(), true);
  await waitFor(() => !app.isBusy(), { label: 'aborted idle' });
  assert.equal(app.pendingPermission, null);
  assert.equal(fs.existsSync(path.join(dir, 'aborted.txt')), false);
  app.dispose();
}));

test('App slash commands: help, model, cost, todos, clear, resume, unknown, exit', withTmpDir(async (dir) => {
  writeFile(dir, 'note.txt', 'hello\n');
  const { app, store } = makeApp(dir, { env: { AMUBUFF_MOCK_DELAY_MS: '0' } });
  await app.start();
  await app.waitForBackground();
  let exited = 0;
  app.onExit = () => exited++;
  const info = (kind) => app.entries.filter((e) => e.type === 'info' && e.kind === kind).map((e) => e.text).join('\n');

  app.submit('/help');
  assert.match(info('help'), /スラッシュコマンド/);
  app.submit('/nonexistent');
  assert.match(app.entries.filter((e) => e.type === 'error').pop().text, /不明なコマンド: \/nonexistent/);

  app.submit('/todos');
  assert.equal(info('todos'), 'No todos.');

  app.submit('read note.txt');
  await waitFor(() => !app.isBusy(), { label: 'read idle' });
  app.submit('/cost');
  const costText = info('cost');
  assert.match(costText, /トークン使用量/);
  assert.match(costText, /API呼び出し: 2 回/);
  assert.match(costText, /推定コスト: \$0\.0000/);
  assert.match(costText, /組み込み概算/);

  // /model without args lists models; with args changes and saves.
  app.submit('/model');
  await waitFor(() => !app.isBusy() && info('models').includes('mock-model'), { label: 'model list' });
  assert.match(info('models'), /利用可能なモデル \(1\)/);
  app.submit('/model gpt-4o-mini');
  await waitFor(() => info('model').includes('gpt-4o-mini'), { label: 'model change' });
  assert.equal(app.config.model, 'gpt-4o-mini');
  assert.equal(store.load(app.session.id).model, 'gpt-4o-mini');
  const settings = JSON.parse(fs.readFileSync(path.join(dir, '.amubuff', 'settings.json'), 'utf8'));
  assert.equal(settings.model, 'gpt-4o-mini');

  const firstSessionId = app.session.id;
  app.submit('/clear');
  assert.notEqual(app.session.id, firstSessionId);
  assert.match(info('clear'), /会話をクリア/);
  assert.equal(app.usage.calls, 0);
  assert.equal(app.entries.length, 2); // logo + clear notice
  assert.equal(app.entries[0].type, 'logo');

  app.submit('/resume');
  assert.match(info('resume-list'), /保存済みセッション \(2\)/);
  assert.ok(info('resume-list').includes(firstSessionId));
  app.submit(`/resume ${firstSessionId}`);
  assert.equal(app.session.id, firstSessionId);
  assert.match(app.entries.filter((e) => e.kind === 'resume').pop().text, /セッションを再開しました/);
  assert.ok(app.entries.some((e) => e.type === 'user' && e.text === 'read note.txt'));
  assert.ok(app.entries.some((e) => e.type === 'tool' && e.name === 'read' && e.result.includes('hello')));
  assert.equal(app.usage.calls, 2);
  app.submit('/resume does-not-exist');
  assert.match(app.entries.filter((e) => e.type === 'error').pop().text, /not found/i);

  app.submit('/exit');
  assert.equal(exited, 1);
  app.submit('/quit');
  assert.equal(exited, 2);
  app.dispose();
}));

test('App runs custom commands expanding $ARGUMENTS and defaults', withTmpDir(async (dir) => {
  writeFile(dir, 'note.txt', 'custom target\n');
  writeFile(dir, '.amubuff/commands/readfile.md', '---\ndescription: Read a file\nargument-hint: <file>\n---\nread $1\n');
  writeFile(dir, '.amubuff/commands/noargs.md', 'read note.txt');
  const { app, store } = makeApp(dir, { env: { AMUBUFF_MOCK_DELAY_MS: '0' } });
  await app.start();
  await app.waitForBackground();
  app.submit('/readfile note.txt');
  await waitFor(() => !app.isBusy(), { label: 'custom command idle' });
  assert.ok(app.entries.some((e) => e.type === 'user' && e.text === '/readfile note.txt'));
  const saved = store.load(app.session.id);
  const userMsg = saved.messages.find((m) => m.role === 'user');
  assert.equal(userMsg.content, 'read note.txt');
  const tool = app.entries.filter((e) => e.type === 'tool').pop();
  assert.equal(tool.name, 'read');
  assert.match(tool.result, /custom target/);

  app.submit('/noargs');
  await waitFor(() => !app.isBusy(), { label: 'noargs idle' });
  assert.equal(store.load(app.session.id).messages.filter((m) => m.role === 'user').length, 2);
  app.dispose();
}));

test('App /compact compacts history and /resume rebuilds entries from a new App instance', withTmpDir(async (dir) => {
  const { app, store, cfg } = makeApp(dir, { env: { AMUBUFF_MOCK_DELAY_MS: '0', AMUBUFF_CONTEXT_WINDOW: '4096' } });
  await app.start();
  await app.waitForBackground();
  // Create some history directly in the session (fast and deterministic).
  app.session.messages.push({ role: 'user', content: 'first question ' + 'x '.repeat(200) });
  app.session.messages.push({ role: 'assistant', content: 'first answer ' + 'y '.repeat(200) });
  app.session.messages.push({ role: 'user', content: 'second question ' + 'z '.repeat(200) });
  app.session.messages.push({ role: 'assistant', content: 'second answer' });
  app.submit('/compact');
  await waitFor(() => !app.isBusy() && app.session.compactions === 1, { label: 'compact done' });
  assert.match(app.session.messages[0].content, /Conversation summary/);
  assert.ok(app.entries.some((e) => e.kind === 'compaction-done'));
  store.save(app.session);

  // New App resuming the saved session rebuilds entries.
  const session2 = store.load(app.session.id);
  const { app: app2 } = makeApp(dir, {
    env: { AMUBUFF_MOCK_DELAY_MS: '0' },
    config: cfg,
    session: session2,
    resumed: true,
    resumedInfo: 'resumed for test',
  });
  await app2.start();
  await app2.waitForBackground();
  assert.ok(app2.entries.some((e) => e.kind === 'resume' && e.text === 'resumed for test'));
  assert.ok(app2.entries.some((e) => e.kind === 'summary'));
  assert.ok(app2.entries.some((e) => e.type === 'user' && e.text.startsWith('second question')));
  assert.equal(app2.session.compactions, 1);
  app.dispose();
  app2.dispose();
}));

test('App loadSession updates agent session and resets runtime state', withTmpDir(async (dir) => {
  const { app, store } = makeApp(dir, { env: { AMUBUFF_MOCK_DELAY_MS: '0' } });
  await app.start();
  await app.waitForBackground();
  const other = store.create({ model: 'some-model' });
  other.title = 'Other';
  other.messages.push({ role: 'user', content: 'old message' });
  other.todos.push({ content: 'task', status: 'in_progress', priority: 'medium' });
  store.save(other);
  app.agent.permissions.write = true;
  app.loadSession(store.load(other.id));
  assert.equal(app.session.id, other.id);
  assert.equal(app.agent.session.id, other.id);
  assert.equal(app.agent.permissions.write, false);
  assert.equal(app.session.model, app.config.model);
  assert.ok(app.entries.some((e) => e.type === 'user' && e.text === 'old message'));
}));


test('App /update reports updated, already-latest and not-git', withTmpDir(async (dir) => {
  assert.ok(BUILTIN_COMMANDS.includes('update'));
  let result = {
    ok: true,
    updated: true,
    root: '/opt/amubuff',
    before: 'aaaaaaa1111111',
    after: 'bbbbbbb2222222',
    output: 'Fast-forward',
  };
  const { app } = makeApp(dir, {
    env: { AMUBUFF_MOCK_DELAY_MS: '0' },
    updateRunner: async () => result,
  });
  await app.start();
  await app.waitForBackground();
  const updateTexts = () =>
    app.entries.filter((e) => e.kind === 'update').map((e) => e.text).join('\n');

  app.submit('/help');
  assert.match(app.entries.filter((e) => e.kind === 'help').pop().text, /\/update/);

  app.submit('/update');
  await waitFor(() => !app.isBusy() && updateTexts().includes('更新しました'), { label: 'update done' });
  assert.match(updateTexts(), /aaaaaaa → bbbbbbb/);
  assert.match(updateTexts(), /再起動/);

  result = { ok: true, updated: false, root: '/opt/amubuff', before: 'bbbbbbb2', after: 'bbbbbbb2222222', output: 'Already up to date.' };
  app.submit('/update');
  await waitFor(() => !app.isBusy() && updateTexts().includes('すでに最新版'), { label: 'update latest' });

  result = { ok: false, updated: false, root: '/opt/amubuff', reason: 'not-git', output: '' };
  app.submit('/update');
  await waitFor(
    () => !app.isBusy() && app.entries.some((e) => e.type === 'error' && /git リポジトリではありません/.test(e.text)),
    { label: 'update not-git' }
  );

  result = { ok: false, updated: false, root: '/opt/amubuff', reason: 'pull-failed', output: 'fatal: Not possible to fast-forward' };
  app.submit('/update');
  await waitFor(
    () => !app.isBusy() && app.entries.some((e) => e.type === 'error' && /fast-forward/.test(e.text)),
    { label: 'update failed' }
  );
  app.dispose();
}));

test('App tabs keep separate sessions/entries and model picker hook fires', withTmpDir(async (dir) => {
  const { app } = makeApp(dir, { env: { AMUBUFF_MOCK_DELAY_MS: '0' } });
  await app.start();
  await app.waitForBackground();
  assert.equal(app.entries[0].type, 'logo', 'ASCII logo at log head');
  const firstSession = app.session.id;
  app.entries.push({ id: 9999, type: 'user', text: 'first tab message' });

  const tab2 = app.newTab();
  assert.equal(app.tabs.length, 2);
  assert.equal(app.activeTab, tab2);
  assert.notEqual(app.session.id, firstSession);
  assert.equal(app.entries[0].type, 'logo');
  assert.ok(!app.entries.some((e) => e.text === 'first tab message'));

  assert.equal(app.switchTab(0), true);
  assert.equal(app.session.id, firstSession);
  assert.ok(app.entries.some((e) => e.text === 'first tab message'));
  assert.equal(app.tabList()[0].active, true);
  assert.match(app.tabList()[0].title, /first tab message/);

  // Closing the other tab keeps the active one; last tab cannot close.
  assert.equal(app.closeTab(1), true);
  assert.equal(app.tabs.length, 1);
  assert.equal(app.closeTab(0), false);

  // /model with a picker hook hands the model list to the UI instead of printing.
  let picked = null;
  app.onModelPicker = (models) => { picked = models; };
  app.submit('/model');
  await waitFor(() => picked !== null, { label: 'model picker hook' });
  assert.ok(picked.some((m) => m.id === 'mock-model'));
  app.onModelPicker = null;
  assert.equal(app.setModel('mock-model'), true);
  app.dispose();
}));

test('App.commandList includes builtins, settings entries and custom commands', withTmpDir(async (dir) => {
  writeFile(dir, '.amubuff/commands/review.md', '---\ndescription: PRをレビュー\nargument-hint: <number>\n---\nreview $1\n');
  writeFile(dir, '.amubuff/commands/ping.md', 'read note.txt\n');
  const { app } = makeApp(dir);
  const list = app.commandList();
  const names = list.map((c) => c.name);
  for (const n of BUILTIN_COMMANDS) assert.ok(names.includes(n), `missing /${n}`);
  const model = list.find((c) => c.name === 'model');
  assert.match(model.description, /設定/);
  assert.equal(model.args, true);
  assert.ok(list.find((c) => c.name === 'profile'));
  const review = list.find((c) => c.name === 'review');
  assert.equal(review.kind, 'custom');
  assert.equal(review.description, 'PRをレビュー');
  assert.equal(review.args, true);
  assert.equal(list.find((c) => c.name === 'ping').args, false);
  app.dispose();
}));
