'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { findInstallRoot, runUpdate } = require('../src/update');
const { withTmpDir } = require('./helpers');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'amubuff test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'amubuff test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('findInstallRoot resolves to the package root', () => {
  const root = findInstallRoot();
  assert.ok(fs.existsSync(path.join(root, 'package.json')));
  assert.ok(fs.existsSync(path.join(root, 'bin', 'amubuff.js')));
});

test('runUpdate reports not-git for a plain directory', withTmpDir(async (dir) => {
  const res = await runUpdate({ root: dir });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not-git');
  assert.equal(res.root, dir);
}));

test('runUpdate pulls new commits and reports already-up-to-date', withTmpDir(async (dir) => {
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const clone = path.join(dir, 'clone');
  fs.mkdirSync(seed);
  git(seed, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-qm', 'one']);
  git(dir, ['clone', '-q', '--bare', seed, origin]);
  git(dir, ['clone', '-q', origin, clone]);

  // No new commits yet.
  let res = await runUpdate({ root: clone });
  assert.equal(res.ok, true);
  assert.equal(res.updated, false);

  // Publish a new commit to origin, then /update should fast-forward.
  fs.writeFileSync(path.join(seed, 'a.txt'), 'two\n');
  git(seed, ['commit', '-qam', 'two']);
  git(seed, ['push', '-q', origin, 'main']);

  res = await runUpdate({ root: clone });
  assert.equal(res.ok, true);
  assert.equal(res.updated, true);
  assert.notEqual(res.before, res.after);
  assert.equal(fs.readFileSync(path.join(clone, 'a.txt'), 'utf8'), 'two\n');

  // Second run: already latest.
  res = await runUpdate({ root: clone });
  assert.equal(res.ok, true);
  assert.equal(res.updated, false);
}));

test('runUpdate fails cleanly on diverged history (--ff-only)', withTmpDir(async (dir) => {
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const clone = path.join(dir, 'clone');
  fs.mkdirSync(seed);
  git(seed, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-qm', 'one']);
  git(dir, ['clone', '-q', '--bare', seed, origin]);
  git(dir, ['clone', '-q', origin, clone]);

  // Diverge both sides.
  fs.writeFileSync(path.join(clone, 'a.txt'), 'local\n');
  git(clone, ['commit', '-qam', 'local']);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'remote\n');
  git(seed, ['commit', '-qam', 'remote']);
  git(seed, ['push', '-q', origin, 'main']);

  const res = await runUpdate({ root: clone });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'pull-failed');
  assert.ok(res.output.length > 0);
}));
