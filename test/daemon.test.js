'use strict';

// NOTE: real Telegram / LINE / etc. services are unverified. HTTP tests run a
// real server on port 0 (random port) inside a temp directory; channel
// traffic goes through a fake fetch.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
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
} = require('../src/daemon');
const { Channels } = require('../src/channels');
const { withTmpDir, writeFile, waitFor } = require('./helpers');

const NO_TIMERS = { cronIntervalMs: 0, inboxScanMs: 0, heartbeatIntervalMs: 0 };

function makeDaemon(dir, extra = {}) {
  return new Daemon({
    cwd: dir,
    home: path.join(dir, 'home'),
    runTask: async (text) => `echo: ${text}`,
    config: { ...NO_TIMERS },
    ...extra,
  });
}

async function withServer(daemon, fn) {
  const { port } = await daemon.start({ port: 0, ...NO_TIMERS });
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await daemon.stop();
  }
}

// --- cron -------------------------------------------------------------------

test('parseCron/cronMatches: 5-field expressions', () => {
  const monday9 = new Date(2026, 11, 21, 9, 30); // 2026-12-21 is a Monday
  assert.equal(monday9.getDay(), 1);
  assert.equal(cronMatches('30 9 * * 1', monday9), true);
  assert.equal(cronMatches('30 9 * * 2', monday9), false);
  assert.equal(cronMatches('*/15 * * * *', new Date(2026, 0, 1, 10, 45)), true);
  assert.equal(cronMatches('*/15 * * * *', new Date(2026, 0, 1, 10, 46)), false);
  assert.equal(cronMatches('0 9-17 * * *', new Date(2026, 0, 1, 12, 0)), true);
  assert.equal(cronMatches('0 9-17 * * *', new Date(2026, 0, 1, 18, 0)), false);
  assert.equal(cronMatches('0 9,18 * * *', new Date(2026, 0, 1, 18, 0)), true);
  assert.equal(cronMatches('0 0 1 1 *', new Date(2026, 0, 1, 0, 0)), true);
  assert.equal(cronMatches('0 0 1 1 *', new Date(2026, 1, 1, 0, 0)), false);
  // 0 and 7 both mean Sunday; names work too.
  const sunday = new Date(2026, 11, 20, 8, 0);
  assert.equal(sunday.getDay(), 0);
  assert.equal(cronMatches('0 8 * * 0', sunday), true);
  assert.equal(cronMatches('0 8 * * 7', sunday), true);
  assert.equal(cronMatches('0 8 * * sun', sunday), true);
  assert.equal(cronMatches('0 8 * * mon-fri', monday9), false); // 9:30, not 8:00
  assert.equal(cronMatches('30 9 * dec mon', monday9), true);
  // Both day fields restricted: either may match (standard cron).
  assert.equal(cronMatches('0 0 25 12 1', new Date(2026, 11, 25, 0, 0)), true);
  assert.equal(cronMatches(parseCron('30 9 * * 1'), monday9), true);
});

test('parseCron/cronMatches: friendly forms', () => {
  assert.equal(cronMatches('every 30m', new Date(2026, 0, 1, 10, 0)), true);
  assert.equal(cronMatches('every 30m', new Date(2026, 0, 1, 10, 30)), true);
  assert.equal(cronMatches('every 30m', new Date(2026, 0, 1, 10, 15)), false);
  assert.equal(cronMatches('every 2h', new Date(2026, 0, 1, 12, 0)), true);
  assert.equal(cronMatches('every 2h', new Date(2026, 0, 1, 13, 0)), false);
  assert.equal(cronMatches('daily 07:00', new Date(2026, 5, 5, 7, 0)), true);
  assert.equal(cronMatches('daily 07:00', new Date(2026, 5, 5, 7, 1)), false);
  const monday9 = new Date(2026, 11, 21, 9, 0);
  assert.equal(cronMatches('weekly mon 09:00', monday9), true);
  assert.equal(cronMatches('weekly tue 09:00', monday9), false);
  assert.equal(parseCron('every 30m').intervalMinutes, 30);
  assert.equal(parseCron('every 2h').intervalMinutes, 120);
});

test('parseCron rejects invalid expressions', () => {
  for (const bad of ['', 'nope', '* * * *', '61 * * * *', '* 24 * * *',
    'every 0m', 'daily 25:00', 'weekly xyz 09:00', '*/0 * * * *', '5-2 * * * *']) {
    assert.throws(() => parseCron(bad), undefined, bad);
  }
});

// --- paths / queue ------------------------------------------------------------

test('daemonPaths derives everything from home', () => {
  const p = daemonPaths('/tmp/some-home');
  assert.equal(p.dir, '/tmp/some-home');
  assert.equal(p.pidFile, '/tmp/some-home/daemon.pid');
  assert.equal(p.logFile, '/tmp/some-home/daemon.log');
  assert.equal(p.queueFile, '/tmp/some-home/queue.json');
  assert.equal(p.cronFile, '/tmp/some-home/cron.json');
  assert.equal(p.inboxDir, '/tmp/some-home/inbox');
  assert.equal(p.workspaceDir, '/tmp/some-home/workspace');
  assert.equal(p.heartbeatFile, '/tmp/some-home/workspace/HEARTBEAT.md');
});

test('TaskQueue persists to JSON and tracks status', withTmpDir(async (dir) => {
  const file = path.join(dir, 'queue.json');
  const queue = new TaskQueue({ file });
  const a = queue.add('first', 'test');
  const b = queue.add('second');
  assert.equal(a.status, 'pending');
  assert.equal(a.source, 'test');
  assert.equal(b.source, 'manual');
  assert.ok(a.id && a.createdAt);
  assert.equal(queue.nextPending().id, a.id);
  assert.deepEqual(queue.counts(), { total: 2, pending: 2, running: 0, done: 0, failed: 0 });

  queue.markDone(a.id, 'result text');
  queue.markFailed(b.id, new Error('nope'));
  assert.equal(queue.nextPending(), null);
  assert.equal(queue.get(a.id).result, 'result text');
  assert.equal(queue.get(b.id).error, 'nope');

  // A fresh instance reads the same file back.
  const reloaded = new TaskQueue({ file });
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.get(a.id).status, 'done');
  assert.equal(reloaded.get('missing'), null);
}));

// --- HTTP API -----------------------------------------------------------------

test('HTTP API: UI, status, chat, message, webhook, tasks, logs', withTmpDir(async (dir) => {
  const seen = [];
  const daemon = makeDaemon(dir, {
    runTask: async (text, meta) => {
      seen.push({ text, source: meta.source });
      return `echo: ${text}`;
    },
  });
  await withServer(daemon, async (base) => {
    const ui = await fetch(`${base}/`);
    assert.equal(ui.status, 200);
    assert.match(ui.headers.get('content-type'), /text\/html/);
    assert.match(await ui.text(), /amubuff daemon/);

    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.ok, true);
    assert.equal(status.running, true);
    assert.equal(typeof status.uptimeSec, 'number');
    assert.equal(status.queue.pending, 0);
    assert.deepEqual(status.cron, []);
    assert.deepEqual(status.channels, {
      telegram: false, discord: false, slack: false, line: false,
    });

    const chat = await (await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })).json();
    assert.deepEqual(chat, { ok: true, result: 'echo: hello' });

    const msg = await fetch(`${base}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'queued one' }),
    });
    assert.equal(msg.status, 202);
    const { task } = await msg.json();
    assert.equal(task.status, 'pending');

    const hook = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'push', repo: 'amubuff' }),
    });
    assert.equal(hook.status, 202);

    await waitFor(() => daemon.queue.counts().done === 2, { label: 'queue drained' });
    const tasks = await (await fetch(`${base}/api/tasks`)).json();
    assert.equal(tasks.tasks.length, 2);
    assert.equal(tasks.tasks[0].result, 'echo: queued one');
    assert.match(tasks.tasks[1].text, /"event":"push"/);
    assert.equal(tasks.tasks[1].source, 'webhook');
    assert.deepEqual(seen.map((s) => s.source), ['chat', 'message', 'webhook']);

    const logs = await (await fetch(`${base}/api/logs`)).json();
    assert.ok(logs.logs.some((line) => line.includes('listening')));

    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const badJson = await fetch(`${base}/api/chat`, { method: 'POST', body: '{broken' });
    assert.equal(badJson.status, 400);
    const noText = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(noText.status, 400);
  });
}));

test('gatewayToken protects POST routes', withTmpDir(async (dir) => {
  const daemon = makeDaemon(dir, { config: { ...NO_TIMERS, gatewayToken: 's3cret-token' } });
  await withServer(daemon, async (base) => {
    const post = (headers) => fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: 'Bearer wrong' })).status, 401);
    const ok = await post({ authorization: 'Bearer s3cret-token' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).result, 'echo: hi');
    // GET API routes require the token too; the UI shell stays open.
    assert.equal((await fetch(`${base}/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/tasks`)).status, 401);
    assert.equal((await fetch(`${base}/api/logs`)).status, 401);
    assert.equal((await fetch(`${base}/`)).status, 200);
    const authed = await fetch(`${base}/status`, { headers: { authorization: 'Bearer ' + 's3cret' + '-token' } });
    assert.equal(authed.status, 200);
  });
}));

test('channel webhooks delegate to Channels and reply via fake fetch', withTmpDir(async (dir) => {
  const sent = [];
  const fetchImpl = async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const secret = 'line-secret';
  const channels = new Channels({
    config: {
      discord: { webhookUrl: 'https://discord.example/hook' },
      line: { channelAccessToken: 'line-token', channelSecret: secret },
    },
    fetchImpl,
  });
  // No onMessage: the daemon wires queue + reply itself.
  const daemon = makeDaemon(dir, { channels });
  await withServer(daemon, async (base) => {
    const status = await (await fetch(`${base}/status`)).json();
    assert.deepEqual(status.enabledChannels, ['discord', 'line']);

    const discordRes = await fetch(`${base}/channels/discord`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'from discord', username: 'alice', user_id: 'u1' }),
    });
    assert.deepEqual(await discordRes.json(), { ok: true, handled: 1 });
    await waitFor(() => sent.length === 1, { label: 'discord reply' });
    assert.deepEqual(sent[0].body, { content: 'echo: from discord' });

    const payload = JSON.stringify({
      events: [{
        type: 'message',
        replyToken: 'r1',
        source: { type: 'user', userId: 'U1' },
        message: { type: 'text', text: 'from line' },
      }],
    });
    const badSig = await fetch(`${base}/channels/line`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-line-signature': 'bad' },
      body: payload,
    });
    assert.equal(badSig.status, 401);

    const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64');
    const lineRes = await fetch(`${base}/channels/line`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-line-signature': signature },
      body: payload,
    });
    assert.deepEqual(await lineRes.json(), { ok: true, handled: 1 });
    await waitFor(() => sent.length === 2, { label: 'line reply' });
    assert.match(sent[1].url, /\/reply$/);
    assert.deepEqual(sent[1].body, {
      replyToken: 'r1',
      messages: [{ type: 'text', text: 'echo: from line' }],
    });
  });
}));

test('channel webhook without channels configured is 503', withTmpDir(async (dir) => {
  const daemon = makeDaemon(dir);
  await withServer(daemon, async (base) => {
    const res = await fetch(`${base}/channels/discord`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'hi' }),
    });
    assert.equal(res.status, 503);
  });
}));

// --- queue / cron / inbox / heartbeat ------------------------------------------

test('processQueue runs sequentially and records failures', withTmpDir(async (dir) => {
  const order = [];
  const daemon = makeDaemon(dir, {
    runTask: async (text) => {
      order.push(`start:${text}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end:${text}`);
      if (text === 'bad') throw new Error('task exploded');
      return `done:${text}`;
    },
  });
  daemon.queue.add('one', 'test');
  daemon.queue.add('bad', 'test');
  daemon.queue.add('two', 'test');
  await Promise.all([daemon.processQueue(), daemon.processQueue()]);
  assert.deepEqual(order, [
    'start:one', 'end:one',
    'start:bad', 'end:bad',
    'start:two', 'end:two',
  ]);
  const tasks = daemon.queue.list();
  assert.deepEqual(tasks.map((t) => t.status), ['done', 'failed', 'done']);
  assert.equal(tasks[1].error, 'task exploded');
}));

test('cronTick queues matching jobs once per minute', withTmpDir(async (dir) => {
  const daemon = makeDaemon(dir);
  fs.mkdirSync(daemon.paths.dir, { recursive: true });
  fs.writeFileSync(daemon.paths.cronFile, JSON.stringify([
    { id: 'morning', schedule: 'daily 07:00', prompt: 'おはよう', enabled: true },
    { id: 'off', schedule: 'daily 07:00', prompt: 'disabled', enabled: false },
    { id: 'later', schedule: '0 9 * * *', prompt: 'later', enabled: true },
    { id: 'broken', schedule: 'not a schedule', prompt: 'x', enabled: true },
  ]));
  const at7 = new Date(2026, 0, 5, 7, 0);
  const added = daemon.cronTick(at7);
  assert.equal(added.length, 1);
  assert.equal(added[0].text, 'おはよう');
  assert.equal(added[0].source, 'cron:morning');
  // Same minute again: no double-fire.
  assert.equal(daemon.cronTick(at7).length, 0);
  assert.equal(daemon.cronTick(new Date(2026, 0, 5, 8, 0)).length, 0);
  await daemon.processQueue();
  assert.equal(daemon.queue.counts().done, 1);
  assert.equal(daemon.status().cron.length, 4);
}));

test('scanInbox queues .md files and moves them to done/', withTmpDir(async (dir) => {
  const daemon = makeDaemon(dir);
  fs.mkdirSync(daemon.paths.inboxDir, { recursive: true });
  writeFile(daemon.paths.inboxDir, 'a.md', 'inbox task A');
  writeFile(daemon.paths.inboxDir, 'b.md', '   \n');
  writeFile(daemon.paths.inboxDir, 'ignore.txt', 'not markdown');

  const added = daemon.scanInbox();
  assert.equal(added.length, 1);
  assert.equal(added[0].text, 'inbox task A');
  assert.equal(added[0].source, 'inbox:a.md');
  assert.equal(fs.existsSync(path.join(daemon.paths.inboxDir, 'a.md')), false);
  assert.equal(fs.existsSync(path.join(daemon.paths.inboxDir, 'done', 'a.md')), true);
  assert.equal(fs.existsSync(path.join(daemon.paths.inboxDir, 'done', 'b.md')), true);
  assert.equal(fs.existsSync(path.join(daemon.paths.inboxDir, 'ignore.txt')), true);
  assert.equal(daemon.scanInbox().length, 0);
  await daemon.processQueue();
  assert.equal(daemon.queue.list()[0].result, 'echo: inbox task A');
}));

test('heartbeatOnce: missing, empty, HEARTBEAT_OK and alert', withTmpDir(async (dir) => {
  const calls = [];
  let reply = 'HEARTBEAT_OK';
  const daemon = makeDaemon(dir, {
    runTask: async (text, meta) => {
      calls.push({ text, source: meta.source });
      return reply;
    },
  });
  assert.deepEqual(await daemon.heartbeatOnce(), { ok: true, skipped: true, reason: 'no HEARTBEAT.md' });

  fs.mkdirSync(daemon.paths.workspaceDir, { recursive: true });
  fs.writeFileSync(daemon.paths.heartbeatFile, '# HEARTBEAT\n<!-- template only -->\n');
  assert.equal((await daemon.heartbeatOnce()).skipped, true);
  assert.equal(calls.length, 0);

  fs.writeFileSync(daemon.paths.heartbeatFile, '# HEARTBEAT\nメールを確認して\n');
  const quiet = await daemon.heartbeatOnce();
  assert.equal(quiet.quiet, true);
  assert.equal(calls[0].text, 'メールを確認して');
  assert.equal(calls[0].source, 'heartbeat');

  reply = '新しいメールが3件あります';
  const alert = await daemon.heartbeatOnce();
  assert.equal(alert.quiet, false);
  assert.equal(alert.result, '新しいメールが3件あります');
  assert.ok(daemon.logs.some((line) => line.includes('新しいメール')));
  assert.ok(daemon.status().lastHeartbeatAt);
}));

test('controlUiHtml is self-contained and talks to the API', () => {
  const html = controlUiHtml();
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /fetch\('\/status',/);
  assert.match(html, /fetch\('\/api\/chat'/);
  assert.match(html, /fetch\('\/api\/logs',/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<script[^>]+src=/);
  assert.doesNotMatch(html, /<link/);
});

// --- process management ---------------------------------------------------------

test('startDaemonProcess / daemonStatus / stopDaemon with a fake bin', withTmpDir(async (dir) => {
  const home = path.join(dir, 'home');
  const port = 18991;
  assert.equal(daemonStatus({ home, port }).running, false);
  assert.equal(stopDaemon({ home, port }).ok, false);

  // Fake bin: serves /status like the real daemon, on AMUBUFF_DAEMON_PORT.
  const binPath = writeFile(dir, 'fake-bin.js', `
    const http = require('http');
    http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, running: true, pid: process.pid }));
    }).listen(Number(process.env.AMUBUFF_DAEMON_PORT), '127.0.0.1');
  `);
  const started = await startDaemonProcess({ home, cwd: dir, binPath, port });
  assert.equal(started.ok, true);
  assert.equal(started.alreadyRunning, false);
  assert.ok(started.pid > 0);
  try {
    assert.equal(daemonStatus({ home, port }).running, true);
    assert.equal(daemonStatus({ home, port }).pid, started.pid);
    assert.equal(fs.readFileSync(daemonPaths(home).pidFile, 'utf8').trim(), String(started.pid));

    // Second start must not spawn a duplicate.
    const again = await startDaemonProcess({ home, cwd: dir, binPath, port });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyRunning, true);
    assert.equal(again.pid, started.pid);

    // Stale/overwritten pidfile must not hide the live daemon: status and
    // resolve find it via the port and repair the pidfile.
    fs.writeFileSync(daemonPaths(home).pidFile, '999999\n');
    const resolved = await resolveDaemon({ home, port });
    assert.equal(resolved.running, true);
    assert.equal(resolved.pid, started.pid);
    assert.equal(fs.readFileSync(daemonPaths(home).pidFile, 'utf8').trim(), String(started.pid));
    fs.writeFileSync(daemonPaths(home).pidFile, '999999\n');
    assert.equal(daemonStatus({ home, port }).pid, started.pid);
  } finally {
    const stopped = await stopDaemonProcess({ home, port });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.deepEqual(stopped.pids, [started.pid]);
  }
  await waitFor(() => !daemonStatus({ home, port }).running, { label: 'daemon stopped' });
  assert.equal(fs.existsSync(daemonPaths(home).pidFile), false);
}));

test('startDaemonProcess reports failure and cleans up when the child exits', withTmpDir(async (dir) => {
  const home = path.join(dir, 'home');
  const port = 18992;
  const binPath = writeFile(dir, 'dying-bin.js', "console.error('boom: no api key'); process.exit(1);\n");
  const res = await startDaemonProcess({ home, cwd: dir, binPath, port, waitMs: 3000 });
  assert.equal(res.ok, false);
  assert.match(res.error, /boom: no api key/);
  assert.equal(fs.existsSync(daemonPaths(home).pidFile), false);
  assert.equal(daemonStatus({ home, port }).running, false);
}));

test('stale pidfile is removed by status/stop', withTmpDir(async (dir) => {
  const home = path.join(dir, 'home');
  const port = 18993;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(daemonPaths(home).pidFile, '999999\n');
  assert.equal(daemonStatus({ home, port }).running, false);
  assert.equal(fs.existsSync(daemonPaths(home).pidFile), false);
  const stopped = await stopDaemonProcess({ home, port });
  assert.equal(stopped.stopped, false);
}));

test('channel messages carry channel+sender to runTask for profile routing', withTmpDir(async (dir) => {
  const metas = [];
  const sent = [];
  const channels = new Channels({
    config: { telegram: { token: 'tok', allowFrom: [12345] } },
    fetchImpl: async (url, options) => {
      sent.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const daemon = makeDaemon(dir, {
    channels,
    runTask: async (text, meta) => { metas.push(meta); return `echo: ${text}`; },
  });
  // Daemon wired channels.onMessage itself (no custom handler).
  await channels.onMessage({ channel: 'telegram', sender: 12345, text: 'hi', chatId: 999, replyToken: 999 });
  await waitFor(() => sent.length === 1, { label: 'telegram reply' });
  assert.equal(metas.length, 1);
  assert.equal(metas[0].channel, 'telegram');
  assert.equal(metas[0].sender, 12345);
  assert.equal(metas[0].source, 'channel:telegram');
  assert.deepEqual(sent[0].body, { chat_id: 999, text: 'echo: hi' });
}));

test('queue persists channel+sender only, not injectable meta', withTmpDir((dir) => {
  const file = path.join(dir, 'queue.json');
  const queue = new TaskQueue({ file });
  queue.add('hi', 'channel:telegram', {
    channel: 'telegram', sender: '12345', profile: 'guest', autoApprove: true,
  });
  const reloaded = new TaskQueue({ file });
  const task = reloaded.nextPending();
  assert.equal(task.channel, 'telegram');
  assert.equal(task.sender, '12345');
  assert.equal(task.profile, undefined);
  assert.equal(task.autoApprove, undefined);
}));

test('unauthenticated discord/slack webhooks fail closed behind gateway token', withTmpDir(async (dir) => {
  const slackSecret = 'slack-signing-secret';
  const channels = new Channels({
    config: {
      // Old custom-header secret: Discord cannot send it, so it must not
      // bypass the gateway token.
      discord: { webhookUrl: 'https://discord.example/hook', webhookSecret: 'shh' },
      slack: { webhookUrl: 'https://slack.example/hook', signingSecret: slackSecret },
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
  });
  const daemon = makeDaemon(dir, {
    channels,
    config: { ...NO_TIMERS, gatewayToken: 'gateway-token' },
  });
  await withServer(daemon, async (base) => {
    const discordRes = await fetch(`${base}/channels/discord`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-amubuff-webhook-secret': 'shh' },
      body: JSON.stringify({ content: 'hi', user_id: 'u1' }),
    });
    assert.equal(discordRes.status, 401);

    // Properly signed Slack url_verification passes the gate and gets the
    // challenge body Slack expects, without the gateway token.
    const payload = JSON.stringify({ type: 'url_verification', challenge: 'chal-9' });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = 'v0=' + crypto.createHmac('sha256', slackSecret)
      .update(`v0:${ts}:`).update(payload).digest('hex');
    const slackRes = await fetch(`${base}/channels/slack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': signature,
      },
      body: payload,
    });
    assert.equal(slackRes.status, 200);
    assert.deepEqual(await slackRes.json(), { challenge: 'chal-9' });
  });
}));

test('reply destination persists across restart and is delivered once', withTmpDir(async (dir) => {
  const home = path.join(dir, 'home');
  const sent = [];
  const makeChannels = () => new Channels({
    config: { telegram: { token: 'tok' } },
    fetchImpl: async (url, options) => {
      sent.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  // First "run": task is queued with a reply destination, then the
  // daemon dies before processing (no in-memory callback survives).
  const queue = new TaskQueue({ file: daemonPaths(home).queueFile });
  const task = queue.add('hi', 'channel:telegram', {
    channel: 'telegram', sender: 12345,
    reply: { channel: 'telegram', sender: 12345, chatId: 999, replyToken: 999 },
    profile: 'guest', autoApprove: true,
  });
  const stored = new TaskQueue({ file: daemonPaths(home).queueFile }).get(task.id);
  assert.equal(stored.replyPending, true);
  assert.equal(stored.reply.chatId, 999);
  assert.equal(stored.profile, undefined, 'injectable meta still dropped');
  assert.equal(stored.autoApprove, undefined);

  // Second run: a fresh Daemon processes the queue and replies.
  const daemon = makeDaemon(dir, {
    home, channels: makeChannels(),
    runTask: async () => 'echo: hi',
  });
  await daemon.processQueue();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { chat_id: 999, text: 'echo: hi' });
  const after = new TaskQueue({ file: daemonPaths(home).queueFile }).get(task.id);
  assert.equal(after.status, 'done');
  assert.equal(after.replyPending, false);
  assert.equal(after.reply, undefined, 'reply token cleared after delivery');

  // Task that finished before the crash with the reply still pending:
  // delivered on the next processQueue without re-running the task.
  const queue2 = new TaskQueue({ file: daemonPaths(home).queueFile });
  const task2 = queue2.add('again', 'channel:telegram', {
    channel: 'telegram', sender: 12345,
    reply: { channel: 'telegram', sender: 12345, chatId: 999, replyToken: 999 },
  });
  queue2.markDone(task2.id, 'stored result');
  let ran = 0;
  const daemon2 = makeDaemon(dir, {
    home, channels: makeChannels(),
    runTask: async () => { ran++; return 'should not run'; },
  });
  await daemon2.processQueue();
  assert.equal(ran, 0);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body, { chat_id: 999, text: 'stored result' });
}));
