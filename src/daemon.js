'use strict';

// Always-on daemon for amubuff: HTTP gateway + task queue + cron + inbox
// watcher + heartbeat, optionally wired to chat channels (src/channels.js).
//
// Zero dependencies (node:http / fs / path / os / crypto / child_process).
//
// The actual agent work is injected as runTask(text, meta) => Promise<string>;
// this module never calls an LLM itself, which keeps it unit-testable with a
// fake runTask and a random port (port: 0).
//
// Auth: when config.gatewayToken is set, every route (GET included)
// requires `Authorization: Bearer <token>`, except channel webhooks that
// carry their own verifiable authentication (LINE signature, Slack
// signing secret, Discord Ed25519 public key, Telegram secret token).
// A custom header the real service cannot send does not count.
// Without a token, only requests with a localhost Host header and a
// localhost/absent Origin are accepted, which blocks DNS-rebinding and
// cross-site requests from a browser. Do not expose it on a public
// interface without setting gatewayToken.
//
// NOTE: startDaemonProcess spawns `<binPath> daemon run`; the CLI subcommand
// itself is wired up outside this module. Real channel services are
// unverified; tests use fakes and a local HTTP server.

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const DEFAULT_PORT = 18790;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LOG_LINES = 500;
const CHANNEL_NAMES = ['telegram', 'discord', 'slack', 'line'];

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

const DAY_NAMES = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

function parseTimeOfDay(text, expr) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) throw new Error(`invalid time in cron expression: ${expr}`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error(`time out of range in cron expression: ${expr}`);
  return { hour, minute };
}

// Parse one cron field ("*", "*/15", "1,3", "9-17", "9-17/2") into a sorted
// array of allowed values. Names (jan, mon, ...) are accepted via `names`.
function parseCronField(field, min, max, names, expr) {
  const values = new Set();
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    let step = 1;
    if (stepPart !== undefined) {
      step = Number(stepPart);
      if (!Number.isInteger(step) || step < 1) {
        throw new Error(`invalid step in cron expression: ${expr}`);
      }
    }
    const resolve = (token) => {
      const lower = token.toLowerCase();
      if (names && lower in names) return names[lower];
      const n = Number(token);
      if (!Number.isInteger(n)) throw new Error(`invalid value in cron expression: ${expr}`);
      return n;
    };
    let lo;
    let hi;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      lo = resolve(a);
      hi = resolve(b);
    } else {
      lo = resolve(rangePart);
      hi = stepPart !== undefined ? max : lo;
    }
    if (lo < min || hi > max || lo > hi) {
      throw new Error(`value out of range in cron expression: ${expr}`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

const MONTH_NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

// Accepts 5-field cron ("分 時 日 月 曜日") plus friendly forms:
//   'every 30m' | 'every 2h' | 'daily 07:00' | 'weekly mon 09:00'
// Returns a plain object describing the schedule; throws on invalid input.
function parseCron(expr) {
  if (expr && typeof expr === 'object') return expr; // already parsed
  const text = String(expr ?? '').trim().toLowerCase();
  if (!text) throw new Error('empty cron expression');

  let m = /^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hour|hours)$/.exec(text);
  if (m) {
    const n = Number(m[1]);
    if (n < 1) throw new Error(`invalid interval in cron expression: ${expr}`);
    const intervalMinutes = m[2].startsWith('h') ? n * 60 : n;
    return { type: 'every', expr: text, intervalMinutes };
  }

  m = /^daily\s+(\d{1,2}:\d{2})$/.exec(text);
  if (m) {
    const { hour, minute } = parseTimeOfDay(m[1], expr);
    return { type: 'daily', expr: text, hour, minute };
  }

  m = /^weekly\s+([a-z]+)\s+(\d{1,2}:\d{2})$/.exec(text);
  if (m) {
    if (!(m[1] in DAY_NAMES)) throw new Error(`invalid weekday in cron expression: ${expr}`);
    const { hour, minute } = parseTimeOfDay(m[2], expr);
    return { type: 'weekly', expr: text, dayOfWeek: DAY_NAMES[m[1]], hour, minute };
  }

  const fields = text.split(/\s+/);
  if (fields.length !== 5) throw new Error(`invalid cron expression: ${expr}`);
  const [minute, hour, dayOfMonth, month, dayOfWeekRaw] = fields;
  // Day-of-week allows 0-7 where both 0 and 7 mean Sunday.
  const dow = parseCronField(dayOfWeekRaw, 0, 7, DAY_NAMES, expr)
    .map((v) => (v === 7 ? 0 : v));
  return {
    type: 'cron',
    expr: text,
    minute: parseCronField(minute, 0, 59, null, expr),
    hour: parseCronField(hour, 0, 23, null, expr),
    dayOfMonth: parseCronField(dayOfMonth, 1, 31, null, expr),
    month: parseCronField(month, 1, 12, MONTH_NAMES, expr),
    dayOfWeek: [...new Set(dow)].sort((a, b) => a - b),
    domRestricted: dayOfMonth !== '*',
    dowRestricted: dayOfWeekRaw !== '*',
  };
}

function cronMatches(expr, date = new Date()) {
  const schedule = parseCron(expr);
  const d = date instanceof Date ? date : new Date(date);
  switch (schedule.type) {
    case 'every': {
      const totalMinutes = d.getHours() * 60 + d.getMinutes();
      return totalMinutes % schedule.intervalMinutes === 0;
    }
    case 'daily':
      return d.getHours() === schedule.hour && d.getMinutes() === schedule.minute;
    case 'weekly':
      return d.getDay() === schedule.dayOfWeek
        && d.getHours() === schedule.hour
        && d.getMinutes() === schedule.minute;
    case 'cron': {
      if (!schedule.minute.includes(d.getMinutes())) return false;
      if (!schedule.hour.includes(d.getHours())) return false;
      if (!schedule.month.includes(d.getMonth() + 1)) return false;
      const domOk = schedule.dayOfMonth.includes(d.getDate());
      const dowOk = schedule.dayOfWeek.includes(d.getDay());
      // Standard cron semantics: when both day fields are restricted, either
      // one matching is enough; otherwise both must match (wildcards always do).
      if (schedule.domRestricted && schedule.dowRestricted) return domOk || dowOk;
      return domOk && dowOk;
    }
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function daemonPaths(home) {
  const dir = home
    || process.env.AMUBUFF_HOME
    || path.join(os.homedir(), '.config', 'amubuff');
  const workspaceDir = path.join(dir, 'workspace');
  return {
    dir,
    pidFile: path.join(dir, 'daemon.pid'),
    logFile: path.join(dir, 'daemon.log'),
    queueFile: path.join(dir, 'queue.json'),
    webhookSeenFile: path.join(dir, 'webhook-seen.json'),
    cronFile: path.join(dir, 'cron.json'),
    inboxDir: path.join(dir, 'inbox'),
    heartbeatFile: path.join(workspaceDir, 'HEARTBEAT.md'),
    workspaceDir,
  };
}

// ---------------------------------------------------------------------------
// Task queue (JSON-file backed)
// ---------------------------------------------------------------------------

let taskCounter = 0;

class TaskQueue {
  constructor({ file } = {}) {
    if (!file) throw new Error('TaskQueue requires { file }');
    this.file = file;
    this.tasks = this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const tasks = Array.isArray(parsed) ? parsed : parsed.tasks;
      return Array.isArray(tasks) ? tasks : [];
    } catch {
      return []; // missing or corrupt file: start empty rather than crash
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    // Queue may hold channel reply tokens: owner-only permissions.
    fs.writeFileSync(tmp, JSON.stringify({ tasks: this.tasks }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  add(text, source = 'manual', meta = {}) {
    taskCounter++;
    const task = {
      id: `${Date.now().toString(36)}-${taskCounter.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      text: String(text ?? ''),
      source: String(source || 'manual'),
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    // Channel routing identity, persisted with the task so sender-based
    // profile routes still apply if the daemon restarts before running
    // it. Only these two fields are taken from meta: a channel sender
    // must not be able to inject e.g. a profile name or auto-approve.
    if (meta && typeof meta.channel === 'string' && meta.channel) task.channel = meta.channel;
    if (meta && (typeof meta.sender === 'string' || typeof meta.sender === 'number')) {
      task.sender = meta.sender;
    }
    // Reply destination, persisted with the task so the answer still
    // reaches the originating channel if the daemon restarts before (or
    // while) the task runs. Only these fixed fields are taken, with
    // scalar values only, so a sender cannot inject arbitrary meta.
    if (meta && meta.reply && typeof meta.reply === 'object' && !Array.isArray(meta.reply)) {
      const reply = {};
      for (const key of ['channel', 'sender', 'chatId', 'replyToken', 'interactionToken', 'applicationId']) {
        const v = meta.reply[key];
        if (typeof v === 'string' || typeof v === 'number') reply[key] = v;
      }
      if (typeof reply.channel === 'string' && reply.channel) {
        task.reply = reply;
        task.replyPending = true;
      }
    }
    this.tasks.push(task);
    this._save();
    return { ...task };
  }

  list() {
    return this.tasks.map((t) => ({ ...t }));
  }

  get(id) {
    const task = this.tasks.find((t) => t.id === id);
    return task ? { ...task } : null;
  }

  nextPending() {
    const task = this.tasks.find((t) => t.status === 'pending');
    return task ? { ...task } : null;
  }

  _update(id, patch) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return null;
    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    this._save();
    return { ...task };
  }

  markRunning(id) {
    return this._update(id, { status: 'running', startedAt: new Date().toISOString() });
  }

  markDone(id, result) {
    return this._update(id, {
      status: 'done',
      result: result == null ? '' : String(result),
      finishedAt: new Date().toISOString(),
    });
  }

  markFailed(id, error) {
    return this._update(id, {
      status: 'failed',
      error: error && error.message ? error.message : String(error ?? 'unknown error'),
      finishedAt: new Date().toISOString(),
    });
  }

  clearReply(id) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task || !task.replyPending) return null;
    delete task.reply;
    task.replyPending = false;
    task.updatedAt = new Date().toISOString();
    this._save();
    return { ...task };
  }

  counts() {
    const counts = { total: this.tasks.length, pending: 0, running: 0, done: 0, failed: 0 };
    for (const t of this.tasks) {
      if (t.status in counts) counts[t.status]++;
    }
    return counts;
  }
}

// ---------------------------------------------------------------------------
// Control UI (single static page, no external assets)
// ---------------------------------------------------------------------------

function controlUiHtml() {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>amubuff daemon</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #101114; color: #e8e8ea; }
  main { max-width: 860px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 20px; } h2 { font-size: 15px; margin-top: 28px; color: #83c441; }
  pre { background: #1a1b1f; border: 1px solid #2c2d33; border-radius: 8px; padding: 12px;
        overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
  #chat-log { min-height: 160px; }
  form { display: flex; gap: 8px; margin-top: 12px; }
  input[type="text"], input[type="password"] { flex: 1; background: #1a1b1f; color: inherit;
        border: 1px solid #2c2d33; border-radius: 8px; padding: 10px; }
  button { background: #83c441; color: #101114; border: 0; border-radius: 8px;
        padding: 10px 18px; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .row { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
  .row label { font-size: 12px; color: #9a9ba3; }
</style>
</head>
<body>
<main>
  <h1>amubuff daemon</h1>
  <h2>状態</h2>
  <pre id="status">読み込み中…</pre>
  <h2>チャット</h2>
  <pre id="chat-log"></pre>
  <form id="chat-form">
    <input type="text" id="chat-input" placeholder="メッセージを入力" autocomplete="off">
    <button type="submit" id="chat-send">送信</button>
  </form>
  <div class="row">
    <label for="token">gateway token（必要な場合のみ）</label>
    <input type="password" id="token" autocomplete="off">
  </div>
  <h2>ログ</h2>
  <pre id="logs"></pre>
</main>
<script>
(function () {
  var statusEl = document.getElementById('status');
  var logsEl = document.getElementById('logs');
  var chatLog = document.getElementById('chat-log');
  var form = document.getElementById('chat-form');
  var input = document.getElementById('chat-input');
  var sendBtn = document.getElementById('chat-send');
  var tokenEl = document.getElementById('token');

  function appendChat(who, text) {
    chatLog.textContent += who + ': ' + text + '\\n';
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  function refresh() {
    var headers = {};
    if (tokenEl.value) headers['authorization'] = 'Bearer ' + tokenEl.value;
    fetch('/status', { headers: headers }).then(function (r) { return r.json(); }).then(function (data) {
      statusEl.textContent = JSON.stringify(data, null, 2);
    }).catch(function (err) { statusEl.textContent = '取得失敗: ' + err; });
    fetch('/api/logs', { headers: headers }).then(function (r) { return r.json(); }).then(function (data) {
      logsEl.textContent = (data.logs || []).join('\\n');
    }).catch(function () { /* keep previous logs */ });
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    input.value = '';
    appendChat('you', text);
    sendBtn.disabled = true;
    var headers = { 'content-type': 'application/json' };
    if (tokenEl.value) headers['authorization'] = 'Bearer ' + tokenEl.value;
    fetch('/api/chat', {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({ text: text })
    }).then(function (r) { return r.json(); }).then(function (data) {
      appendChat('amubuff', data.result != null ? data.result : (data.error || JSON.stringify(data)));
    }).catch(function (err) {
      appendChat('error', String(err));
    }).then(function () {
      sendBtn.disabled = false;
      refresh();
    });
  });

  refresh();
  setInterval(refresh, 5000);
})();
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

class Daemon {
  constructor({ cwd, home, runTask, channels = null, config = {}, log = null, now = null } = {}) {
    this.cwd = cwd || process.cwd();
    this.paths = daemonPaths(home);
    this.home = this.paths.dir;
    this.runTask = typeof runTask === 'function' ? runTask : async () => '';
    this.channels = channels;
    this.config = config || {};
    this._logFn = typeof log === 'function' ? log : null;
    this._now = typeof now === 'function' ? now : () => new Date();
    this.logs = [];
    this.queue = new TaskQueue({ file: this.paths.queueFile });
    this.server = null;
    this.port = null;
    this.host = null;
    this.startedAt = null;
    this.lastHeartbeatAt = null;
    this._timers = [];
    this._watcher = null;
    this._scanTimer = null;
    this._processing = null;
    this._cronFired = new Set();
    this._replyCallbacks = new Map();

    // If the caller handed us channels without an onMessage handler, route
    // inbound channel messages into the queue and reply on the same channel.
    if (this.channels && typeof this.channels.onMessage !== 'function') {
      this.channels.onMessage = (message) => this.handleChannelMessage(message);
    }
    // Persist webhook dedupe ids in the daemon home so a Discord/Slack
    // retry after a restart is not executed a second time.
    if (this.channels && typeof this.channels.setDedupeFile === 'function'
        && !this.channels.dedupeFile) {
      this.channels.setDedupeFile(this.paths.webhookSeenFile);
    }
  }

  nowDate() {
    const value = this._now();
    return value instanceof Date ? value : new Date(value);
  }

  log(message) {
    const line = `[${this.nowDate().toISOString()}] ${message}`;
    this.logs.push(line);
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    if (this._logFn) {
      try { this._logFn(line); } catch { /* ignore logger errors */ }
    }
    try {
      fs.mkdirSync(this.paths.dir, { recursive: true });
      fs.appendFileSync(this.paths.logFile, line + '\n', 'utf8');
    } catch { /* logging must never break the daemon */ }
  }

  // --- lifecycle -----------------------------------------------------------

  async start({ port = DEFAULT_PORT, host = DEFAULT_HOST, cronIntervalMs, inboxScanMs, heartbeatIntervalMs } = {}) {
    if (this.server) return { port: this.port, host: this.host };
    fs.mkdirSync(this.paths.inboxDir, { recursive: true });
    fs.mkdirSync(this.paths.workspaceDir, { recursive: true });

    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        this.log(`[daemon] request error: ${err && err.message ? err.message : err}`);
        if (!res.headersSent) this._sendJson(res, 500, { ok: false, error: 'internal error' });
      });
    });
    try {
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(port, host, resolve);
      });
    } catch (err) {
      this.server = null;
      if (err && err.code === 'EADDRINUSE') {
        const owner = findPortOwnerPid(port);
        throw new Error(`ポート ${host}:${port} は既に使用中です${owner ? ` (pid ${owner})` : ''}。既存のデーモンが稼働している可能性があります。amubuff daemon status / stop で確認してください`);
      }
      throw err;
    }
    const address = this.server.address();
    this.port = address && typeof address === 'object' ? address.port : port;
    this.host = host;
    this.startedAt = this.nowDate();

    try { writePidFile(this.paths, process.pid); } catch { /* pidfile is best-effort */ }

    // Inbox: fs.watch for immediacy plus a periodic scan as a safety net
    // (watch events are unreliable on some filesystems).
    try {
      this._watcher = fs.watch(this.paths.inboxDir, () => {
        clearTimeout(this._scanTimer);
        this._scanTimer = setTimeout(() => this._safeScanInbox(), 100);
        if (this._scanTimer.unref) this._scanTimer.unref();
      });
    } catch (err) {
      this.log(`[daemon] inbox watch failed: ${err && err.message ? err.message : err}`);
    }
    this._safeScanInbox();

    const every = (ms, fn) => {
      if (!ms || ms <= 0) return;
      const timer = setInterval(fn, ms);
      if (timer.unref) timer.unref();
      this._timers.push(timer);
    };
    every(inboxScanMs ?? this.config.inboxScanMs ?? 5000, () => this._safeScanInbox());
    every(cronIntervalMs ?? this.config.cronIntervalMs ?? 20000, () => {
      try { this.cronTick(); } catch (err) { this.log(`[daemon] cron error: ${err.message}`); }
    });
    every(heartbeatIntervalMs ?? this.config.heartbeatIntervalMs ?? 30 * 60 * 1000, () => {
      this.heartbeatOnce().catch((err) => this.log(`[daemon] heartbeat error: ${err.message}`));
    });

    if (this.channels && this.channels.isEnabled && this.channels.isEnabled('telegram')
        && this.config.telegramPolling !== false) {
      this.channels.startTelegramPolling();
    }

    this.log(`[daemon] listening on http://${host}:${this.port} (cwd=${this.cwd})`);
    // Drain anything left pending from a previous run.
    this._kickQueue();
    return { port: this.port, host: this.host };
  }

  async stop() {
    for (const timer of this._timers) clearInterval(timer);
    this._timers = [];
    clearTimeout(this._scanTimer);
    if (this._watcher) {
      try { this._watcher.close(); } catch { /* ignore */ }
      this._watcher = null;
    }
    if (this.channels && typeof this.channels.stopTelegramPolling === 'function') {
      await this.channels.stopTelegramPolling();
    }
    if (this.server) {
      const server = this.server;
      this.server = null;
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    removePidFileIfMatches(this.paths, process.pid);
    this.log('[daemon] stopped');
  }

  // --- status --------------------------------------------------------------

  cronJobs() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.paths.cronFile, 'utf8'));
      const jobs = Array.isArray(parsed) ? parsed : parsed.jobs;
      return Array.isArray(jobs) ? jobs : [];
    } catch {
      return [];
    }
  }

  status() {
    const counts = this.queue.counts();
    const enabled = this.channels && typeof this.channels.enabledChannels === 'function'
      ? this.channels.enabledChannels()
      : [];
    const channelState = {};
    for (const name of CHANNEL_NAMES) channelState[name] = enabled.includes(name);
    const uptimeMs = this.startedAt ? Math.max(0, this.nowDate() - this.startedAt) : 0;
    return {
      ok: true,
      running: Boolean(this.server),
      pid: process.pid,
      host: this.host,
      port: this.port,
      cwd: this.cwd,
      home: this.home,
      startedAt: this.startedAt ? this.startedAt.toISOString() : null,
      uptimeMs,
      uptimeSec: Math.floor(uptimeMs / 1000),
      queue: counts,
      queueCount: counts.pending,
      cron: this.cronJobs(),
      channels: channelState,
      enabledChannels: enabled,
      lastHeartbeatAt: this.lastHeartbeatAt ? this.lastHeartbeatAt.toISOString() : null,
    };
  }

  // --- queue processing ----------------------------------------------------

  enqueue(text, source = 'manual', replyCallback = null, meta = {}) {
    const task = this.queue.add(text, source, meta);
    if (replyCallback) this._replyCallbacks.set(task.id, replyCallback);
    this._kickQueue();
    return task;
  }

  _kickQueue() {
    this.processQueue().catch((err) => {
      this.log(`[daemon] queue error: ${err && err.message ? err.message : err}`);
    });
  }

  // Runs pending tasks one at a time, in order. Concurrent calls share the
  // same in-flight promise.
  processQueue() {
    if (this._processing) return this._processing;
    this._processing = (async () => {
      // Replies left pending by a previous run (task finished, daemon
      // died before/while replying) go out before new work.
      for (const task of this.queue.list()) {
        if (task.replyPending && (task.status === 'done' || task.status === 'failed')) {
          await this._deliverReply(
            task.id,
            task.status === 'done' ? (task.result || '') : null,
            task.status === 'failed' ? new Error(task.error || 'unknown error') : null,
          );
        }
      }
      for (;;) {
        const task = this.queue.nextPending();
        if (!task) break;
        this.queue.markRunning(task.id);
        try {
          const result = await this.runTask(task.text, {
            source: task.source,
            taskId: task.id,
            // Sender identity for profile routing (routes in profiles.json).
            ...(task.channel !== undefined ? { channel: task.channel } : {}),
            ...(task.sender !== undefined ? { sender: task.sender } : {}),
          });
          const text = result == null ? '' : String(result);
          this.queue.markDone(task.id, text);
          this.log(`[daemon] task ${task.id} done (${task.source})`);
          await this._deliverReply(task.id, text, null);
        } catch (err) {
          this.queue.markFailed(task.id, err);
          this.log(`[daemon] task ${task.id} failed: ${err && err.message ? err.message : err}`);
          await this._deliverReply(task.id, null, err);
        }
      }
    })().finally(() => {
      this._processing = null;
    });
    return this._processing;
  }

  async _deliverReply(taskId, result, error) {
    const callback = this._replyCallbacks.get(taskId);
    this._replyCallbacks.delete(taskId);
    try {
      if (callback) {
        const sent = await callback(result, error);
        if (sent && sent.ok === false) throw new Error(sent.error || 'reply failed');
      } else {
        // No in-memory callback (daemon restarted): use the persisted
        // reply destination from the queue file.
        const task = this.queue.get(taskId);
        if (!task || !task.replyPending || !task.reply) return;
        if (!this.channels || typeof this.channels.reply !== 'function') return;
        const text = error
          ? `エラー: ${error && error.message ? error.message : error}`
          : (result || '(no response)');
        const sent = await this.channels.reply(task.reply, text);
        if (sent && sent.ok === false) throw new Error(sent.error || 'reply failed');
      }
    } catch (err) {
      this.log(`[daemon] reply failed: ${err && err.message ? err.message : err}`);
      return; // keep replyPending so a later run can retry delivery
    }
    this.queue.clearReply(taskId);
  }

  // Inbound chat-channel message: queue it, then answer on the same channel.
  handleChannelMessage(message) {
    const source = `channel:${message.channel}`;
    this.enqueue(message.text, source, async (result, error) => {
      if (!this.channels || typeof this.channels.reply !== 'function') return;
      const text = error
        ? `エラー: ${error && error.message ? error.message : error}`
        : (result || '(no response)');
      return this.channels.reply(message, text);
    }, {
      channel: message.channel,
      sender: message.sender,
      reply: {
        channel: message.channel,
        sender: message.sender,
        chatId: message.chatId,
        replyToken: message.replyToken,
        interactionToken: message.interactionToken,
        applicationId: message.applicationId,
      },
    });
    return { ok: true };
  }

  // --- cron / inbox / heartbeat --------------------------------------------

  cronTick(date = this.nowDate()) {
    const added = [];
    const minuteKey = [
      date.getFullYear(), date.getMonth() + 1, date.getDate(),
      date.getHours(), date.getMinutes(),
    ].join('-');
    for (const job of this.cronJobs()) {
      if (!job || job.enabled === false) continue;
      const schedule = job.schedule ?? job.cron ?? job.expr;
      const prompt = job.prompt ?? job.text;
      if (!schedule || !prompt) continue;
      let matches = false;
      try {
        matches = cronMatches(schedule, date);
      } catch (err) {
        this.log(`[daemon] invalid cron schedule for job ${job.id || '?'}: ${err.message}`);
        continue;
      }
      if (!matches) continue;
      const key = `${job.id || schedule}@${minuteKey}`;
      if (this._cronFired.has(key)) continue; // same minute: fire once
      this._cronFired.add(key);
      if (this._cronFired.size > 5000) this._cronFired.clear();
      added.push(this.enqueue(prompt, `cron:${job.id || schedule}`));
      this.log(`[daemon] cron job ${job.id || schedule} queued`);
    }
    return added;
  }

  _safeScanInbox() {
    try {
      this.scanInbox();
    } catch (err) {
      this.log(`[daemon] inbox scan error: ${err && err.message ? err.message : err}`);
    }
  }

  scanInbox() {
    const added = [];
    fs.mkdirSync(this.paths.inboxDir, { recursive: true });
    const doneDir = path.join(this.paths.inboxDir, 'done');
    const files = fs.readdirSync(this.paths.inboxDir)
      .filter((name) => name.toLowerCase().endsWith('.md'))
      .sort();
    for (const name of files) {
      const file = path.join(this.paths.inboxDir, name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (content.trim()) {
        added.push(this.enqueue(content, `inbox:${name}`));
        this.log(`[daemon] inbox task queued from ${name}`);
      }
      fs.mkdirSync(doneDir, { recursive: true });
      let dest = path.join(doneDir, name);
      if (fs.existsSync(dest)) {
        const ext = path.extname(name);
        dest = path.join(doneDir, `${path.basename(name, ext)}-${Date.now()}${ext}`);
      }
      fs.renameSync(file, dest);
    }
    return added;
  }

  async heartbeatOnce() {
    this.lastHeartbeatAt = this.nowDate();
    let raw = '';
    try {
      raw = fs.readFileSync(this.paths.heartbeatFile, 'utf8');
    } catch {
      return { ok: true, skipped: true, reason: 'no HEARTBEAT.md' };
    }
    // Ignore HTML comments and heading-only lines so a template file with
    // just instructions does not trigger work.
    const content = raw
      .replace(/<!--[\s\S]*?-->/g, '')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n')
      .trim();
    if (!content) return { ok: true, skipped: true, reason: 'empty' };
    const result = await this.runTask(content, { source: 'heartbeat' });
    const text = result == null ? '' : String(result);
    if (text.includes('HEARTBEAT_OK')) {
      this.log('[daemon] heartbeat ok');
      return { ok: true, quiet: true, result: text };
    }
    this.log(`[daemon] heartbeat: ${text}`);
    return { ok: true, quiet: false, result: text };
  }

  // --- HTTP ----------------------------------------------------------------

  _sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  _readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  _isLocalRequest(req) {
    const host = String(req.headers.host || '').toLowerCase();
    const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) return false;
    const origin = req.headers.origin;
    if (origin) {
      try {
        const o = new URL(origin);
        if (!['127.0.0.1', 'localhost', '::1'].includes(o.hostname.toLowerCase())) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  _authorized(req) {
    const token = this.config.gatewayToken;
    if (!token) return this._isLocalRequest(req);
    const header = req.headers.authorization || '';
    const expected = Buffer.from(`Bearer ${token}`, 'utf8');
    const actual = Buffer.from(header, 'utf8');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  async _handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (req.method === 'GET') {
      // The control UI shell itself contains no data; API GETs require auth.
      if (pathname !== '/' && !this._authorized(req)) {
        return this._sendJson(res, 401, { ok: false, error: 'unauthorized' });
      }
      if (pathname === '/') {
        const html = controlUiHtml();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }
      if (pathname === '/status') return this._sendJson(res, 200, this.status());
      if (pathname === '/api/tasks') return this._sendJson(res, 200, { ok: true, tasks: this.queue.list() });
      if (pathname === '/api/logs') return this._sendJson(res, 200, { ok: true, logs: [...this.logs] });
      return this._sendJson(res, 404, { ok: false, error: 'not found' });
    }

    if (req.method !== 'POST') {
      return this._sendJson(res, 405, { ok: false, error: 'method not allowed' });
    }

    const channelMatch = /^\/channels\/(telegram|discord|slack|line)$/.exec(pathname);
    // Channel webhooks from external services cannot send the gateway
    // token; they are allowed past it only when the channel itself is
    // authenticated with a scheme the real service actually sends (LINE /
    // Slack / Discord signatures, Telegram secret token; verified in
    // Channels.handleWebhook). Everything else requires authorization,
    // so an unauthenticated Discord/Slack endpoint fails closed.
    const channelAuthed = channelMatch && this.channels
      && typeof this.channels.hasWebhookAuth === 'function'
      && this.channels.hasWebhookAuth(channelMatch[1]);
    if (!channelAuthed && !this._authorized(req)) {
      const hint = channelMatch && (channelMatch[1] === 'slack' || channelMatch[1] === 'discord')
        ? `${channelMatch[1]} webhook requires signature verification: set ${channelMatch[1] === 'slack' ? 'SLACK_SIGNING_SECRET' : 'DISCORD_PUBLIC_KEY'} (webhookSecret alone is not accepted)`
        : undefined;
      return this._sendJson(res, 401, { ok: false, error: 'unauthorized', ...(hint ? { hint } : {}) });
    }

    const rawBody = await this._readBody(req);

    if (channelMatch) {
      if (!this.channels || typeof this.channels.handleWebhook !== 'function') {
        return this._sendJson(res, 503, { ok: false, error: 'channels not configured' });
      }
      const result = await this.channels.handleWebhook(channelMatch[1], {
        headers: req.headers,
        rawBody,
      });
      const status = result.ok ? 200 : (result.error === 'invalid signature' ? 401 : 400);
      // Slack url_verification and Discord interaction acks require a
      // specific response body instead of our { ok, handled } shape.
      if (result.response !== undefined) return this._sendJson(res, status, result.response);
      return this._sendJson(res, status, result);
    }

    let body = {};
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return this._sendJson(res, 400, { ok: false, error: 'invalid JSON' });
      }
    }

    if (pathname === '/api/chat') {
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text) return this._sendJson(res, 400, { ok: false, error: 'text is required' });
      try {
        const result = await this.runTask(text, { source: 'chat' });
        return this._sendJson(res, 200, { ok: true, result: result == null ? '' : String(result) });
      } catch (err) {
        return this._sendJson(res, 500, {
          ok: false,
          error: err && err.message ? err.message : String(err),
        });
      }
    }

    if (pathname === '/message') {
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text) return this._sendJson(res, 400, { ok: false, error: 'text is required' });
      const task = this.enqueue(text, body.source || 'message');
      return this._sendJson(res, 202, { ok: true, task });
    }

    if (pathname === '/webhook') {
      const text = typeof body.text === 'string' && body.text
        ? body.text
        : (typeof body.message === 'string' && body.message
          ? body.message
          : JSON.stringify(body));
      const task = this.enqueue(text, 'webhook');
      return this._sendJson(res, 202, { ok: true, task });
    }

    return this._sendJson(res, 404, { ok: false, error: 'not found' });
  }
}

// ---------------------------------------------------------------------------
// Process management
// ---------------------------------------------------------------------------

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return Boolean(err && err.code === 'EPERM'); }
}

function writePidFile(paths, pid) {
  fs.mkdirSync(paths.dir, { recursive: true });
  const tmp = `${paths.pidFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, String(pid) + '\n', 'utf8');
  fs.renameSync(tmp, paths.pidFile);
}

function removePidFileIfMatches(paths, pid) {
  try {
    if (readPid(paths) === pid) fs.unlinkSync(paths.pidFile);
  } catch { /* ignore */ }
}

function readPid(paths) {
  try {
    const pid = Number(fs.readFileSync(paths.pidFile, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// Command line of a pid on Linux, '' when unavailable.
function processCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
  } catch { return ''; }
}

function looksLikeDaemon(pid) {
  const cmd = processCmdline(pid);
  if (!cmd) return null; // cannot tell (non-Linux / raced exit)
  return /amubuff/.test(cmd) && /\bdaemon\b/.test(cmd) && /\brun\b/.test(cmd);
}

// Pids of amubuff daemon processes found by scanning /proc (Linux).
function findDaemonPids() {
  const pids = [];
  let entries;
  try { entries = fs.readdirSync('/proc'); } catch { return pids; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (looksLikeDaemon(pid)) pids.push(pid);
  }
  return pids;
}

// Pid listening on a TCP port, via /proc/net/tcp{,6} + fd scan, then ss.
function findPortOwnerPid(port) {
  if (!port) return null;
  const hexPort = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const local = cols[1] || '';
      const state = cols[3];
      if (state === '0A' && local.endsWith(':' + hexPort)) inodes.add(cols[9]);
    }
  }
  if (inodes.size) {
    let entries = [];
    try { entries = fs.readdirSync('/proc'); } catch { /* ignore */ }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === process.pid) continue;
      let fds = [];
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let target = '';
        try { target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        const m = /^socket:\[(\d+)\]$/.exec(target);
        if (m && inodes.has(m[1])) return pid;
      }
    }
  }
  try {
    const out = execFileSync('ss', ['-ltnp'], { encoding: 'utf8', timeout: 3000 });
    for (const line of out.split('\n')) {
      if (!line.includes(':' + port)) continue;
      const m = /pid=(\d+)/.exec(line);
      if (m) return Number(m[1]);
    }
  } catch { /* ss unavailable */ }
  return null;
}

function probeDaemon({ port = DEFAULT_PORT, host = DEFAULT_HOST, timeoutMs = 800 } = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/status', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(data && data.ok && data.running ? data : null);
        } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Resolve the real daemon state: pidfile, /status probe, port owner and
// process scan are cross-checked so a stale/overwritten pidfile cannot hide
// a live daemon (the old bug: start overwrote the pidfile, the new child
// died on EADDRINUSE, and status/stop then missed the surviving daemon).
async function resolveDaemon({ home, port = DEFAULT_PORT, host = DEFAULT_HOST } = {}) {
  const paths = daemonPaths(home);
  const pidFromFile = readPid(paths);
  const probed = port ? await probeDaemon({ port, host }) : null;
  const portOwner = port ? findPortOwnerPid(port) : null;
  const scanned = findDaemonPids();

  const candidates = new Set();
  if (probed && probed.pid) candidates.add(probed.pid);
  if (portOwner && looksLikeDaemon(portOwner) !== false) candidates.add(portOwner);
  for (const pid of scanned) candidates.add(pid);
  if (pidFromFile && isAlive(pidFromFile) && looksLikeDaemon(pidFromFile) !== false) {
    // Only trust the pidfile alone when nothing else contradicts it; a live
    // pid whose cmdline is clearly not a daemon is pid reuse, not a daemon.
    if (looksLikeDaemon(pidFromFile) || (!probed && !portOwner && scanned.length === 0)) {
      candidates.add(pidFromFile);
    }
  }
  const pids = [...candidates].filter((pid) => pid !== process.pid && isAlive(pid));

  if (pids.length) {
    const pid = (probed && pids.includes(probed.pid)) ? probed.pid : pids[0];
    if (pidFromFile !== pid) {
      try { writePidFile(paths, pid); } catch { /* best-effort */ }
    }
    return { running: true, pid, pids, paths, probed, portOwner };
  }
  // Nobody home: drop a stale pidfile so it cannot mislead later.
  if (pidFromFile && !isAlive(pidFromFile)) removePidFileIfMatches(paths, pidFromFile);
  return { running: false, pid: null, pids: [], paths, probed, portOwner };
}

// Synchronous status for existing callers: pidfile + port owner + /proc scan
// (no HTTP probe). Repairs the pidfile when it points at the wrong pid.
function daemonStatus({ home, port = DEFAULT_PORT } = {}) {
  const paths = daemonPaths(home);
  const pidFromFile = readPid(paths);
  const portOwner = port ? findPortOwnerPid(port) : null;
  const scanned = findDaemonPids();
  const candidates = new Set();
  if (portOwner && looksLikeDaemon(portOwner) !== false) candidates.add(portOwner);
  for (const pid of scanned) candidates.add(pid);
  if (pidFromFile && isAlive(pidFromFile)
      && (looksLikeDaemon(pidFromFile) || (!portOwner && scanned.length === 0))) {
    candidates.add(pidFromFile);
  }
  const pids = [...candidates].filter((pid) => pid !== process.pid && isAlive(pid));
  if (pids.length) {
    const pid = pids[0];
    if (pidFromFile !== pid) {
      try { writePidFile(paths, pid); } catch { /* best-effort */ }
    }
    return { running: true, pid, pids };
  }
  if (pidFromFile && !isAlive(pidFromFile)) removePidFileIfMatches(paths, pidFromFile);
  return { running: false, pid: null, pids: [] };
}

async function startDaemonProcess({ home, cwd, binPath, port = DEFAULT_PORT, host = DEFAULT_HOST, waitMs = 6000 } = {}) {
  const paths = daemonPaths(home);
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.mkdirSync(paths.inboxDir, { recursive: true });
  fs.mkdirSync(paths.workspaceDir, { recursive: true });

  const existing = await resolveDaemon({ home, port, host });
  if (existing.running) {
    return { ok: true, alreadyRunning: true, pid: existing.pid, pids: existing.pids, paths };
  }
  if (existing.portOwner && isAlive(existing.portOwner)) {
    return {
      ok: false, pid: null, paths,
      error: `ポート ${host}:${port} は別のプロセス (pid ${existing.portOwner}) が使用中です`,
    };
  }

  const bin = binPath || path.join(__dirname, '..', 'bin', 'amubuff.js');
  const logFd = fs.openSync(paths.logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, [bin, 'daemon', 'run'], {
      cwd: cwd || process.cwd(),
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env, AMUBUFF_HOME: paths.dir, AMUBUFF_DAEMON_PORT: String(port) },
    });
  } finally {
    fs.closeSync(logFd);
  }
  let childExited = null;
  child.once('exit', (code, signal) => { childExited = { code, signal }; });
  child.once('error', (err) => { childExited = { code: null, signal: null, error: err }; });
  child.unref();

  // Only claim success once the child is actually serving /status.
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (childExited) break;
    const probed = port ? await probeDaemon({ port, host }) : null;
    if (probed && probed.pid === child.pid) {
      try { writePidFile(paths, child.pid); } catch { /* best-effort */ }
      return { ok: true, alreadyRunning: false, pid: child.pid, paths };
    }
    if (!isAlive(child.pid)) break;
    await sleepMs(150);
  }

  // Failed: clean up so no stale pidfile / half-dead child is left behind.
  if (isAlive(child.pid)) {
    try { process.kill(child.pid, 'SIGTERM'); } catch { /* ignore */ }
  }
  removePidFileIfMatches(paths, child.pid);
  let logTail = '';
  try {
    logTail = fs.readFileSync(paths.logFile, 'utf8').trim().split('\n').slice(-3).join('\n');
  } catch { /* ignore */ }
  const reason = childExited && childExited.error
    ? childExited.error.message
    : `デーモンが起動確認できませんでした${childExited ? ` (exit ${childExited.code ?? childExited.signal})` : ''}`;
  return { ok: false, pid: null, paths, error: logTail ? `${reason}\n${logTail}` : reason };
}

async function stopDaemonProcess({ home, port = DEFAULT_PORT, host = DEFAULT_HOST, waitMs = 5000 } = {}) {
  const paths = daemonPaths(home);
  const state = await resolveDaemon({ home, port, host });
  if (!state.running) {
    const pidFromFile = readPid(paths);
    if (pidFromFile && !isAlive(pidFromFile)) removePidFileIfMatches(paths, pidFromFile);
    return { ok: false, stopped: false, error: 'not running', pid: null, pids: [] };
  }
  const pids = state.pids;
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && pids.some((pid) => isAlive(pid))) {
    await sleepMs(100);
  }
  const survivors = pids.filter((pid) => isAlive(pid));
  for (const pid of survivors) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  if (survivors.length) {
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline && survivors.some((pid) => isAlive(pid))) {
      await sleepMs(100);
    }
  }
  for (const pid of pids) removePidFileIfMatches(paths, pid);
  const stillAlive = pids.filter((pid) => isAlive(pid));
  return {
    ok: stillAlive.length === 0,
    stopped: stillAlive.length === 0,
    pid: state.pid,
    pids,
    error: stillAlive.length ? `停止できませんでした (pid ${stillAlive.join(', ')})` : undefined,
  };
}

// Synchronous stop kept for existing callers; signals every verified daemon
// pid (pidfile + port owner + process scan), not just the pidfile pid.
function stopDaemon({ home, port = DEFAULT_PORT } = {}) {
  const paths = daemonPaths(home);
  const state = daemonStatus({ home, port });
  if (!state.running) return { ok: false, stopped: false, error: 'not running', pid: null, pids: [] };
  for (const pid of state.pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    removePidFileIfMatches(paths, pid);
  }
  return { ok: true, stopped: true, pid: state.pid, pids: state.pids };
}

module.exports = {
  parseCron,
  cronMatches,
  TaskQueue,
  daemonPaths,
  Daemon,
  controlUiHtml,
  startDaemonProcess,
  stopDaemon,
  stopDaemonProcess,
  daemonStatus,
  resolveDaemon,
  probeDaemon,
  findPortOwnerPid,
  findDaemonPids,
  DEFAULT_PORT,
  DEFAULT_HOST,
};
