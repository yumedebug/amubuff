'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, calls: 0, estimated: false };
}

function normalizeUsage(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0);
  const inputTokens = num(u.inputTokens ?? u.prompt_tokens);
  const outputTokens = num(u.outputTokens ?? u.completion_tokens);
  const cacheReadTokens = num(
    u.cacheReadTokens ?? u.cache_read_input_tokens ?? u.cached_tokens ?? (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens)
  );
  const totalTokens = num(u.totalTokens ?? u.total_tokens) || inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens,
    calls: num(u.calls),
    estimated: Boolean(u.estimated),
  };
}

function addUsage(target, delta) {
  const out = normalizeUsage(target);
  const d = normalizeUsage(delta);
  out.inputTokens += d.inputTokens;
  out.outputTokens += d.outputTokens;
  out.cacheReadTokens += d.cacheReadTokens;
  out.totalTokens += d.totalTokens || d.inputTokens + d.outputTokens;
  out.calls += d.calls;
  out.estimated = out.estimated || d.estimated;
  return out;
}

function makeSessionId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    now.getUTCFullYear() +
    pad(now.getUTCMonth() + 1) +
    pad(now.getUTCDate()) +
    '-' +
    pad(now.getUTCHours()) +
    pad(now.getUTCMinutes()) +
    pad(now.getUTCSeconds());
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

function deriveTitle(text) {
  const clean = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  return chars.length > 60 ? chars.slice(0, 59).join('') + '…' : clean;
}

function normalizeSession(raw, cwd) {
  const now = new Date().toISOString();
  const s = raw && typeof raw === 'object' ? raw : {};
  const messages = Array.isArray(s.messages)
    ? s.messages.filter((m) => m && typeof m === 'object' && typeof m.role === 'string')
    : [];
  const todos = Array.isArray(s.todos)
    ? s.todos
        .filter((t) => t && typeof t.content === 'string')
        .map((t) => ({
          content: t.content,
          status: ['pending', 'in_progress', 'completed'].includes(t.status) ? t.status : 'pending',
          ...(t.priority ? { priority: t.priority } : {}),
        }))
    : [];
  return {
    version: 1,
    id: typeof s.id === 'string' && /^[A-Za-z0-9_-]+$/.test(s.id) ? s.id : makeSessionId(),
    title: typeof s.title === 'string' ? s.title : '',
    createdAt: typeof s.createdAt === 'string' ? s.createdAt : now,
    updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : now,
    cwd: cwd || (typeof s.cwd === 'string' ? s.cwd : process.cwd()),
    model: typeof s.model === 'string' ? s.model : '',
    messages,
    usage: normalizeUsage(s.usage),
    todos,
    compactions: Number.isFinite(Number(s.compactions)) ? Number(s.compactions) : 0,
  };
}

class SessionStore {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.dir = options.dir || path.join(cwd, '.amubuff', 'sessions');
  }

  fileFor(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(id || ''))) throw new Error('Invalid session id');
    return path.join(this.dir, `${id}.json`);
  }

  create(init = {}) {
    const now = new Date().toISOString();
    return normalizeSession(
      {
        id: makeSessionId(),
        title: init.title || '',
        createdAt: now,
        updatedAt: now,
        cwd: this.cwd,
        model: init.model || '',
        messages: [],
        usage: emptyUsage(),
        todos: [],
        compactions: 0,
      },
      this.cwd
    );
  }

  save(session) {
    const normalized = normalizeSession(session, this.cwd);
    // Keep the identity of the messages array stable. The agent loop holds a
    // reference to it while persisting between turns; replacing the array would
    // make later pushes invisible to the session.
    const originalMessages = Array.isArray(session.messages) ? session.messages : null;
    Object.assign(session, normalized);
    if (originalMessages) {
      originalMessages.splice(0, originalMessages.length, ...normalized.messages);
      session.messages = originalMessages;
    }
    session.updatedAt = new Date().toISOString();
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this.fileFor(session.id);
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return session;
  }

  list() {
    let entries;
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const sessions = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.dir, entry.name), 'utf8'));
        sessions.push({
          id: raw.id || id,
          title: raw.title || '(無題)',
          createdAt: raw.createdAt || '',
          updatedAt: raw.updatedAt || raw.createdAt || '',
          model: raw.model || '',
          messageCount: Array.isArray(raw.messages) ? raw.messages.length : 0,
          totalTokens: normalizeUsage(raw.usage).totalTokens,
        });
      } catch {
        // Skip corrupt session files rather than breaking --resume.
      }
    }
    sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return sessions;
  }

  load(idOrPrefix) {
    const wanted = String(idOrPrefix || '');
    if (!wanted) throw new Error('Session id is required');
    try {
      const exact = this.fileFor(wanted);
      if (fs.existsSync(exact)) {
        const raw = JSON.parse(fs.readFileSync(exact, 'utf8'));
        return normalizeSession(raw, this.cwd);
      }
    } catch (err) {
      if (err && err.message === 'Invalid session id') throw err;
      // Fall through to prefix lookup / clearer error below.
    }
    const matches = this.list().filter((s) => s.id.startsWith(wanted));
    if (matches.length === 1) return this.load(matches[0].id);
    if (matches.length > 1) {
      throw new Error(`Session id "${wanted}" is ambiguous (${matches.map((m) => m.id).join(', ')})`);
    }
    throw new Error(`Session not found: ${wanted}`);
  }

  latest() {
    const all = this.list();
    return all.length ? this.load(all[0].id) : null;
  }
}

module.exports = {
  SessionStore,
  emptyUsage,
  normalizeUsage,
  addUsage,
  deriveTitle,
  makeSessionId,
  normalizeSession,
};
