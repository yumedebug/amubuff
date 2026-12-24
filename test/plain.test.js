'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { withTmpDir, writeFile } = require('./helpers');

const BIN = path.join(__dirname, '..', 'bin', 'amubuff.js');
const VERSION = require('../package.json').version;

function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(AMUBUFF_|TOKENROUTER_|MALIBU_|OPENAI_)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, AMUBUFF_MOCK_DELAY_MS: '0', ...extra };
}

function runCli(args, { cwd, input = '', env = cleanEnv(), timeout = 30000 } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input,
    env,
    encoding: 'utf8',
    timeout,
  });
}

test('CLI --version and --help', () => {
  const v = runCli(['--version'], { cwd: process.cwd() });
  assert.equal(v.status, 0);
  assert.equal(v.stdout.trim(), VERSION);

  const h = runCli(['--help'], { cwd: process.cwd() });
  assert.equal(h.status, 0);
  assert.match(h.stdout, /使い方:/);
  assert.match(h.stdout, /--mock/);
  assert.match(h.stdout, /AMUBUFF_API_KEY/);
  assert.match(h.stdout, /--continue/);
  assert.match(h.stdout, /--resume/);

  const bad = runCli(['--definitely-not-an-option'], { cwd: process.cwd() });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /不明なオプション/);

  const noModel = runCli(['-m'], { cwd: process.cwd() });
  assert.equal(noModel.status, 2);
  assert.match(noModel.stderr, /モデルIDが必要/);
});

test('CLI without any API key explains how to configure it and suggests --mock', withTmpDir((dir) => {
  const r = runCli(['--no-mcp'], { cwd: dir, env: cleanEnv() });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /APIキーが見つかりません/);
  assert.match(r.stderr, /AMUBUFF_API_KEY/);
  assert.match(r.stderr, /--mock/);
  assert.equal(r.stdout, '');
}));

test('plain mock session: read/write/edit/bash permissions, sticky allow, cost and exit', withTmpDir((dir) => {
  writeFile(dir, 'note.txt', 'plain note\n');
  const input = [
    'read note.txt',
    'write out.txt hello world',
    'y',
    'edit out.txt hello => goodbye',
    'n',
    'edit out.txt hello => goodbye',
    'a',
    'bash echo PLAIN_OK',
    'y',
    'write second.txt second',
    '/cost',
    '/exit',
    '',
  ].join('\n');
  const r = runCli(['--mock', '--no-mcp', '--plain'], { cwd: dir, input });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /\[banner\] amubuff/);
  assert.match(out, /plain note/);
  assert.match(out, /preview: edit out\.txt/);
  assert.match(out, /-hello world/);
  assert.match(out, /\+goodbye world/);
  assert.match(out, /PLAIN_OK/);
  assert.match(out, /exit code: 0/);
  assert.match(out, /トークン使用量/);
  assert.match(out, /API呼び出し:/);
  assert.match(out, /推定コスト: \$0\.0000/);
  assert.match(out, /セッション:/);
  assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'goodbye world');
  assert.equal(fs.readFileSync(path.join(dir, 'second.txt'), 'utf8'), 'second');
  // Session file exists and has complete history, including the denied edit.
  const sessionsDir = path.join(dir, '.amubuff', 'sessions');
  const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const session = JSON.parse(fs.readFileSync(path.join(sessionsDir, files[0]), 'utf8'));
  assert.equal(session.title, 'read note.txt');
  assert.ok(session.messages.length >= 10);
  const denies = session.messages.filter((m) => m.role === 'tool' && /Permission denied/.test(m.content));
  assert.equal(denies.length, 1);
  assert.ok(session.usage.calls >= 8);
  assert.equal(session.usage.totalTokens, session.usage.inputTokens + session.usage.outputTokens);
}));

test('plain mock: --continue reloads the previous session and keeps history', withTmpDir((dir) => {
  writeFile(dir, 'note.txt', 'continued note\n');
  const first = runCli(['--mock', '--no-mcp', '--plain'], {
    cwd: dir,
    input: 'read note.txt\n/exit\n',
  });
  assert.equal(first.status, 0, first.stderr);
  const sessionsDir = path.join(dir, '.amubuff', 'sessions');
  const firstFile = fs.readdirSync(sessionsDir)[0];
  const before = JSON.parse(fs.readFileSync(path.join(sessionsDir, firstFile), 'utf8'));
  const beforeLen = before.messages.length;

  const second = runCli(['--mock', '--no-mcp', '--plain', '--continue'], {
    cwd: dir,
    input: '/cost\n/exit\n',
  });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /セッションを再開しました/);
  assert.match(second.stdout, new RegExp(before.id));
  assert.match(second.stdout, new RegExp(`${beforeLen} messages`));
  assert.match(second.stdout, /API呼び出し:/);
  const after = JSON.parse(fs.readFileSync(path.join(sessionsDir, firstFile), 'utf8'));
  assert.equal(after.messages.length, beforeLen);
  assert.equal(after.id, before.id);
}));

test('plain mock: --resume by id prefix, --print single prompt, positional prompt and custom command', withTmpDir((dir) => {
  writeFile(dir, 'note.txt', 'value 42\n');
  writeFile(dir, '.amubuff/commands/show.md', '---\ndescription: Show note\n---\nread note.txt\n');

  const first = runCli(['--mock', '--no-mcp', '--plain'], {
    cwd: dir,
    input: 'write saved.txt persisted\ny\n/exit\n',
  });
  assert.equal(first.status, 0, first.stderr);
  const sessionsDir = path.join(dir, '.amubuff', 'sessions');
  const id = fs.readdirSync(sessionsDir)[0].replace(/\.json$/, '');
  assert.equal(fs.readFileSync(path.join(dir, 'saved.txt'), 'utf8'), 'persisted');

  const resumed = runCli(['--mock', '--no-mcp', '--plain', '--resume', id.slice(0, 19)], {
    cwd: dir,
    input: '/resume\n/exit\n',
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /セッションを再開しました/);
  assert.match(resumed.stdout, /解決|saved\.txt|保存済みセッション/);

  const single = runCli(['--mock', '--no-mcp', '--print', 'read note.txt'], { cwd: dir, input: '' });
  assert.equal(single.status, 0, single.stderr);
  assert.match(single.stdout, /value 42/);
  assert.match(single.stdout, /\[tool\] read note\.txt/);

  const positional = runCli(['--mock', '--no-mcp', '--plain', '/show'], { cwd: dir, input: '' });
  assert.equal(positional.status, 0, positional.stderr);
  assert.match(positional.stdout, /You> \/show/);
  assert.match(positional.stdout, /value 42/);

  // Unknown session id fails with a clear error.
  const missing = runCli(['--mock', '--no-mcp', '--plain', '--resume', 'nope-nope'], {
    cwd: dir,
    input: '/exit\n',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /セッションを再開できません/);
}));

test('plain mock: explore subagent and /compact work end to end', withTmpDir((dir) => {
  writeFile(dir, 'a.txt', 'one\n');
  writeFile(dir, 'b.txt', 'two\n');
  const input = ['explore', '/compact', '/cost', '/exit', ''].join('\n');
  const r = runCli(['--mock', '--no-mcp', '--plain'], {
    cwd: dir,
    input,

  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[subagent:explore\]/);
  assert.match(r.stdout, /\[tool\] glob/);
  assert.match(r.stdout, /a\.txt/);
  assert.match(r.stdout, /b\.txt/);
  assert.match(r.stdout, /\[compaction-done\] コンテキストを圧縮しました/);
  assert.match(r.stdout, /コンテキスト圧縮: 1 回/);
}));
