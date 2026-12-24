'use strict';

// CDP（Chrome DevTools Protocol）ブラウザ制御。外部依存なし。
// WebSocket クライアントも自前実装（RFC 6455 のフレーム処理のみ）。
//
// 未検証事項:
//   - 実ブラウザ（Chrome/Chromium）との接続は未検証。テストは net モジュールで
//     作ったフェイク WS サーバー相手に、ハンドシェイク・フレーム往復・
//     CDP の id 対応付けまでを確認しているだけ。
//   - launchChrome の起動フラグ（--headless=new 等）と findChrome の候補パスは
//     実機で確認していない。Chrome のバージョンや OS で要調整の可能性がある。
//   - wss://（TLS）接続、permessage-deflate 等の拡張、巨大メッセージの
//     実ブラウザでの挙動は未検証。拡張はネゴシエーションしない。

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { spawn } = require('child_process');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODES = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };
const DEFAULT_MAX_PAYLOAD = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// WebSocket フレーム
// ---------------------------------------------------------------------------

// 1フレームをエンコードする。
//   payload: string（text フレーム）か Buffer（binary フレーム）
//   options.opcode: 明示指定（ping/pong/close/continuation 等）
//   options.fin:    false で分割フレームの途中（既定 true）
//   options.mask:   true でランダムなマスクキー、Buffer ならそのキーを使う、
//                   false でマスクなし。クライアント送信はマスク必須なので
//                   既定は true。サーバー側（テストのフェイク等）は false。
function encodeFrame(payload, { opcode, fin = true, mask = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const op = opcode === undefined ? (Buffer.isBuffer(payload) ? OPCODES.binary : OPCODES.text) : opcode;
  const maskKey = mask === true ? crypto.randomBytes(4) : Buffer.isBuffer(mask) ? mask : null;
  if (maskKey && maskKey.length !== 4) throw new Error('mask key must be a 4-byte Buffer');

  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  if (maskKey) headerLen += 4;

  const frame = Buffer.alloc(headerLen + len);
  frame[0] = (fin ? 0x80 : 0x00) | (op & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = len;
  } else if (len <= 0xffff) {
    frame[1] = 126;
    frame.writeUInt16BE(len, offset);
    offset += 2;
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), offset);
    offset += 8;
  }
  if (maskKey) {
    frame[1] |= 0x80;
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) frame[offset + i] = data[i] ^ maskKey[i % 4];
  } else {
    data.copy(frame, offset);
  }
  return frame;
}

// 受信バイト列からフレームを切り出すデコーダ。
//   const decoder = new FrameDecoder({ onMessage, onPing, onPong, onClose });
//   const events = decoder.push(chunk); // イベント配列も返す
// イベント:
//   { type: 'message', opcode, data: Buffer, text: string }
//   { type: 'ping' | 'pong', data: Buffer }
//   { type: 'close', code: number|null, reason: string, data: Buffer }
//   { type: 'error', error: Error }
// 分割フレーム（fin=0 + continuation）は組み立ててから message として出す。
// 分割の途中に割り込む ping/pong/close はその場でイベント化する。
// プロトコル違反は error イベントにして、以降の入力は捨てる。
class FrameDecoder {
  constructor({ onMessage, onPing, onPong, onClose, onError, maxPayload = DEFAULT_MAX_PAYLOAD } = {}) {
    this.onMessage = onMessage;
    this.onPing = onPing;
    this.onPong = onPong;
    this.onClose = onClose;
    this.onError = onError;
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
    this.fragments = null; // { opcode, chunks: Buffer[], size }
    this.failed = false;
    this.closed = false;
  }

  push(chunk) {
    const events = [];
    if (this.failed || this.closed) return events;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, incoming]) : incoming;

    for (;;) {
      const frame = this._tryReadFrame();
      if (!frame) break;
      if (frame.error) {
        this._fail(events, frame.error);
        break;
      }
      this._handleFrame(frame, events);
      if (this.failed || this.closed) break;
    }
    return events;
  }

  _fail(events, error) {
    this.failed = true;
    this.buffer = Buffer.alloc(0);
    this.fragments = null;
    const event = { type: 'error', error };
    events.push(event);
    if (this.onError) this.onError(error);
  }

  // 完全なフレームが揃っていれば { fin, opcode, payload } を返し、
  // 足りなければ null、プロトコル違反なら { error } を返す。
  _tryReadFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const rsv = buf[0] & 0x70;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;

    if (rsv !== 0) return { error: new Error('WebSocket frame has reserved bits set (extensions are not supported)') };
    if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(opcode)) {
      return { error: new Error(`Unknown WebSocket opcode 0x${opcode.toString(16)}`) };
    }
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(this.maxPayload)) return { error: new Error('WebSocket frame exceeds max payload') };
      len = Number(big);
    }
    if (len > this.maxPayload) return { error: new Error('WebSocket frame exceeds max payload') };
    if (opcode >= 0x8 && (!fin || len > 125)) {
      return { error: new Error('WebSocket control frames must not be fragmented and must be <= 125 bytes') };
    }

    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + len) return null;

    let payload = Buffer.from(buf.subarray(offset, offset + len));
    if (maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
    }
    this.buffer = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  _handleFrame({ fin, opcode, payload }, events) {
    if (opcode === OPCODES.ping || opcode === OPCODES.pong) {
      const type = opcode === OPCODES.ping ? 'ping' : 'pong';
      events.push({ type, data: payload });
      const cb = type === 'ping' ? this.onPing : this.onPong;
      if (cb) cb(payload);
      return;
    }
    if (opcode === OPCODES.close) {
      this.closed = true;
      this.buffer = Buffer.alloc(0);
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : null;
      const reason = payload.length > 2 ? payload.toString('utf8', 2) : '';
      events.push({ type: 'close', code, reason, data: payload });
      if (this.onClose) this.onClose(code, reason);
      return;
    }
    if (opcode === OPCODES.continuation) {
      if (!this.fragments) {
        this._fail(events, new Error('WebSocket continuation frame without a fragmented message'));
        return;
      }
      this.fragments.chunks.push(payload);
      this.fragments.size += payload.length;
      if (this.fragments.size > this.maxPayload) {
        this._fail(events, new Error('WebSocket message exceeds max payload'));
        return;
      }
      if (fin) {
        const { opcode: msgOpcode, chunks } = this.fragments;
        this.fragments = null;
        this._emitMessage(msgOpcode, Buffer.concat(chunks), events);
      }
      return;
    }
    // text / binary
    if (this.fragments) {
      this._fail(events, new Error('WebSocket data frame arrived while a fragmented message is incomplete'));
      return;
    }
    if (fin) {
      this._emitMessage(opcode, payload, events);
    } else {
      this.fragments = { opcode, chunks: [payload], size: payload.length };
    }
  }

  _emitMessage(opcode, data, events) {
    const event = { type: 'message', opcode, data, text: data.toString('utf8') };
    events.push(event);
    if (this.onMessage) this.onMessage(event);
  }
}

// ---------------------------------------------------------------------------
// WebSocket クライアント（CDP 用の最小実装）
// ---------------------------------------------------------------------------

function acceptKeyFor(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

// ws:// / wss:// へ接続して { send(text), close(), socket } を返す。
// onMessage(text), onClose(), onError(err) はコールバックで受ける。
// ping には自動で pong を返し、close には close を返してソケットを閉じる。
function connectWebSocket(urlString, { onMessage, onClose, onError, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch {
      reject(new Error(`Invalid WebSocket URL: ${urlString}`));
      return;
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      reject(new Error(`Unsupported WebSocket scheme: ${url.protocol}`));
      return;
    }
    const secure = url.protocol === 'wss:';
    const port = url.port ? Number(url.port) : secure ? 443 : 80;
    const host = url.hostname;
    const resource = (url.pathname || '/') + url.search;
    const key = crypto.randomBytes(16).toString('base64');

    const socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });

    let settled = false;
    let handshakeDone = false;
    let closeSent = false;
    let closeNotified = false;
    let handshakeBuffer = Buffer.alloc(0);

    const notifyClose = () => {
      if (closeNotified) return;
      closeNotified = true;
      if (onClose) onClose();
    };

    const client = {
      socket,
      send(text) {
        if (socket.destroyed || closeSent) throw new Error('WebSocket is closed');
        socket.write(encodeFrame(String(text), { opcode: OPCODES.text, mask: true }));
      },
      close() {
        if (closeSent) return;
        closeSent = true;
        try {
          if (!socket.destroyed && handshakeDone) {
            socket.write(encodeFrame(Buffer.alloc(0), { opcode: OPCODES.close, mask: true }));
          }
        } catch {
          // 送信できなくてもソケットは閉じる
        }
        socket.end();
        // 相手が閉じ返さない場合に備えて少し待ってから破棄する
        const timer = setTimeout(() => socket.destroy(), 250);
        if (timer.unref) timer.unref();
      },
    };

    const decoder = new FrameDecoder({
      onMessage(event) {
        if (onMessage) onMessage(event.text);
      },
      onPing(data) {
        if (!socket.destroyed && !closeSent) {
          socket.write(encodeFrame(data, { opcode: OPCODES.pong, mask: true }));
        }
      },
      onClose() {
        if (!closeSent) {
          closeSent = true;
          try {
            socket.write(encodeFrame(Buffer.alloc(0), { opcode: OPCODES.close, mask: true }));
          } catch {
            // ignore
          }
        }
        socket.end();
        notifyClose();
      },
      onError(err) {
        if (onError) onError(err);
        socket.destroy();
      },
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`WebSocket handshake timed out after ${timeoutMs} ms`));
      }
    }, timeoutMs);
    if (timer.unref) timer.unref();

    socket.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      } else if (onError) {
        onError(err);
      }
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (handshakeDone) notifyClose();
    });

    const onConnect = () => {
      const hostHeader = url.port ? `${host}:${port}` : host;
      const request =
        `GET ${resource} HTTP/1.1\r\n` +
        `Host: ${hostHeader}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n' +
        '\r\n';
      socket.write(request);
    };
    if (secure) socket.once('secureConnect', onConnect);
    else socket.once('connect', onConnect);

    socket.on('data', (chunk) => {
      if (handshakeDone) {
        decoder.push(chunk);
        return;
      }
      handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
      const headerEnd = handshakeBuffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (handshakeBuffer.length > 64 * 1024) {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            socket.destroy();
            reject(new Error('WebSocket handshake response headers are too large'));
          }
        }
        return;
      }
      const headers = handshakeBuffer.subarray(0, headerEnd).toString('latin1');
      const rest = handshakeBuffer.subarray(headerEnd + 4);
      handshakeBuffer = Buffer.alloc(0);
      const statusLine = headers.split('\r\n')[0] || '';
      const acceptMatch = headers.match(/^sec-websocket-accept:\s*(.+)$/im);
      clearTimeout(timer);
      if (!/^HTTP\/1\.[01] 101\b/.test(statusLine)) {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`WebSocket handshake failed: ${statusLine || 'no response'}`));
        }
        return;
      }
      if (!acceptMatch || acceptMatch[1].trim() !== acceptKeyFor(key)) {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error('WebSocket handshake failed: Sec-WebSocket-Accept mismatch'));
        }
        return;
      }
      handshakeDone = true;
      if (!settled) {
        settled = true;
        resolve(client);
      }
      if (rest.length) decoder.push(rest);
    });
  });
}

// ---------------------------------------------------------------------------
// CDP クライアント
// ---------------------------------------------------------------------------

// Chrome の --remote-debugging-port へ接続する CDP クライアント。
//   const cdp = new CdpClient({ endpoint: 'http://127.0.0.1:9222' });
//   await cdp.connect();
//   await cdp.navigate('https://example.com/');
//   const text = await cdp.pageText();
//   cdp.close();
// 実ブラウザ相手は未検証（冒頭コメント参照）。
class CdpClient {
  constructor({ endpoint = 'http://127.0.0.1:9222', fetchImpl = fetch, timeoutMs = 30000, webSocketFactory } = {}) {
    this.endpoint = String(endpoint || 'http://127.0.0.1:9222').replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    // テスト用の差し替え口。既定は自前 WS クライアント。
    this.webSocketFactory = webSocketFactory || connectWebSocket;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.eventHandlers = new Map(); // method -> Set<handler>
  }

  // /json/list からページターゲットを探して WS 接続する。
  async connect() {
    if (this.ws) return this;
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch is not available');
    const res = await this.fetchImpl(this.endpoint + '/json/list');
    if (res && typeof res.ok === 'boolean' && !res.ok) {
      throw new Error(`CDP /json/list returned HTTP ${res.status} (${this.endpoint})`);
    }
    const targets = await res.json();
    const list = Array.isArray(targets) ? targets : [];
    const page =
      list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) ||
      list.find((t) => t && t.webSocketDebuggerUrl);
    if (!page) throw new Error(`No debuggable page found at ${this.endpoint}/json/list`);

    this.ws = await this.webSocketFactory(page.webSocketDebuggerUrl, {
      onMessage: (text) => this._onMessage(text),
      onClose: () => this._onSocketClose(),
      onError: () => this._onSocketClose(),
      timeoutMs: Math.min(this.timeoutMs, 10000),
    });
    return this;
  }

  _onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return; // JSON でないメッセージは無視する
    }
    if (msg && typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const detail = msg.error.data ? `: ${msg.error.data}` : '';
        entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message || 'unknown error'}${detail}`));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg && typeof msg.method === 'string') {
      const handlers = this.eventHandlers.get(msg.method);
      if (handlers) for (const handler of [...handlers]) handler(msg.params || {});
    }
  }

  _onSocketClose() {
    this.ws = null;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`CDP connection closed while waiting for ${entry.method}`));
    }
  }

  // CDP イベント（Page.loadEventFired 等）の購読。解除関数を返す。
  on(method, handler) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, new Set());
    this.eventHandlers.get(method).add(handler);
    return () => {
      const set = this.eventHandlers.get(method);
      if (set) set.delete(handler);
    };
  }

  // CDP コマンドを送り、result を返す。error 応答・タイムアウト・切断で reject。
  send(method, params = {}) {
    if (!this.ws) return Promise.reject(new Error('CDP client is not connected. Call connect() first.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  // ページ遷移。既定では遷移開始までで戻る（読み込み完了は待たない）。
  // { waitForLoad: true } で Page.loadEventFired を待つ（実ブラウザ未検証）。
  async navigate(url, { waitForLoad = false } = {}) {
    const target = String(url ?? '');
    if (!/^(https?:\/\/|about:blank$)/.test(target)) {
      throw new Error(`navigate only accepts http/https URLs or about:blank: ${target || '(empty)'}`);
    }
    await this.send('Page.enable');
    let loadPromise = null;
    if (waitForLoad) {
      loadPromise = new Promise((resolve) => {
        const off = this.on('Page.loadEventFired', () => {
          off();
          resolve();
        });
      });
    }
    const result = await this.send('Page.navigate', { url: target });
    if (result && result.errorText) throw new Error(`Navigation failed: ${result.errorText}`);
    if (loadPromise) await loadPromise;
    return result;
  }

  // 式を評価して値を返す（returnByValue + awaitPromise）。
  // 例外が起きたら Error を投げる。関数や DOM ノード等、値として
  // 返せないものは undefined になることがある。
  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', {
      expression: String(expression ?? ''),
      returnByValue: true,
      awaitPromise: true,
    });
    if (response && response.exceptionDetails) {
      const details = response.exceptionDetails;
      const description =
        (details.exception && (details.exception.description || details.exception.value)) || details.text || 'evaluation failed';
      throw new Error(`evaluate failed: ${description}`);
    }
    const result = (response && response.result) || {};
    return result.value;
  }

  // 表示中ページのテキスト（document.body.innerText）。
  async pageText() {
    const text = await this.evaluate('document.body ? document.body.innerText : ""');
    return typeof text === 'string' ? text : '';
  }

  close() {
    const ws = this.ws;
    this.ws = null;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP client closed'));
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Chrome の探索と起動（実機未検証）
// ---------------------------------------------------------------------------

function chromeCandidates(platform, env) {
  const fromEnv = [env.AMUBUFF_CHROME_PATH, env.CHROME_PATH].filter((v) => typeof v === 'string' && v.trim());
  let known = [];
  if (platform === 'darwin') {
    known = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    ];
  } else if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      known.push(path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      known.push(path.win32.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
  } else {
    known = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/brave-browser',
    ];
  }
  // PATH 上の実行ファイル名も候補に入れる
  const names =
    platform === 'win32'
      ? ['chrome.exe', 'chromium.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const fromPath = [];
  for (const dir of pathDirs) {
    for (const name of names) fromPath.push(path.join(dir, name));
  }
  return [...fromEnv.map((v) => v.trim()), ...known, ...fromPath];
}

// よくある場所から Chrome/Chromium 実行ファイルを探す。無ければ null。
// 実機未検証: 候補パスは一般的な配置を並べたもので、全環境を網羅しない。
function findChrome({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  for (const candidate of chromeCandidates(platform, env || {})) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // 読めない候補は飛ばす
    }
  }
  return null;
}

// Chrome を子プロセスで起動し、デバッグ endpoint が応答するまで待つ。
// 戻り値: { endpoint, port, chromePath, userDataDir, process, close() }
// close() は子プロセスを kill し、自動生成した userDataDir を消す。
// 実機未検証: フラグや起動待ちの挙動は実ブラウザで確認していない。
async function launchChrome({
  port = 9222,
  headless = true,
  chromePath,
  userDataDir,
  extraArgs = [],
  spawnImpl = spawn,
  fetchImpl = fetch,
  env = process.env,
  platform = process.platform,
  timeoutMs = 10000,
  pollIntervalMs = 100,
} = {}) {
  const exe = chromePath || findChrome({ env, platform });
  if (!exe) {
    throw new Error('Chrome/Chromium executable not found. Set AMUBUFF_CHROME_PATH or CHROME_PATH.');
  }
  const autoUserDataDir = !userDataDir;
  const profileDir = userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'amubuff-chrome-'));
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
  ];
  if (headless) args.push('--headless=new');
  args.push(...extraArgs, 'about:blank');

  const child = spawnImpl(exe, args, { stdio: 'ignore' });
  const endpoint = `http://127.0.0.1:${port}`;
  let closed = false;
  const handle = {
    endpoint,
    port,
    chromePath: exe,
    userDataDir: profileDir,
    process: child,
    close() {
      if (closed) return;
      closed = true;
      try {
        child.kill();
      } catch {
        // 既に終了している場合など
      }
      if (autoUserDataDir) {
        try {
          fs.rmSync(profileDir, { recursive: true, force: true });
        } catch {
          // Chrome がまだ掴んでいて消せなくても致命的ではない
        }
      }
    },
  };

  // /json/version が応答するまでポーリングする
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const res = await fetchImpl(endpoint + '/json/version');
      if (res && (typeof res.ok !== 'boolean' || res.ok)) return handle;
      lastError = new Error(`HTTP ${res && res.status}`);
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      handle.close();
      throw new Error(
        `Chrome did not expose ${endpoint}/json/version within ${timeoutMs} ms` +
          (lastError ? ` (${lastError.message})` : '')
      );
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}

module.exports = {
  encodeFrame,
  FrameDecoder,
  connectWebSocket,
  CdpClient,
  findChrome,
  launchChrome,
  OPCODES,
};
