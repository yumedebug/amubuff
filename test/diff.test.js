'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateDiff } = require('../src/diff');
const { compileGlob, matchGlob } = require('../src/glob');

test('generateDiff reports no change for identical text', () => {
  const d = generateDiff('a\nb\n', 'a\nb\n', 'x.txt');
  assert.equal(d.changed, false);
  assert.equal(d.text, '');
  assert.equal(d.additions, 0);
  assert.equal(d.deletions, 0);
});

test('generateDiff renders a new file diff', () => {
  const d = generateDiff(null, 'hello\nworld\n', 'new.txt');
  assert.equal(d.changed, true);
  assert.equal(d.additions, 2);
  assert.equal(d.deletions, 0);
  assert.match(d.text, /^--- \/dev\/null/);
  assert.match(d.text, /\+\+\+ b\/new\.txt/);
  assert.match(d.text, /\+hello/);
  assert.match(d.text, /\+world/);
  assert.match(d.text, /@@ -0,0 \+1,2 @@/);
});

test('generateDiff shows removed and added lines with stats', () => {
  const oldText = 'one\ntwo\nthree\nfour\n';
  const newText = 'one\nTWO\nthree\nfour\nfive\n';
  const d = generateDiff(oldText, newText, 'doc.txt');
  assert.equal(d.changed, true);
  assert.equal(d.additions, 2);
  assert.equal(d.deletions, 1);
  assert.match(d.text, /-two/);
  assert.match(d.text, /\+TWO/);
  assert.match(d.text, /\+five/);
  assert.match(d.text, / a\/doc\.txt/);
});

test('generateDiff truncates very large diffs', () => {
  const oldText = Array.from({ length: 200 }, (_, i) => 'old ' + i).join('\n') + '\n';
  const newText = Array.from({ length: 200 }, (_, i) => 'new ' + i).join('\n') + '\n';
  const d = generateDiff(oldText, newText, 'big.txt', { maxLines: 30 });
  assert.equal(d.truncated, true);
  assert.match(d.text, /diff truncated after 30 lines/);
  assert.equal(d.additions, 200);
  assert.equal(d.deletions, 200);
});

test('generateDiff on empty new file shows deletions', () => {
  const d = generateDiff('a\nb\n', '', 'empty.txt');
  assert.equal(d.changed, true);
  assert.equal(d.deletions, 2);
  assert.match(d.text, /-a/);
  assert.match(d.text, /-b/);
});

test('glob matching supports **, *, ?, braces and basename matching', () => {
  assert.equal(matchGlob('src/a/b.js', '**/*.js'), true);
  assert.equal(matchGlob('a.js', '**/*.js'), true);
  assert.equal(matchGlob('src/a/b.ts', '**/*.js'), false);
  assert.equal(matchGlob('src/a/b.js', 'src/*.js'), false);
  assert.equal(matchGlob('src/b.js', 'src/*.js'), true);
  assert.equal(matchGlob('deep/x/b.js', '*.js'), true);
  assert.equal(matchGlob('a1.md', 'a?.md'), true);
  assert.equal(matchGlob('a10.md', 'a?.md'), false);
  assert.equal(matchGlob('foo.js', '*.{js,ts}'), true);
  assert.equal(matchGlob('foo.java', '*.{js,ts}'), false);
  const compiled = compileGlob('src/**/*.js');
  assert.equal(matchGlob('src/deep/x.js', compiled), true);
});
