'use strict';

// Channel integrations (Telegram / Discord / Slack / LINE) for the daemon.
//
// Zero dependencies: only node:crypto and the global fetch (injectable via
// fetchImpl so tests never touch the network).
//
// Config shape:
//   {
//     telegram: { token, allowFrom: [], webhookSecret }, // webhookSecret = setWebhook secret_token
//     discord:  { webhookUrl, publicKey },         // send via incoming webhook; receive via
//                                                  // Interactions endpoint (Ed25519 public key)
//     slack:    { webhookUrl, signingSecret },     // send via incoming webhook; receive via
//                                                  // Events API / slash commands (signing secret)
//     line:     { channelAccessToken, channelSecret },
//   }
// Inbound authentication only counts when it is a scheme the real service
// actually sends: LINE HMAC signature, Slack signing-secret HMAC, Discord
// Ed25519 interaction signature, Telegram secret-token header. A custom
// header (the old discord/slack webhookSecret) cannot be sent by Discord
// or Slack, so it is ignored there and no longer bypasses the daemon's
// gateway-token gate; without a real signature configured, inbound
// Discord/Slack requests fail closed at that gate.
// A channel with missing credentials is simply disabled; send methods then
// resolve to { ok: false, error: 'not configured' } instead of throwing.
//
// NOTE: real Telegram / Discord / Slack / LINE endpoints are unverified
// against the live services; behaviour is covered by fake-fetch unit tests.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const LINE_API_BASE = 'https://api.line.me/v2/bot/message';

const NOT_CONFIGURED = Object.freeze({ ok: false, error: 'not configured' });

// Verify a LINE webhook signature: base64(HMAC-SHA256(rawBody, secret)).
// rawBody must be the exact request body (string or Buffer), not re-serialised
// JSON, or the HMAC will not match.
function verifyLineSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  let actual;
  try {
    actual = Buffer.from(String(signature), 'base64');
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// Verify a Slack request signature:
//   x-slack-signature: v0=<hex HMAC-SHA256(signingSecret, "v0:{ts}:{rawBody}")>
//   x-slack-request-timestamp: <unix seconds>
// Requests older than five minutes are rejected (replay window, per
// Slack's verification guidance).
function verifySlackSignature(rawBody, timestamp, signature, signingSecret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!signingSecret || !signature || !timestamp) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const expected = 'v0=' + crypto.createHmac('sha256', signingSecret)
    .update(`v0:${timestamp}:`, 'utf8')
    .update(body)
    .digest('hex');
  const actualBuf = Buffer.from(String(signature), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

// Verify a Discord interaction signature: Ed25519 over
// "{x-signature-timestamp}{rawBody}", signed with the application's
// private key; publicKey is the hex public key from the developer portal.
function verifyDiscordSignature(rawBody, timestamp, signature, publicKey, nowSec = Math.floor(Date.now() / 1000)) {
  if (!publicKey || !signature || !timestamp) return false;
  // Freshness: a captured signed interaction must not be replayable
  // indefinitely. Same five-minute window as Slack. Discord timestamps
  // are unix seconds (possibly fractional); reject anything else.
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
  const pubHex = String(publicKey).trim();
  const sigHex = String(signature).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(pubHex) || !/^[0-9a-fA-F]{128}$/.test(sigHex)) return false;
  try {
    // Wrap the raw 32-byte Ed25519 key in an SPKI DER header for Node.
    const der = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(pubHex, 'hex'),
    ]);
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
    const message = Buffer.concat([Buffer.from(String(timestamp), 'utf8'), body]);
    return crypto.verify(null, message, key, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) || undefined;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key];
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function parseBody(rawBody) {
  if (rawBody == null) return null;
  if (typeof rawBody === 'object' && !Buffer.isBuffer(rawBody)) return rawBody;
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Pull the request text out of a Discord interaction: a slash-command
// string option (preferring text/prompt/message/content, searching
// subcommand options too) or a modal text input value.
function extractDiscordText(body) {
  const data = (body && body.data) || {};
  const options = [];
  const collect = (list) => {
    for (const opt of Array.isArray(list) ? list : []) {
      if (!opt || typeof opt !== 'object') continue;
      if (typeof opt.value === 'string') options.push(opt);
      collect(opt.options);
    }
  };
  collect(data.options);
  const preferred = options.find((o) => ['text', 'prompt', 'message', 'content'].includes(o.name));
  const chosen = preferred || options[0];
  if (chosen && chosen.value.trim()) return chosen.value.trim();
  for (const row of Array.isArray(data.components) ? data.components : []) {
    for (const comp of (row && Array.isArray(row.components)) ? row.components : []) {
      if (comp && typeof comp.value === 'string' && comp.value.trim()) return comp.value.trim();
    }
  }
  return '';
}

class Channels {
  constructor({ config = {}, onMessage = null, fetchImpl = fetch, log = null, dedupeFile = null } = {}) {
    this.config = config || {};
    this.onMessage = onMessage;
    this.fetchImpl = fetchImpl;
    this.log = typeof log === 'function' ? log : () => {};
    this._polling = null; // { stopped, controller, promise, offset }
    // Slack event_id / Discord interaction id dedupe. Persisted when a
    // dedupeFile is configured so a service retry/replay after a daemon
    // restart does not run the agent a second time.
    this._seenWebhookIds = new Map(); // id -> first-seen epoch ms
    this.dedupeFile = null;
    if (dedupeFile) this.setDedupeFile(dedupeFile);
  }

  setDedupeFile(file) {
    this.dedupeFile = file ? String(file) : null;
    if (!this.dedupeFile) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.dedupeFile, 'utf8'));
      const entries = Array.isArray(parsed) ? parsed : parsed.seen;
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (Array.isArray(entry) && typeof entry[0] === 'string') {
            this._seenWebhookIds.set(entry[0], Number(entry[1]) || Date.now());
          } else if (typeof entry === 'string') {
            this._seenWebhookIds.set(entry, Date.now());
          }
        }
      }
      this._pruneSeen();
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        this.log(`[channels] webhook dedupe file unreadable, starting empty: ${err.message}`);
      }
    }
  }

  _pruneSeen() {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const [id, at] of this._seenWebhookIds) {
      if (!(at >= cutoff)) this._seenWebhookIds.delete(id);
    }
    while (this._seenWebhookIds.size > 1000) {
      this._seenWebhookIds.delete(this._seenWebhookIds.keys().next().value);
    }
  }

  _persistSeen() {
    if (!this.dedupeFile) return;
    try {
      fs.mkdirSync(path.dirname(this.dedupeFile), { recursive: true });
      const tmp = `${this.dedupeFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ seen: [...this._seenWebhookIds] }), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.dedupeFile);
    } catch (err) {
      this.log(`[channels] webhook dedupe persist failed: ${err && err.message ? err.message : err}`);
    }
  }

  // --- configuration -------------------------------------------------------

  _telegram() {
    const c = this.config.telegram || {};
    return c.token ? c : null;
  }

  _discord() {
    const c = this.config.discord || {};
    return c.webhookUrl ? c : null;
  }

  _slack() {
    const c = this.config.slack || {};
    return c.webhookUrl ? c : null;
  }

  _line() {
    const c = this.config.line || {};
    return c.channelAccessToken ? c : null;
  }

  enabledChannels() {
    const enabled = [];
    if (this._telegram()) enabled.push('telegram');
    // Receive-only setups count as enabled: Discord interactions can be
    // answered by editing the deferred response, without an incoming
    // webhook URL, and Slack events can be received with only a signing
    // secret (replies still need webhookUrl).
    const discord = this.config.discord || {};
    if (discord.webhookUrl || discord.publicKey) enabled.push('discord');
    const slack = this.config.slack || {};
    if (slack.webhookUrl || slack.signingSecret) enabled.push('slack');
    if (this._line()) enabled.push('line');
    return enabled;
  }

  isEnabled(channel) {
    return this.enabledChannels().includes(channel);
  }

  // Whether inbound webhooks for this channel carry authentication the
  // real service actually sends, verified in handleWebhook. The daemon
  // lets such webhooks past the gateway token; anything else must pass
  // the gateway/local gate, so unauthenticated Discord/Slack endpoints
  // fail closed instead of trusting a header those services never send.
  hasWebhookAuth(channel) {
    const c = this.config[channel] || {};
    switch (channel) {
      case 'line': return Boolean(c.channelSecret);
      case 'telegram': return Boolean(c.webhookSecret);
      case 'slack': return Boolean(c.signingSecret);
      case 'discord': return Boolean(c.publicKey);
      default: return false;
    }
  }

  // Telegram's secret_token is the only shared-secret header a real
  // service sends. LINE/Slack/Discord signatures are checked in their
  // handlers; a discord/slack webhookSecret is ignored (see header note).
  _webhookSecretOk(channel, headers) {
    if (channel !== 'telegram') return true;
    const c = this.config.telegram || {};
    if (!c.webhookSecret) return true; // not configured: daemon gate decides
    const provided = headerValue(headers, 'x-telegram-bot-api-secret-token');
    if (!provided) return false;
    const expected = Buffer.from(String(c.webhookSecret), 'utf8');
    const actual = Buffer.from(String(provided), 'utf8');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  // True when this webhook id was already processed (Slack retries and
  // Discord replays must not run the agent twice). Bounded FIFO set.
  _seenOnce(key) {
    if (!key) return false;
    const id = String(key);
    this._pruneSeen();
    if (this._seenWebhookIds.has(id)) return true;
    this._seenWebhookIds.set(id, Date.now());
    this._pruneSeen();
    // Persist before emitting: if the daemon dies after accepting the
    // webhook, the retry after restart is still recognised as a replay.
    this._persistSeen();
    return false;
  }

  // --- sending -------------------------------------------------------------

  async _post(url, payload, headers = {}, method = 'POST') {
    let res;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
    const status = res && typeof res.status === 'number' ? res.status : 0;
    const ok = res && typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
    let data = null;
    try {
      if (res && typeof res.json === 'function') data = await res.json();
    } catch {
      data = null; // e.g. Discord/Slack webhooks reply with plain text
    }
    if (!ok) {
      const detail = data && (data.description || data.message || data.error);
      return { ok: false, status, error: detail || `HTTP ${status}`, data };
    }
    return { ok: true, status, data };
  }

  async sendTelegram(chatId, text) {
    const c = this._telegram();
    if (!c) return { ...NOT_CONFIGURED };
    return this._post(`${TELEGRAM_API_BASE}/bot${c.token}/sendMessage`, {
      chat_id: chatId,
      text: String(text ?? ''),
    });
  }

  async sendDiscord(text) {
    const c = this._discord();
    if (!c) return { ...NOT_CONFIGURED };
    return this._post(c.webhookUrl, { content: String(text ?? '') });
  }

  async sendSlack(text) {
    const c = this._slack();
    if (!c) return { ...NOT_CONFIGURED };
    return this._post(c.webhookUrl, { text: String(text ?? '') });
  }

  async sendLine(to, text) {
    const c = this._line();
    if (!c) return { ...NOT_CONFIGURED };
    return this._post(
      `${LINE_API_BASE}/push`,
      { to, messages: [{ type: 'text', text: String(text ?? '') }] },
      { authorization: `Bearer ${c.channelAccessToken}` },
    );
  }

  async replyLine(replyToken, text) {
    const c = this._line();
    if (!c) return { ...NOT_CONFIGURED };
    return this._post(
      `${LINE_API_BASE}/reply`,
      { replyToken, messages: [{ type: 'text', text: String(text ?? '') }] },
      { authorization: `Bearer ${c.channelAccessToken}` },
    );
  }

  // Convenience router used by the daemon to answer an inbound message.
  async reply(message, text) {
    if (!message) return { ok: false, error: 'no message' };
    switch (message.channel) {
      case 'telegram':
        return this.sendTelegram(message.chatId ?? message.replyToken ?? message.sender, text);
      case 'discord':
        // Edit the deferred interaction response into the answer: works
        // without an incoming webhook URL and lands in the channel the
        // command was invoked from.
        if (message.interactionToken && message.applicationId) {
          const appId = encodeURIComponent(String(message.applicationId));
          const token = encodeURIComponent(String(message.interactionToken));
          return this._post(
            `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`,
            { content: String(text ?? '') },
            {},
            'PATCH',
          );
        }
        return this.sendDiscord(text);
      case 'slack':
        return this.sendSlack(text);
      case 'line':
        return message.replyToken
          ? this.replyLine(message.replyToken, text)
          : this.sendLine(message.sender, text);
      default:
        return { ok: false, error: `unknown channel: ${message.channel}` };
    }
  }

  // --- receiving (webhooks) ------------------------------------------------

  async _emit(message) {
    if (typeof this.onMessage !== 'function') return false;
    await this.onMessage(message);
    return true;
  }

  // Handle an inbound webhook. Returns { ok, handled } where handled is the
  // number of messages passed to onMessage. Never throws for bad input.
  async handleWebhook(channel, { headers = {}, rawBody = '' } = {}) {
    try {
      if (channel !== 'line' && !this._webhookSecretOk(channel, headers)) {
        return { ok: false, handled: 0, error: 'invalid signature' };
      }
      switch (channel) {
        case 'discord':
          return await this._handleDiscordWebhook(headers, rawBody);
        case 'slack':
          return await this._handleSlackWebhook(headers, rawBody);
        case 'line':
          return await this._handleLineWebhook(headers, rawBody);
        case 'telegram':
          return await this._handleTelegramWebhook(rawBody);
        default:
          return { ok: false, handled: 0, error: `unknown channel: ${channel}` };
      }
    } catch (err) {
      this.log(`[channels] ${channel} webhook error: ${err && err.message ? err.message : err}`);
      return { ok: false, handled: 0, error: err && err.message ? err.message : String(err) };
    }
  }

  // Discord/Slack style payloads: { content|text, username|user_name, user_id }.
  async _handleGenericWebhook(channel, rawBody) {
    const body = parseBody(rawBody);
    if (!body) return { ok: false, handled: 0, error: 'invalid JSON' };
    const text = body.content ?? body.text;
    if (typeof text !== 'string' || text === '') {
      return { ok: false, handled: 0, error: 'no text' };
    }
    const sender = body.user_id ?? body.username ?? body.user_name ?? null;
    const handled = (await this._emit({ channel, sender, text, replyToken: null })) ? 1 : 0;
    return { ok: true, handled };
  }

  // Slack Events API / slash commands. When a signing secret is
  // configured the HMAC signature is mandatory; without one the daemon
  // gate has already decided (gateway token / localhost), and only the
  // legacy generic payload shape is expected.
  async _handleSlackWebhook(headers, rawBody) {
    const c = this.config.slack || {};
    if (c.signingSecret) {
      const ok = verifySlackSignature(
        rawBody,
        headerValue(headers, 'x-slack-request-timestamp'),
        headerValue(headers, 'x-slack-signature'),
        c.signingSecret,
      );
      if (!ok) return { ok: false, handled: 0, error: 'invalid signature' };
    }
    let body = parseBody(rawBody);
    if (!body) {
      // Slash commands arrive form-encoded: command=/amubuff&text=...&user_id=U...
      const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
      const form = new URLSearchParams(text);
      if (form.has('text') || form.has('user_id') || form.has('command')) {
        body = Object.fromEntries(form.entries());
      }
    }
    if (!body) return { ok: false, handled: 0, error: 'invalid JSON' };
    if (body.type === 'url_verification') {
      return { ok: true, handled: 0, response: { challenge: body.challenge } };
    }
    if (body.type === 'event_callback') {
      const event = body.event || {};
      // Ignore our own / other bots' messages and edits, or the reply
      // posted via the incoming webhook would retrigger the agent.
      if (event.bot_id || ['bot_message', 'message_changed', 'message_deleted'].includes(event.subtype)) {
        return { ok: true, handled: 0 };
      }
      if (!['message', 'app_mention'].includes(event.type)) return { ok: true, handled: 0 };
      const text = typeof event.text === 'string'
        ? event.text.replace(/^<@[^>]+>\s*/, '').trim()
        : '';
      if (!text) return { ok: true, handled: 0 };
      if (this._seenOnce(body.event_id && `slack:${body.event_id}`)) {
        return { ok: true, handled: 0 };
      }
      const handled = (await this._emit({
        channel: 'slack', sender: event.user ?? null, text, replyToken: null,
      })) ? 1 : 0;
      return { ok: true, handled };
    }
    // Legacy generic payload (local relay / tests): { text, user_id|user_name }.
    const text = body.text ?? body.content;
    if (typeof text !== 'string' || text === '') {
      return { ok: false, handled: 0, error: 'no text' };
    }
    const sender = body.user_id ?? body.user_name ?? body.username ?? null;
    const handled = (await this._emit({ channel: 'slack', sender, text, replyToken: null })) ? 1 : 0;
    return { ok: true, handled };
  }

  // Discord Interactions endpoint. When a public key is configured the
  // Ed25519 signature is mandatory (Discord also probes with signed
  // PINGs and invalid signatures when the URL is saved). Commands are
  // acked immediately with a deferred response (type 5); the agent's
  // answer later edits that deferred response. Without a public
  // key the daemon gate has already decided and only the legacy generic
  // payload shape is expected.
  async _handleDiscordWebhook(headers, rawBody) {
    const c = this.config.discord || {};
    if (c.publicKey) {
      const ok = verifyDiscordSignature(
        rawBody,
        headerValue(headers, 'x-signature-timestamp'),
        headerValue(headers, 'x-signature-ed25519'),
        c.publicKey,
      );
      if (!ok) return { ok: false, handled: 0, error: 'invalid signature' };
    }
    const body = parseBody(rawBody);
    if (!body) return { ok: false, handled: 0, error: 'invalid JSON' };
    if (body.type === 1) return { ok: true, handled: 0, response: { type: 1 } }; // PING -> PONG
    if (body.type === 2 || body.type === 5) {
      const text = extractDiscordText(body);
      if (!text) {
        return {
          ok: true,
          handled: 0,
          response: {
            type: 4,
            data: { content: 'text オプションに依頼内容を入れてください', flags: 64 },
          },
        };
      }
      if (this._seenOnce(body.id && `discord:${body.id}`)) {
        return { ok: true, handled: 0, response: { type: 5 } };
      }
      const sender = (body.member && body.member.user && body.member.user.id)
        ?? (body.user && body.user.id)
        ?? null;
      const handled = (await this._emit({
        channel: 'discord',
        sender,
        text,
        replyToken: null,
        interactionToken: body.token ?? null,
        applicationId: body.application_id ?? null,
      })) ? 1 : 0;
      return { ok: true, handled, response: { type: 5 } };
    }
    if (typeof body.type === 'number') {
      // Unsupported interaction type: ack so Discord does not retry.
      return { ok: true, handled: 0, response: { type: 5 } };
    }
    // Legacy generic payload (local relay / tests): { content, user_id|username }.
    return this._handleGenericWebhook('discord', rawBody);
  }

  async _handleLineWebhook(headers, rawBody) {
    const c = this.config.line || {};
    if (c.channelSecret) {
      const signature = headerValue(headers, 'x-line-signature');
      if (!verifyLineSignature(rawBody, signature, c.channelSecret)) {
        return { ok: false, handled: 0, error: 'invalid signature' };
      }
    }
    const body = parseBody(rawBody);
    if (!body || !Array.isArray(body.events)) {
      return { ok: false, handled: 0, error: 'invalid JSON' };
    }
    let handled = 0;
    for (const event of body.events) {
      if (!event || event.type !== 'message') continue;
      const msg = event.message || {};
      if (msg.type !== 'text' || typeof msg.text !== 'string') continue;
      const source = event.source || {};
      const sender = source.userId ?? source.groupId ?? source.roomId ?? null;
      if (await this._emit({
        channel: 'line',
        sender,
        text: msg.text,
        replyToken: event.replyToken ?? null,
      })) handled++;
    }
    return { ok: true, handled };
  }

  async _handleTelegramWebhook(rawBody) {
    const body = parseBody(rawBody);
    const msg = body && (body.message || body.edited_message);
    if (!msg || typeof msg.text !== 'string') {
      return { ok: false, handled: 0, error: 'no text' };
    }
    if (!this._telegramAllowed(msg)) return { ok: true, handled: 0 };
    const chatId = msg.chat && msg.chat.id;
    const handled = (await this._emit({
      channel: 'telegram',
      sender: (msg.from && msg.from.id) ?? chatId ?? null,
      text: msg.text,
      replyToken: chatId ?? null,
      chatId: chatId ?? null,
    })) ? 1 : 0;
    return { ok: true, handled };
  }

  _telegramAllowed(msg) {
    const c = this.config.telegram || {};
    const allowFrom = Array.isArray(c.allowFrom) ? c.allowFrom : [];
    if (allowFrom.length === 0) return true;
    const candidates = [
      msg.from && msg.from.id,
      msg.from && msg.from.username,
      msg.chat && msg.chat.id,
    ].filter((v) => v !== undefined && v !== null).map(String);
    return allowFrom.map(String).some((allowed) => candidates.includes(allowed));
  }

  // --- Telegram long polling -----------------------------------------------

  // Starts the getUpdates loop. Returns a promise that resolves when the loop
  // stops (via stopTelegramPolling). Safe to call when already polling.
  startTelegramPolling({ timeoutSec = 25, retryDelayMs = 1000, idleDelayMs = 0 } = {}) {
    if (this._polling) return this._polling.promise;
    const c = this._telegram();
    if (!c) {
      this.log('[channels] telegram polling not started: not configured');
      return Promise.resolve(false);
    }
    const state = { stopped: false, controller: null, offset: 0, promise: null };
    state.promise = this._pollLoop(c, state, { timeoutSec, retryDelayMs, idleDelayMs })
      .catch((err) => this.log(`[channels] telegram polling stopped: ${err && err.message ? err.message : err}`))
      .finally(() => {
        if (this._polling === state) this._polling = null;
      });
    this._polling = state;
    return state.promise;
  }

  async _pollLoop(c, state, { timeoutSec, retryDelayMs, idleDelayMs }) {
    while (!state.stopped) {
      let updates = null;
      try {
        state.controller = typeof AbortController === 'function' ? new AbortController() : null;
        const res = await this.fetchImpl(`${TELEGRAM_API_BASE}/bot${c.token}/getUpdates`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ offset: state.offset, timeout: timeoutSec }),
          signal: state.controller ? state.controller.signal : undefined,
        });
        const data = res && typeof res.json === 'function' ? await res.json() : null;
        if (data && data.ok && Array.isArray(data.result)) {
          updates = data.result;
        } else if (!state.stopped) {
          const code = (data && data.error_code) || (res && res.status);
          if (code === 409) {
            // Another process is long-polling the same bot token. Usually a
            // leftover daemon: say so plainly and back off harder.
            this.log('[channels] telegram getUpdates conflict (409): 別のプロセスが同じボットをpollingしています。古いデーモンが残っていないか amubuff daemon status で確認してください');
            state.conflict = true;
          } else {
            this.log(`[channels] telegram getUpdates failed (${code}): ${(data && data.description) || ''}`.trim());
          }
        }
      } catch (err) {
        if (state.stopped) break;
        this.log(`[channels] telegram getUpdates error: ${err && err.message ? err.message : err}`);
      }
      if (state.stopped) break;
      if (updates === null) {
        const waitMs = state.conflict ? Math.max(retryDelayMs * 5, 5000) : retryDelayMs;
        for (let waited = 0; waited < waitMs && !state.stopped; waited += 100) {
          await sleep(Math.min(100, waitMs - waited));
        }
        state.conflict = false;
        continue;
      }
      for (const update of updates) {
        if (update && typeof update.update_id === 'number') {
          state.offset = Math.max(state.offset, update.update_id + 1);
        }
        const msg = update && (update.message || update.edited_message);
        if (!msg || typeof msg.text !== 'string') continue;
        if (!this._telegramAllowed(msg)) {
          this.log('[channels] telegram message ignored: sender not in allowFrom');
          continue;
        }
        const chatId = msg.chat && msg.chat.id;
        try {
          await this._emit({
            channel: 'telegram',
            sender: (msg.from && msg.from.id) ?? chatId ?? null,
            text: msg.text,
            replyToken: chatId ?? null,
            chatId: chatId ?? null,
          });
        } catch (err) {
          this.log(`[channels] telegram onMessage error: ${err && err.message ? err.message : err}`);
        }
      }
      if (updates.length === 0 && idleDelayMs > 0) await sleep(idleDelayMs);
    }
    return true;
  }

  // Stops the polling loop; resolves once it has exited.
  async stopTelegramPolling() {
    const state = this._polling;
    if (!state) return false;
    state.stopped = true;
    if (state.controller) {
      try { state.controller.abort(); } catch { /* ignore */ }
    }
    await state.promise;
    return true;
  }

  get telegramPolling() {
    return Boolean(this._polling);
  }
}

module.exports = { Channels, verifyLineSignature, verifySlackSignature, verifyDiscordSignature };
