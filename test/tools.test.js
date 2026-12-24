'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  BUILTIN_DESCRIPTORS,
  SUBAGENT_TOOLS,
  createRegistry,
  computeEdit,
  normalizeTodos,
  formatTodos,
  runBash,
  truncateMiddle,
  toDisplayPath,
} = require('../src/tools');
const { withTmpDir, writeFile, mockConfig } = require('./helpers');

function ctxFor(dir, overrides = {}) {
  const config = mockConfig(dir, { AMUBUFF_TOOL_OUTPUT_CHARS: '24000', AMUBUFF_BASH_TIMEOUT_MS: '10000' });
  const ctx = {
    cwd: dir,
    config,
    signal: undefined,
    todos: [],
    setTodos(t) {
      this.todos = t;
      if (overrides.onTodos) overrides.onTodos(t);
    },
    emit() {},
  };
  return ctx;
}

test('registry exposes the built-in tools with expected permission categories', () => {
  const reg = createRegistry();
  for (const name of ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'todowrite', 'todoread', 'task']) {
    assert.ok(reg.has(name), `missing builtin ${name}`);
  }
  assert.equal(BUILTIN_DESCRIPTORS.write.category, 'write');
  assert.equal(BUILTIN_DESCRIPTORS.edit.category, 'write');
  assert.equal(BUILTIN_DESCRIPTORS.bash.category, 'bash');
  assert.equal(BUILTIN_DESCRIPTORS.read.category, null);
  const defs = reg.openAiDefinitions();
  assert.ok(defs.length >= 9);
  assert.ok(defs.every((d) => d.type === 'function' && d.function.name && d.function.parameters));
  assert.equal(reg.openAiDefinitions(['read', 'grep']).length, 2);
  assert.deepEqual(SUBAGENT_TOOLS.explore, ['read', 'grep', 'glob', 'repo_map', 'code_search', 'memory_search', 'web_search', 'web_fetch']);
  assert.deepEqual(SUBAGENT_TOOLS.review, ['read', 'grep', 'glob', 'repo_map', 'code_search']);
  assert.ok(SUBAGENT_TOOLS.general.includes('write') && SUBAGENT_TOOLS.general.includes('bash'));
});

test('read tool returns numbered lines with offset/limit and safe errors', withTmpDir(async (dir) => {
  writeFile(dir, 'sub/a.txt', 'alpha\nbeta\ngamma\ndelta\n');
  const ctx = ctxFor(dir);
  const full = await BUILTIN_DESCRIPTORS.read.execute({ path: 'sub/a.txt' }, ctx);
  assert.match(full, /1\| alpha/);
  assert.match(full, /4\| delta/);
  const part = await BUILTIN_DESCRIPTORS.read.execute({ path: 'sub/a.txt', offset: 2, limit: 2 }, ctx);
  assert.doesNotMatch(part, /alpha/);
  assert.match(part, /2\| beta/);
  assert.match(part, /3\| gamma/);
  assert.match(part, /showing lines 2-3 of 4/);
  await assert.rejects(() => BUILTIN_DESCRIPTORS.read.execute({ path: 'missing.txt' }, ctx), /File not found/);
  await assert.rejects(() => BUILTIN_DESCRIPTORS.read.execute({ path: 'sub' }, ctx), /is a directory/);
  writeFile(dir, 'bin.dat', Buffer.from([0, 1, 2, 3, 65]));
  await assert.rejects(() => BUILTIN_DESCRIPTORS.read.execute({ path: 'bin.dat' }, ctx), /binary/);
  await assert.rejects(() => BUILTIN_DESCRIPTORS.read.execute({}, ctx), /path is required/);
}));

test('write prepare shows diff without modifying disk; execute writes and creates parents', withTmpDir(async (dir) => {
  const ctx = ctxFor(dir);
  const reg = createRegistry();
  const args = { path: 'nested/new.txt', content: 'hello\n' };
  const preview = await reg.prepare('write', args, ctx);
  assert.equal(preview.kind, 'write');
  assert.equal(preview.newFile, true);
  assert.match(preview.title, /new file/);
  assert.match(preview.diff, /\+hello/);
  assert.equal(fs.existsSync(path.join(dir, 'nested/new.txt')), false, 'prepare must not write files');
  const res = await reg.execute('write', args, ctx);
  assert.match(res, /Wrote nested\/new\.txt/);
  assert.equal(fs.readFileSync(path.join(dir, 'nested/new.txt'), 'utf8'), 'hello\n');

  // Overwriting an existing file is previewed as an overwrite diff.
  const overwrite = await reg.prepare('write', { path: 'nested/new.txt', content: 'goodbye\n' }, ctx);
  assert.equal(overwrite.newFile, false);
  assert.match(overwrite.title, /overwrite/);
  assert.match(overwrite.diff, /-hello/);
  assert.match(overwrite.diff, /\+goodbye/);
  const unchanged = await reg.prepare('write', { path: 'nested/new.txt', content: 'hello\n' }, ctx);
  assert.equal(unchanged.diff, '');
  assert.match(unchanged.note, /変更はありません/);
  await assert.rejects(() => reg.prepare('write', { path: 'nested', content: 'x' }, ctx), /is a directory/);
}));

test('edit computes a unique replacement, previews diff, and writes only on execute', withTmpDir(async (dir) => {
  writeFile(dir, 'code.js', 'const a = 1;\nconst b = 2;\n');
  const ctx = ctxFor(dir);
  const reg = createRegistry();
  const args = { path: 'code.js', old_string: 'const b = 2;', new_string: 'const b = 3;' };
  const preview = await reg.prepare('edit', normalizeArgs(args), ctx);
  assert.equal(preview.kind, 'edit');
  assert.match(preview.diff, /-const b = 2;/);
  assert.match(preview.diff, /\+const b = 3;/);
  assert.equal(fs.readFileSync(path.join(dir, 'code.js'), 'utf8'), 'const a = 1;\nconst b = 2;\n');
  const res = await reg.execute('edit', normalizeArgs(args), ctx);
  assert.match(res, /Edited code\.js/);
  assert.equal(fs.readFileSync(path.join(dir, 'code.js'), 'utf8'), 'const a = 1;\nconst b = 3;\n');

  const ambiguous = { path: 'code.js', old_string: 'const', new_string: 'let' };
  assert.throws(() => computeEdit(dir, ambiguous), /matched 2 times/);
  const replaceAll = computeEdit(dir, { ...ambiguous, replace_all: true });
  assert.equal(replaceAll.newContent, 'let a = 1;\nlet b = 3;\n');
  assert.throws(() => computeEdit(dir, { path: 'code.js', old_string: 'nope', new_string: 'x' }), /was not found/);
  assert.throws(() => computeEdit(dir, { path: 'missing.js', old_string: 'a', new_string: 'b' }), /File not found/);
  assert.throws(
    () => computeEdit(dir, { path: 'code.js', old_string: 'same', new_string: 'same' }),
    /identical/
  );
  // camelCase aliases are accepted too
  const alias = computeEdit(dir, { path: 'code.js', oldString: 'const a = 1;', newString: 'const a = 9;' });
  assert.equal(alias.newContent, 'const a = 9;\nconst b = 3;\n');
}));

function normalizeArgs(a) {
  return { ...a };
}

test('bash runs commands non-interactively, reports exit codes and output', withTmpDir(async (dir) => {
  const ctx = ctxFor(dir);
  const ok = await BUILTIN_DESCRIPTORS.bash.execute({ command: 'echo hello && pwd' }, ctx);
  assert.match(ok, /^exit code: 0/);
  assert.match(ok, /hello/);
  assert.ok(ok.includes(dir));
  const fail = await BUILTIN_DESCRIPTORS.bash.execute({ command: 'echo oops >&2; exit 3' }, ctx);
  assert.match(fail, /^exit code: 3/);
  assert.match(fail, /stderr:/);
  assert.match(fail, /oops/);
  const silent = await BUILTIN_DESCRIPTORS.bash.execute({ command: 'true' }, ctx);
  assert.match(silent, /\(no output\)/);
  await assert.rejects(() => BUILTIN_DESCRIPTORS.bash.execute({}, ctx), /command is required/);
}));

test('runBash enforces timeouts and abort signals', async () => {
  const started = Date.now();
  const timedOut = await runBash('sleep 5', { cwd: process.cwd(), timeoutMs: 150, maxOutputChars: 1000 });
  assert.match(timedOut, /timed out after 150 ms/);
  assert.ok(Date.now() - started < 4000, 'timed-out command should be killed promptly');

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const aborted = await runBash('sleep 5', { cwd: process.cwd(), timeoutMs: 5000, signal: controller.signal, maxOutputChars: 1000 });
  assert.match(aborted, /aborted/);
});

test('grep searches files with include filters and reports errors', withTmpDir(async (dir) => {
  writeFile(dir, 'src/a.js', 'const needle = 1;\n');
  writeFile(dir, 'src/b.txt', 'needle in text\n');
  writeFile(dir, 'node_modules/pkg/index.js', 'needle in deps\n');
  const ctx = ctxFor(dir);
  const hits = await BUILTIN_DESCRIPTORS.grep.execute({ pattern: 'needle' }, ctx);
  assert.match(hits, /src\/a\.js:1:/);
  assert.match(hits, /src\/b\.txt:1:/);
  assert.doesNotMatch(hits, /node_modules/);
  const jsOnly = await BUILTIN_DESCRIPTORS.grep.execute({ pattern: 'needle', include: '*.js' }, ctx);
  assert.match(jsOnly, /src\/a\.js/);
  assert.doesNotMatch(jsOnly, /src\/b\.txt/);
  const none = await BUILTIN_DESCRIPTORS.grep.execute({ pattern: 'zzz_nope' }, ctx);
  assert.match(none, /No matches found/);
  await assert.rejects(() => BUILTIN_DESCRIPTORS.grep.execute({ pattern: '[' }, ctx), /Invalid regular expression/);
  await assert.rejects(() => BUILTIN_DESCRIPTORS.grep.execute({ pattern: 'x', path: 'missing-dir' }, ctx), /Path not found/);
}));

test('glob lists matching files recursively and skips ignored directories', withTmpDir(async (dir) => {
  writeFile(dir, 'a.js', '1');
  writeFile(dir, 'src/b.js', '2');
  writeFile(dir, 'src/c.md', '3');
  writeFile(dir, 'node_modules/x.js', '4');
  writeFile(dir, '.git/x.js', '5');
  const ctx = ctxFor(dir);
  const js = await BUILTIN_DESCRIPTORS.glob.execute({ pattern: '**/*.js' }, ctx);
  const lines = js.split('\n');
  assert.ok(lines.includes('a.js'));
  assert.ok(lines.includes('src/b.js'));
  assert.ok(!lines.some((l) => l.includes('node_modules') || l.includes('.git')));
  const md = await BUILTIN_DESCRIPTORS.glob.execute({ pattern: '*.md', path: 'src' }, ctx);
  assert.match(md, /src\/c\.md/);
  const none = await BUILTIN_DESCRIPTORS.glob.execute({ pattern: '*.rs' }, ctx);
  assert.match(none, /No files found/);
}));

test('todo tools normalize and store items', withTmpDir(async (dir) => {
  const ctx = ctxFor(dir);
  const res = await BUILTIN_DESCRIPTORS.todowrite.execute(
    { todos: [{ content: 'one', status: 'in_progress', priority: 'high' }, { content: 'two', status: 'done' }] },
    ctx
  );
  assert.match(res, /Todo list updated/);
  assert.equal(ctx.todos.length, 2);
  assert.equal(ctx.todos[0].status, 'in_progress');
  assert.equal(ctx.todos[1].status, 'completed');
  const read = await BUILTIN_DESCRIPTORS.todoread.execute({}, ctx);
  assert.match(read, /\[~\] 1\. one \(high\)/);
  assert.match(read, /\[x\] 2\. two/);
  assert.equal(formatTodos([]), 'No todos.');
  assert.throws(() => normalizeTodos('nope'), /must be an array/);
  assert.throws(() => normalizeTodos([{}]), /content is required/);
}));

test('task tool validates subagent type and forwards to ctx.runSubagent', withTmpDir(async (dir) => {
  const ctx = ctxFor(dir);
  let called = null;
  ctx.runSubagent = async (params) => {
    called = params;
    return 'subagent report';
  };
  const res = await BUILTIN_DESCRIPTORS.task.execute(
    { description: 'Explore repo', subagent_type: 'explore', prompt: 'find things' },
    ctx
  );
  assert.equal(res, 'subagent report');
  assert.deepEqual(called, { description: 'Explore repo', subagentType: 'explore', prompt: 'find things' });
  await assert.rejects(
    () => BUILTIN_DESCRIPTORS.task.execute({ description: 'x', subagent_type: 'unknown', prompt: 'p' }, ctx),
    /Unknown subagent_type/
  );
  await assert.rejects(
    () => BUILTIN_DESCRIPTORS.task.execute({ description: 'x', prompt: 'p' }, ctxFor(dir)),
    /Subagents are not available/
  );
}));

test('truncateMiddle and toDisplayPath helpers', () => {
  const out = truncateMiddle('abcdefghij'.repeat(10), 50);
  assert.equal(out.length, 50);
  assert.match(out, /characters omitted/);
  assert.ok(truncateMiddle('abcdefghij'.repeat(10), 10).length <= 10);
  assert.equal(truncateMiddle('short', 50), 'short');
  assert.equal(toDisplayPath('/work', '/work/src/a.js'), 'src/a.js');
  assert.equal(toDisplayPath('/work', '/work'), '.');
  assert.equal(toDisplayPath('/work', '/other/a.js'), '/other/a.js');
});
