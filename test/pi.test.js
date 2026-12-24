'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { exportSession, importSession } = require('../src/pi');

const SESSION = {
  id: '20261224-120000-abcd',
  title: 'Demo session',
  model: 'model-a',
  cwd: '/work/project',
  createdAt: '2026-12-24T03:00:00.000Z',
  messages: [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'text', text: 'hi there' }, { type: 'text', text: 'second part' }] },
    { role: 'tool', content: 'tool output', tool_call_id: 'call-1' },
  ],
};

test('exportSession emits a session header then message lines as JSONL', () => {
  const text = exportSession(SESSION);
  const lines = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 4);
  assert.equal(lines[0].type, 'session');
  assert.equal(lines[0].id, SESSION.id);
  assert.equal(lines[0].title, 'Demo session');
  assert.equal(lines[0].model, 'model-a');
  assert.equal(lines[1].type, 'message');
  assert.equal(lines[1].message.role, 'user');
  assert.equal(lines[1].message.content, 'hello');
  // Array content is flattened to a string, keeping every part.
  assert.equal(lines[2].message.content, 'hi there\nsecond part');
  assert.equal(lines[3].message.tool_call_id, 'call-1');
});

test('export/import round-trips id, title, model, and messages', () => {
  const imported = importSession(exportSession(SESSION), '/other/dir');
  assert.equal(imported.id, SESSION.id);
  assert.equal(imported.title, 'Demo session');
  assert.equal(imported.model, 'model-a');
  assert.equal(imported.cwd, '/other/dir', 'explicit cwd wins over the header');
  assert.equal(imported.createdAt, SESSION.createdAt);
  assert.deepEqual(imported.usage, {});
  assert.deepEqual(imported.todos, []);
  assert.deepEqual(
    imported.messages.map((m) => [m.role, m.content]),
    [
      ['user', 'hello'],
      ['assistant', 'hi there\nsecond part'],
      ['tool', 'tool output'],
    ]
  );
});

test('importSession skips broken lines and accepts flat message lines', () => {
  const text = [
    '{"type":"session","id":"abc123","model":"m","timestamp":"2026-01-01T00:00:00.000Z"}',
    'this is not json',
    '',
    '{"role":"user","content":"flat hello"}',
    '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"nested hi"}]}}',
    '{"type":"message","message":{"content":"no role, skipped"}}',
    '{"type":"unknown","foo":1}',
  ].join('\n');
  const imported = importSession(text, '/work');
  assert.equal(imported.id, 'abc123');
  assert.equal(imported.title, 'flat hello', 'title falls back to the first user message');
  assert.deepEqual(imported.messages.map((m) => m.content), ['flat hello', 'nested hi']);
  assert.equal(imported.cwd, '/work');
});

test('importSession of empty/garbage text still returns a usable session', () => {
  const imported = importSession('garbage\n{broken', '/work');
  assert.match(imported.id, /^[A-Za-z0-9_-]+$/);
  assert.equal(imported.title, '');
  assert.equal(imported.model, '');
  assert.deepEqual(imported.messages, []);
  assert.ok(imported.createdAt);
  assert.ok(imported.updatedAt);
});

test('exportSession tolerates missing fields and non-string content', () => {
  const text = exportSession({ messages: [{ role: 'user', content: { nested: true } }, null, { content: 'no role' }] });
  const lines = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].type, 'session');
  assert.equal(lines[1].message.content, '{"nested":true}');
});
