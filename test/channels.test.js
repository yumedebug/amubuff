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
