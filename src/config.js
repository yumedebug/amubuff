'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const { version: VERSION } = require('../package.json');

const TOKENROUTER_BASE_URL = 'https://api.tokenrouter.com/v1';
const TOKENROUTER_IO_BASE_URL = 'https://api.tokenrouter.io/v1';
const MALIBU_BASE_URL = 'https://api.malibu.tech/v1';

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_MAX_TURNS = 50;
const DEFAULT_BASH_TIMEOUT_MS = 120000;
const DEFAULT_TOOL_OUTPUT_CHARS = 24000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300000;
const DEFAULT_MAX_RETRIES = 2;

// Prices are USD per 1M tokens. They are only a fallback estimate; live catalog
// or rate-card prices (when the provider exposes them) and the AMUBUFF_*_PRICE
// environment variables take precedence. Always verify with your provider.
const BUILTIN_PRICES = [
  ['gpt-4o-mini', 0.15, 0.6],
  ['gpt-4o', 2.5, 10],
  ['gpt-4.1-mini', 0.4, 1.6],
  ['gpt-4.1-nano', 0.1, 0.4],
  ['gpt-4.1', 2, 8],
  ['gpt-5-mini', 0.25, 2],
  ['gpt-5-nano', 0.05, 0.4],
  ['gpt-5', 1.25, 10],
  ['o4-mini', 1.1, 4.4],
  ['o3-mini', 1.1, 4.4],
  ['o3', 2, 8],
  ['claude-3-5-haiku', 0.8, 4],
  ['claude-3-5-sonnet', 3, 15],
  ['claude-haiku', 1, 5],
  ['claude-sonnet', 3, 15],
  ['claude-opus', 15, 75],
  ['gemini-2.5-flash', 0.3, 2.5],
  ['gemini-2.5-pro', 1.25, 10],
  ['gemini-2.0-flash', 0.1, 0.4],
  ['deepseek-reasoner', 0.55, 2.19],
  ['deepseek-chat', 0.27, 1.1],
  ['mock-model', 0, 0],
];

function envInt(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function envFloat(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function envBool(env, name) {
  const raw = String(env[name] || '').toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function normalizeBaseUrl(input) {
  let value = String(input || '').trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) value = 'https://' + value;
  value = value.replace(/\/+$/, '');
  value = value.replace(/\/chat\/completions$/i, '');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`AMUBUFF_BASE_URL が不正なURLです: ${input}`);
  }
  if (!url.pathname || url.pathname === '/') {
    url.pathname = '/v1';
  }
  return url.toString().replace(/\/+$/, '');
}

function providerFromBaseUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host.includes('malibu.tech')) return 'Malibu';
    if (host.includes('tokenrouter')) return 'TokenRouter';
    return host;
  } catch {
    return 'OpenAI-compatible';
  }
}

function inferBaseUrl(apiKey, explicitKeyName, env) {
  const explicit = normalizeBaseUrl(env.AMUBUFF_BASE_URL);
  if (explicit) return explicit;
  const key = String(apiKey || '');
  if (explicitKeyName === 'MALIBU_API_KEY') return MALIBU_BASE_URL;
  if (explicitKeyName === 'TOKENROUTER_API_KEY') {
    return key.startsWith('tr_') ? TOKENROUTER_IO_BASE_URL : TOKENROUTER_BASE_URL;
  }
  if (key.startsWith('mp_')) return MALIBU_BASE_URL;
  if (key.startsWith('tr_')) return TOKENROUTER_IO_BASE_URL;
  return TOKENROUTER_BASE_URL;
}

function isLocalBaseUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local');
  } catch {
    return false;
  }
}

function loadChannelsConfig(cwd, env) {
  const file = readJsonSafe(path.join(cwd, '.amubuff', 'channels.json'));
  const cfg = file && typeof file === 'object' ? { ...file } : {};
  // Environment variables fill in / override file values (secrets stay out of git).
  if (env.TELEGRAM_BOT_TOKEN) cfg.telegram = { ...(cfg.telegram || {}), token: env.TELEGRAM_BOT_TOKEN };
  if (env.DISCORD_WEBHOOK_URL) cfg.discord = { ...(cfg.discord || {}), webhookUrl: env.DISCORD_WEBHOOK_URL };
  if (env.DISCORD_PUBLIC_KEY) cfg.discord = { ...(cfg.discord || {}), publicKey: env.DISCORD_PUBLIC_KEY };
  if (env.SLACK_WEBHOOK_URL) cfg.slack = { ...(cfg.slack || {}), webhookUrl: env.SLACK_WEBHOOK_URL };
  if (env.SLACK_SIGNING_SECRET) cfg.slack = { ...(cfg.slack || {}), signingSecret: env.SLACK_SIGNING_SECRET };
  if (env.LINE_CHANNEL_ACCESS_TOKEN || env.LINE_CHANNEL_SECRET) {
    cfg.line = { ...(cfg.line || {}) };
    if (env.LINE_CHANNEL_ACCESS_TOKEN) cfg.line.channelAccessToken = env.LINE_CHANNEL_ACCESS_TOKEN;
    if (env.LINE_CHANNEL_SECRET) cfg.line.channelSecret = env.LINE_CHANNEL_SECRET;
  }
  return cfg;
}

function chooseApiKey(env) {
  if (env.AMUBUFF_API_KEY) return { key: env.AMUBUFF_API_KEY, name: 'AMUBUFF_API_KEY' };
  const base = String(env.AMUBUFF_BASE_URL || '').toLowerCase();
  const order = base.includes('malibu.tech')
    ? ['MALIBU_API_KEY', 'TOKENROUTER_API_KEY', 'OPENAI_API_KEY']
    : ['TOKENROUTER_API_KEY', 'MALIBU_API_KEY', 'OPENAI_API_KEY'];
  for (const name of order) {
    if (env[name]) return { key: env[name], name };
  }
  return { key: '', name: '' };
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function loadSettings(cwd) {
  const data = readJsonSafe(path.join(cwd, '.amubuff', 'settings.json'));
  return data && typeof data === 'object' ? data : {};
}

function saveModelSetting(cwd, model) {
  try {
    const dir = path.join(cwd, '.amubuff');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'settings.json');
    const current = readJsonSafe(file) || {};
    current.model = model;
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function pricingFromEnv(env) {
  const input = envFloat(env, 'AMUBUFF_INPUT_PRICE', null);
  const output = envFloat(env, 'AMUBUFF_OUTPUT_PRICE', null);
  const cacheRead = envFloat(env, 'AMUBUFF_CACHE_READ_PRICE', null);
  if (input === null && output === null && cacheRead === null) return null;
  return {
    input: input === null ? 0 : input,
    output: output === null ? 0 : output,
    cacheRead: cacheRead === null ? (input === null ? 0 : input) : cacheRead,
    source: 'env',
  };
}

function pricingForModel(model, env) {
  const fromEnv = pricingFromEnv(env);
  if (fromEnv) return fromEnv;
  const id = String(model || '').toLowerCase();
  let best = null;
  for (const [needle, input, output] of BUILTIN_PRICES) {
    if (id.includes(needle) && (!best || needle.length > best.needle.length)) {
      best = { needle, input, output };
    }
  }
  if (best) {
    return { input: best.input, output: best.output, cacheRead: best.input, source: 'builtin' };
  }
  return null;
}

function loadInstructionFiles(cwd) {
  const names = ['AGENTS.md', 'AMUBUFF.md'];
  const files = [];
  for (const name of names) {
    const file = path.join(cwd, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      let content = fs.readFileSync(file, 'utf8');
      const MAX = 64 * 1024;
      if (content.length > MAX) {
        content = content.slice(0, MAX) + `\n\n[... ${name} truncated at ${MAX} characters ...]`;
      }
      if (content.trim()) files.push({ name, path: file, content: content.trim() });
    } catch {
      // Missing or unreadable instruction files are simply skipped.
    }
  }
  return files;
}

function parseFrontmatter(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) return { meta: {}, body: text.trim() };
  const end = text.indexOf('\n---', 4);
  if (end === -1) return { meta: {}, body: text.trim() };
  const head = text.slice(4, end);
  const after = text.slice(end + 4).replace(/^[^\n]*\n?/, '');
  const meta = {};
  for (const line of head.split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    meta[m[1]] = value;
  }
  return { meta, body: after.trim() };
}

function splitArgs(input) {
  const args = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[++i];
      } else {
        cur += ch;
      }
      has = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) {
        args.push(cur);
        cur = '';
        has = false;
      }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) args.push(cur);
  return args;
}

function loadCustomCommands(cwd) {
  const dir = path.join(cwd, '.amubuff', 'commands');
  const commands = new Map();
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return commands;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const name = entry.name.slice(0, -3);
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    try {
      const raw = fs.readFileSync(path.join(dir, entry.name), 'utf8');
      const { meta, body } = parseFrontmatter(raw);
      if (!body) continue;
      commands.set(name, {
        name,
        description: meta.description || `カスタムコマンド (.amubuff/commands/${entry.name})`,
        argumentHint: meta['argument-hint'] || meta.argumentHint || '',
        template: body,
      });
    } catch {
      // Ignore broken command files; they are reported only when strictly needed.
    }
  }
  return commands;
}

function expandCustomCommand(template, rawArgs) {
  const args = splitArgs(String(rawArgs || '').trim());
  const hasPlaceholder = /\$(ARGUMENTS|[1-9])\b/.test(template);
  let out = template.replace(/\$ARGUMENTS\b/g, String(rawArgs || '').trim());
  out = out.replace(/\$([1-9])\b/g, (_, n) => args[Number(n) - 1] || '');
  if (!hasPlaceholder && rawArgs && rawArgs.trim()) {
    out = out.trimEnd() + '\n\n' + rawArgs.trim();
  }
  return out.trim();
}

function loadConfig({ cwd = process.cwd(), env = process.env, args = {} } = {}) {
  const mock = Boolean(args.mock) || envBool(env, 'AMUBUFF_MOCK');
  const settings = mock ? {} : loadSettings(cwd);

  let apiKey = '';
  let apiKeySource = '';
  let baseUrl = '';
  if (mock) {
    baseUrl = 'mock://local';
  } else {
    const chosen = chooseApiKey(env);
    apiKey = chosen.key;
    apiKeySource = chosen.name;
    baseUrl = inferBaseUrl(apiKey, apiKeySource, env);
  }

  const explicitModel = args.model || env.AMUBUFF_MODEL || '';
  let model;
  if (mock) {
    model = explicitModel || 'mock-model';
  } else {
    model = explicitModel || settings.model || '';
  }

  const contextWindowExplicit = Boolean(env.AMUBUFF_CONTEXT_WINDOW);
  const contextWindow = mock ? 32000 : envInt(env, 'AMUBUFF_CONTEXT_WINDOW', DEFAULT_CONTEXT_WINDOW, 4096, 4000000);
  let maxOutputTokens = envInt(env, 'AMUBUFF_MAX_OUTPUT_TOKENS', DEFAULT_MAX_OUTPUT_TOKENS, 256, 200000);
  if (!env.AMUBUFF_MAX_OUTPUT_TOKENS && maxOutputTokens > Math.floor(contextWindow / 2)) {
    // Small context windows cannot also reserve a huge default output budget.
    maxOutputTokens = Math.max(256, Math.floor(contextWindow / 2));
  }

  return {
    version: VERSION,
    cwd,
    home: os.homedir(),
    mock,
    apiKey,
    apiKeySource,
    baseUrl,
    provider: mock ? 'mock' : providerFromBaseUrl(baseUrl),
    model,
    explicitModel,
    modelOrigin: args.model ? 'cli' : env.AMUBUFF_MODEL ? 'env' : settings.model ? 'settings' : model ? 'default' : 'unset',
    contextWindow,
    contextWindowExplicit,
    maxOutputTokens,
    maxTurns: envInt(env, 'AMUBUFF_MAX_TURNS', DEFAULT_MAX_TURNS, 1, 200),
    subagentMaxTurns: envInt(env, 'AMUBUFF_SUBAGENT_MAX_TURNS', 16, 1, 60),
    bashTimeoutMs: envInt(env, 'AMUBUFF_BASH_TIMEOUT_MS', DEFAULT_BASH_TIMEOUT_MS, 1000, 3600000),
    toolOutputChars: envInt(env, 'AMUBUFF_TOOL_OUTPUT_CHARS', DEFAULT_TOOL_OUTPUT_CHARS, 1000, 400000),
    requestTimeoutMs: envInt(env, 'AMUBUFF_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, 5000, 3600000),
    mcpTimeoutMs: envInt(env, 'AMUBUFF_MCP_TIMEOUT_MS', 60000, 1000, 3600000),
    maxRetries: envInt(env, 'AMUBUFF_MAX_RETRIES', DEFAULT_MAX_RETRIES, 0, 5),
    compactThreshold: Math.min(0.8, Math.max(0.4, envFloat(env, 'AMUBUFF_COMPACT_THRESHOLD', 0.74))),
    pricing: pricingForModel(model, env),
    pricingFromEnv: pricingFromEnv(env),
    instructionFiles: loadInstructionFiles(cwd),
    customCommands: loadCustomCommands(cwd),
    mcpConfigPath: path.join(cwd, '.amubuff', 'mcp.json'),
    skipMcp: Boolean(args.noMcp) || envBool(env, 'AMUBUFF_NO_MCP'),
    savedModel: settings.model || '',
    debug: envBool(env, 'AMUBUFF_DEBUG'),
    // BYOK: local OpenAI-compatible servers (Ollama / llama.cpp) often need no key.
    noKey: envBool(env, 'AMUBUFF_NO_KEY') || isLocalBaseUrl(baseUrl),
    profileName: args.profile || env.AMUBUFF_PROFILE || '',
    // Workspace trust gates code execution from repo-local config
    // (.amubuff/plugins/*.js and .amubuff/mcp.json). Off by default so
    // opening an untrusted repo cannot run its code.
    trustWorkspace: Boolean(args.trustWorkspace) || envBool(env, 'AMUBUFF_TRUST_WORKSPACE'),
    allowOutsideWorkspace: envBool(env, 'AMUBUFF_ALLOW_OUTSIDE_WORKSPACE'),
    channels: loadChannelsConfig(cwd, env),
    gatewayToken: env.AMUBUFF_GATEWAY_TOKEN || '',
    daemonPort: envInt(env, 'AMUBUFF_DAEMON_PORT', 18790, 0, 65535),
    browserEndpoint: env.AMUBUFF_BROWSER_ENDPOINT || 'http://127.0.0.1:9222',
    verifyCmd: env.AMUBUFF_VERIFY_CMD || '',
    autoVerify: !envBool(env, 'AMUBUFF_NO_VERIFY'),
    env,
  };
}

module.exports = {
  VERSION,
  TOKENROUTER_BASE_URL,
  TOKENROUTER_IO_BASE_URL,
  MALIBU_BASE_URL,
  BUILTIN_PRICES,
  loadConfig,
  loadSettings,
  saveModelSetting,
  normalizeBaseUrl,
  providerFromBaseUrl,
  inferBaseUrl,
  pricingForModel,
  loadInstructionFiles,
  parseFrontmatter,
  loadCustomCommands,
  expandCustomCommand,
  splitArgs,
  envInt,
  envFloat,
  envBool,
  isLocalBaseUrl,
  loadChannelsConfig,
  readJsonSafe,
};
