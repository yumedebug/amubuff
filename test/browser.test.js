'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const net = require('net');
const { encodeFrame, FrameDecoder, CdpClient, findChrome, launchChrome, OPCODES } = require('../src/browser');

function decodeAll(chunks, options) {
  const decoder = new FrameDecoder(options);
  const events = [];
  for (const chunk of chunks) events.push(...decoder.push(chunk));
  return events;
}

test('encodeFrame/FrameDecoder round-trip masked and unmasked text', () => {
  const masked = encodeFrame('hello', { mask: Buffer.from([1, 2, 3, 4]) });
  assert.equal(masked[0], 0x81);
  assert.equal(masked[1] & 0x80, 0x80, 'mask bit set');
  assert.deepEqual(
    decodeAll([masked]).map((e) => [e.type, e.text]),
    [['message', 'hello']]
  );

  const plain = encodeFrame('world', { mask: false });
  assert.equal(plain[1] & 0x80, 0);
  assert.equal(decodeAll([plain])[0].text, 'world');

  // 既定はクライアント送信としてマスクする
  assert.equal(encodeFrame('x')[1] & 0x80, 0x80);
  // Buffer は binary フレームになる
  const binary = decodeAll([encodeFrame(Buffer.from([0, 1, 2]), { mask: false })])[0];
  assert.equal(binary.opcode, OPCODES.binary);
  assert.deepEqual([...binary.data], [0, 1, 2]);
});

test('frames handle the 126 and 127 extended length forms', () => {
  for (const size of [125, 126, 1000, 65535, 65536]) {
    const payload = 'a'.repeat(size);
    const events = decodeAll([encodeFrame(payload, { mask: true })]);
    assert.equal(events.length, 1, `size ${size}`);
    assert.equal(events[0].text, payload, `size ${size}`);
  }
});

test('FrameDecoder reassembles fragmented messages and split chunks', () => {
  const part1 = encodeFrame('hel', { opcode: OPCODES.text, fin: false, mask: false });
  const part2 = encodeFrame('lo ', { opcode: OPCODES.continuation, fin: false, mask: false });
  const part3 = encodeFrame('world', { opcode: OPCODES.continuation, fin: true, mask: false });
  const wire = Buffer.concat([part1, part2, part3]);
  // 1バイトずつ流し込んでも組み立てられる
  const chunks = [...wire].map((b) => Buffer.from([b]));
  const events = decodeAll(chunks);
  assert.deepEqual(
    events.map((e) => e.text),
    ['hello world']
  );

  // 複数フレームが1チャンクに来ても切り分けられる
  const two = decodeAll([Buffer.concat([encodeFrame('one', { mask: false }), encodeFrame('two', { mask: false })])]);
  assert.deepEqual(
    two.map((e) => e.text),
    ['one', 'two']
  );
});

test('FrameDecoder surfaces ping/pong/close, including ping inside a fragmented message', () => {
  const seen = [];
  const decoder = new FrameDecoder({
    onPing: (data) => seen.push(['ping', data.toString()]),
    onPong: (data) => seen.push(['pong', data.toString()]),
    onClose: (code, reason) => seen.push(['close', code, reason]),
    onMessage: (e) => seen.push(['message', e.text]),
  });
  const closePayload = Buffer.alloc(2 + 3);
  closePayload.writeUInt16BE(1000, 0);
  closePayload.write('bye', 2);
  const events = decoder.push(
    Buffer.concat([
      encodeFrame('fra', { opcode: OPCODES.text, fin: false, mask: false }),
      encodeFrame('ping-data', { opcode: OPCODES.ping, mask: false }),
      encodeFrame('gment', { opcode: OPCODES.continuation, fin: true, mask: false }),
      encodeFrame('pong-data', { opcode: OPCODES.pong, mask: false }),
      encodeFrame(closePayload, { opcode: OPCODES.close, mask: false }),
    ])
  );
  assert.deepEqual(
    events.map((e) => e.type),
    ['ping', 'message', 'pong', 'close']
  );
  assert.equal(events[1].text, 'fragment');
  assert.equal(events[3].code, 1000);
  assert.equal(events[3].reason, 'bye');
  assert.deepEqual(seen, [
    ['ping', 'ping-data'],
    ['message', 'fragment'],
    ['pong', 'pong-data'],
    ['close', 1000, 'bye'],
  ]);
  // close の後の入力は捨てる
  assert.deepEqual(decoder.push(encodeFrame('late', { mask: false })), []);
});

test('FrameDecoder reports protocol errors as error events', () => {
  const orphan = decodeAll([encodeFrame('x', { opcode: OPCODES.continuation, mask: false })]);
  assert.equal(orphan[0].type, 'error');
  assert.match(orphan[0].error.message, /continuation/);

  const fragmentedPing = decodeAll([encodeFrame('x', { opcode: OPCODES.ping, fin: false, mask: false })]);
  assert.equal(fragmentedPing[0].type, 'error');
  assert.match(fragmentedPing[0].error.message, /control frames/);

  const decoder = new FrameDecoder({ maxPayload: 4 });
  const tooBig = decoder.push(encodeFrame('12345', { mask: false }));
  assert.equal(tooBig[0].type, 'error');
  assert.match(tooBig[0].error.message, /max payload/);
});

// net モジュールで作るフェイク WS サーバー。ハンドシェイクに応答し、
// CDP コマンドに決め打ちの結果を返す。実ブラウザは使わない。
function startFakeCdpServer() {
  const received = [];
  const pongs = [];
  const server = net.createServer((socket) => {
    let handshake = Buffer.alloc(0);
    let upgraded = false;
    const decoder = new FrameDecoder({
      onMessage(event) {
        const msg = JSON.parse(event.text);
        received.push(msg);
        const reply = (obj) => socket.write(encodeFrame(JSON.stringify(obj), { mask: false }));
        if (msg.method === 'Page.enable') {
          reply({ id: msg.id, result: {} });
          // サーバーから ping を送り、クライアントの pong を確認する
          socket.write(encodeFrame('srv-ping', { opcode: OPCODES.ping, mask: false }));
        } else if (msg.method === 'Page.navigate') {
          reply({ id: msg.id, result: { frameId: 'F1', loaderId: 'L1' } });
          reply({ method: 'Page.loadEventFired', params: { timestamp: 1 } });
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params.expression;
          if (expr.includes('innerText')) {
            reply({ id: msg.id, result: { result: { type: 'string', value: 'page body text' } } });
          } else if (expr.includes('boom')) {
            reply({
              id: msg.id,
              result: {
                result: { type: 'object', subtype: 'error' },
                exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom' } },
              },
            });
          } else {
            reply({ id: msg.id, result: { result: { type: 'number', value: 42 } } });
          }
        } else if (msg.method === 'Nope.method') {
          reply({ id: msg.id, error: { code: -32601, message: "'Nope.method' wasn't found" } });
        } else {
          reply({ id: msg.id, result: {} });
        }
      },
      onPong(data) {
        pongs.push(data.toString());
      },
      onClose() {
        socket.end();
      },
    });
    socket.on('data', (chunk) => {
      if (upgraded) {
        decoder.push(chunk);
        return;
      }
      handshake = Buffer.concat([handshake, chunk]);
      const end = handshake.indexOf('\r\n\r\n');
      if (end === -1) return;
      const headers = handshake.subarray(0, end).toString('latin1');
      const key = headers.match(/^sec-websocket-key:\s*(.+)$/im)[1].trim();
      const accept = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          '\r\n'
      );
      upgraded = true;
      const rest = handshake.subarray(end + 4);
      if (rest.length) decoder.push(rest);
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, received, pongs, port: server.address().port });
    });
  });
}

test('CdpClient connects to a fake WS server and drives navigate/evaluate/pageText', async () => {
  const fake = await startFakeCdpServer();
  try {
    const fetchImpl = async (url) => {
      assert.equal(url, 'http://127.0.0.1:9222/json/list');
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            { type: 'browser', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/1` },
            { type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/page/1` },
          ];
        },
      };
    };
    const cdp = new CdpClient({ endpoint: 'http://127.0.0.1:9222', fetchImpl, timeoutMs: 5000 });
    await cdp.connect();

    const nav = await cdp.navigate('https://example.com/', { waitForLoad: true });
    assert.equal(nav.frameId, 'F1');
    assert.equal(await cdp.evaluate('6 * 7'), 42);
    assert.equal(await cdp.pageText(), 'page body text');
    await assert.rejects(() => cdp.evaluate('throw new Error("boom")'), /evaluate failed: Error: boom/);
    await assert.rejects(() => cdp.send('Nope.method'), /CDP Nope\.method failed/);
    await assert.rejects(() => cdp.navigate('file:///etc/passwd'), /only accepts http\/https/);

    // id は単調増加し、メソッドと params がそのまま届いている
    const ids = fake.received.map((m) => m.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.equal(new Set(ids).size, ids.length);
    const navigateMsg = fake.received.find((m) => m.method === 'Page.navigate');
    assert.deepEqual(navigateMsg.params, { url: 'https://example.com/' });

    // サーバーの ping に pong が返っている（少し待って確認）
    for (let i = 0; i < 50 && fake.pongs.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(fake.pongs, ['srv-ping']);

    cdp.close();
    await assert.rejects(() => cdp.send('Page.enable'), /not connected/);
  } finally {
    fake.server.close();
  }
});

test('CdpClient send rejects when not connected and connect fails without a page target', async () => {
  const cdp = new CdpClient({
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return []; } }),
  });
  await assert.rejects(() => cdp.send('Page.enable'), /not connected/);
  await assert.rejects(() => cdp.connect(), /No debuggable page/);

  const httpError = new CdpClient({
    fetchImpl: async () => ({ ok: false, status: 500, async json() { return []; } }),
  });
  await assert.rejects(() => httpError.connect(), /HTTP 500/);
});

test('findChrome checks env override, known paths, then PATH', () => {
  const existsIn = (set) => (p) => set.has(p);
  assert.equal(
    findChrome({
      platform: 'linux',
      env: { AMUBUFF_CHROME_PATH: '/opt/my-chrome', PATH: '/usr/local/bin' },
      existsSync: existsIn(new Set(['/opt/my-chrome', '/usr/bin/chromium'])),
    }),
    '/opt/my-chrome'
  );
  assert.equal(
    findChrome({ platform: 'linux', env: { PATH: '' }, existsSync: existsIn(new Set(['/usr/bin/chromium'])) }),
    '/usr/bin/chromium'
  );
  assert.equal(
    findChrome({
      platform: 'linux',
      env: { PATH: '/opt/bin:/usr/local/bin' },
      existsSync: existsIn(new Set(['/usr/local/bin/google-chrome'])),
    }),
    '/usr/local/bin/google-chrome'
  );
  assert.equal(findChrome({ platform: 'linux', env: { PATH: '/nowhere' }, existsSync: () => false }), null);
});

test('launchChrome spawns with debugging flags and waits for the endpoint', async () => {
  const spawns = [];
  let killed = false;
  const spawnImpl = (file, args, options) => {
    spawns.push({ file, args, options });
    return {
      kill() {
        killed = true;
      },
    };
  };
  let polls = 0;
  const fetchImpl = async (url) => {
    assert.equal(url, 'http://127.0.0.1:9333/json/version');
    polls++;
    if (polls < 3) throw new Error('connection refused');
    return { ok: true, status: 200 };
  };
  const handle = await launchChrome({
    port: 9333,
    headless: true,
    chromePath: '/usr/bin/chromium',
    userDataDir: '/tmp/amubuff-test-profile',
    spawnImpl,
    fetchImpl,
    pollIntervalMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(handle.endpoint, 'http://127.0.0.1:9333');
  assert.equal(handle.chromePath, '/usr/bin/chromium');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].file, '/usr/bin/chromium');
  for (const flag of [
    '--remote-debugging-port=9333',
    '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=/tmp/amubuff-test-profile',
    '--headless=new',
    'about:blank',
  ]) {
    assert.ok(spawns[0].args.includes(flag), `missing flag ${flag}`);
  }
  handle.close();
  assert.equal(killed, true);
  handle.close(); // 二重 close でも落ちない
});

test('launchChrome throws when no Chrome is found or the endpoint never answers', async () => {
  await assert.rejects(
    () =>
      launchChrome({
        env: { PATH: '/nowhere' },
        platform: 'linux',
        spawnImpl: () => {
          throw new Error('must not spawn');
        },
        fetchImpl: async () => ({ ok: true }),
      }),
    /not found/
  );

  let killed = false;
  await assert.rejects(
    () =>
      launchChrome({
        chromePath: '/usr/bin/chromium',
        userDataDir: '/tmp/amubuff-test-profile',
        spawnImpl: () => ({
          kill() {
            killed = true;
          },
        }),
        fetchImpl: async () => {
          throw new Error('connection refused');
        },
        pollIntervalMs: 1,
        timeoutMs: 20,
      }),
    /did not expose/
  );
  assert.equal(killed, true, 'timed-out Chrome should be killed');
});
