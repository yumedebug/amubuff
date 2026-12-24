'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tokenize, buildRepoMap, bm25Search } = require('../src/search');
const { withTmpDir, writeFile } = require('./helpers');

test('tokenize lowercases words and splits identifiers', () => {
  const tokens = tokenize('parseHTTPResponse snake_case');
  assert.ok(tokens.includes('parsehttpresponse'));
  assert.ok(tokens.includes('parse'));
  assert.ok(tokens.includes('http'));
  assert.ok(tokens.includes('response'));
  assert.ok(tokens.includes('snake'));
  assert.ok(tokens.includes('case'));
});

test('tokenize turns Japanese runs into 2-grams', () => {
  assert.deepEqual(tokenize('卓球部'), ['卓球', '球部']);
  assert.deepEqual(tokenize('猫'), ['猫']);
  const mixed = tokenize('deploy 卓球部 test');
  assert.ok(mixed.includes('deploy'));
  assert.ok(mixed.includes('卓球'));
  assert.ok(mixed.includes('test'));
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(null), []);
});

function seedRepo(dir) {
  writeFile(dir, 'src/auth.js', [
    "'use strict';",
    'function loginUser(name) { return name; }',
    'class SessionManager {}',
    'const TOKEN_TTL = 3600;',
    'module.exports = { loginUser, SessionManager };',
    '',
  ].join('\n'));
  writeFile(dir, 'src/util.js', 'function formatDate(d) { return String(d); }\n');
  writeFile(dir, 'README.md', '# Demo\n\nLogin flow is documented here.\n');
  writeFile(dir, 'node_modules/pkg/index.js', 'function loginUser() {}\n');
  writeFile(dir, '.git/config', 'loginUser\n');
}

test('buildRepoMap lists files and symbols, skipping ignored dirs', withTmpDir((dir) => {
  seedRepo(dir);
  const map = buildRepoMap(dir);
  assert.match(map, /- src\/auth\.js/);
  assert.match(map, /- README\.md/);
  assert.doesNotMatch(map, /node_modules/);
  assert.doesNotMatch(map, /\.git/);
  assert.match(map, /### src\/auth\.js/);
  assert.match(map, /function loginUser/);
  assert.match(map, /class SessionManager/);
  assert.match(map, /const TOKEN_TTL/);
}));

test('buildRepoMap respects maxFiles', withTmpDir((dir) => {
  for (let i = 0; i < 10; i++) writeFile(dir, `f${i}.txt`, 'x');
  const map = buildRepoMap(dir, { maxFiles: 3 });
  assert.match(map, /\(3 files, truncated\)/);
  assert.equal((map.match(/^- f\d\.txt$/gm) || []).length, 3);
}));

test('bm25Search ranks relevant files and reports the best line', withTmpDir((dir) => {
  seedRepo(dir);
  writeFile(dir, 'src/other.js', 'const cooking = "rice and soup";\n');
  const results = bm25Search(dir, 'loginUser session');
  assert.ok(results.length >= 1);
  assert.equal(results[0].file, 'src/auth.js');
  assert.ok(results[0].line >= 1);
  assert.match(results[0].snippet, /login/i);
  assert.ok(results[0].score > 0);
  assert.ok(!results.some((r) => r.file.includes('node_modules')));
  assert.deepEqual(bm25Search(dir, ''), []);
  assert.deepEqual(bm25Search(dir, 'zzzqqq'), []);
  assert.ok(bm25Search(dir, 'login', { limit: 1 }).length <= 1);
}));

test('bm25Search matches Japanese text and skips binary/huge files', withTmpDir((dir) => {
  writeFile(dir, 'notes.md', '卓球部の練習メニューを書いた\n');
  writeFile(dir, 'other.md', '買い物リスト\n');
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
  fs.writeFileSync(path.join(dir, 'photo.png'), Buffer.from('卓球部', 'utf8'));
  writeFile(dir, 'huge.txt', '卓球部 '.repeat(200000));

  const results = bm25Search(dir, '卓球部の練習');
  assert.equal(results.length, 1);
  assert.equal(results[0].file, 'notes.md');
  assert.equal(results[0].line, 1);
}));
