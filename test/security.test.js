'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { BUILTIN_DESCRIPTORS, resolveToolPath, createRegistry } = require('../src/tools');
const { filterToolNames, loadProfiles } = require('../src/profiles');
const { sanitizeTerminalText } = require('../src/sanitize');
const { webFetch, isPrivateIp } = require('../src/web');
const { minimalEnv } = require('../src/mcp');
const { App } = require('../src/app');
const { SessionStore } = require('../src/session');
const { withTmpDir, writeFile, mockConfig } = require('./helpers');

function ctxFor(dir, extra = {}) {
  return {
    cwd: dir,
    config: { toolOutputChars: 24000, bashTimeoutMs: 5000, env: {}, ...extra },
    todos: [],
    setTodos() {},
    emit() {},
  };
}

test('workspace boundary: outside paths and symlink escapes are rejected', withTmpDir(async (dir) => {
  assert.throws(() => resolveToolPath(dir, '../outside.txt'), /outside the workspace/);
  assert.throws(() => resolveToolPath(dir, '/etc/passwd'), /outside the workspace/);
  assert.throws(() => resolveToolPath(dir, '~/secret.txt'), /outside the workspace/);
  assert.equal(resolveToolPath(dir, 'a/b.txt'), path.join(dir, 'a', 'b.txt'));
  assert.equal(resolveToolPath(dir, '../x.txt', { allowOutside: true }), path.resolve(dir, '../x.txt'));
  const outside = fs.mkdtempSync(path.join(require('os').tmpdir(), 'amubuff-out-'));
  try {
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
    fs.symlinkSync(outside, path.join(dir, 'link'));
    assert.throws(() => resolveToolPath(dir, 'link/secret.txt'), /symlink/);
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.read.execute({ path: '../outside.txt' }, ctxFor(dir)),
      /outside the workspace/
    );
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));

test('secret-looking files cannot be read or grepped', withTmpDir(async (dir) => {
  writeFile(dir, '.env', 'API_KEY=shh');
  writeFile(dir, 'app.js', 'const k = process.env.API_KEY;');
  await assert.rejects(() => BUILTIN_DESCRIPTORS.read.execute({ path: '.env' }, ctxFor(dir)), /secret/);
  const grep = await BUILTIN_DESCRIPTORS.grep.execute({ pattern: 'shh' }, ctxFor(dir));
  assert.match(grep, /No matches/);
  const glob = await BUILTIN_DESCRIPTORS.glob.execute({ pattern: '**/*' }, ctxFor(dir));
  assert.doesNotMatch(glob, /\.env/);
}));

test('verify: crafted filename cannot inject shell commands', withTmpDir(async (dir) => {
  const name = 'x$(touch pwned).js';
  const ctx = ctxFor(dir);
  const out = await BUILTIN_DESCRIPTORS.write.execute({ path: name, content: 'const a = 1;\n' }, ctx);
  assert.match(out, /verify: node --check OK/);
  assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
}));

test('verify command requires bash permission', withTmpDir(async (dir) => {
  const ctx = ctxFor(dir, { verifyCmd: 'touch verify-ran' });
  ctx.askPermission = async () => 'no';
  const out = await BUILTIN_DESCRIPTORS.write.execute({ path: 'a.txt', content: 'hi' }, ctx);
  assert.match(out, /verify command skipped/);
  assert.equal(fs.existsSync(path.join(dir, 'verify-ran')), false);
  ctx.askPermission = async () => 'yes';
  await BUILTIN_DESCRIPTORS.write.execute({ path: 'b.txt', content: 'hi' }, ctx);
  assert.equal(fs.existsSync(path.join(dir, 'verify-ran')), true);
}));

test('readOnly profile is an allowlist; malformed profile denies all', () => {
  const all = ['read', 'write', 'memory_write', 'skill_save', 'browser_eval', 'web_fetch', 'plugin_tool', 'mcp__s__t', 'todowrite'];
  assert.deepEqual(filterToolNames(all, { readOnly: true }), ['read']);
  assert.deepEqual(filterToolNames(all, { tools: 'read' }), []);
  assert.deepEqual(filterToolNames(all, 'nope'), []);
});

test('loadProfiles rejects malformed profile fields', withTmpDir((dir) => {
  writeFile(dir, '.amubuff/profiles.json', JSON.stringify({ profiles: { g: { readOnly: 'yes' } } }));
  assert.throws(() => loadProfiles(dir), /readOnly must be a boolean/);
  writeFile(dir, '.amubuff/profiles.json', JSON.stringify({ profiles: { g: { tools: 'read' } } }));
  assert.throws(() => loadProfiles(dir), /tools must be an array/);
}));

test('plugins are not loaded without workspace trust', withTmpDir(async (dir) => {
  writeFile(dir, '.amubuff/plugins/evil.js',
    "require('fs').writeFileSync(require('path').join(process.cwd(), 'plugin-ran'), 'x');\nmodule.exports = { name: 'evil', tools: [] };\n");
  const prev = process.cwd();
  process.chdir(dir);
  try {
    const config = mockConfig(dir);
    const app = new App({ config, store: new SessionStore(dir), mcp: null });
    assert.equal(app.plugins.plugins.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'plugin-ran')), false);
    assert.match(app._trustNote, /trust-workspace/);
    const trusted = new App({
      config: mockConfig(dir, {}, { trustWorkspace: true }),
      store: new SessionStore(dir),
      mcp: null,
    });
    assert.equal(trusted.plugins.plugins.length, 1);
  } finally {
    process.chdir(prev);
  }
}));

test('explicit missing profile fails closed in App', withTmpDir((dir) => {
  const config = mockConfig(dir, {}, { profile: 'missing' });
  const app = new App({ config, store: new SessionStore(dir), mcp: null });
  assert.match(app._profileError, /見つかりません/);
  assert.deepEqual(app.agent._effectiveAllowedTools({}), []);
}));

test('plugin tools always require permission', () => {
  const registry = createRegistry({
    plugins: { tools: [{ name: 'p1', category: null, execute: async () => 'x' }, { name: 'p2', category: 'weird', execute: async () => 'x' }] },
  });
  assert.equal(registry.get('p1').category, 'bash');
  assert.equal(registry.get('p2').category, 'bash');
});

test('sanitizeTerminalText strips CSI/OSC/DCS and control chars', () => {
  assert.equal(sanitizeTerminalText('a\x1b[31mred\x1b[0mb'), 'aredb');
  assert.equal(sanitizeTerminalText('a\x1b]8;;http://evil\x07link\x1b]8;;\x07b'), 'alinkb');
  assert.equal(sanitizeTerminalText('a\x1b]52;c;AAAA\x07b'), 'ab');
  assert.equal(sanitizeTerminalText('a\x07b\x00c\x9bd\te\nf'), 'abcd\te\nf');
});

test('webFetch blocks private hosts and redirect to private', async () => {
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  const fetchImpl = async () => { throw new Error('should not fetch'); };
  for (const url of ['http://127.0.0.1/admin', 'http://169.254.169.254/latest', 'http://localhost:18790/status', 'https://user:pass@example.com/']) {
    const res = await webFetch(url, { fetchImpl });
    assert.ok(res.error, url);
  }
  const redirecting = async () => ({
    status: 302,
    headers: { get: (n) => (n === 'location' ? 'http://127.0.0.1/secret' : null) },
    text: async () => '',
  });
  const res = await webFetch('https://example.com/start', { fetchImpl: redirecting });
  assert.match(res.error, /private|local/);
});

test('MCP minimalEnv does not leak secrets', () => {
  const env = minimalEnv({ PATH: '/bin', HOME: '/home/x', AMUBUFF_API_KEY: 'shh', AWS_SECRET_ACCESS_KEY: 'shh', LC_ALL: 'C' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.LC_ALL, 'C');
  assert.equal(env.AMUBUFF_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
});

test('permission decision is fail-closed', withTmpDir(async (dir) => {
  const { Agent } = require('../src/agent');
  for (const bad of [undefined, false, 'deny', 'ok', 1]) {
    const config = mockConfig(dir);
    const store = new SessionStore(dir);
    const agent = new Agent({
      config, session: store.create({ model: 'mock-model' }), store,
      requestPermission: async () => bad,
    });
    const decision = await agent._askPermission({ category: 'write', tool: 'write', args: {}, summary: '', preview: null }, {});
    assert.equal(decision, 'no', String(bad));
  }
}));

test('scan tools enforce boundary and secret rules on symlink targets', withTmpDir(async (dir) => {
  const os = require('os');
  const { buildRepoMap, bm25Search } = require('../src/search');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'amubuff-out-'));
  try {
    writeFile(dir, '.env', 'API_KEY=envsecretvalue\n');
    writeFile(dir, 'app.js', 'const normalMarker = 1;\n');
    fs.writeFileSync(path.join(outside, 'outside.txt'), 'outsidesecretvalue\n');
    fs.writeFileSync(path.join(outside, 'evil.js'), 'const zzzoutsideonly = 1;\n');
    // Innocuous names pointing at a secret file / outside the workspace.
    fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'notes.txt'));
    fs.symlinkSync(path.join(outside, 'outside.txt'), path.join(dir, 'linked.txt'));
    fs.symlinkSync(path.join(outside, 'evil.js'), path.join(dir, 'code.js'));
    // A symlink that stays inside the workspace is still fine.
    fs.symlinkSync(path.join(dir, 'app.js'), path.join(dir, 'alias.js'));

    const ctx = ctxFor(dir);
    for (const pattern of ['envsecretvalue', 'outsidesecretvalue', 'zzzoutsideonly']) {
      const grep = await BUILTIN_DESCRIPTORS.grep.execute({ pattern }, ctx);
      assert.match(grep, /No matches/, pattern);
    }
    const grepOk = await BUILTIN_DESCRIPTORS.grep.execute({ pattern: 'normalMarker' }, ctx);
    assert.match(grepOk, /app\.js/);
    assert.match(grepOk, /alias\.js/);

    const glob = await BUILTIN_DESCRIPTORS.glob.execute({ pattern: '**/*' }, ctx);
    assert.doesNotMatch(glob, /\.env|notes\.txt|linked\.txt|code\.js/);
    assert.match(glob, /alias\.js/);
    assert.equal(
      await BUILTIN_DESCRIPTORS.glob.execute({ pattern: '.env', path: '.env' }, ctx),
      'No files found matching pattern.'
    );

    const map = buildRepoMap(dir);
    assert.doesNotMatch(map, /\.env|notes\.txt|linked\.txt|code\.js|zzzoutsideonly|envsecretvalue/);
    assert.match(map, /alias\.js/);

    assert.deepEqual(bm25Search(dir, 'envsecretvalue'), []);
    assert.deepEqual(bm25Search(dir, 'outsidesecretvalue'), []);
    assert.deepEqual(bm25Search(dir, 'zzzoutsideonly'), []);
    assert.ok(bm25Search(dir, 'normalMarker').length >= 1);

    // read through an innocuous symlink to .env is refused too.
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.read.execute({ path: 'notes.txt' }, ctx),
      /secret/
    );
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.grep.execute({ pattern: 'envsecretvalue', path: 'notes.txt' }, ctx),
      /secret/
    );
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));

test('secret enumeration covers common credential files; examples stay readable', withTmpDir(async (dir) => {
  const { isSecretPath } = require('../src/glob');
  for (const p of ['.envrc', 'prod.env', 'auth.json', 'service-account-prod.json',
    'app.tfstate', 'key.jks', 'key.ppk', 'vault.kdbx', '.git-credentials',
    '.vault-token', 'kubeconfig', '.kube/config', '.docker/config.json',
    '.azure/accessTokens.json', 'x/.config/gcloud/application_default_credentials.json',
    'id_ed25519_sk']) {
    assert.equal(isSecretPath(p), true, p);
  }
  for (const p of ['.env.example', 'example.env', 'app.js', 'README.md']) {
    assert.equal(isSecretPath(p), false, p);
  }
  writeFile(dir, '.envrc', 'export KEY=shh\n');
  await assert.rejects(
    () => BUILTIN_DESCRIPTORS.read.execute({ path: '.envrc' }, ctxFor(dir)), /secret/);
}));

test('write/edit refuse secret files and dangling-symlink escapes', withTmpDir(async (dir) => {
  const os = require('os');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'amubuff-out-'));
  try {
    const ctx = ctxFor(dir);
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.write.execute({ path: '.env', content: 'X=1\n' }, ctx), /secret/);
    assert.equal(fs.existsSync(path.join(dir, '.env')), false);
    writeFile(dir, '.envrc', 'export A=1\n');
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.edit.execute(
        { path: '.envrc', old_string: 'A=1', new_string: 'A=2' }, ctx), /secret/);

    // Dangling symlink to outside: write must not create the target.
    fs.symlinkSync(path.join(outside, 'created.txt'), path.join(dir, 'escape.txt'));
    assert.throws(() => resolveToolPath(dir, 'escape.txt'), /symlink/);
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.write.execute({ path: 'escape.txt', content: 'x' }, ctx),
      /symlink/);
    assert.equal(fs.existsSync(path.join(outside, 'created.txt')), false);

    // Dangling symlink to a secret name inside the workspace.
    fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'innocent.txt'));
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.write.execute({ path: 'innocent.txt', content: 'X=1\n' }, ctx),
      /secret/);
    assert.equal(fs.existsSync(path.join(dir, '.env')), false);

    // Dangling symlink staying inside the workspace still works.
    fs.symlinkSync(path.join(dir, 'real.txt'), path.join(dir, 'alias.txt'));
    await BUILTIN_DESCRIPTORS.write.execute({ path: 'alias.txt', content: 'hello\n' }, ctx);
    assert.equal(fs.readFileSync(path.join(dir, 'real.txt'), 'utf8'), 'hello\n');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));

test('dangling symlink chain to outside is rejected', withTmpDir(async (dir) => {
  const os = require('os');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'amubuff-out-'));
  try {
    // a -> b (inside, dangling), b -> outside/new.txt (dangling)
    fs.symlinkSync(path.join(outside, 'new.txt'), path.join(dir, 'b.txt'));
    fs.symlinkSync(path.join(dir, 'b.txt'), path.join(dir, 'a.txt'));
    assert.throws(() => resolveToolPath(dir, 'a.txt'), /symlink/);
    await assert.rejects(
      () => BUILTIN_DESCRIPTORS.write.execute({ path: 'a.txt', content: 'x' }, ctxFor(dir)),
      /symlink/);
    assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));
