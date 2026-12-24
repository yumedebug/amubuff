'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Tui,
  stripAnsi,
  charWidth,
  displayWidth,
  truncatePlain,
  truncateLeftPlain,
  padToWidth,
  wrapPlain,
  layoutInput,
  sanitizeInsert,
} = require('../src/tui');

function fakeStreams() {
  const out = [];
  const stdout = {
    write: (s) => {
      out.push(String(s));
      return true;
    },
    on() {},
    removeListener() {},
    columns: 80,
    rows: 24,
  };
  const stdin = {
    setRawMode() {},
    resume() {},
    pause() {},
    setEncoding() {},
    on() {},
    removeListener() {},
  };
  return { stdin, stdout, out };
}

function fakeApp(overrides = {}) {
  const app = {
    config: { cwd: '/work/project', home: '/home/user', model: 'mock-model', mock: true, provider: 'mock', version: '0.1.0', maxOutputTokens: 4096, contextWindow: 128000 },
    session: { messages: [], todos: [], usage: {}, model: 'mock-model' },
    entries: [],
    usage: { inputTokens: 1234, outputTokens: 567, cacheReadTokens: 100, totalTokens: 1801, calls: 3 },
    cost: { amount: 0.0012 },
    pendingPermission: null,
    busy: false,
    isBusy() {
      return this.busy;
    },
    submit(text) {
      this.submitted.push(text);
      return true;
    },
    abort() {
      this.aborted = (this.aborted || 0) + 1;
    },
    resolvePermission(d) {
      this.decisions.push(d);
      this.pendingPermission = null;
    },
    dispose() {
      this.disposed = true;
    },
    submitted: [],
    decisions: [],
  };
  Object.assign(app, overrides);
  return app;
}

function makeTui(app, overrides = {}) {
  const streams = fakeStreams();
  const tui = new Tui(app, {
    stdin: streams.stdin,
    stdout: streams.stdout,
    color: false,
    ...overrides,
  });
  return { tui, ...streams };
}

test('width helpers treat CJK and emoji as double width', () => {
  assert.equal(charWidth('a'), 1);
  assert.equal(charWidth('あ'), 2);
  assert.equal(charWidth('Ａ'), 2);
  assert.equal(charWidth('😀'), 2);
  assert.equal(charWidth('\u0301'), 0);
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('aあb'), 4);
  assert.equal(displayWidth('\x1b[31mred\x1b[0m'), 3);
  assert.equal(stripAnsi('\x1b[1;31mhello\x1b[0m'), 'hello');
});

test('truncatePlain, truncateLeftPlain and padToWidth respect display width', () => {
  assert.equal(truncatePlain('abcdef', 10), 'abcdef');
  assert.equal(displayWidth(truncatePlain('abcdef', 4)), 4);
  assert.equal(truncatePlain('abcdef', 0), '');
  const jp = truncatePlain('あいうえお', 5);
  assert.equal(displayWidth(jp), 5);
  assert.ok(jp.endsWith('…'));
  assert.equal(truncateLeftPlain('abcdef', 4), '…def');
  assert.equal(truncateLeftPlain('/home/user/projects/amubuff', 12).startsWith('…'), true);
  assert.equal(padToWidth('あ', 4), 'あ  ');
  assert.equal(padToWidth('abcdef', 3), 'abcdef');
});

test('wrapPlain wraps by display width and preserves explicit newlines', () => {
  assert.deepEqual(wrapPlain('hello world', 20), ['hello world']);
  assert.deepEqual(wrapPlain('abcdef', 4), ['abcd', 'ef']);
  assert.deepEqual(wrapPlain('a\n\nb', 10), ['a', '', 'b']);
  const jp = wrapPlain('あいうえ', 4);
  assert.deepEqual(jp, ['あい', 'うえ']);
  assert.deepEqual(wrapPlain('', 10), ['']);
  assert.deepEqual(wrapPlain('a\tb', 10), ['a    b']);
});

test('layoutInput handles wrapping, newlines and cursor placement', () => {
  const l1 = layoutInput('hello', 5, 20);
  assert.equal(l1.rows.length, 1);
  assert.equal(l1.rows[0].text, 'hello');
  assert.equal(l1.cursorRow, 0);
  assert.equal(l1.cursorCol, 5);

  const l2 = layoutInput('hello', 2, 20);
  assert.equal(l2.cursorRow, 0);
  assert.equal(l2.cursorCol, 2);

  const l3 = layoutInput('123456', 0, 4);
  assert.deepEqual(l3.rows.map((r) => r.text), ['1234', '56']);
  assert.equal(l3.cursorRow, 0);
  assert.equal(l3.cursorCol, 0);

  const l4 = layoutInput('ab\ncd', 5, 20);
  assert.deepEqual(l4.rows.map((r) => r.text), ['ab', 'cd']);
  assert.equal(l4.cursorRow, 1);
  assert.equal(l4.cursorCol, 2);

  const l5 = layoutInput('ab\n', 3, 20);
  assert.equal(l5.rows.length, 2);
  assert.equal(l5.cursorRow, 1);
  assert.equal(l5.cursorCol, 0);

  const l6 = layoutInput('あいう', 2, 4);
  assert.deepEqual(l6.rows.map((r) => r.text), ['あい', 'う']);
  assert.equal(l6.cursorRow, 1);
  assert.equal(l6.cursorCol, 0);

  const l7 = layoutInput('', 0, 10);
  assert.equal(l7.rows.length, 1);
  assert.equal(l7.cursorCol, 0);
});

test('sanitizeInsert strips control chars and normalizes newlines/tabs', () => {
  assert.equal(sanitizeInsert('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(sanitizeInsert('x\ty'), 'x  y');
  assert.equal(sanitizeInsert('a\x1b[31mb\x00c\x07d'), 'abcd');
});

test('_matchEscape parses CSI-u, modifyOtherKeys, arrows, paging and Alt keys', () => {
  const { tui } = makeTui(fakeApp());
  assert.deepEqual(tui._matchEscape('\x1b[13;2u'), { len: 7, action: 'newline' });
  assert.deepEqual(tui._matchEscape('\x1b[13u'), { len: 5, action: 'enter' });
  assert.deepEqual(tui._matchEscape('\x1b[99;5u'), { len: 7, action: 'ctrlc' });
  assert.deepEqual(tui._matchEscape('\x1b[127;5u'), { len: 8, action: 'killword' });
  assert.deepEqual(tui._matchEscape('\x1b[65u'), { len: 5, action: 'up' });
  assert.deepEqual(tui._matchEscape('\x1b[27;2;13~'), { len: 10, action: 'newline' });
  assert.deepEqual(tui._matchEscape('\x1b[27;1;13~'), { len: 10, action: 'enter' });
  assert.deepEqual(tui._matchEscape('\x1b[A'), { len: 3, action: 'up' });
  assert.deepEqual(tui._matchEscape('\x1bOB'), { len: 3, action: 'down' });
  assert.deepEqual(tui._matchEscape('\x1b[1;5C'), { len: 6, action: 'right' });
  assert.deepEqual(tui._matchEscape('\x1b[5~'), { len: 4, action: 'pageup' });
  assert.deepEqual(tui._matchEscape('\x1b[6~'), { len: 4, action: 'pagedown' });
  assert.deepEqual(tui._matchEscape('\x1b[3~'), { len: 4, action: 'delete' });
  assert.deepEqual(tui._matchEscape('\x1b[13;2~'), { len: 7, action: 'newline' });
  assert.deepEqual(tui._matchEscape('\x1b[1~'), { len: 4, action: 'home' });
  assert.deepEqual(tui._matchEscape('\x1b[4~'), { len: 4, action: 'end' });
  assert.deepEqual(tui._matchEscape('\x1b\r'), { len: 2, action: 'newline' });
  assert.deepEqual(tui._matchEscape('\x1bj'), { len: 2, action: null });
  assert.equal(tui._matchEscape('\x1b['), null, 'incomplete CSI waits for more bytes');
});

test('typing, editing keys, submit, history and permission keys', () => {
  const app = fakeApp();
  const { tui } = makeTui(app);

  tui._handleData('hello');
  assert.equal(tui.input, 'hello');
  assert.equal(tui.cursor, 5);
  tui._handleData('\x7f');
  assert.equal(tui.input, 'hell');
  tui._handleData('\x1b[D\x1b[D');
  assert.equal(tui.cursor, 2);
  tui._handleData('X');
  assert.equal(tui.input, 'heXll');
  tui._handleData('\x01'); // Ctrl+A home
  assert.equal(tui.cursor, 0);
  tui._handleData('\x05'); // Ctrl+E end
  assert.equal(tui.cursor, 5);
  tui._handleData('\x15'); // Ctrl+U clear
  assert.equal(tui.input, '');

  // Multi-line editing and submission.
  tui._handleData('line one');
  tui._handleData('\x1b[13;2u');
  tui._handleData('line two');
  assert.equal(tui.input, 'line one\nline two');
  tui._handleData('\r');
  assert.deepEqual(app.submitted, ['line one\nline two']);
  assert.equal(tui.input, '');
  assert.equal(tui.history[tui.history.length - 1], 'line one\nline two');

  // History recall with up/down and draft restore.
  tui._handleData('\x1b[A');
  assert.equal(tui.input, 'line one\nline two');
  tui._handleData('\x1b[B');
  assert.equal(tui.input, '');

  // Backspace at line start joins lines; kill-word and kill-line work.
  tui._handleData('abc def\x1b\x7f'); // Alt+Backspace kills a word (Ctrl+W now closes a tab)
  assert.equal(tui.input, 'abc ');
  tui._handleData('ghi\x01\x0b');
  assert.equal(tui.input, '');

  // Bracketed paste preserves newlines.
  tui._handleData('\x1b[200~pasted\nlines\x1b[201~');
  assert.equal(tui.input, 'pasted\nlines');
  tui._handleData('\x15');

  // Permission waiting state: only y/n/a resolve it; other typing is ignored.
  app.pendingPermission = { tool: 'write' };
  tui._handleData('x');
  assert.equal(tui.input, '');
  assert.deepEqual(app.decisions, []);
  tui._handleData('y');
  assert.deepEqual(app.decisions, ['yes']);
  app.pendingPermission = { tool: 'write' };
  tui._handleData('n');
  app.pendingPermission = { tool: 'write' };
  tui._handleData('A');
  assert.deepEqual(app.decisions, ['yes', 'no', 'always']);

  // Enter while busy is rejected with a status message.
  app.busy = true;
  tui._handleData('queued\r');
  assert.match(tui.statusMessage, /実行中/);
  assert.deepEqual(app.submitted, ['line one\nline two']);
  tui.shutdown();
});

test('Ctrl+C arms then shuts down on second press and restores terminal sequences', async () => {
  const app = fakeApp();
  const { tui, out } = makeTui(app);
  tui._handleData('\x03');
  assert.equal(tui.stopped, false);
  assert.ok(!app.disposed);
  assert.match(tui.statusMessage, /もう一度 Ctrl\+C/);
  tui._handleData('\x03');
  assert.equal(tui.stopped, true);
  assert.equal(app.disposed, true);
  const raw = out.join('');
  assert.ok(raw.includes('\x1b[?1049l'));
  assert.ok(raw.includes('\x1b[?25h'));
  assert.ok(raw.includes('\x1b[?2004l'));
  assert.ok(raw.includes('\x1b[<u'));

  // While busy, the first Ctrl+C aborts; the second also exits.
  const app2 = fakeApp({ busy: true });
  const t2 = makeTui(app2);
  t2.tui._handleData('\x03');
  assert.equal(app2.aborted, 1);
  assert.equal(t2.tui.stopped, false);
  t2.tui._handleData('\x03');
  assert.equal(t2.tui.stopped, true);
  assert.equal(app2.disposed, true);
  assert.equal(app2.aborted, 2);
});

test('PageUp/PageDown scroll the log and clamp within bounds', async () => {
  const app = fakeApp();
  const { tui } = makeTui(app);
  tui.logHeight = 10;
  tui._lastTotalLines = 35;
  tui._handleData('\x1b[5~');
  assert.equal(tui.scrollOffset, 8);
  tui._handleData('\x1b[5~');
  assert.equal(tui.scrollOffset, 16);
  tui._handleData('\x1b[6~');
  assert.equal(tui.scrollOffset, 8);
  tui._handleData('\x1b[6~');
  assert.equal(tui.scrollOffset, 0);
  tui._handleData('\x1b[6~');
  assert.equal(tui.scrollOffset, 0);
  tui.shutdown();
});

test('render draws header, log entries, input box and status without color', () => {
  const app = fakeApp({
    entries: [
      { id: 1, type: 'info', kind: 'banner', text: 'amubuff v0.1.0 — モックモード' },
      { id: 2, type: 'user', text: 'hello' },
      { id: 3, type: 'assistant', text: 'こんにちは世界', done: true },
      { id: 4, type: 'tool', name: 'write', summary: 'out.txt', result: 'Wrote out.txt', status: 'done', preview: { title: 'write out.txt', diff: '-a\n+b' } },
    ],
    session: { messages: [{ role: 'user', content: 'hello' }], todos: [{ content: 'task', status: 'in_progress', priority: 'high' }], usage: {}, model: 'mock-model' },
  });
  const { tui, out } = makeTui(app);
  tui.input = 'draft';
  tui.cursor = 5;
  tui.render();
  const raw = out.join('');
  assert.ok(raw.includes('\x1b[?2026h'), 'uses synchronized output');
  const plain = stripAnsi(raw);
  assert.match(plain, /amubuff/);
  assert.match(plain, /mock-model/);
  assert.match(plain, /1\.80k/, 'formatted token count in header');
  assert.match(plain, /入力/);
  assert.match(plain, /draft/);
  assert.match(plain, /待機中/);
  // Status line filler must not carry a background (no long grey bar).
  const statusLine = raw.split(/\r?\n/).find((l) => stripAnsi(l).includes('待機中'));
  assert.ok(statusLine);
  assert.ok(!/48;5;236m {5,}/.test(statusLine), 'no background-coloured filler after status text');
  assert.match(plain, /こんにちは世界/);
  assert.match(plain, /Wrote out\.txt/);
  // Rendered lines must not exceed terminal width (ignore escape sequences).
  for (const line of plain.split(/\r?\n/)) {
    assert.ok(displayWidth(line) <= 80 + 1, `line too wide (${displayWidth(line)}): ${line}`);
  }
  tui.shutdown();
});

test('mouse wheel scrolls the log and mouse mode is enabled/restored', async () => {
  const app = fakeApp();
  const { tui, out } = makeTui(app);
  tui.logHeight = 10;
  tui._lastTotalLines = 35;

  // SGR mouse reports: 64 = wheel up, 65 = wheel down (3 lines per notch).
  assert.deepEqual(tui._matchEscape('\x1b[<64;10;5M'), { len: 11, action: 'wheelup' });
  assert.deepEqual(tui._matchEscape('\x1b[<65;10;5M'), { len: 11, action: 'wheeldown' });
  // Left click is reported (tab bar / picker); horizontal wheel is ignored.
  assert.deepEqual(tui._matchEscape('\x1b[<0;10;5M'), { len: 10, action: 'click' });
  assert.deepEqual(tui._matchEscape('\x1b[<66;10;5M'), { len: 11, action: null });

  tui._handleData('\x1b[<64;10;5M');
  assert.equal(tui.scrollOffset, 3);
  tui._handleData('\x1b[<64;10;5M\x1b[<64;10;5M');
  assert.equal(tui.scrollOffset, 9);
  tui._handleData('\x1b[<65;10;5M');
  assert.equal(tui.scrollOffset, 6);
  // Clamps at both ends.
  for (let i = 0; i < 20; i++) tui._handleData('\x1b[<64;10;5M');
  assert.equal(tui.scrollOffset, 25);
  for (let i = 0; i < 20; i++) tui._handleData('\x1b[<65;10;5M');
  assert.equal(tui.scrollOffset, 0);
  // Wheel input never lands in the text input.
  assert.equal(tui.input, '');

  // Scrolling still works while a permission prompt is pending.
  app.pendingPermission = { tool: 'write' };
  tui._handleData('\x1b[<64;10;5M');
  assert.equal(tui.scrollOffset, 3);
  app.pendingPermission = null;

  // start() enables mouse reporting, shutdown() disables it again.
  const started = tui.start();
  assert.ok(out.join('').includes('\x1b[?1000h'));
  assert.ok(out.join('').includes('\x1b[?1003h'), 'motion reporting for picker hover');
  assert.ok(out.join('').includes('\x1b[?1006h'));
  tui.shutdown();
  await started;
  const raw = out.join('');
  assert.ok(raw.includes('\x1b[?1006l'));
  assert.ok(raw.includes('\x1b[?1003l'), 'motion reporting disabled on shutdown');
  assert.ok(raw.includes('\x1b[?1000l'));
});

test('model picker: search filter, arrows, wheel, enter, esc, click', () => {
  const app = fakeApp();
  app.setModel = (id) => { app.chosenModel = id; app.config.model = id; return true; };
  const { tui, out } = makeTui(app);
  tui.openModelPicker([
    { id: 'deepseek/deepseek-v4.1-flash-1214-free', contextLength: 128000 },
    { id: 'openai/gpt-4o-mini', contextLength: 128000 },
    { id: 'mock-model', contextLength: 32000 },
    { id: 'qwen/qwen3.5-9b' },
  ]);
  // Current model (mock-model) is preselected and marked.
  assert.equal(tui.picker.index, 2);
  tui.render();
  let plain = stripAnsi(out.join(''));
  assert.match(plain, /モデルを選択/);
  assert.match(plain, /● mock-model/);
  assert.match(plain, /検索:/);

  // Typing filters case-insensitively; selection resets to first match.
  tui._handleData('DEEP');
  assert.equal(tui._pickerFiltered().length, 1);
  assert.equal(tui.picker.index, 0);
  tui._handleData('\x7f\x7f\x7f\x7f');
  assert.equal(tui._pickerFiltered().length, 4);

  // Arrows and wheel move the selection, clamped.
  tui._handleData('\x1b[A');
  assert.equal(tui.picker.index, 0);
  tui._handleData('\x1b[B');
  assert.equal(tui.picker.index, 1);
  tui._handleData('\x1b[<65;10;5M');
  assert.equal(tui.picker.index, 2);
  tui._handleData('\x1b[<64;10;5M');
  assert.equal(tui.picker.index, 1);

  // Enter confirms through app.setModel and closes the picker.
  tui._handleData('\r');
  assert.equal(tui.picker, null);
  assert.equal(app.chosenModel, 'openai/gpt-4o-mini');

  // Esc cancels without changing the model.
  tui.openModelPicker([{ id: 'a/one' }, { id: 'b/two' }]);
  tui._performAction('escape');
  assert.equal(tui.picker, null);
  assert.equal(app.chosenModel, 'openai/gpt-4o-mini');

  // Hovering a row moves the selection (and its background highlight) to it.
  tui.openModelPicker([{ id: 'a/one' }, { id: 'b/two' }, { id: 'c/three' }]);
  out.length = 0;
  tui.render();
  let g2 = tui._pickerGeom;
  tui._handleData(`\x1b[<35;${g2.left + 2};${g2.listTop + 2}M`); // motion, no button
  assert.equal(tui.picker.index, 2);
  out.length = 0;
  tui.color = true;
  tui.render();
  tui.color = false;
  const pickerRaw = out.join('');
  assert.ok(pickerRaw.includes('48;5;45'), 'selected row has a background highlight');
  assert.match(stripAnsi(pickerRaw), /› +c\/three/);
  // Hover outside the list does not move the selection.
  tui._handleData(`\x1b[<35;${g2.left + 2};${g2.listTop - 1}M`);
  assert.equal(tui.picker.index, 2);
  tui._performAction('escape');

  // Clicking a row confirms it.
  tui.openModelPicker([{ id: 'a/one' }, { id: 'b/two' }, { id: 'c/three' }]);
  tui.render();
  const g = tui._pickerGeom;
  assert.ok(g && g.visibleCount === 3);
  tui._handleData(`\x1b[<0;${g.left + 2};${g.listTop + 2}M`);
  assert.equal(tui.picker, null);
  assert.equal(app.chosenModel, 'c/three');
  tui.shutdown();
});

test('session tabs: Ctrl+T/W, Alt+number, Ctrl+Tab, click, per-tab input', () => {
  const app = fakeApp();
  // Minimal tab implementation mirroring App's contract.
  app.tabs = [{ id: 1, session: app.session, entries: app.entries, inputState: null }];
  app.activeTabIndex = 0;
  Object.defineProperty(app, 'activeTab', { get() { return this.tabs[this.activeTabIndex]; } });
  app.tabList = function () {
    return this.tabs.map((t, i) => ({ index: i, id: t.id, title: 'セッション ' + t.id, active: i === this.activeTabIndex, running: false }));
  };
  app.switchTab = function (index) {
    const n = this.tabs.length;
    const target = ((index % n) + n) % n;
    if (target === this.activeTabIndex) return false;
    this.activeTabIndex = target;
    this.entries = this.activeTab.entries;
    return true;
  };
  app.newTab = function () {
    const tab = { id: this.tabs.length + 1, session: { messages: [] }, entries: [], inputState: null };
    this.tabs.push(tab);
    this.switchTab(this.tabs.length - 1);
    return tab;
  };
  app.closeTab = function () {
    if (this.tabs.length <= 1) return false;
    this.tabs.splice(this.activeTabIndex, 1);
    this.activeTabIndex = Math.min(this.activeTabIndex, this.tabs.length - 1);
    this.entries = this.activeTab.entries;
    return true;
  };
  const { tui, out } = makeTui(app);

  tui._handleData('draft one');
  tui._handleData('\x14'); // Ctrl+T
  assert.equal(app.tabs.length, 2);
  assert.equal(app.activeTabIndex, 1);
  assert.equal(tui.input, '');
  tui._handleData('draft two');

  // Alt+1 back to first tab: its draft is restored.
  tui._handleData('\x1b1');
  assert.equal(app.activeTabIndex, 0);
  assert.equal(tui.input, 'draft one');

  // Ctrl+Tab (kitty) and Ctrl+Shift+Tab cycle.
  tui._handleData('\x1b[9;5u');
  assert.equal(app.activeTabIndex, 1);
  assert.equal(tui.input, 'draft two');
  tui._handleData('\x1b[9;6u');
  assert.equal(app.activeTabIndex, 0);

  // Tab bar renders and clicking a tab switches.
  tui.render();
  const plain = stripAnsi(out.join(''));
  assert.match(plain, /1: セッション 1/);
  assert.match(plain, /2: セッション 2/);
  const region = tui._tabRegions.find((r) => r.index === 1);
  assert.ok(region);
  tui._handleData(`\x1b[<0;${region.x1 + 1};2M`);
  assert.equal(app.activeTabIndex, 1);

  // The trailing "+" button opens a new tab on click.
  tui.render();
  assert.match(stripAnsi(out.join('')), /\+/, 'tab bar shows a + button');
  const plus = tui._tabRegions.find((r) => r.newTab);
  assert.ok(plus, '+ button region registered');
  tui._handleData(`\x1b[<0;${plus.x1 + 1};2M`);
  assert.equal(app.tabs.length, 3);
  assert.equal(app.activeTabIndex, 2);
  tui._handleData('\x17'); // close it again for the checks below
  assert.equal(app.tabs.length, 2);

  // Ctrl+W closes the active tab; last tab cannot be closed.
  tui._handleData('\x17');
  assert.equal(app.tabs.length, 1);
  assert.equal(app.activeTabIndex, 0);
  tui._handleData('\x17');
  assert.equal(app.tabs.length, 1);
  tui.shutdown();
});

test('ASCII logo renders at startup size and shrinks on narrow terminals', () => {
  const { logoLines } = require('../src/tui');
  assert.equal(logoLines(80).length, 6);
  assert.match(logoLines(80).join('\n'), /█████/);
  assert.equal(logoLines(40).length, 2);
  assert.deepEqual(logoLines(20), ['AMUBUFF']);
  assert.deepEqual(logoLines(5), []);

  const app = fakeApp({ entries: [{ id: 1, type: 'logo', kind: 'logo', text: 'AMUBUFF' }] });
  const { tui, out, stdout } = makeTui(app);
  tui.render();
  assert.match(stripAnsi(out.join('')), /██████╗/);
  // Narrow terminal: input box and status stay visible, no line overflows.
  stdout.columns = 32;
  stdout.rows = 12;
  out.length = 0;
  tui.render();
  const plain = stripAnsi(out.join(''));
  assert.match(plain, /入力/);
  assert.match(plain, /待機中/);
  for (const line of plain.split(/\r?\n/)) {
    assert.ok(displayWidth(line) <= 33, `line too wide (${displayWidth(line)}): ${line}`);
  }
  tui.shutdown();
});

test('command palette: opens on /, filters, arrows/wheel/hover, enter, esc, click', () => {
  const app = fakeApp();
  app.commandList = () => [
    { name: 'help', description: 'ヘルプを表示' },
    { name: 'model', description: '設定: モデルを選択・変更', argumentHint: '[model-id]', args: true },
    { name: 'profile', description: '設定: プロファイルの表示・切替', argumentHint: '[名前]', args: true },
    { name: 'review', description: 'カスタムレビュー', argumentHint: '<number>', args: true, kind: 'custom' },
    { name: 'exit', description: '終了' },
  ];
  const { tui, out } = makeTui(app);

  // Normal prose does not open the palette.
  tui._handleData('hello');
  assert.equal(tui._paletteState(), null);
  tui._handleData('\x15'); // Ctrl+U clear

  // Typing / opens the palette with all commands and descriptions.
  tui._handleData('/');
  let st = tui._paletteState();
  assert.ok(st);
  assert.equal(st.list.length, 5);
  out.length = 0;
  tui.color = true;
  tui.render();
  tui.color = false;
  assert.match(stripAnsi(out.join('')), /コマンド \(5\)/);
  assert.match(stripAnsi(out.join('')), /\/model \[model-id\]/);
  assert.match(stripAnsi(out.join('')), /設定: モデルを選択/);
  assert.ok(out.join('').includes('48;5;45'), 'selected row highlighted');

  // Filtering by name and by description, case-insensitive.
  tui._handleData('MO');
  st = tui._paletteState();
  assert.deepEqual(st.list.map((c) => c.name), ['model']);
  tui._handleData('\x7f\x7f');
  tui._handleData('設定');
  st = tui._paletteState();
  assert.deepEqual(st.list.map((c) => c.name), ['model', 'profile']);
  tui._handleData('\x7f\x7f');

  // Arrows and wheel move the selection, clamped.
  tui._handleData('\x1b[B');
  assert.equal(tui._paletteIndex, 1);
  tui._handleData('\x1b[<65;10;5M');
  assert.equal(tui._paletteIndex, 2);
  tui._handleData('\x1b[A');
  assert.equal(tui._paletteIndex, 1);

  // Enter on an args command leaves "/model " in the input, palette closed.
  tui._handleData('\r');
  assert.equal(tui.input, '/model ');
  assert.equal(tui._paletteState(), null);
  assert.deepEqual(app.submitted, []);

  // Esc closes the palette without clearing the input; typing reopens it.
  tui._setInput('/pro');
  assert.ok(tui._paletteState());
  tui._performAction('escape');
  assert.equal(tui._paletteState(), null);
  assert.equal(tui.input, '/pro');
  tui._handleData('f');
  assert.ok(tui._paletteState());

  // Hover moves the selection; click on a no-arg command runs it.
  tui._setInput('/');
  tui.render();
  const g = tui._paletteGeom;
  assert.ok(g && g.visibleCount === 5);
  tui._handleData(`\x1b[<35;${g.left + 2};${g.listTop + 4}M`);
  assert.equal(tui._paletteIndex, 4);
  tui._handleData(`\x1b[<0;${g.left + 2};${g.listTop + 4}M`);
  assert.deepEqual(app.submitted, ['/exit']);
  assert.equal(tui.input, '');

  // Space after the command name closes the palette (argument typing).
  tui._setInput('/model gpt');
  assert.equal(tui._paletteState(), null);
  tui.shutdown();
});
