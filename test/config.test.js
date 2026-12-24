'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  loadConfig,
  normalizeBaseUrl,
  providerFromBaseUrl,
  pricingForModel,
  loadInstructionFiles,
  loadCustomCommands,
  expandCustomCommand,
  parseFrontmatter,
  splitArgs,
  saveModelSetting,
  loadSettings,
  TOKENROUTER_BASE_URL,
  TOKENROUTER_IO_BASE_URL,
  MALIBU_BASE_URL,
} = require('../src/config');
const { withTmpDir, writeFile } = require('./helpers');

test('normalizeBaseUrl adds /v1, strips trailing slashes and chat/completions', () => {
  assert.equal(normalizeBaseUrl('https://api.tokenrouter.com'), 'https://api.tokenrouter.com/v1');
  assert.equal(normalizeBaseUrl('https://api.malibu.tech/v1/'), 'https://api.malibu.tech/v1');
  assert.equal(normalizeBaseUrl('api.example.com'), 'https://api.example.com/v1');
  assert.equal(normalizeBaseUrl('https://x.test/v1/chat/completions'), 'https://x.test/v1');
  assert.equal(normalizeBaseUrl('https://x.test/openai/v1/chat/completions'), 'https://x.test/openai/v1');
  assert.equal(normalizeBaseUrl(''), '');
  assert.throws(() => normalizeBaseUrl('http://[invalid'), /不正/);
});

test('providerFromBaseUrl recognises TokenRouter, Malibu and custom hosts', () => {
  assert.equal(providerFromBaseUrl('https://api.tokenrouter.com/v1'), 'TokenRouter');
  assert.equal(providerFromBaseUrl('https://api.tokenrouter.io/v1'), 'TokenRouter');
  assert.equal(providerFromBaseUrl('https://api.malibu.tech/v1'), 'Malibu');
  assert.equal(providerFromBaseUrl('https://bridge.example.com/v1'), 'bridge.example.com');
});

test('AMUBUFF_API_KEY prefix infers Malibu / TokenRouter base URLs', () => {
  const malibu = loadConfig({ cwd: '/tmp', env: { AMUBUFF_API_KEY: 'mp_testkey' }, args: {} });
  assert.equal(malibu.baseUrl, MALIBU_BASE_URL);
  assert.equal(malibu.provider, 'Malibu');
  assert.equal(malibu.apiKeySource, 'AMUBUFF_API_KEY');

  const tr = loadConfig({ cwd: '/tmp', env: { AMUBUFF_API_KEY: 'tr_testkey' }, args: {} });
  assert.equal(tr.baseUrl, TOKENROUTER_IO_BASE_URL);
  assert.equal(tr.provider, 'TokenRouter');

  const sk = loadConfig({ cwd: '/tmp', env: { AMUBUFF_API_KEY: 'sk-testkey' }, args: {} });
  assert.equal(sk.baseUrl, TOKENROUTER_BASE_URL);
  assert.equal(sk.provider, 'TokenRouter');
});

test('provider env fallbacks: TOKENROUTER_API_KEY and MALIBU_API_KEY', () => {
  const a = loadConfig({ cwd: '/tmp', env: { TOKENROUTER_API_KEY: 'sk-abc' }, args: {} });
  assert.equal(a.apiKey, 'sk-abc');
  assert.equal(a.apiKeySource, 'TOKENROUTER_API_KEY');
  assert.equal(a.baseUrl, TOKENROUTER_BASE_URL);

  const b = loadConfig({ cwd: '/tmp', env: { TOKENROUTER_API_KEY: 'tr_abc' }, args: {} });
  assert.equal(b.baseUrl, TOKENROUTER_IO_BASE_URL);

  const c = loadConfig({ cwd: '/tmp', env: { MALIBU_API_KEY: 'mp_abc' }, args: {} });
  assert.equal(c.apiKey, 'mp_abc');
  assert.equal(c.apiKeySource, 'MALIBU_API_KEY');
  assert.equal(c.baseUrl, MALIBU_BASE_URL);
});

test('explicit AMUBUFF_BASE_URL wins over inference and normalizes', () => {
  const cfg = loadConfig({
    cwd: '/tmp',
    env: { AMUBUFF_API_KEY: 'mp_abc', AMUBUFF_BASE_URL: 'https://custom.example.com' },
    args: {},
  });
  assert.equal(cfg.baseUrl, 'https://custom.example.com/v1');
  assert.equal(cfg.provider, 'custom.example.com');
});

test('real mode without any key has empty apiKey', () => {
  const cfg = loadConfig({ cwd: '/tmp', env: {}, args: {} });
  assert.equal(cfg.apiKey, '');
  assert.equal(cfg.mock, false);
});

test('mock mode needs no key and defaults to mock-model', () => {
  const cfg = loadConfig({ cwd: '/tmp', env: {}, args: { mock: true } });
  assert.equal(cfg.mock, true);
  assert.equal(cfg.model, 'mock-model');
  assert.equal(cfg.baseUrl, 'mock://local');
  assert.equal(cfg.provider, 'mock');
  assert.equal(cfg.pricing.input, 0);
  assert.equal(cfg.pricing.source, 'builtin');
  const viaEnv = loadConfig({ cwd: '/tmp', env: { AMUBUFF_MOCK: '1', AMUBUFF_MODEL: 'other' }, args: {} });
  assert.equal(viaEnv.mock, true);
  assert.equal(viaEnv.model, 'other');
});

test('model precedence: --model > AMUBUFF_MODEL > saved settings', withTmpDir((dir) => {
  saveModelSetting(dir, 'saved-model');
  assert.equal(loadSettings(dir).model, 'saved-model');
  assert.equal(loadConfig({ cwd: dir, env: { AMUBUFF_API_KEY: 'sk-x' }, args: {} }).model, 'saved-model');
  assert.equal(loadConfig({ cwd: dir, env: { AMUBUFF_API_KEY: 'sk-x', AMUBUFF_MODEL: 'env-model' }, args: {} }).model, 'env-model');
  assert.equal(
    loadConfig({ cwd: dir, env: { AMUBUFF_API_KEY: 'sk-x', AMUBUFF_MODEL: 'env-model' }, args: { model: 'cli-model' } }).model,
    'cli-model'
  );
  // Saved settings are not used in mock mode.
  assert.equal(loadConfig({ cwd: dir, env: {}, args: { mock: true } }).model, 'mock-model');
}));

test('numeric env settings are clamped', () => {
  const low = loadConfig({
    cwd: '/tmp',
    env: { AMUBUFF_API_KEY: 'sk-x', AMUBUFF_MAX_TURNS: '0', AMUBUFF_COMPACT_THRESHOLD: '0.01', AMUBUFF_CONTEXT_WINDOW: '10' },
    args: {},
  });
  assert.equal(low.maxTurns, 1);
  assert.equal(low.compactThreshold, 0.4);
  assert.equal(low.contextWindow, 4096);
  assert.ok(low.maxOutputTokens <= 2048, 'auto output budget should shrink for small context windows');
  const high = loadConfig({
    cwd: '/tmp',
    env: { AMUBUFF_API_KEY: 'sk-x', AMUBUFF_MAX_RETRIES: '99', AMUBUFF_MAX_OUTPUT_TOKENS: '999999' },
    args: {},
  });
  assert.equal(high.maxRetries, 5);
  assert.equal(high.maxOutputTokens, 200000);
});

test('pricing: env override wins; builtin lookup is case-insensitive; unknown is null', () => {
  const builtin = pricingForModel('openai/GPT-4o-mini', {});
  assert.equal(builtin.source, 'builtin');
  assert.equal(builtin.input, 0.15);
  assert.equal(builtin.output, 0.6);
  assert.equal(pricingForModel('totally-unknown-model-xyz', {}), null);
  const fromEnv = pricingForModel('gpt-4o', { AMUBUFF_INPUT_PRICE: '1.5', AMUBUFF_OUTPUT_PRICE: '6', AMUBUFF_CACHE_READ_PRICE: '0.3' });
  assert.deepEqual(fromEnv, { input: 1.5, output: 6, cacheRead: 0.3, source: 'env' });
  const cfg = loadConfig({ cwd: '/tmp', env: { AMUBUFF_API_KEY: 'sk-x', AMUBUFF_INPUT_PRICE: '2' }, args: {} });
  assert.equal(cfg.pricingFromEnv.input, 2);
  assert.equal(cfg.pricingFromEnv.output, 0);
});

test('instruction files: AGENTS.md and AMUBUFF.md are loaded in order, missing files skipped', withTmpDir((dir) => {
  assert.deepEqual(loadInstructionFiles(dir), []);
  writeFile(dir, 'AGENTS.md', '# Agents\nRule A\n');
  writeFile(dir, 'AMUBUFF.md', '# Amubuff\nRule B\n');
  writeFile(dir, 'OTHER.md', 'ignored\n');
  const files = loadInstructionFiles(dir);
  assert.deepEqual(files.map((f) => f.name), ['AGENTS.md', 'AMUBUFF.md']);
  assert.match(files[0].content, /Rule A/);
  assert.match(files[1].content, /Rule B/);
  const cfg = loadConfig({ cwd: dir, env: {}, args: { mock: true } });
  assert.equal(cfg.instructionFiles.length, 2);
}));

test('parseFrontmatter and splitArgs', () => {
  const parsed = parseFrontmatter('---\ndescription: Do a thing\nargument-hint: "<file>"\n---\nBody line\n');
  assert.equal(parsed.meta.description, 'Do a thing');
  assert.equal(parsed.meta['argument-hint'], '<file>');
  assert.equal(parsed.body, 'Body line');
  const plain = parseFrontmatter('just body');
  assert.deepEqual(plain.meta, {});
  assert.equal(plain.body, 'just body');
  assert.deepEqual(splitArgs('one "two three" \'four five\''), ['one', 'two three', 'four five']);
});

test('custom commands load from .amubuff/commands and expand placeholders', withTmpDir((dir) => {
  writeFile(
    dir,
    '.amubuff/commands/review-pr.md',
    '---\ndescription: Review a PR\nargument-hint: <number>\n---\nReview PR #$1. Full args: $ARGUMENTS\n'
  );
  writeFile(dir, '.amubuff/commands/append.md', 'Do something useful.');
  writeFile(dir, '.amubuff/commands/ignored.txt', 'not markdown');
  const cmds = loadCustomCommands(dir);
  assert.deepEqual(Array.from(cmds.keys()).sort(), ['append', 'review-pr']);
  assert.equal(cmds.get('review-pr').description, 'Review a PR');
  assert.equal(cmds.get('review-pr').argumentHint, '<number>');
  assert.equal(
    expandCustomCommand(cmds.get('review-pr').template, '42 extra'),
    'Review PR #42. Full args: 42 extra'
  );
  assert.equal(expandCustomCommand(cmds.get('append').template, 'with more context'), 'Do something useful.\n\nwith more context');
  assert.equal(expandCustomCommand('$1 and $2', 'a "b c"'), 'a and b c');
  assert.ok(loadConfig({ cwd: dir, env: {}, args: { mock: true } }).customCommands.has('review-pr'));
}));

test('MCP config path and skipMcp flags', withTmpDir((dir) => {
  const cfg = loadConfig({ cwd: dir, env: {}, args: { mock: true } });
  assert.equal(cfg.mcpConfigPath, path.join(dir, '.amubuff', 'mcp.json'));
  assert.equal(cfg.skipMcp, false);
  assert.equal(loadConfig({ cwd: dir, env: {}, args: { mock: true, noMcp: true } }).skipMcp, true);
  assert.equal(loadConfig({ cwd: dir, env: { AMUBUFF_NO_MCP: '1' }, args: { mock: true } }).skipMcp, true);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'bin', 'amubuff.js')));
}));
