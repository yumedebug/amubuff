'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSandbox, wrapCommand, describeSandbox, shellQuote, DEFAULT_IMAGE } = require('../src/sandbox');

test('resolveSandbox defaults to local and accepts explicit local', () => {
  assert.deepEqual(resolveSandbox({}), { kind: 'local' });
  assert.deepEqual(resolveSandbox({ AMUBUFF_SANDBOX: '' }), { kind: 'local' });
  assert.deepEqual(resolveSandbox({ AMUBUFF_SANDBOX: ' LOCAL ' }), { kind: 'local' });
});

test('resolveSandbox handles docker/podman with default and custom images', () => {
  assert.deepEqual(resolveSandbox({ AMUBUFF_SANDBOX: 'docker' }), { kind: 'docker', image: DEFAULT_IMAGE });
  assert.equal(DEFAULT_IMAGE, 'node:20-slim');
  assert.deepEqual(
    resolveSandbox({ AMUBUFF_SANDBOX: 'podman', AMUBUFF_SANDBOX_IMAGE: 'python:3.12-slim' }),
    { kind: 'podman', image: 'python:3.12-slim' }
  );
  const badImage = resolveSandbox({ AMUBUFF_SANDBOX: 'docker', AMUBUFF_SANDBOX_IMAGE: '--privileged' });
  assert.match(badImage.error, /Invalid AMUBUFF_SANDBOX_IMAGE/);
});

test('resolveSandbox validates the ssh target', () => {
  assert.deepEqual(
    resolveSandbox({ AMUBUFF_SANDBOX: 'ssh', AMUBUFF_SANDBOX_SSH: 'dev@build-box.local' }),
    { kind: 'ssh', target: 'dev@build-box.local' }
  );
  const missing = resolveSandbox({ AMUBUFF_SANDBOX: 'ssh' });
  assert.equal(missing.kind, 'ssh');
  assert.match(missing.error, /AMUBUFF_SANDBOX_SSH=user@host/);

  for (const bad of ['no-at-sign', '-oProxyCommand=evil@host', 'user@host; rm -rf /', 'user name@host', '@host', 'user@']) {
    const res = resolveSandbox({ AMUBUFF_SANDBOX: 'ssh', AMUBUFF_SANDBOX_SSH: bad });
    assert.ok(res.error, `expected error for ${bad}`);
  }
});

test('resolveSandbox reports unknown kinds as an error instead of falling back', () => {
  const res = resolveSandbox({ AMUBUFF_SANDBOX: 'firecracker' });
  assert.equal(res.kind, 'firecracker');
  assert.match(res.error, /Unknown AMUBUFF_SANDBOX/);
  assert.throws(() => wrapCommand('ls', res, '/work'), /Unknown AMUBUFF_SANDBOX/);
});

test('wrapCommand returns null for local so the caller runs the host shell', () => {
  assert.equal(wrapCommand('ls -la', { kind: 'local' }, '/work'), null);
  assert.equal(wrapCommand('ls -la', null, '/work'), null);
  assert.equal(wrapCommand('ls -la', resolveSandbox({}), '/work'), null);
});

test('wrapCommand builds docker/podman run with the workspace mount', () => {
  assert.deepEqual(wrapCommand('npm test', { kind: 'docker', image: 'node:20-slim' }, '/home/u/proj'), {
    file: 'docker',
    args: ['run', '--rm', '-v', '/home/u/proj:/workspace', '-w', '/workspace', 'node:20-slim', 'sh', '-lc', 'npm test'],
  });
  const podman = wrapCommand('make', resolveSandbox({ AMUBUFF_SANDBOX: 'podman' }), '/work');
  assert.equal(podman.file, 'podman');
  assert.ok(podman.args.includes(DEFAULT_IMAGE));
});

test('wrapCommand builds ssh with a safely quoted cwd', () => {
  const sb = { kind: 'ssh', target: 'dev@host' };
  assert.deepEqual(wrapCommand('npm test', sb, '/home/u/proj'), {
    file: 'ssh',
    args: ['dev@host', "cd '/home/u/proj' && npm test"],
  });
  // 空白・単一引用符・コマンド置換を含む cwd でも1つの引数として閉じる
  const tricky = wrapCommand('ls', sb, "/tmp/it's $(touch pwned)");
  assert.equal(tricky.args[1], "cd '/tmp/it'\\''s $(touch pwned)' && ls");
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  assert.equal(shellQuote(''), "''");
});

test('wrapCommand refuses errored or incomplete sandboxes', () => {
  assert.throws(() => wrapCommand('ls', resolveSandbox({ AMUBUFF_SANDBOX: 'ssh' }), '/work'), /AMUBUFF_SANDBOX_SSH/);
  assert.throws(() => wrapCommand('ls', { kind: 'ssh' }, '/work'), /AMUBUFF_SANDBOX_SSH/);
  assert.throws(() => wrapCommand('ls', { kind: 'qemu' }, '/work'), /Unknown sandbox kind/);
});

test('describeSandbox gives a single human-readable line', () => {
  assert.equal(describeSandbox({ kind: 'local' }), 'local (host shell)');
  assert.equal(describeSandbox(null), 'local (host shell)');
  assert.equal(
    describeSandbox({ kind: 'docker', image: 'node:20-slim' }),
    'docker (image node:20-slim, workspace mounted at /workspace)'
  );
  assert.equal(describeSandbox({ kind: 'ssh', target: 'dev@host' }), 'ssh (dev@host)');
  const errored = describeSandbox(resolveSandbox({ AMUBUFF_SANDBOX: 'ssh' }));
  assert.match(errored, /^ssh \(target not configured\): /);
  assert.doesNotMatch(errored, /\n/);
  assert.doesNotMatch(describeSandbox({ kind: 'docker', image: 'a\nb' }), /\n/);
});
