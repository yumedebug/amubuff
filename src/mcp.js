'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { VERSION } = require('./config');

const MCP_PROTOCOL_VERSION = '2024-11-05';
const MAX_TOOL_NAME = 64;

const ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR',
  'TZ', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
];
function minimalEnv(env) {
  const out = {};
  for (const key of ENV_ALLOWLIST) if (env && env[key] !== undefined) out[key] = env[key];
  for (const [key, value] of Object.entries(env || {})) {
    if (/^LC_/.test(key)) out[key] = value;
  }
  return out;
}

function sanitizeSegment(value) {
  const s = String(value || '').replace(/[^A-Za-z0-9_-]/g, '_');
  return s || 'x';
}

function qualifyToolName(serverName, toolName, usedNames) {
  const base = `mcp__${sanitizeSegment(serverName)}__${sanitizeSegment(toolName)}`;
  let name = base;
  if (name.length > MAX_TOOL_NAME) {
    const hash = crypto.createHash('sha1').update(base).digest('hex').slice(0, 8);
    name = base.slice(0, MAX_TOOL_NAME - 9) + '_' + hash;
  }
  if (usedNames.has(name)) {
    const hash = crypto.createHash('sha1').update(base + '\0' + usedNames.size).digest('hex').slice(0, 6);
    name = name.slice(0, MAX_TOOL_NAME - 7) + '_' + hash;
  }
  usedNames.add(name);
  return name;
}

function normalizeServerEntry(name, entry) {
  if (!entry || typeof entry !== 'object') return { error: 'server entry must be an object' };
  if (entry.enabled === false || entry.disabled === true) return { skip: true };
  const type = entry.type || entry.transport || 'stdio';
  if (!['local', 'stdio'].includes(String(type).toLowerCase())) {
    return { error: `unsupported transport "${type}" (only stdio is supported)` };
  }
  let command = entry.command;
  let args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  if (Array.isArray(command)) {
    args = [...command.slice(1).map(String), ...args];
    command = command[0];
  }
  if (typeof command !== 'string' || !command.trim()) return { error: 'command is required' };
  const rawEnv = entry.env || entry.environment || {};
  const env = {};
  if (rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)) {
    for (const [k, v] of Object.entries(rawEnv)) env[k] = String(v);
  }
  return {
    name,
    command: command.trim(),
    args,
    env,
    cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
  };
}

function parseMcpConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { servers: [], errors: [] };
    return { servers: [], errors: [`MCP設定を読めません: ${err.message}`] };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { servers: [], errors: [`MCP設定のJSONが不正です: ${err.message}`] };
  }
  let source = null;
  if (data && typeof data === 'object') {
    if (data.mcpServers && typeof data.mcpServers === 'object') source = data.mcpServers;
    else if (data.mcp && typeof data.mcp === 'object') source = data.mcp;
    else if (data.servers && typeof data.servers === 'object') source = data.servers;
  }
  if (!source) return { servers: [], errors: [] };
  const servers = [];
  const errors = [];
  for (const [name, entry] of Object.entries(source)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      errors.push(`MCPサーバー名 "${name}" は使用できません（英数字と _ . - のみ）`);
      continue;
    }
    const normalized = normalizeServerEntry(name, entry);
    if (normalized.skip) continue;
    if (normalized.error) {
      errors.push(`MCP "${name}": ${normalized.error}`);
      continue;
    }
    servers.push(normalized);
  }
  return { servers, errors };
}

class McpServerClient {
  constructor(server, options = {}) {
    this.server = server;
    this.cwd = options.cwd || process.cwd();
    this.timeoutMs = options.timeoutMs || 60000;
    this.initTimeoutMs = Math.min(this.timeoutMs, 20000);
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.tools = [];
    this.closed = false;
    this.debug = options.debug || (() => {});
  }

  _log(message) {
    this.debug(`[mcp:${this.server.name}] ${message}`);
  }

  _rejectAll(message) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      if (p.onAbort) p.signal && p.signal.removeEventListener('abort', p.onAbort);
      p.reject(new Error(message));
    }
    this.pending.clear();
  }

  _handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this._log(`ignoring non-JSON stdout line: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (p.onAbort && p.signal) p.signal.removeEventListener('abort', p.onAbort);
      if (msg.error) {
        const em = msg.error.message || JSON.stringify(msg.error);
        p.reject(new Error(em));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (msg.method && msg.id !== undefined) {
      // Server-to-client request. Support the minimal happy path.
      if (msg.method === 'ping') {
        this._write({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'roots/list') {
        this._write({ jsonrpc: '2.0', id: msg.id, result: { roots: [] } });
      } else {
        this._write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not supported by amubuff: ${msg.method}` },
        });
      }
    }
    // Server notifications (msg.method without id) are ignored.
  }

  _write(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch (err) {
      this._log(`write failed: ${err.message}`);
      return false;
    }
  }

  _request(method, params, options = {}) {
    if (this.closed) return Promise.reject(new Error(`MCP server "${this.server.name}" is closed`));
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs || this.timeoutMs;
    const signal = options.signal;
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new Error('Aborted'));
        return;
      }
      const entry = { resolve, reject, timer: null, signal, onAbort: null };
      entry.timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        if (signal && entry.onAbort) signal.removeEventListener('abort', entry.onAbort);
        reject(new Error(`MCP request timed out after ${timeoutMs} ms (${method})`));
      }, timeoutMs);
      if (entry.timer.unref) entry.timer.unref();
      if (signal) {
        entry.onAbort = () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          this._write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'aborted' } });
          reject(new Error('Aborted'));
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.pending.set(id, entry);
      const ok = this._write({ jsonrpc: '2.0', id, method, params: params || {} });
      if (!ok) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (signal && entry.onAbort) signal.removeEventListener('abort', entry.onAbort);
        reject(new Error(`Failed to write to MCP server "${this.server.name}"`));
      }
    });
  }

  async start() {
    const cwd = this.server.cwd ? path.resolve(this.cwd, this.server.cwd) : this.cwd;
    let child;
    try {
      child = spawn(this.server.command, this.server.args, {
        cwd,
        // Do not inherit the full environment (API keys etc.) into MCP
        // servers; pass a minimal allowlist plus explicitly configured env.
        env: { ...minimalEnv(process.env), ...this.server.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      throw new Error(`MCP "${this.server.name}" を起動できません: ${err.message}`);
    }
    this.child = child;
    const spawnError = new Promise((_, reject) => {
      child.once('error', (err) => reject(new Error(`MCP "${this.server.name}" の起動に失敗: ${err.message}`)));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.stdoutBuffer += chunk;
      if (this.stdoutBuffer.length > 8 * 1024 * 1024) {
        this.stdoutBuffer = '';
        this._log('stdout buffer overflow; discarding');
        return;
      }
      let idx;
      while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = this.stdoutBuffer.slice(0, idx);
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        this._handleLine(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    child.on('exit', (code, signal) => {
      this.closed = true;
      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-500)}` : '';
      this._rejectAll(`MCP server "${this.server.name}" exited (code=${code}, signal=${signal})${detail}`);
    });
    child.stdin.on('error', () => {
      // EPIPE is expected if the server exits; the exit handler reports it.
    });

    let init;
    try {
      init = await Promise.race([
        this._request(
          'initialize',
          {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'amubuff', version: VERSION },
          },
          { timeoutMs: this.initTimeoutMs }
        ),
        spawnError,
      ]);
    } catch (err) {
      this.stop();
      throw err;
    }
    this._log(`initialized (${(init && init.serverInfo && init.serverInfo.name) || 'unknown server'})`);
    this._write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      let result;
      try {
        result = await this._request('tools/list', cursor ? { cursor } : {}, { timeoutMs: this.initTimeoutMs });
      } catch (err) {
        this._log(`tools/list failed: ${err.message}`);
        break;
      }
      if (result && Array.isArray(result.tools)) {
        for (const t of result.tools) {
          if (!t || typeof t.name !== 'string' || !t.name) continue;
          tools.push({
            name: t.name,
            description: typeof t.description === 'string' ? t.description : '',
            inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
          });
        }
      }
      cursor = result && result.nextCursor;
      if (!cursor) break;
    }
    this.tools = tools;
    return { serverInfo: init && init.serverInfo, protocolVersion: init && init.protocolVersion, tools };
  }

  formatToolResult(result) {
    if (result === null || result === undefined) return '(empty result)';
    if (typeof result === 'string') return result;
    const parts = [];
    const content = result.content;
    if (Array.isArray(content)) {
      for (const item of content) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
        else if (item.type === 'image') parts.push(`[image${item.mimeType ? ' ' + item.mimeType : ''}]`);
        else if (item.type === 'audio') parts.push(`[audio${item.mimeType ? ' ' + item.mimeType : ''}]`);
        else if (item.type === 'resource' && item.resource) {
          const r = item.resource;
          parts.push(typeof r.text === 'string' ? r.text : `[resource ${r.uri || ''}]`);
        } else if (item.type === 'resource_link') parts.push(`[resource ${item.uri || item.name || ''}]`);
        else parts.push(JSON.stringify(item));
      }
    }
    if (parts.length === 0 && result.structuredContent !== undefined) {
      parts.push(JSON.stringify(result.structuredContent, null, 2));
    }
    if (parts.length === 0) parts.push(JSON.stringify(result));
    return parts.join('\n');
  }

  async callTool(name, args, options = {}) {
    const result = await this._request('tools/call', { name, arguments: args || {} }, options);
    const text = this.formatToolResult(result);
    if (result && result.isError) throw new Error(text || 'MCP tool returned an error');
    return text;
  }

  stop() {
    this.closed = true;
    this._rejectAll(`MCP server "${this.server.name}" stopped`);
    const child = this.child;
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {
      // ignore
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 500);
    if (t.unref) t.unref();
  }
}

class McpManager {
  constructor(options = {}) {
    this.configPath = options.configPath;
    this.cwd = options.cwd || process.cwd();
    this.timeoutMs = options.timeoutMs || 60000;
    this.debug = options.debug || (() => {});
    this.clients = new Map();
    this.descriptors = [];
    this.errors = [];
    this.notes = [];
    this.started = false;
    this.startPromise = null;
    this.usedNames = new Set();
  }

  _log(message) {
    this.debug(`[mcp] ${message}`);
  }

  getToolDescriptors() {
    return this.descriptors;
  }

  start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().catch((err) => {
      this.errors.push(`MCP初期化エラー: ${err.message}`);
      return this;
    });
    return this.startPromise;
  }

  async _start() {
    const { servers, errors } = parseMcpConfig(this.configPath);
    this.errors.push(...errors);
    if (servers.length === 0) {
      this.started = true;
      return this;
    }
    await Promise.all(
      servers.map(async (server) => {
        const client = new McpServerClient(server, { cwd: this.cwd, timeoutMs: this.timeoutMs, debug: this.debug });
        try {
          const info = await client.start();
          this.clients.set(server.name, client);
          for (const tool of client.tools) {
            const qualified = qualifyToolName(server.name, tool.name, this.usedNames);
            const serverName = server.name;
            const originalName = tool.name;
            this.descriptors.push({
              name: qualified,
              category: 'mcp',
              mcpServer: server.name,
              mcpTool: tool.name,
              description: `[MCP ${server.name}] ${tool.description || 'MCP tool ' + tool.name}`.slice(0, 1000),
              parameters: tool.inputSchema,
              summarize(args) {
                let s = '';
                try {
                  s = JSON.stringify(args || {});
                } catch {
                  s = '';
                }
                if (s.length > 100) s = s.slice(0, 97) + '...';
                return `${serverName}.${originalName}${s && s !== '{}' ? ' ' + s : ''}`;
              },
              async execute(args, ctx) {
                return client.callTool(originalName, args || {}, {
                  signal: ctx && ctx.signal,
                  timeoutMs: (ctx && ctx.config && ctx.config.mcpTimeoutMs) || 60000,
                });
              },
            });
          }
          this.notes.push(
            `MCP "${server.name}" 接続済み (${client.tools.length} tools${info.serverInfo && info.serverInfo.name ? ', ' + info.serverInfo.name : ''})`
          );
        } catch (err) {
          client.stop();
          this.errors.push(`MCP "${server.name}": ${err.message}`);
        }
      })
    );
    this.started = true;
    return this;
  }

  stop() {
    for (const client of this.clients.values()) client.stop();
    this.clients.clear();
  }
}

module.exports = {
  McpManager,
  McpServerClient,
  parseMcpConfig,
  minimalEnv,
  qualifyToolName,
  sanitizeSegment,
};
