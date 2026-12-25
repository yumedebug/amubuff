'use strict';

const { formatTokens, formatCost, LOGO_LINES, LOGO_SMALL, COMMAND_DEFS } = require('./app');
const { contentText } = require('./tokens');
const { sanitizeTerminalText } = require('./sanitize');

// ---------------------------------------------------------------------------
// ANSI / width helpers (zero dependencies, CJK-aware)
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(s) {
  return String(s).replace(ANSI_RE, '');
}

function charWidth(ch) {
  if (!ch) return 0;
  const cp = ch.codePointAt(0);
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0xfeff
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(s) {
  let w = 0;
  for (const ch of stripAnsi(s)) w += charWidth(ch);
  return w;
}

function truncatePlain(text, width, ellipsis = '…') {
  const s = sanitizeTerminalText(text);
  if (width <= 0) return '';
  if (displayWidth(s) <= width) return s;
  const ew = displayWidth(ellipsis);
  let out = '';
  let w = 0;
  for (const ch of Array.from(s)) {
    const cw = charWidth(ch);
    if (w + cw > width - ew) break;
    out += ch;
    w += cw;
  }
  return out + ellipsis;
}

function truncateLeftPlain(text, width, ellipsis = '…') {
  const s = sanitizeTerminalText(text);
  if (width <= 0) return '';
  if (displayWidth(s) <= width) return s;
  const ew = displayWidth(ellipsis);
  let out = '';
  let w = 0;
  const chars = Array.from(s);
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = charWidth(chars[i]);
    if (w + cw > width - ew) break;
    out = chars[i] + out;
    w += cw;
  }
  return ellipsis + out;
}

function padToWidth(text, width) {
  const w = displayWidth(text);
  if (w >= width) return text;
  return text + ' '.repeat(width - w);
}

function wrapPlain(text, width) {
  const max = Math.max(1, Math.floor(width));
  const normalized = sanitizeTerminalText(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  const out = [];
  for (const para of normalized.split('\n')) {
    if (para === '') {
      out.push('');
      continue;
    }
    let row = '';
    let rowW = 0;
    for (const ch of Array.from(para)) {
      const cw = charWidth(ch);
      if (rowW + cw > max && row.length > 0) {
        out.push(row);
        row = '';
        rowW = 0;
      }
      row += ch;
      rowW += cw;
    }
    out.push(row);
  }
  return out.length ? out : [''];
}

// Returns {rows, cursorRow, cursorCol, width}
function layoutInput(input, cursor, width) {
  const max = Math.max(1, width);
  const cp = Array.from(input);
  const cur = Math.max(0, Math.min(cp.length, cursor));
  const rows = [{ chars: [], width: 0 }];
  let cursorPos = null;
  const current = () => rows[rows.length - 1];
  for (let i = 0; i < cp.length; i++) {
    const ch = cp[i];
    if (ch === '\n') {
      rows.push({ chars: [], width: 0 });
      if (i === cur) cursorPos = { row: rows.length - 1, col: 0 };
      continue;
    }
    const w = charWidth(ch);
    if (current().chars.length > 0 && current().width + w > max) {
      rows.push({ chars: [], width: 0 });
    }
    if (i === cur) cursorPos = { row: rows.length - 1, col: current().width };
    current().chars.push(ch);
    current().width += w;
  }
  if (cur >= cp.length) cursorPos = { row: rows.length - 1, col: current().width };
  if (!cursorPos) cursorPos = { row: 0, col: 0 };
  return {
    rows: rows.map((r) => ({ text: r.chars.join(''), width: r.width })),
    cursorRow: cursorPos.row,
    cursorCol: cursorPos.col,
    width: max,
  };
}

function sanitizeInsert(text) {
  return sanitizeTerminalText(String(text ?? '').replace(/\r\n?/g, '\n'))
    .replace(/\t/g, '  ');
}

// ---------------------------------------------------------------------------
// TUI
// ---------------------------------------------------------------------------

function logoLines(width) {
  if (width >= 63) return LOGO_LINES;
  if (width >= 31) return LOGO_SMALL;
  if (width >= 10) return ['AMUBUFF'];
  return [];
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const MAX_INPUT_ROWS = 7;
const MAX_PREVIEW_LINES = 90;
const MAX_RESULT_LINES = 12;
const MAX_RESULT_LINES_WITH_PREVIEW = 4;

class Tui {
  constructor(app, options = {}) {
    this.app = app;
    this.stdin = options.stdin || process.stdin;
    this.stdout = options.stdout || process.stdout;
    this.color = !options.noColor && !process.env.NO_COLOR && options.color !== false;

    this.input = '';
    this.cursor = 0;
    this.history = [];
    this.historyIndex = -1;
    this.historyDraft = '';
    this.scrollOffset = 0;
    this.statusMessage = '';
    this.statusTimer = null;
    this.ctrlCArmed = false;
    this.ctrlCAt = 0;
    this.ctrlCTimer = null;
    this.pending = '';
    this.pasteMode = false;
    this.escTimer = null;
    this.renderTimer = null;
    this.spinTimer = null;
    this.clearNext = true;
    this.stopped = false;
    this._wasBusy = false;
    this._wasPending = false;
    this.busySince = 0;
    this.logHeight = 1;
    this._lastTotalLines = 0;
    this._lastCursorRow = 0;
    this._lastCursorCol = 0;
    this._exitResolve = null;
    this.picker = null;
    this._paletteIndex = 0;
    this._paletteQuery = null;
    this._paletteScroll = 0;
    this._paletteGeom = null;
    this._paletteDismissedFor = null;
    this._tabRegions = [];
    this._pickerGeom = null;
    this._lastMouse = null;
    this._onData = (chunk) => this._handleData(chunk);
    this._onResize = () => {
      this.clearNext = true;
      this.scheduleRender();
    };
    this._onSig = () => {
      if (this.app.busy) this.app.abort();
      this.shutdown();
    };
  }

  c(code, text) {
    if (!this.color) return String(text);
    return `\x1b[${code}m${text}\x1b[0m`;
  }

  // ------------------------------------------------------------------ lifecycle

  start() {
    const app = this.app;
    for (const m of app.session.messages) {
      if (m && m.role === 'user') {
        const t = contentText(m.content);
        if (t && !t.startsWith('[Conversation summary')) this.history.push(t);
      }
    }
    if (this.history.length > 100) this.history = this.history.slice(-100);
    app.onUpdate = () => this._onAppUpdate();
    app.onExit = () => this.shutdown();
    app.onModelPicker = (models) => this.openModelPicker(models);
    try {
      this.stdin.setRawMode(true);
    } catch {
      // If raw mode is unavailable, rendering still works but keys will not be interactive.
    }
    this.stdin.resume();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', this._onData);
    this.stdout.on('resize', this._onResize);
    process.on('SIGINT', this._onSig);
    process.on('SIGTERM', this._onSig);
    let out = '\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H\x1b[?2004h\x1b[?1000h\x1b[?1003h\x1b[?1006h\x1b[>4;2m\x1b[>1u';
    this.stdout.write(out);
    this.spinTimer = setInterval(() => {
      if (this.app.busy) this.scheduleRender();
    }, 90);
    if (this.spinTimer.unref) this.spinTimer.unref();
    this.render();
    return new Promise((resolve) => {
      this._exitResolve = resolve;
    });
  }

  _restoreTerminal() {
    try {
      this.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    try {
      this.stdin.pause();
      this.stdin.removeListener('data', this._onData);
      this.stdout.removeListener('resize', this._onResize);
      process.removeListener('SIGINT', this._onSig);
      process.removeListener('SIGTERM', this._onSig);
    } catch {
      // ignore
    }
    try {
      this.stdout.write('\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[>4;0m\x1b[<u\x1b[?1049l');
    } catch {
      // ignore
    }
  }

  shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of [this.renderTimer, this.statusTimer, this.ctrlCTimer, this.escTimer, this.spinTimer]) {
      if (t) clearTimeout(t);
    }
    this.spinTimer = null;
    this._restoreTerminal();
    try {
      this.app.onUpdate = () => {};
      this.app.dispose();
    } catch {
      // ignore
    }
    if (this._exitResolve) {
      const r = this._exitResolve;
      this._exitResolve = null;
      r();
    }
  }

  _onAppUpdate() {
    const app = this.app;
    const busy = Boolean(app.busy);
    const pending = Boolean(app.pendingPermission);
    if (busy && !this._wasBusy) {
      this.busySince = Date.now();
      this.scrollOffset = 0;
      this.statusMessage = '';
    }
    if (!busy && this._wasBusy) {
      this.busySince = 0;
      if (this.statusMessage.startsWith('中断中')) {
        this.statusMessage = '';
      }
    }
    if (pending && !this._wasPending) {
      this.scrollOffset = 0;
    }
    this._wasBusy = busy;
    this._wasPending = pending;
    this.scheduleRender();
  }

  scheduleRender() {
    if (this.stopped || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      if (!this.stopped) this.render();
    }, 16);
  }

  _setStatus(message, ms = 2500) {
    this.statusMessage = message || '';
    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
    if (message && ms > 0) {
      this.statusTimer = setTimeout(() => {
        this.statusTimer = null;
        this.statusMessage = '';
        this.scheduleRender();
      }, ms);
      if (this.statusTimer.unref) this.statusTimer.unref();
    }
    this.scheduleRender();
  }

  // --------------------------------------------------------------- input editing

  _cp() {
    return Array.from(this.input);
  }

  _setInput(text, cursorAtEnd = true) {
    this.input = String(text ?? '');
    this.cursor = cursorAtEnd ? Array.from(this.input).length : Math.min(this.cursor, Array.from(this.input).length);
  }

  _insert(text) {
    const clean = sanitizeInsert(text);
    if (!clean) return;
    const cp = this._cp();
    const ins = Array.from(clean);
    cp.splice(this.cursor, 0, ...ins);
    this.input = cp.join('');
    this.cursor += ins.length;
    this.scheduleRender();
  }

  _backspace() {
    if (this.cursor <= 0) return;
    const cp = this._cp();
    cp.splice(this.cursor - 1, 1);
    this.input = cp.join('');
    this.cursor--;
    this.scheduleRender();
  }

  _deleteForward() {
    const cp = this._cp();
    if (this.cursor >= cp.length) return;
    cp.splice(this.cursor, 1);
    this.input = cp.join('');
    this.scheduleRender();
  }

  _killToLineEnd() {
    const cp = this._cp();
    let end = this.cursor;
    while (end < cp.length && cp[end] !== '\n') end++;
    cp.splice(this.cursor, end - this.cursor);
    this.input = cp.join('');
    this.scheduleRender();
  }

  _killWordBack() {
    const cp = this._cp();
    let i = this.cursor;
    while (i > 0 && /\s/.test(cp[i - 1])) i--;
    while (i > 0 && !/\s/.test(cp[i - 1])) i--;
    cp.splice(i, this.cursor - i);
    this.input = cp.join('');
    this.cursor = i;
    this.scheduleRender();
  }

  _historyPrev() {
    if (!this.history.length) return;
    if (this.historyIndex === -1) {
      this.historyDraft = this.input;
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex--;
    } else {
      return;
    }
    this._setInput(this.history[this.historyIndex]);
    this.scheduleRender();
  }

  _historyNext() {
    if (this.historyIndex === -1) return;
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex++;
      this._setInput(this.history[this.historyIndex]);
    } else {
      this.historyIndex = -1;
      this._setInput(this.historyDraft || '');
    }
    this.scheduleRender();
  }

  _pushHistory(text) {
    const t = String(text || '').trim();
    if (!t) return;
    if (this.history[this.history.length - 1] !== t) this.history.push(t);
    if (this.history.length > 100) this.history = this.history.slice(-100);
  }

  _scrollLines(lines) {
    const maxScroll = Math.max(0, this._lastTotalLines - this.logHeight);
    const next = Math.min(maxScroll, Math.max(0, this.scrollOffset + lines));
    if (next !== this.scrollOffset) {
      this.scrollOffset = next;
      this.scheduleRender();
    }
  }

  _scroll(delta) {
    const page = Math.max(1, this.logHeight - 2);
    this._scrollLines(delta * page);
  }

  _onEnter() {
    if (this.app.pendingPermission) return;
    if (this.app.isBusy()) {
      this._setStatus('実行中です。完了してから送信してください。', 1800);
      return;
    }
    const text = this.input;
    if (!text.trim()) return;
    this._pushHistory(text);
    this.input = '';
    this.cursor = 0;
    this.historyIndex = -1;
    this.historyDraft = '';
    this.scrollOffset = 0;
    this.statusMessage = '';
    const accepted = this.app.submit(text);
    if (!accepted) this._setInput(text);
    this.scheduleRender();
  }

  _handleCtrlC() {
    const now = Date.now();
    if (this.ctrlCArmed && now - this.ctrlCAt < 3000) {
      if (this.app.busy) this.app.abort();
      this.shutdown();
      return;
    }
    this.ctrlCArmed = true;
    this.ctrlCAt = now;
    if (this.ctrlCTimer) clearTimeout(this.ctrlCTimer);
    this.ctrlCTimer = setTimeout(() => {
      this.ctrlCTimer = null;
      this.ctrlCArmed = false;
      this.scheduleRender();
    }, 3000);
    if (this.app.busy) {
      this.app.abort();
      this._setStatus('中断中… もう一度 Ctrl+C を押すと終了します。', 3000);
    } else {
      this._setStatus('終了するにはもう一度 Ctrl+C を押してください（3秒以内）。', 3000);
    }
    this.scheduleRender();
  }

  // ----------------------------------------------------------------- key parsing

  _handleData(chunk) {
    if (this.stopped) return;
    this.pending += chunk;
    this._consumeInput();
  }

  _setEscTimer() {
    if (this.escTimer) return;
    this.escTimer = setTimeout(() => {
      this.escTimer = null;
      if (this.pending === '\x1b') {
        this.pending = '';
        this._performAction('escape');
      } else if (this.pending.startsWith('\x1b')) {
        this.pending = this.pending.slice(1);
        this._consumeInput();
      }
    }, 45);
    if (this.escTimer.unref) this.escTimer.unref();
  }

  _matchEscape(s) {
    let m;
    // Kitty keyboard protocol: CSI code ; modifiers u
    if ((m = s.match(/^\x1b\[(\d+)(?:;(\d+))?u/))) {
      const code = Number(m[1]);
      const mods = m[2] ? Number(m[2]) : 1;
      const bits = Math.max(0, mods - 1);
      const shift = (bits & 1) !== 0;
      const alt = (bits & 2) !== 0;
      const ctrl = (bits & 4) !== 0;
      if (code === 13) return { len: m[0].length, action: shift ? 'newline' : 'enter' };
      if (code === 27) return { len: m[0].length, action: 'escape' };
      if (code === 9 && ctrl) return { len: m[0].length, action: shift ? 'prevtab' : 'nexttab' };
      if (code === 9) return { len: m[0].length, action: shift ? 'prevtab' : 'tab' };
      if (code === 116 && ctrl) return { len: m[0].length, action: 'newtab' };
      if (code === 119 && ctrl) return { len: m[0].length, action: 'closetab' };
      if (alt && code >= 49 && code <= 57) return { len: m[0].length, action: 'tab:' + (code - 48) };
      if (alt && code === 68) return { len: m[0].length, action: 'prevtab' };
      if (alt && code === 67) return { len: m[0].length, action: 'nexttab' };
      if (code === 127) return { len: m[0].length, action: ctrl ? 'killword' : 'backspace' };
      if (code === 65) return { len: m[0].length, action: 'up' };
      if (code === 66) return { len: m[0].length, action: 'down' };
      if (code === 67) return { len: m[0].length, action: 'right' };
      if (code === 68) return { len: m[0].length, action: 'left' };
      if (code === 97 && ctrl) return { len: m[0].length, action: 'home' };
      if (code === 101 && ctrl) return { len: m[0].length, action: 'end' };
      if (code === 99 && ctrl) return { len: m[0].length, action: 'ctrlc' };
      if (code === 100 && ctrl) return { len: m[0].length, action: 'ctrld' };
      if (code === 107 && ctrl) return { len: m[0].length, action: 'killline' };
      if (code === 117 && ctrl) return { len: m[0].length, action: 'ctrlu' };
      return { len: m[0].length, action: null };
    }
    // xterm modifyOtherKeys: CSI 27 ; mods ; code ~
    if ((m = s.match(/^\x1b\[27;(\d+);(\d+)~/))) {
      const mods = Number(m[1]);
      const code = Number(m[2]);
      const shift = ((mods - 1) & 1) !== 0;
      const ctrl = ((mods - 1) & 4) !== 0;
      if (code === 13) return { len: m[0].length, action: shift ? 'newline' : 'enter' };
      if (code === 9 && ctrl) return { len: m[0].length, action: shift ? 'prevtab' : 'nexttab' };
      if (code === 9) return { len: m[0].length, action: shift ? 'prevtab' : 'tab' };
      if (code === 116 && ctrl) return { len: m[0].length, action: 'newtab' };
      if (code === 119 && ctrl) return { len: m[0].length, action: 'closetab' };
      return { len: m[0].length, action: null };
    }
    // SS3 arrows / home / end
    if ((m = s.match(/^\x1bO([ABCDHF])/))) {
      const map = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end' };
      return { len: m[0].length, action: map[m[1]] };
    }
    // SGR mouse report: CSI < button ; x ; y M/m (wheel: 64=up, 65=down)
    if ((m = s.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/))) {
      const button = Number(m[1]);
      this._lastMouse = { button, x: Number(m[2]), y: Number(m[3]), press: m[4] === 'M' };
      let action = null;
      if ((button & 64) !== 0) {
        const dir = button & 3;
        if (dir === 0) action = 'wheelup';
        else if (dir === 1) action = 'wheeldown';
      } else if ((button & 32) !== 0) {
        action = 'hover'; // mouse motion (1003): follow the pointer in the picker
      } else if (button === 0 && m[4] === 'M') {
        action = 'click';
      }
      return { len: m[0].length, action };
    }
    // Generic CSI: params + final byte
    if ((m = s.match(/^\x1b\[([0-9;]*)([~A-Za-z])/))) {
      const params = m[1] || '';
      const final = m[2];
      const parts = params.split(';');
      const code = Number(parts[0] || 0);
      const mods = parts[1] ? Number(parts[1]) : 1;
      const shift = ((mods - 1) & 1) !== 0;
      const alt = ((mods - 1) & 2) !== 0;
      const ctrl = ((mods - 1) & 4) !== 0;
      if (final === 'Z') return { len: m[0].length, action: 'prevtab' };
      if (final === 'I' && ctrl) return { len: m[0].length, action: shift ? 'prevtab' : 'nexttab' };
      if (final === 'A') return { len: m[0].length, action: 'up' };
      if (final === 'B') return { len: m[0].length, action: 'down' };
      if (final === 'C') return { len: m[0].length, action: alt ? 'nexttab' : 'right' };
      if (final === 'D') return { len: m[0].length, action: alt ? 'prevtab' : 'left' };
      if (final === 'H') return { len: m[0].length, action: 'home' };
      if (final === 'F') return { len: m[0].length, action: 'end' };
      if (final === '~') {
        if (code === 1 || code === 7) return { len: m[0].length, action: 'home' };
        if (code === 4 || code === 8) return { len: m[0].length, action: 'end' };
        if (code === 3) return { len: m[0].length, action: 'delete' };
        if (code === 5) return { len: m[0].length, action: 'pageup' };
        if (code === 6) return { len: m[0].length, action: 'pagedown' };
        if (code === 13) return { len: m[0].length, action: shift || mods === 2 ? 'newline' : 'enter' };
        return { len: m[0].length, action: null };
      }
      return { len: m[0].length, action: null };
    }
    if (/^\x1b[1-9]/.test(s)) return { len: 2, action: 'tab:' + s[1] };
    if (s.startsWith('\x1b\r') || s.startsWith('\x1b\n')) return { len: 2, action: 'newline' };
    if (s.startsWith('\x1b\x7f')) return { len: 2, action: 'killword' };
    if (/^\x1b\[[0-9;?<>]*$/.test(s) || s === '\x1bO') return null; // incomplete sequence: wait briefly
    // Alt + printable character: consume and ignore.
    if (/^\x1b[\x20-\x7e]/.test(s)) return { len: 2, action: null };
    return { len: 1, action: null };
  }

  _consumeInput() {
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = null;
    }
    while (this.pending.length > 0 && !this.stopped) {
      if (this.pasteMode) {
        const end = this.pending.indexOf('\x1b[201~');
        if (end === -1) {
          if (this.pending.length > 6) {
            const safe = this.pending.slice(0, -6);
            this.pending = this.pending.slice(-6);
            if (!this.app.pendingPermission && !this.picker) this._insert(safe);
          }
          return;
        }
        const pasted = this.pending.slice(0, end);
        this.pending = this.pending.slice(end + 6);
        this.pasteMode = false;
        if (!this.app.pendingPermission && !this.picker) this._insert(pasted);
        continue;
      }
      if (this.pending.startsWith('\x1b[200~')) {
        this.pasteMode = true;
        this.pending = this.pending.slice(6);
        continue;
      }
      const ch = this.pending[0];
      if (ch === '\x1b') {
        const m = this._matchEscape(this.pending);
        if (m === null) {
          this._setEscTimer();
          return;
        }
        this.pending = this.pending.slice(m.len);
        if (m.action) this._performAction(m.action);
        continue;
      }
      const cp = this.pending.codePointAt(0);
      const c = String.fromCodePoint(cp);
      this.pending = this.pending.slice(c.length);
      this._handleChar(c);
    }
  }

  // ------------------------------------------------------------ model picker

  openModelPicker(models) {
    const list = (models || []).map((m) => (typeof m === 'string' ? { id: m } : m)).filter((m) => m && m.id);
    const current = list.findIndex((m) => m.id === this.app.config.model);
    this.picker = { models: list, query: '', index: Math.max(0, current), scroll: 0 };
    this.scheduleRender();
    return this.picker;
  }

  _pickerFiltered() {
    if (!this.picker) return [];
    const q = this.picker.query.trim().toLowerCase();
    if (!q) return this.picker.models;
    return this.picker.models.filter((m) => m.id.toLowerCase().includes(q));
  }

  _pickerMove(delta) {
    if (!this.picker) return;
    const list = this._pickerFiltered();
    if (!list.length) return;
    this.picker.index = Math.max(0, Math.min(list.length - 1, this.picker.index + delta));
    this.scheduleRender();
  }

  _pickerConfirm() {
    if (!this.picker) return;
    const list = this._pickerFiltered();
    const chosen = list[this.picker.index];
    this.picker = null;
    this._pickerGeom = null;
    if (chosen && typeof this.app.setModel === 'function') this.app.setModel(chosen.id);
    this.scheduleRender();
  }

  _pickerCancel() {
    this.picker = null;
    this._pickerGeom = null;
    this._setStatus('モデル選択を取消しました。', 1500);
    this.scheduleRender();
  }

  // --------------------------------------------------------- command palette

  // Open while the whole input is "/query" (no space yet) with the cursor at
  // the end, so normal prose and argument typing are never disturbed.
  _paletteState() {
    if (this.picker || this.app.pendingPermission || (this.app.isBusy && this.app.isBusy())) return null;
    const m = this.input.match(/^\/([^\s\/]*)$/);
    if (!m) return null;
    if (this.cursor !== Array.from(this.input).length) return null;
    if (this._paletteDismissedFor === this.input) return null;
    const query = m[1].toLowerCase();
    const all = typeof this.app.commandList === 'function'
      ? this.app.commandList()
      : (COMMAND_DEFS || []).map((d) => ({ ...d }));
    const list = !query
      ? all
      : all.filter((c) => c.name.toLowerCase().includes(query) || String(c.description || '').toLowerCase().includes(query));
    if (this._paletteQuery !== query) {
      this._paletteQuery = query;
      this._paletteIndex = 0;
      this._paletteScroll = 0;
    }
    this._paletteIndex = Math.max(0, Math.min(Math.max(0, list.length - 1), this._paletteIndex));
    return { query, list, index: this._paletteIndex };
  }

  _paletteMove(delta) {
    const st = this._paletteState();
    if (!st || !st.list.length) return;
    this._paletteIndex = Math.max(0, Math.min(st.list.length - 1, st.index + delta));
    this.scheduleRender();
  }

  _paletteConfirm() {
    const st = this._paletteState();
    if (!st || !st.list.length) return false;
    const cmd = st.list[st.index];
    this._paletteDismissedFor = null;
    this._paletteQuery = null;
    if (cmd.args) {
      // Leave "/name " in the input so arguments can be typed; Enter then runs it.
      this._setInput('/' + cmd.name + ' ');
      this.scheduleRender();
      return true;
    }
    const text = '/' + cmd.name;
    this._pushHistory(text);
    this.input = '';
    this.cursor = 0;
    this.historyIndex = -1;
    this.historyDraft = '';
    this.scrollOffset = 0;
    const accepted = this.app.submit(text);
    if (!accepted) this._setInput(text);
    this.scheduleRender();
    return true;
  }

  _paletteClose() {
    this._paletteDismissedFor = this.input;
    this._paletteGeom = null;
    this.scheduleRender();
  }

  // ------------------------------------------------------------------- tabs

  _saveInputState() {
    const tab = this.app.activeTab;
    if (tab) {
      tab.inputState = {
        input: this.input, cursor: this.cursor, history: this.history,
        historyIndex: this.historyIndex, historyDraft: this.historyDraft,
        scrollOffset: this.scrollOffset,
      };
    }
  }

  _restoreInputState() {
    const tab = this.app.activeTab;
    const st = tab && tab.inputState;
    if (st) {
      this.input = st.input; this.cursor = st.cursor; this.history = st.history;
      this.historyIndex = st.historyIndex; this.historyDraft = st.historyDraft;
      this.scrollOffset = st.scrollOffset;
    } else {
      this.input = ''; this.cursor = 0; this.history = [];
      this.historyIndex = -1; this.historyDraft = ''; this.scrollOffset = 0;
      const msgs = (tab && tab.session && tab.session.messages) || [];
      for (const m of msgs) {
        if (m && m.role === 'user') {
          const t = contentText(m.content);
          if (t && !t.startsWith('[Conversation summary')) this.history.push(t);
        }
      }
      if (this.history.length > 100) this.history = this.history.slice(-100);
    }
    this.clearNext = true;
    this.scheduleRender();
  }

  _switchTab(index) {
    if (typeof this.app.switchTab !== 'function') return;
    this._saveInputState();
    if (this.app.switchTab(index)) this._restoreInputState();
  }

  _newTab() {
    if (typeof this.app.newTab !== 'function') return;
    this._saveInputState();
    this.app.newTab();
    this._restoreInputState();
  }

  _closeTab() {
    if (typeof this.app.closeTab !== 'function') return;
    this._saveInputState();
    if (this.app.closeTab()) this._restoreInputState();
    else this._setStatus(this.app.tabs && this.app.tabs.length <= 1 ? '最後のタブは閉じられません。' : '実行中のタブは閉じられません。', 1800);
  }

  _handleHover() {
    const mouse = this._lastMouse;
    if (!mouse) return;
    const pal = this._paletteState();
    if (pal && this._paletteGeom) {
      const g = this._paletteGeom;
      if (mouse.y >= g.listTop && mouse.y < g.listTop + g.visibleCount && mouse.x >= g.left && mouse.x <= g.right) {
        const idx = g.scroll + (mouse.y - g.listTop);
        if (idx >= 0 && idx < pal.list.length && idx !== this._paletteIndex) {
          this._paletteIndex = idx;
          this.scheduleRender();
        }
      }
      return;
    }
    if (!this.picker || !this._pickerGeom) return;
    const g = this._pickerGeom;
    if (mouse.y >= g.listTop && mouse.y < g.listTop + g.visibleCount && mouse.x >= g.left && mouse.x <= g.right) {
      const idx = g.scroll + (mouse.y - g.listTop);
      const list = this._pickerFiltered();
      if (idx >= 0 && idx < list.length && idx !== this.picker.index) {
        this.picker.index = idx;
        this.scheduleRender();
      }
    }
  }

  _handleClick() {
    const mouse = this._lastMouse;
    if (!mouse) return;
    const pal = this._paletteState();
    if (pal && this._paletteGeom) {
      const g = this._paletteGeom;
      if (mouse.y >= g.listTop && mouse.y < g.listTop + g.visibleCount && mouse.x >= g.left && mouse.x <= g.right) {
        const idx = g.scroll + (mouse.y - g.listTop);
        if (idx >= 0 && idx < pal.list.length) {
          this._paletteIndex = idx;
          this._paletteConfirm();
        }
      }
      return;
    }
    if (this.picker && this._pickerGeom) {
      const g = this._pickerGeom;
      if (mouse.y >= g.listTop && mouse.y < g.listTop + g.visibleCount && mouse.x >= g.left && mouse.x <= g.right) {
        const idx = g.scroll + (mouse.y - g.listTop);
        const list = this._pickerFiltered();
        if (idx >= 0 && idx < list.length) {
          this.picker.index = idx;
          this._pickerConfirm();
        }
      }
      return;
    }
    if (mouse.y === 2) {
      const region = this._tabRegions.find((r) => mouse.x >= r.x1 && mouse.x <= r.x2);
      if (region && region.newTab) this._newTab();
      else if (region) this._switchTab(region.index);
    }
  }

  _performAction(action) {
    if (this.picker) {
      if (action === 'up') this._pickerMove(-1);
      else if (action === 'down' || action === 'tab') this._pickerMove(1);
      else if (action === 'pageup') this._pickerMove(-10);
      else if (action === 'pagedown') this._pickerMove(10);
      else if (action === 'wheelup') this._pickerMove(-1);
      else if (action === 'wheeldown') this._pickerMove(1);
      else if (action === 'enter') this._pickerConfirm();
      else if (action === 'escape' || action === 'ctrlc') this._pickerCancel();
      else if (action === 'backspace') {
        this.picker.query = Array.from(this.picker.query).slice(0, -1).join('');
        this.picker.index = 0;
        this.scheduleRender();
      } else if (action === 'click') this._handleClick();
      else if (action === 'hover') this._handleHover();
      return;
    }
    if (this._paletteState()) {
      if (action === 'up') { this._paletteMove(-1); return; }
      if (action === 'down' || action === 'tab') { this._paletteMove(1); return; }
      if (action === 'pageup') { this._paletteMove(-8); return; }
      if (action === 'pagedown') { this._paletteMove(8); return; }
      if (action === 'wheelup') { this._paletteMove(-1); return; }
      if (action === 'wheeldown') { this._paletteMove(1); return; }
      if (action === 'enter') { if (!this._paletteConfirm()) this._onEnter(); return; }
      if (action === 'escape') { this._paletteClose(); return; }
      if (action === 'hover') { this._handleHover(); return; }
      if (action === 'click') { this._handleClick(); return; }
      // Other keys (backspace, left/right, ctrl+c, tabs...) fall through.
    }
    if (action === 'hover') return;
    if (action === 'click') { this._handleClick(); return; }
    if (action === 'newtab') { this._newTab(); return; }
    if (action === 'closetab') { this._closeTab(); return; }
    if (action === 'nexttab') { this._switchTab((this.app.activeTabIndex || 0) + 1); return; }
    if (action === 'prevtab') { this._switchTab((this.app.activeTabIndex || 0) - 1); return; }
    if (typeof action === 'string' && action.startsWith('tab:')) { this._switchTab(Number(action.slice(4)) - 1); return; }
    if (action === 'escape') return;
    if (this.app.pendingPermission) {
      // Only permission answers, Ctrl+C and log scrolling are accepted while waiting.
      if (action === 'pageup') this._scroll(1);
      else if (action === 'pagedown') this._scroll(-1);
      else if (action === 'wheelup') this._scrollLines(3);
      else if (action === 'wheeldown') this._scrollLines(-3);
      return;
    }
    switch (action) {
      case 'enter':
        this._onEnter();
        break;
      case 'newline':
        this._insert('\n');
        break;
      case 'up':
        this._historyPrev();
        break;
      case 'down':
        this._historyNext();
        break;
      case 'left':
        if (this.cursor > 0) {
          this.cursor--;
          this.scheduleRender();
        }
        break;
      case 'right':
        if (this.cursor < this._cp().length) {
          this.cursor++;
          this.scheduleRender();
        }
        break;
      case 'home':
        this.cursor = 0;
        this.scheduleRender();
        break;
      case 'end':
        this.cursor = this._cp().length;
        this.scheduleRender();
        break;
      case 'delete':
        this._deleteForward();
        break;
      case 'backspace':
        this._backspace();
        break;
      case 'tab':
        this._insert('  ');
        break;
      case 'killline':
        this._killToLineEnd();
        break;
      case 'killword':
        this._killWordBack();
        break;
      case 'ctrlu':
        this.input = '';
        this.cursor = 0;
        this.scheduleRender();
        break;
      case 'ctrld':
        if (!this.input) this.shutdown();
        else this._deleteForward();
        break;
      case 'ctrlc':
        this._handleCtrlC();
        break;
      case 'pageup':
        this._scroll(1);
        break;
      case 'pagedown':
        this._scroll(-1);
        break;
      case 'wheelup':
        this._scrollLines(3);
        break;
      case 'wheeldown':
        this._scrollLines(-3);
        break;
      case 'redraw':
        this.clearNext = true;
        this.scheduleRender();
        break;
      default:
        break;
    }
  }

  _handleChar(ch) {
    const app = this.app;
    if (this.picker) {
      if (ch === '\x03' || ch === '\x1b') this._pickerCancel();
      else if (ch === '\r' || ch === '\n') this._pickerConfirm();
      else if (ch === '\x7f' || ch === '\b') {
        this.picker.query = Array.from(this.picker.query).slice(0, -1).join('');
        this.picker.index = 0;
        this.scheduleRender();
      } else if (ch === '\x15') {
        this.picker.query = '';
        this.picker.index = 0;
        this.scheduleRender();
      } else if (ch.codePointAt(0) >= 32) {
        this.picker.query += ch;
        this.picker.index = 0;
        this.scheduleRender();
      }
      return;
    }
    if (ch === '\x14') { this._newTab(); return; }
    if (ch === '\x03') {
      this._handleCtrlC();
      return;
    }
    if (app.pendingPermission) {
      const k = ch.toLowerCase();
      if (k === 'y') app.resolvePermission('yes');
      else if (k === 'n') app.resolvePermission('no');
      else if (k === 'a') app.resolvePermission('always');
      return;
    }
    const code = ch.codePointAt(0);
    switch (ch) {
      case '\r':
        if (this._paletteState() && this._paletteConfirm()) return;
        this._onEnter();
        return;
      case '\x1b':
        if (this._paletteState()) this._paletteClose();
        return;
      case '\n':
        this._insert('\n');
        return;
      case '\x7f':
      case '\b':
        this._backspace();
        return;
      case '\x04':
        if (!this.input) this.shutdown();
        else this._deleteForward();
        return;
      case '\x01':
        this.cursor = 0;
        this.scheduleRender();
        return;
      case '\x05':
        this.cursor = this._cp().length;
        this.scheduleRender();
        return;
      case '\x0b':
        this._killToLineEnd();
        return;
      case '\x15':
        this.input = '';
        this.cursor = 0;
        this.scheduleRender();
        return;
      case '\x17':
        this._closeTab();
        return;
      case '\x0c':
        this.clearNext = true;
        this.scheduleRender();
        return;
      case '\t':
        this._insert('  ');
        return;
      default:
        break;
    }
    if (code < 32) return;
    this._insert(ch);
  }

  // ------------------------------------------------------------------ rendering

  _shortCwd(maxWidth) {
    const cwd = this.app.config.cwd || '';
    const home = this.app.config.home || '';
    let text = cwd;
    if (home && (cwd === home || cwd.startsWith(home + '/'))) text = '~' + cwd.slice(home.length);
    return truncateLeftPlain(text, maxWidth);
  }

  _composeHeader(cols) {
    const app = this.app;
    const bg = '48;5;236';
    const cfg = app.config;
    const version = `v${cfg.version}`;
    const brandRich = ` amubuff ${version} `;
    const brandShort = ' amubuff ';
    const provider = cfg.mock ? 'mock' : cfg.provider || 'API';
    const model = cfg.model || '(no model)';
    let rightPlain = ` tok ${formatTokens(app.usage.totalTokens)} │ ${formatCost(app.cost && app.cost.amount)} `;
    let rightSegs = [
      { t: ' ', c: bg },
      { t: `tok ${formatTokens(app.usage.totalTokens)}`, c: `38;5;252;${bg}` },
      { t: ' │ ', c: `38;5;240;${bg}` },
      { t: formatCost(app.cost && app.cost.amount), c: `38;5;114;${bg}` },
      { t: ' ', c: bg },
    ];
    if (cols < 48) {
      // Narrow terminal: keep brand + model readable, drop token/cost readout.
      rightPlain = ' ';
      rightSegs = [{ t: ' ', c: bg }];
    }
    const w = (segs) => segs.reduce((n, s) => n + displayWidth(s.t), 0);
    const rightW = displayWidth(rightPlain);
    const cwdDisplay = this._shortCwd(200);
    const templates = [
      [
        { t: brandRich, c: `1;38;5;213;${bg}` },
        { t: '│ ', c: `38;5;240;${bg}` },
        { t: provider + ' ', c: `38;5;45;${bg}` },
        { t: '│ ', c: `38;5;240;${bg}` },
        { t: model + ' ', c: `1;38;5;255;${bg}` },
      ],
      [
        { t: brandShort, c: `1;38;5;213;${bg}` },
        { t: '│ ', c: `38;5;240;${bg}` },
        { t: provider + ' ', c: `38;5;45;${bg}` },
        { t: '│ ', c: `38;5;240;${bg}` },
        { t: model + ' ', c: `1;38;5;255;${bg}` },
      ],
      [
        { t: brandShort, c: `1;38;5;213;${bg}` },
        { t: '│ ', c: `38;5;240;${bg}` },
        { t: model + ' ', c: `1;38;5;255;${bg}` },
      ],
    ];
    let chosen = null;
    for (const tpl of templates) {
      const baseW = w(tpl);
      const room = cols - baseW - rightW;
      if (room >= 0) {
        chosen = { segs: tpl.slice(), room };
        break;
      }
    }
    if (!chosen) {
      const availModel = Math.max(4, cols - rightW - displayWidth(brandShort) - 3);
      chosen = {
        segs: [
          { t: brandShort, c: `1;38;5;213;${bg}` },
          { t: '│ ', c: `38;5;240;${bg}` },
          { t: truncatePlain(model, availModel), c: `1;38;5;255;${bg}` },
        ],
        room: 0,
      };
    }
    if (chosen.room >= 8) {
      const roomForCwd = chosen.room - 3; // "│ " + " "
      if (roomForCwd >= 4) {
        const cwdCut = truncateLeftPlain(cwdDisplay, Math.max(4, roomForCwd));
        chosen.segs.push({ t: '│ ', c: `38;5;240;${bg}` }, { t: cwdCut, c: `38;5;247;${bg}` }, { t: ' ', c: bg });
      }
    }
    if (w(chosen.segs) + rightW > cols) {
      // Last-resort fit: trim trailing optional cwd segments.
      while (chosen.segs.length > 3 && w(chosen.segs) + rightW > cols) chosen.segs.pop();
    }
    const used = w(chosen.segs);
    const filler = Math.max(0, cols - used - rightW);
    let line = chosen.segs.map((s) => this.c(s.c, s.t)).join('');
    line += this.c(bg, ' '.repeat(filler));
    line += rightSegs.map((s) => this.c(s.c, s.t)).join('');
    return padToWidth(line, cols);
  }

  _composeStatus(cols) {
    const app = this.app;
    const bg = '48;5;236';
    let text;
    let style;
    const pal = this._paletteState();
    if (pal) {
      const text = truncatePlain(` コマンド: ${pal.list.length} 件 — 文字入力で検索 / ↑↓・ホイール・ホバー 選択 / Enter・クリック 確定 / Esc 閉じる `, cols, '…');
      return padToWidth(this.c('1;38;5;16;48;5;45', text), cols);
    }
    if (this.picker) {
      const list = this._pickerFiltered();
      const text = truncatePlain(` モデル選択: ${list.length} 件 — 文字入力で検索 / ↑↓・ホイール 選択 / Enter・クリック 確定 / Esc 取消 `, cols, '…');
      return padToWidth(this.c('1;38;5;16;48;5;45', text), cols);
    }
    if (app.pendingPermission) {
      const p = app.pendingPermission;
      const subLabel = p.scope && p.scope.subagentType ? ` [${p.scope.subagentType}]` : '';
      text = ` ⏳ 権限待ち: ${p.category} — ${p.tool}${subLabel}${p.summary ? ' ' + p.summary : ''}  ／  [y] 許可  [n] 拒否  [a] 以降ずっと許可 `;
      style = '1;38;5;16;48;5;221';
      text = truncatePlain(text, cols, '…');
      return padToWidth(this.c(style, text), cols);
    }
    if (app.busy) {
      const frame = SPINNER[Math.floor(Date.now() / 90) % SPINNER.length];
      const elapsed = this.busySince ? Math.max(0, Math.floor((Date.now() - this.busySince) / 1000)) : 0;
      const aborting = app.agent && app.agent.activeAbort && app.agent.activeAbort.signal.aborted;
      text = ` ${frame} ${aborting ? '中断中…' : '実行中…'} ${elapsed}s  ·  Ctrl+C 中断（2回で終了）`;
      style = `38;5;45;${bg}`;
    } else {
      const msg = this.statusMessage || '待機中 — Enter 送信 · Shift+Enter 改行 · Ctrl+C 中断/終了';
      text = ` ${this.statusMessage ? '!' : '✓'} ${msg}`;
      style = `38;${this.statusMessage ? '221' : '245'};${bg}`;
    }
    const right = this.scrollOffset > 0 ? `▲ スクロール中 (下端まで ${this.scrollOffset} 行) ` : '';
    const avail = Math.max(4, cols - displayWidth(right));
    let left = truncatePlain(text, avail, '…');
    const filler = Math.max(0, cols - displayWidth(left) - displayWidth(right));
    const line = this.c(style, left) + ' '.repeat(filler) + (right ? this.c(`38;5;221;${bg}`, right) : '');
    return padToWidth(line, cols);
  }

  _composeTabBar(cols) {
    const bg = '48;5;234';
    const list = typeof this.app.tabList === 'function'
      ? this.app.tabList()
      : [{ index: 0, title: 'セッション 1', active: true, running: Boolean(this.app.busy) }];
    const frame = SPINNER[Math.floor(Date.now() / 90) % SPINNER.length];
    const segments = list.map((t) => {
      const mark = t.running ? frame + ' ' : '';
      const label = ` ${t.index + 1}: ${mark}${truncatePlain(t.title || '', 16)} `;
      return { ...t, label, width: displayWidth(label) + 1 };
    });
    const plusLabel = ' + ';
    const plusW = displayWidth(plusLabel) + 1;
    // Window around the active tab so it is always visible on narrow terminals.
    // Reserve room for the trailing "+" (new tab) button.
    let start = 0;
    let end = segments.length;
    const totalW = () => segments.slice(start, end).reduce((n, s) => n + s.width, 0);
    while (totalW() + plusW > cols && end - start > 1) {
      const active = list.findIndex((t) => t.active);
      if (end - 1 > active && (active - start <= end - 1 - active)) end--;
      else if (start < active) start++;
      else end--;
    }
    this._tabRegions = [];
    let x = 1;
    let line = '';
    for (const seg of segments.slice(start, end)) {
      const label = truncatePlain(seg.label, Math.max(4, cols - x + 1));
      const w = displayWidth(label);
      this._tabRegions.push({ index: seg.index, x1: x, x2: x + w - 1 });
      const style = seg.active ? '1;38;5;255;48;5;238' : seg.running ? `38;5;221;${bg}` : `38;5;245;${bg}`;
      line += this.c(style, label) + this.c(bg, ' ');
      x += w + 1;
      if (x > cols) break;
    }
    if (x + displayWidth(plusLabel) - 1 <= cols) {
      this._tabRegions.push({ newTab: true, x1: x, x2: x + displayWidth(plusLabel) - 1 });
      line += this.c(`1;38;5;114;${bg}`, plusLabel) + this.c(bg, ' ');
    }
    const filler = Math.max(0, cols - displayWidth(line));
    return padToWidth(line + this.c(bg, ' '.repeat(filler)), cols);
  }

  _composePicker(cols, logHeight) {
    const picker = this.picker;
    const list = this._pickerFiltered();
    if (picker.index >= list.length) picker.index = Math.max(0, list.length - 1);
    const boxW = Math.max(24, Math.min(cols - 2, 74));
    const innerW = boxW - 4;
    const maxList = Math.max(1, logHeight - 5);
    const visibleCount = Math.min(maxList, Math.max(1, list.length));
    let scroll = picker.scroll || 0;
    if (picker.index < scroll) scroll = picker.index;
    if (picker.index >= scroll + visibleCount) scroll = picker.index - visibleCount + 1;
    scroll = Math.max(0, Math.min(scroll, Math.max(0, list.length - visibleCount)));
    picker.scroll = scroll;
    const border = '38;5;45';
    const lines = [];
    const title = ` モデルを選択 (${list.length}/${picker.models.length}) `;
    lines.push(this.c(border, '╭─' + title + '─'.repeat(Math.max(0, boxW - 3 - displayWidth(title))) + '╮'));
    const queryText = truncatePlain(`検索: ${picker.query}▌`, innerW);
    lines.push(this.c(border, '│ ') + this.c('1;38;5;255', padToWidth(queryText, innerW)) + this.c(border, ' │'));
    lines.push(this.c(border, '├' + '─'.repeat(Math.max(0, boxW - 2)) + '┤'));
    for (let i = 0; i < visibleCount; i++) {
      const idx = scroll + i;
      const m = list[idx];
      let row;
      if (!m) {
        row = padToWidth('  (一致するモデルがありません)', innerW);
        lines.push(this.c(border, '│ ') + this.c('38;5;245', row) + this.c(border, ' │'));
        continue;
      }
      const current = m.id === this.app.config.model;
      const selected = idx === picker.index;
      let label = `${selected ? '›' : ' '} ${current ? '●' : ' '} ${m.id}`;
      if (m.contextLength) label += `  [${formatTokens(m.contextLength)} ctx]`;
      label = truncatePlain(label, innerW);
      const style = selected ? '1;38;5;16;48;5;45' : current ? '1;38;5;114' : '38;5;252';
      lines.push(this.c(border, '│ ') + this.c(style, padToWidth(label, innerW)) + this.c(border, ' │'));
    }
    const foot = truncatePlain('↑↓/ホイール 選択 · Enter/クリック 確定 · Esc 取消', innerW);
    lines.push(this.c(border, '│ ') + this.c('38;5;245', padToWidth(foot, innerW)) + this.c(border, ' │'));
    lines.push(this.c(border, '╰' + '─'.repeat(Math.max(0, boxW - 2)) + '╯'));
    const leftPad = Math.max(0, Math.floor((cols - boxW) / 2));
    const topPad = Math.max(0, Math.floor((logHeight - lines.length) / 2));
    this._pickerGeom = {
      left: leftPad + 1,
      right: leftPad + boxW,
      listTop: 2 + topPad + 3 + 1, // header+tabbar rows, then box title/search/divider
      visibleCount,
      scroll,
    };
    const out = [];
    for (let i = 0; i < topPad; i++) out.push(' '.repeat(cols));
    for (const l of lines) out.push(padToWidth(' '.repeat(leftPad) + l, cols));
    while (out.length < logHeight) out.push(' '.repeat(cols));
    return out.slice(0, logHeight);
  }

  _composePalette(cols, pal, topRow) {
    const list = pal.list;
    const boxW = Math.max(24, Math.min(cols - 2, 78));
    const innerW = boxW - 4;
    const visibleCount = Math.min(8, Math.max(1, list.length));
    let scroll = this._paletteScroll || 0;
    if (pal.index < scroll) scroll = pal.index;
    if (pal.index >= scroll + visibleCount) scroll = pal.index - visibleCount + 1;
    scroll = Math.max(0, Math.min(scroll, Math.max(0, list.length - visibleCount)));
    this._paletteScroll = scroll;
    const border = '38;5;45';
    const lines = [];
    const title = ` コマンド (${list.length}) `;
    lines.push(this.c(border, '╭─' + title + '─'.repeat(Math.max(0, boxW - 3 - displayWidth(title))) + '╮'));
    const nameW = Math.min(22, Math.max(10, ...list.map((c) => displayWidth('/' + c.name + (c.argumentHint ? ' ' + c.argumentHint : '')))));
    for (let i = 0; i < visibleCount; i++) {
      const idx = scroll + i;
      const cmd = list[idx];
      if (!cmd) {
        lines.push(this.c(border, '│ ') + this.c('38;5;245', padToWidth('  (一致するコマンドがありません)', innerW)) + this.c(border, ' │'));
        continue;
      }
      const selected = idx === pal.index;
      const name = '/' + cmd.name + (cmd.argumentHint ? ' ' + cmd.argumentHint : '');
      const descW = Math.max(0, innerW - 2 - nameW - 2);
      const label = `${selected ? '›' : ' '} ` + padToWidth(truncatePlain(name, nameW), nameW) + '  ' + truncatePlain(cmd.description || '', descW);
      const style = selected ? '1;38;5;16;48;5;45' : '38;5;252';
      lines.push(this.c(border, '│ ') + this.c(style, padToWidth(truncatePlain(label, innerW), innerW)) + this.c(border, ' │'));
    }
    lines.push(this.c(border, '╰' + '─'.repeat(Math.max(0, boxW - 2)) + '╯'));
    const leftPad = Math.max(0, Math.floor((cols - boxW) / 2));
    this._paletteGeom = {
      left: leftPad + 1,
      right: leftPad + boxW,
      listTop: topRow + 1,
      visibleCount,
      scroll,
    };
    return lines.map((l) => padToWidth(' '.repeat(leftPad) + l, cols));
  }

  _renderEntry(entry, cw) {
    const out = [];
    const c = (code, text) => this.c(code, text);
    const blank = () => out.push('');
    const addWrapped = (text, width, prefixFn, styleCode) => {
      const lines = wrapPlain(text, Math.max(1, width));
      for (const l of lines) {
        if (l === '') out.push(prefixFn ? prefixFn('', true) : '');
        else out.push((prefixFn ? prefixFn(l, false) : '') + (styleCode ? c(styleCode, l) : l));
      }
    };

    if (entry.type === 'logo') {
      const lines = logoLines(cw);
      if (!lines.length) return out;
      blank();
      for (const l of lines) out.push(c('1;38;5;213', truncatePlain(l, cw)));
      return out;
    }

    if (entry.type === 'user') {
      blank();
      out.push(c('1;38;5;75', '▌ You'));
      const width = Math.max(1, cw - 2);
      for (const l of wrapPlain(entry.text, width)) {
        out.push(c('38;5;75', '▌ ') + (l ? c('38;5;252', l) : ''));
      }
      return out;
    }

    if (entry.type === 'assistant') {
      blank();
      let label = c('1;38;5;45', '● amubuff');
      if (entry.streaming) label += c('38;5;245', ' …');
      if (entry.aborted) label += c('38;5;221', ' [中断]');
      if (entry.error) label += c('1;38;5;203', ' [エラー]');
      out.push(label);
      const width = Math.max(1, cw - 2);
      if (!entry.text) {
        if (entry.streaming) out.push(c('38;5;245', '  …'));
        return out;
      }
      let inFence = false;
      const rawLines = String(entry.text).replace(/\r\n?/g, '\n').split('\n');
      for (const raw of rawLines) {
        const trimmed = raw.trim();
        const isFence = trimmed.startsWith('```');
        if (isFence) inFence = !inFence;
        const codeStyle = inFence || isFence;
        for (const l of wrapPlain(raw, width)) {
          if (!l) {
            out.push('');
            continue;
          }
          let code = '38;5;252';
          if (codeStyle) code = '38;5;114';
          else if (/^#{1,6}\s/.test(l)) code = '1;38;5;255';
          else if (/^[-*+]\s/.test(l) || /^\d+\.\s/.test(l)) code = '38;5;252';
          else if (l.startsWith('>')) code = '3;38;5;245';
          out.push('  ' + c(code, l));
        }
      }
      return out;
    }

    if (entry.type === 'subagent') {
      blank();
      const running = entry.status === 'running';
      const icon = running ? '◆' : entry.status === 'done' ? '✓' : entry.status === 'aborted' ? '■' : '✗';
      const iconCode = running ? '1;38;5;177' : entry.status === 'done' ? '38;5;114' : entry.status === 'aborted' ? '38;5;245' : '1;38;5;203';
      const state = running ? '実行中…' : entry.status === 'done' ? '完了' : entry.status === 'aborted' ? '中断' : '失敗';
      const stateCode = running ? '38;5;221' : entry.status === 'done' ? '38;5;114' : entry.status === 'aborted' ? '38;5;245' : '38;5;203';
      const headPlain = `${icon} subagent [${entry.subagentType}] ${entry.description || ''}`;
      const statePlain = `  ${state}`;
      out.push(
        c(iconCode, `${icon} subagent`) +
          ' ' +
          c('1;38;5;177', `[${entry.subagentType}]`) +
          ' ' +
          c('38;5;252', truncatePlain(entry.description || '', Math.max(4, cw - displayWidth(headPlain) - displayWidth(statePlain) - 2))) +
          c(stateCode, statePlain)
      );
      if (entry.prompt) {
        const p = truncatePlain(String(entry.prompt).replace(/\s+/g, ' '), Math.max(8, cw - 8));
        out.push(c('38;5;245', '  task: ' + p));
      }
      const width = Math.max(1, cw - 2);
      if (!entry.text && running) {
        out.push(c('38;5;245', '  …'));
      } else {
        for (const l of wrapPlain(entry.text || '', width)) {
          out.push(l ? '  ' + c('38;5;252', l) : '');
        }
      }
      return out;
    }

    if (entry.type === 'tool') {
      blank();
      const status = entry.status || 'done';
      const iconMap = { running: '…', waiting: '⏳', done: '✓', error: '✗', denied: '⊘', aborted: '■' };
      const codeMap = { running: '38;5;221', waiting: '1;38;5;221', done: '38;5;114', error: '1;38;5;203', denied: '38;5;221', aborted: '38;5;245' };
      const icon = iconMap[status] || '•';
      const subPrefix = entry.sub ? `↳ [${entry.sub.subagentType}] ` : '';
      const name = String(entry.name || 'tool');
      const headBaseW = 2 + displayWidth(subPrefix) + displayWidth(name) + (entry.summary ? 1 : 0);
      let summary = entry.summary || '';
      const avail = cw - headBaseW;
      if (avail < 4) summary = '';
      else summary = truncatePlain(summary.replace(/\s+/g, ' '), avail);
      let head = c(codeMap[status] || '38;5;245', icon) + ' ';
      if (subPrefix) head += c('38;5;177', subPrefix);
      head += c('1;38;5;220', name);
      if (summary) head += ' ' + c('38;5;245', summary);
      out.push(head);

      const preview = entry.preview;
      if (preview) {
        const pTitle = preview.title || 'preview';
        out.push(c('38;5;245', '  ├ ') + c('38;5;250', truncatePlain(pTitle, Math.max(8, cw - 8))));
        if (preview.diff) {
          const dlines = String(preview.diff).split('\n');
          const limit = Math.min(dlines.length, MAX_PREVIEW_LINES);
          for (let i = 0; i < limit; i++) {
            const dl = dlines[i];
            let code = '38;5;245';
            if (dl.startsWith('+++') || dl.startsWith('---')) code = '1;38;5;255';
            else if (dl.startsWith('+')) code = '38;5;114';
            else if (dl.startsWith('-')) code = '38;5;203';
            else if (dl.startsWith('@@')) code = '38;5;80';
            for (const l of wrapPlain(dl, Math.max(4, cw - 4))) {
              out.push(c('38;5;240', '  │ ') + c(code, l));
            }
          }
          if (dlines.length > limit) {
            out.push(c('38;5;240', '  │ ') + c('38;5;245', `… (残り ${dlines.length - limit} 行の差分は省略)`));
          }
        }
        if (preview.note) {
          out.push(c('38;5;240', '  │ ') + c('38;5;245', truncatePlain(preview.note, Math.max(4, cw - 4))));
        }
        if (!preview.diff && preview.text) {
          for (const l of wrapPlain(preview.text, Math.max(4, cw - 4)).slice(0, MAX_PREVIEW_LINES)) {
            out.push(c('38;5;240', '  │ ') + c('38;5;245', l));
          }
        }
      }

      if (entry.result !== null && entry.result !== undefined) {
        const raw = String(entry.result).replace(/\r\n?/g, '\n');
        const all = raw.split('\n');
        while (all.length && all[all.length - 1] === '') all.pop();
        const maxLines = preview ? MAX_RESULT_LINES_WITH_PREVIEW : MAX_RESULT_LINES;
        const shown = all.slice(0, maxLines);
        let resultCode = '38;5;250';
        if (status === 'error') resultCode = '38;5;203';
        else if (status === 'denied') resultCode = '38;5;221';
        else if (status === 'aborted') resultCode = '38;5;245';
        else if (entry.name === 'bash') {
          const m = raw.match(/^exit code: (\d+)/);
          if (m && Number(m[1]) !== 0) resultCode = '38;5;221';
        }
        for (const l of shown) {
          for (const wl of wrapPlain(l, Math.max(4, cw - 4))) {
            out.push(c('38;5;240', '  │ ') + c(resultCode, wl));
          }
        }
        if (all.length > maxLines) {
          out.push(c('38;5;240', '  │ ') + c('38;5;245', `… (+${all.length - maxLines} 行。全文はセッションに保存されています)`));
        }
      }
      return out;
    }

    // info / error
    const isError = entry.type === 'error';
    blank();
    const iconMap = {
      banner: '◆',
      hint: '·',
      compaction: '◌',
      'compaction-done': '✓',
      summary: '▸',
      aborted: '■',
      error: '✗',
    };
    const icon = iconMap[entry.kind] || (isError ? '✗' : '•');
    let code;
    if (isError) code = '1;38;5;203';
    else {
      switch (entry.kind) {
        case 'banner':
          code = '1;38;5;213';
          break;
        case 'hint':
          code = '38;5;245';
          break;
        case 'compaction':
          code = '38;5;221';
          break;
        case 'compaction-done':
          code = '38;5;114';
          break;
        case 'summary':
          code = '38;5;245';
          break;
        case 'notice':
          code = '38;5;221';
          break;
        case 'aborted':
          code = '38;5;221';
          break;
        case 'instructions':
        case 'commands':
        case 'mcp':
        case 'model':
        case 'resume':
        case 'clear':
          code = '38;5;80';
          break;
        case 'mock':
          code = '38;5;177';
          break;
        case 'help':
        case 'models':
        case 'cost':
        case 'resume-list':
        case 'todos':
          code = '38;5;252';
          break;
        default:
          code = isError ? '1;38;5;203' : '38;5;250';
      }
    }
    if (entry.streaming) code = '38;5;221';
    const width = Math.max(1, cw - 2);
    const lines = wrapPlain(entry.text || '', width);
    lines.forEach((l, idx) => {
      if (l === '') {
        out.push('');
        return;
      }
      if (idx === 0) out.push(c(code, icon + ' ') + c(code, l));
      else out.push('  ' + c(code, l));
    });
    if (lines.length === 0) out.push(c(code, icon));
    return out;
  }

  _flattenLog(cw) {
    const lines = [];
    for (const entry of this.app.entries) {
      const rendered = this._renderEntry(entry, cw);
      for (const l of rendered) lines.push(l);
    }
    return lines;
  }

  render() {
    if (this.stopped) return;
    const cols = Math.max(20, Number(this.stdout.columns) || 80);
    const rows = Math.max(8, Number(this.stdout.rows) || 24);
    const cw = Math.max(10, cols - 2);
    const pending = Boolean(this.app.pendingPermission);
    const inputWidth = Math.max(4, cols - 4);

    // Input layout decides how many rows the input box needs.
    const layout = layoutInput(this.input, this.cursor, inputWidth);
    const totalInputRows = layout.rows.length;
    const maxVisible = Math.min(MAX_INPUT_ROWS, Math.max(1, rows - 8));
    const visibleInputRows = Math.min(maxVisible, totalInputRows);
    let inputStart = 0;
    if (totalInputRows > visibleInputRows) {
      inputStart = Math.max(0, Math.min(totalInputRows - visibleInputRows, layout.cursorRow - Math.floor(visibleInputRows / 2)));
    }
    const pal = this.picker ? null : this._paletteState();
    const paletteRows = pal ? Math.min(8, Math.max(1, pal.list.length)) + 2 : 0;
    const logHeight = Math.max(1, rows - 1 - 1 - (visibleInputRows + 2) - 1 - paletteRows);
    this.logHeight = logHeight;

    const allLines = this._flattenLog(cw);
    this._lastTotalLines = allLines.length;
    const maxScroll = Math.max(0, allLines.length - logHeight);
    if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
    if (this.scrollOffset < 0) this.scrollOffset = 0;
    const end = Math.max(0, Math.min(allLines.length, allLines.length - this.scrollOffset));
    const start = Math.max(0, end - logHeight);
    const visible = allLines.slice(start, end);
    const padTop = logHeight - visible.length;

    const frame = [];
    frame.push(this._composeHeader(cols));
    frame.push(this._composeTabBar(cols));
    if (this.picker) {
      for (const line of this._composePicker(cols, logHeight)) frame.push(line);
    } else {
      this._pickerGeom = null;
      for (let i = 0; i < padTop; i++) frame.push(' '.repeat(cols));
      for (const line of visible) frame.push(' ' + padToWidth(line, cw) + ' ');
    }

    if (pal) {
      for (const line of this._composePalette(cols, pal, 2 + logHeight + 1)) frame.push(line);
    } else {
      this._paletteGeom = null;
    }

    // Input box
    const borderCode = pending ? '38;5;221' : this.app.isBusy() ? '38;5;240' : '38;5;245';
    const topLabel = pending ? '権限確認' : this.picker ? 'モデル選択中' : pal ? 'コマンド' : '入力';
    const topDashes = Math.max(0, cols - 5 - displayWidth(topLabel));
    frame.push(this.c(borderCode, '╭─ ' + topLabel + ' ' + '─'.repeat(topDashes) + '╮'));
    const cursorRowDisplay = layout.cursorRow - inputStart;
    const cursorColDisplay = layout.cursorCol;
    for (let r = 0; r < visibleInputRows; r++) {
      const row = layout.rows[inputStart + r] || { text: '', width: 0 };
      let content;
      if (!this.input && !pending && r === 0 && inputStart === 0) {
        const ph = truncatePlain('メッセージを入力… (/help でコマンド一覧)', inputWidth);
        content = this.c('38;5;240', padToWidth(ph, inputWidth));
      } else if (!this.input && pending && r === 0 && inputStart === 0) {
        const ph = truncatePlain('y = 許可 / n = 拒否 / a = 以降ずっと許可', inputWidth);
        content = this.c('38;5;221', padToWidth(ph, inputWidth));
      } else {
        content = padToWidth(row.text, inputWidth);
        if (pending) content = this.c('38;5;245', content);
      }
      frame.push(this.c(borderCode, '│ ') + content + this.c(borderCode, ' │'));
    }
    frame.push(this.c(borderCode, '╰' + '─'.repeat(Math.max(0, cols - 2)) + '╯'));
    frame.push(this._composeStatus(cols));

    // Cursor position inside the input box.
    const cursorAbsRow = 4 + logHeight + paletteRows + cursorRowDisplay;
    const cursorAbsCol = Math.min(cols - 1, 3 + cursorColDisplay);
    this._lastCursorRow = cursorAbsRow;
    this._lastCursorCol = cursorAbsCol;

    let prefix = '';
    if (this.clearNext) {
      prefix = '\x1b[2J\x1b[H';
      this.clearNext = false;
    } else {
      prefix = '\x1b[H';
    }
    let data = '\x1b[?25l' + prefix + frame.join('\r\n');
    if (!pending && !this.picker) data += `\x1b[${cursorAbsRow};${cursorAbsCol}H\x1b[?25h`;
    // Synchronized output is ignored by terminals that do not support it.
    try {
      this.stdout.write('\x1b[?2026h' + data + '\x1b[?2026l');
    } catch {
      // Terminal went away.
    }
  }
}

module.exports = {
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
  logoLines,
  ANSI_RE,
};
