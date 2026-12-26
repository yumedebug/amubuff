'use strict';

// NOTE: real Telegram / Discord / Slack / LINE services are unverified.
// Everything here runs against a fake fetch; no network access.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Channels, verifyLineSignature } = require('../src/channels');

function fakeFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options, body: options.body ? JSON.parse(options.body) : null });
    const result = typeof responder === 'function'
      ? await responder(url, options, calls.length)
      : responder;
    const status = (result && result.status) || 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (result && result.json !== undefined ? result.json : { ok: true }),
    };
  };
  return { calls, fetchImpl };
}

function lineSignature(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

test('verifyLineSignature accepts a valid HMAC and rejects tampering', () => {
  const secret = 'test-secret';
  const body = JSON.stringify({ events: [] });
  assert.equal(verifyLineSignature(body, lineSignature(body, secret), secret), true);
  assert.equal(verifyLineSignature(Buffer.from(body), lineSignature(body, secret), secret), true);
  assert.equal(verifyLineSignature(body + 'x', lineSignature(body, secret), secret), false);
  assert.equal(verifyLineSignature(body, lineSignature(body, 'other'), secret), false);
  assert.equal(verifyLineSignature(body, '', secret), false);
  assert.equal(verifyLineSignature(body, lineSignature(body, secret), ''), false);
  assert.equal(verifyLineSignature(body, 'not-base64!!', secret), false);
});

test('enabledChannels reflects only configured channels', () => {
  assert.deepEqual(new Channels().enabledChannels(), []);
  assert.deepEqual(new Channels({ config: {} }).enabledChannels(), []);
  const ch = new Channels({
    config: {
      telegram: { token: 't', allowFrom: [1] },
      discord: { webhookUrl: 'https://example.invalid/hook' },
      slack: {},
      line: { channelAccessToken: 'a', channelSecret: 's' },
    },
  });
  assert.deepEqual(ch.enabledChannels(), ['telegram', 'discord', 'line']);
  assert.equal(ch.isEnabled('slack'), false);
});

test('send methods return not configured instead of throwing', async () => {
  const ch = new Channels({ fetchImpl: async () => { throw new Error('must not be called'); } });
  assert.deepEqual(await ch.sendTelegram(1, 'hi'), { ok: false, error: 'not configured' });
  assert.deepEqual(await ch.sendDiscord('hi'), { ok: false, error: 'not configured' });
  assert.deepEqual(await ch.sendSlack('hi'), { ok: false, error: 'not configured' });
  assert.deepEqual(await ch.sendLine('U1', 'hi'), { ok: false, error: 'not configured' });
  assert.deepEqual(await ch.replyLine('tok', 'hi'), { ok: false, error: 'not configured' });
});

test('send methods POST to the right endpoints with the right payloads', async () => {
  const { calls, fetchImpl } = fakeFetch({ json: { ok: true } });
  const ch = new Channels({
    config: {
      telegram: { token: 'bot-token' },
      discord: { webhookUrl: 'https://discord.example/hook' },
      slack: { webhookUrl: 'https://slack.example/hook' },
      line: { channelAccessToken: 'line-token', channelSecret: 'line-secret' },
    },
    fetchImpl,
  });

  assert.equal((await ch.sendTelegram(42, 'hello')).ok, true);
  assert.equal(calls[0].url, 'https://api.telegram.org/botbot-token/sendMessage');
  assert.deepEqual(calls[0].body, { chat_id: 42, text: 'hello' });

  assert.equal((await ch.sendDiscord('hello')).ok, true);
  assert.equal(calls[1].url, 'https://discord.example/hook');
  assert.deepEqual(calls[1].body, { content: 'hello' });

  assert.equal((await ch.sendSlack('hello')).ok, true);
  assert.equal(calls[2].url, 'https://slack.example/hook');
  assert.deepEqual(calls[2].body, { text: 'hello' });

  assert.equal((await ch.sendLine('U123', 'hello')).ok, true);
  assert.equal(calls[3].url, 'https://api.line.me/v2/bot/message/push');
  assert.equal(calls[3].options.headers.authorization, 'Bearer line-token');
  assert.deepEqual(calls[3].body, { to: 'U123', messages: [{ type: 'text', text: 'hello' }] });

  assert.equal((await ch.replyLine('reply-tok', 'hello')).ok, true);
  assert.equal(calls[4].url, 'https://api.line.me/v2/bot/message/reply');
  assert.deepEqual(calls[4].body, {
    replyToken: 'reply-tok',
    messages: [{ type: 'text', text: 'hello' }],
  });
});

test('send failures are reported, not thrown', async () => {
  const httpFail = new Channels({
    config: { discord: { webhookUrl: 'https://discord.example/hook' } },
    fetchImpl: fakeFetch({ status: 500, json: { message: 'boom' } }).fetchImpl,
  });
  const res = await httpFail.sendDiscord('hi');
  assert.equal(res.ok, false);
  assert.equal(res.status, 500);
  assert.equal(res.error, 'boom');

  const netFail = new Channels({
    config: { slack: { webhookUrl: 'https://slack.example/hook' } },
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.deepEqual(await netFail.sendSlack('hi'), { ok: false, error: 'network down' });
});

test('handleWebhook parses discord and slack payloads', async () => {
  const received = [];
  const ch = new Channels({ onMessage: async (m) => received.push(m) });

  const discord = await ch.handleWebhook('discord', {
    headers: {},
    rawBody: JSON.stringify({ content: 'hey', username: 'alice', user_id: 'u1' }),
  });
  assert.deepEqual(discord, { ok: true, handled: 1 });
  assert.deepEqual(received[0], { channel: 'discord', sender: 'u1', text: 'hey', replyToken: null });

  const slack = await ch.handleWebhook('slack', {
    headers: {},
    rawBody: JSON.stringify({ text: 'yo', user_name: 'bob' }),
  });
  assert.deepEqual(slack, { ok: true, handled: 1 });
  assert.deepEqual(received[1], { channel: 'slack', sender: 'bob', text: 'yo', replyToken: null });

  assert.equal((await ch.handleWebhook('discord', { rawBody: 'not json' })).ok, false);
  assert.equal((await ch.handleWebhook('discord', { rawBody: '{}' })).ok, false);
  assert.equal((await ch.handleWebhook('nope', { rawBody: '{}' })).ok, false);
  assert.equal(received.length, 2);
});

test('handleWebhook verifies LINE signatures and walks events', async () => {
  const secret = 'line-secret';
  const received = [];
  const ch = new Channels({
    config: { line: { channelAccessToken: 'tok', channelSecret: secret } },
    onMessage: async (m) => received.push(m),
  });
  const payload = JSON.stringify({
    destination: 'Ubot',
    events: [
      {
        type: 'message',
        replyToken: 'r1',
        source: { type: 'user', userId: 'U1' },
        message: { type: 'text', text: 'こんにちは' },
      },
      {
        type: 'message',
        replyToken: 'r2',
        source: { type: 'user', userId: 'U1' },
        message: { type: 'sticker', packageId: '1' },
      },
      { type: 'follow', source: { type: 'user', userId: 'U2' } },
    ],
  });

  const bad = await ch.handleWebhook('line', {
    headers: { 'x-line-signature': 'invalid' },
    rawBody: payload,
  });
  assert.deepEqual(bad, { ok: false, handled: 0, error: 'invalid signature' });
  assert.equal(received.length, 0);

  const good = await ch.handleWebhook('line', {
    headers: { 'X-Line-Signature': lineSignature(payload, secret) },
    rawBody: Buffer.from(payload),
  });
  assert.deepEqual(good, { ok: true, handled: 1 });
  assert.deepEqual(received, [{
    channel: 'line',
    sender: 'U1',
    text: 'こんにちは',
    replyToken: 'r1',
  }]);
});

test('telegram polling honours allowFrom, advances offset and stops', async () => {
  const received = [];
  const offsets = [];
  let call = 0;
  const fetchImpl = async (url, options) => {
    assert.match(url, /\/getUpdates$/);
    offsets.push(JSON.parse(options.body).offset);
    call++;
    if (call === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: [
            { update_id: 10, message: { text: 'allowed', from: { id: 7 }, chat: { id: 70 } } },
            { update_id: 11, message: { text: 'blocked', from: { id: 8 }, chat: { id: 80 } } },
            { update_id: 12, message: { from: { id: 7 }, chat: { id: 70 } } },
          ],
        }),
      };
    }
    // Second poll: hang until aborted by stopTelegramPolling.
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  };
  const ch = new Channels({
    config: { telegram: { token: 'tok', allowFrom: [7] } },
    onMessage: async (m) => received.push(m),
    fetchImpl,
  });

  const polling = ch.startTelegramPolling({ timeoutSec: 1 });
  // Wait until the first batch has been delivered and the second poll starts.
  for (let i = 0; i < 200 && offsets.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(ch.telegramPolling, true);
  assert.deepEqual(offsets, [0, 13]);
  assert.deepEqual(received, [{
    channel: 'telegram',
    sender: 7,
    text: 'allowed',
    replyToken: 70,
    chatId: 70,
  }]);

  assert.equal(await ch.stopTelegramPolling(), true);
  await polling;
  assert.equal(ch.telegramPolling, false);
  assert.equal(await ch.stopTelegramPolling(), false);
});

test('telegram polling logs 409 conflict clearly', async () => {
  const logs = [];
  let call = 0;
  const fetchImpl = async (url, options) => {
    call++;
    if (call === 1) {
      return {
        ok: false,
        status: 409,
        json: async () => ({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }),
      };
    }
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  };
  const ch = new Channels({
    config: { telegram: { token: 'tok' } },
    onMessage: async () => {},
    fetchImpl,
    log: (m) => logs.push(m),
  });
  const polling = ch.startTelegramPolling({ timeoutSec: 1, retryDelayMs: 1 });
  for (let i = 0; i < 200 && logs.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(logs.some((l) => l.includes('409') && l.includes('別のプロセス')), logs.join('\n'));
  assert.equal(await ch.stopTelegramPolling(), true);
  await polling;
});

test('telegram polling without a token is a no-op', async () => {
  const ch = new Channels();
  assert.equal(await ch.startTelegramPolling(), false);
  assert.equal(ch.telegramPolling, false);
});

test('reply routes back to the originating channel', async () => {
  const { calls, fetchImpl } = fakeFetch({ json: { ok: true } });
  const ch = new Channels({
    config: {
      telegram: { token: 'tok' },
      line: { channelAccessToken: 'line-token', channelSecret: 's' },
    },
    fetchImpl,
  });
  await ch.reply({ channel: 'telegram', sender: 7, chatId: 70, replyToken: 70 }, 'ans');
  assert.deepEqual(calls[0].body, { chat_id: 70, text: 'ans' });
  await ch.reply({ channel: 'line', sender: 'U1', replyToken: 'r1' }, 'ans');
  assert.match(calls[1].url, /\/reply$/);
  assert.equal((await ch.reply({ channel: 'unknown' }, 'ans')).ok, false);
});

function slackHeaders(rawBody, secret, ts = Math.floor(Date.now() / 1000)) {
  const signature = 'v0=' + crypto.createHmac('sha256', secret)
    .update(`v0:${ts}:`).update(rawBody).digest('hex');
  return { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': signature };
}

test('hasWebhookAuth only counts schemes the real service sends', () => {
  const ch = new Channels({
    config: {
      telegram: { token: 't', webhookSecret: 's' },
      discord: { webhookUrl: 'https://discord.example/hook', webhookSecret: 's' },
      slack: { webhookUrl: 'https://slack.example/hook', webhookSecret: 's' },
      line: { channelAccessToken: 'a', channelSecret: 's' },
    },
  });
  assert.equal(ch.hasWebhookAuth('telegram'), true);
  assert.equal(ch.hasWebhookAuth('line'), true);
  // Discord/Slack cannot send a custom header: not authentication.
  assert.equal(ch.hasWebhookAuth('discord'), false);
  assert.equal(ch.hasWebhookAuth('slack'), false);
  const real = new Channels({
    config: {
      discord: { publicKey: 'ab'.repeat(32) },
      slack: { signingSecret: 's' },
    },
  });
  assert.equal(real.hasWebhookAuth('discord'), true);
  assert.equal(real.hasWebhookAuth('slack'), true);
  assert.deepEqual(real.enabledChannels(), ['discord', 'slack']);
});

test('slack webhook verifies signing secret, challenge, events, dedupe', async () => {
  const secret = 'slack-signing-secret';
  const received = [];
  const ch = new Channels({
    config: { slack: { webhookUrl: 'https://slack.example/hook', signingSecret: secret } },
    onMessage: async (m) => received.push(m),
  });

  const challenge = JSON.stringify({ type: 'url_verification', challenge: 'chal-1' });
  assert.deepEqual(
    await ch.handleWebhook('slack', { headers: slackHeaders(challenge, secret), rawBody: challenge }),
    { ok: true, handled: 0, response: { challenge: 'chal-1' } }
  );
  assert.equal(
    (await ch.handleWebhook('slack', { headers: slackHeaders(challenge, 'wrong'), rawBody: challenge })).ok,
    false
  );
  const staleTs = Math.floor(Date.now() / 1000) - 3600;
  assert.equal(
    (await ch.handleWebhook('slack', { headers: slackHeaders(challenge, secret, staleTs), rawBody: challenge })).ok,
    false,
    'stale timestamp rejected'
  );

  const event = JSON.stringify({
    type: 'event_callback',
    event_id: 'Ev1',
    event: { type: 'app_mention', user: 'U42', text: '<@UBOT> fix the bug' },
  });
  const headers = slackHeaders(event, secret);
  assert.deepEqual(await ch.handleWebhook('slack', { headers, rawBody: event }), { ok: true, handled: 1 });
  assert.deepEqual(received, [{ channel: 'slack', sender: 'U42', text: 'fix the bug', replyToken: null }]);
  // Slack retry of the same event must not run the agent again.
  assert.deepEqual(await ch.handleWebhook('slack', { headers, rawBody: event }), { ok: true, handled: 0 });
  assert.equal(received.length, 1);

  const botEvent = JSON.stringify({
    type: 'event_callback',
    event_id: 'Ev2',
    event: { type: 'message', subtype: 'bot_message', bot_id: 'B1', user: 'Ubot', text: 'echo' },
  });
  assert.deepEqual(
    await ch.handleWebhook('slack', { headers: slackHeaders(botEvent, secret), rawBody: botEvent }),
    { ok: true, handled: 0 }
  );
  assert.equal(received.length, 1);
});

test('discord webhook verifies Ed25519, ping, command, dedupe, followup reply', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const received = [];
  const { calls, fetchImpl } = fakeFetch({ json: { ok: true } });
  const ch = new Channels({
    config: { discord: { publicKey: rawPub } },
    onMessage: async (m) => received.push(m),
    fetchImpl,
  });
  const sign = (rawBody, ts = String(Math.floor(Date.now() / 1000))) => ({
    'x-signature-timestamp': ts,
    'x-signature-ed25519': crypto.sign(
      null, Buffer.concat([Buffer.from(ts), Buffer.from(rawBody)]), privateKey
    ).toString('hex'),
  });

  const ping = JSON.stringify({ type: 1 });
  assert.deepEqual(
    await ch.handleWebhook('discord', { headers: sign(ping), rawBody: ping }),
    { ok: true, handled: 0, response: { type: 1 } }
  );
  assert.equal(
    (await ch.handleWebhook('discord', { headers: sign(ping + 'x'), rawBody: ping })).ok,
    false,
    'signature over a different body rejected'
  );
  assert.equal(
    (await ch.handleWebhook('discord', { headers: {}, rawBody: ping })).ok,
    false,
    'unsigned request rejected when a public key is configured'
  );

  const command = JSON.stringify({
    id: 'interaction-1',
    type: 2,
    application_id: 'app-1',
    token: 'interaction-token',
    member: { user: { id: 'user-9' } },
    data: { name: 'amubuff', options: [{ name: 'text', type: 3, value: 'run the tests' }] },
  });
  assert.deepEqual(
    await ch.handleWebhook('discord', { headers: sign(command), rawBody: command }),
    { ok: true, handled: 1, response: { type: 5 } }
  );
  assert.equal(received.length, 1);
  assert.equal(received[0].channel, 'discord');
  assert.equal(received[0].sender, 'user-9');
  assert.equal(received[0].text, 'run the tests');

  // Replay of the same interaction id is acked but not re-run.
  assert.deepEqual(
    await ch.handleWebhook('discord', { headers: sign(command), rawBody: command }),
    { ok: true, handled: 0, response: { type: 5 } }
  );
  assert.equal(received.length, 1);

  await ch.reply(received[0], 'done');
  assert.equal(calls[0].url, 'https://discord.com/api/v10/webhooks/app-1/interaction-token/messages/@original');
  assert.equal(calls[0].options.method, 'PATCH');
  assert.deepEqual(calls[0].body, { content: 'done' });
});

test('discord stale signature rejected; dedupe survives restart via dedupeFile', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amubuff-dedupe-'));
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const sign = (rawBody, ts = String(Math.floor(Date.now() / 1000))) => ({
      'x-signature-timestamp': ts,
      'x-signature-ed25519': crypto.sign(
        null, Buffer.concat([Buffer.from(ts), Buffer.from(rawBody)]), privateKey
      ).toString('hex'),
    });
    const command = JSON.stringify({
      id: 'interaction-restart-1', type: 2, application_id: 'app-1', token: 'tok',
      member: { user: { id: 'user-9' } },
      data: { name: 'amubuff', options: [{ name: 'text', type: 3, value: 'hi' }] },
    });
    // Correctly signed but an hour old: replay window closed.
    const staleTs = String(Math.floor(Date.now() / 1000) - 3600);
    const received1 = [];
    const ch1 = new Channels({
      config: { discord: { publicKey: rawPub } },
      onMessage: async (m) => received1.push(m),
      dedupeFile: path.join(dir, 'seen.json'),
    });
    assert.equal((await ch1.handleWebhook('discord', { headers: sign(command, staleTs), rawBody: command })).ok, false);
    assert.equal(received1.length, 0);
    assert.deepEqual(
      await ch1.handleWebhook('discord', { headers: sign(command), rawBody: command }),
      { ok: true, handled: 1, response: { type: 5 } }
    );
    // Simulated restart: a fresh instance with the same dedupe file
    // must ack the retry without running the agent again.
    const received2 = [];
    const ch2 = new Channels({
      config: { discord: { publicKey: rawPub } },
      onMessage: async (m) => received2.push(m),
      dedupeFile: path.join(dir, 'seen.json'),
    });
    assert.deepEqual(
      await ch2.handleWebhook('discord', { headers: sign(command), rawBody: command }),
      { ok: true, handled: 0, response: { type: 5 } }
    );
    assert.equal(received2.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
