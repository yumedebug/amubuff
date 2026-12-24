'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SessionStore, normalizeUsage, addUsage, deriveTitle, normalizeSession } = require('../src/session');
const { withTmpDir } = require('./helpers');

test('normalizeUsage and addUsage merge counters and flags', () => {
  const a = normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, cached_tokens: 3, calls: 1, estimated: true });
  assert.deepEqual(a, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, totalTokens: 15, calls: 1, estimated: true });
  const b = addUsage(a, { inputTokens: 7, outputTokens: 2, totalTokens: 9, calls: 1 });
  assert.equal(b.inputTokens, 17);
  assert.equal(b.outputTokens, 7);
  assert.equal(b.cacheReadTokens, 3);
  assert.equal(b.totalTokens, 24);
  assert.equal(b.calls, 2);
  assert.equal(b.estimated, true);
});

test('deriveTitle collapses whitespace and truncates long input', () => {
  assert.equal(deriveTitle('  hello\n  world  '), 'hello world');
  assert.equal(Array.from(deriveTitle('x'.repeat(100))).length, 60);
});

test('session store create/save/list/load/latest and prefix lookup', withTmpDir((dir) => {
  const store = new SessionStore(dir);
  assert.deepEqual(store.list(), []);
  assert.equal(store.latest(), null);
  const s1 = store.create({ model: 'm1' });
  s1.title = 'First session';
  s1.messages.push({ role: 'user', content: 'hi' });
  store.save(s1);
  const s2 = store.create({ model: 'm2' });
  s2.title = 'Second';
  store.save(s2);
  const all = store.list();
  assert.equal(all.length, 2);
  assert.ok(all.some((s) => s.id === s1.id && s.messageCount === 1 && s.title === 'First session'));
  assert.ok(fs.existsSync(path.join(dir, '.amubuff', 'sessions', s1.id + '.json')));
  const loaded = store.load(s1.id);
  assert.equal(loaded.messages[0].content, 'hi');
  assert.equal(loaded.model, 'm1');
  assert.equal(store.load(s1.id.slice(0, 19)).id, s1.id);
  assert.ok(store.latest());
  assert.throws(() => store.load('does-not-exist'), /Session not found/);
  assert.throws(() => store.load('../etc/passwd'), /Invalid session id/);
}));

test('save keeps the messages array identity so in-flight pushes are not lost', withTmpDir((dir) => {
  const store = new SessionStore(dir);
  const s = store.create({});
  const ref = s.messages;
  s.messages.push({ role: 'user', content: 'one' });
  store.save(s);
  s.messages = ref;
  ref.push({ role: 'assistant', content: 'two' });
  store.save(s);
  assert.equal(s.messages, ref, 'messages array reference must stay stable');
  const loaded = store.load(s.id);
  assert.deepEqual(loaded.messages.map((m) => m.content), ['one', 'two']);
}));

test('normalizeSession drops malformed messages and filters invalid todos', () => {
  const s = normalizeSession(
    {
      id: 'bad id!',
      messages: [{ role: 'user', content: 'ok' }, null, { content: 'no role' }, 'str'],
      todos: [{ content: 'task', status: 'done' }, { content: 'other', status: 'bogus' }, { nope: true }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    },
    '/work'
  );
  assert.match(s.id, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.equal(s.messages.length, 1);
  assert.equal(s.todos.length, 2);
  assert.equal(s.todos[0].status, 'pending');
  assert.equal(s.usage.totalTokens, 7);
  assert.equal(s.cwd, '/work');
});
