'use strict';

const readline = require('readline');
const { sanitizeTerminalText } = require('./sanitize');

class LineReader {
  constructor(stdin, stdout) {
    this.rl = readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY && stdout.isTTY), historySize: 0 });
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.rl.on('line', (line) => {
      if (this.waiters.length) this.waiters.shift().resolve(line);
      else this.queue.push(line);
    });
    this.rl.on('close', () => {
      this.closed = true;
      while (this.waiters.length) this.waiters.shift().resolve(null);
      if (this.onClose) this.onClose();
    });
  }

  nextLine() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push({ resolve }));
  }

  close() {
    try {
      this.rl.close();
    } catch {
      // ignore
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Minimal line-oriented front-end. Used when stdin/stdout is not a TTY
 * (pipes, CI, tests) or when --plain is requested explicitly.
 */
async function runPlain(app, options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const write = (s) => stdout.write(sanitizeTerminalText(s));
  const reader = new LineReader(stdin, stdout);
  let exiting = false;
  let printedAny = false;
  const snapshots = new Map();
  let flushScheduled = false;

  const printInfo = (entry) => {
    const text = String(entry.text ?? '');
    if (entry.type === 'error') write(`\n[error] ${text}\n`);
    else if (entry.type === 'info') write(`\n[${entry.kind || 'info'}] ${text}\n`);
  };

  const printNewEntry = (entry) => {
    const snap = { textLen: 0, started: false, status: null, previewDone: false, resultDone: false, ended: false, subPrinted: false, lastText: null };
    snapshots.set(entry.id, snap);
    if (entry.type === 'user') {
      write(`\nYou> ${entry.text}\n`);
    } else if (entry.type === 'tool') {
      write(`\n[tool] ${entry.name}${entry.summary ? ' ' + entry.summary : ''}\n`);
    } else if (entry.type === 'subagent') {
      write(`\n[subagent:${entry.subagentType}] ${entry.description || ''}\n`);
    } else if (entry.type === 'info' || entry.type === 'error') {
      if (entry.text) {
        printInfo(entry);
        snap.textLen = String(entry.text).length;
        snap.lastText = entry.text;
      }
    }
    return snap;
  };

  const flushEntry = (entry) => {
    let snap = snapshots.get(entry.id);
    if (!snap) snap = printNewEntry(entry);
    if (!snap) return;

    if (entry.type === 'assistant') {
      if (!snap.started && entry.text) {
        write('\namubuff> ');
        snap.started = true;
      }
      if (entry.text && entry.text.length > snap.textLen) {
        write(entry.text.slice(snap.textLen));
        snap.textLen = entry.text.length;
      }
      if (entry.done && !entry.streaming && !snap.ended) {
        snap.ended = true;
        if (snap.started) write('\n');
      }
      return;
    }

    if (entry.type === 'tool') {
      if (entry.preview && !snap.previewDone) {
        snap.previewDone = true;
        const p = entry.preview;
        write(`  preview: ${p.title || ''}\n`);
        if (p.diff) {
          const lines = String(p.diff).split('\n');
          for (const l of lines.slice(0, 80)) write(`    ${l}\n`);
          if (lines.length > 80) write(`    ... (${lines.length - 80} more diff lines)\n`);
        }
        if (p.note) write(`    ${p.note}\n`);
      }
      if (entry.result !== null && entry.result !== undefined && !snap.resultDone) {
        snap.resultDone = true;
        const lines = String(entry.result).split('\n');
        for (const l of lines.slice(0, 25)) write(`  ${l}\n`);
        if (lines.length > 25) write(`  ... (${lines.length - 25} more lines)\n`);
      }
      snap.status = entry.status;
      return;
    }

    if (entry.type === 'subagent') {
      if (entry.text && entry.text.length > snap.textLen) {
        if (!snap.subPrinted) {
          snap.subPrinted = true;
          write('  ');
        }
        const chunk = entry.text.slice(snap.textLen);
        snap.textLen = entry.text.length;
        write(chunk);
      }
      if (entry.status !== 'running' && snap.status !== entry.status) {
        snap.status = entry.status;
        if (snap.subPrinted) write('\n');
        write(`[subagent:${entry.subagentType}] ${entry.status}\n`);
        snap.subPrinted = false;
      }
      return;
    }

    if (entry.type === 'info' || entry.type === 'error') {
      const text = String(entry.text ?? '');
      if (!snap.textLen && text && !(entry.type === 'info' && snap.started)) {
        // Entry was created empty and received text later.
        if (!entry.streaming || text.length > 0) {
          printInfo(entry);
          snap.textLen = text.length;
          snap.started = true;
        }
      } else if (text.length > snap.textLen) {
        if (entry.kind && (entry.kind === 'compaction' || entry.kind === 'compaction-done') && snap.textLen > 0) {
          write(`\n[${entry.kind}] ${text}\n`);
        } else {
          write(text.slice(snap.textLen));
        }
        snap.textLen = text.length;
      } else if (text !== snap.lastText && !entry.streaming && snap.textLen > 0 && text.length === snap.textLen) {
        // Same-length status update (rare); print the final line.
        write(`\n[${entry.kind || entry.type}] ${text}\n`);
        snap.textLen = text.length;
      }
      snap.lastText = text;
      return;
    }
  };

  const flush = () => {
    flushScheduled = false;
    if (exiting) return;
    for (const entry of app.entries) flushEntry(entry);
    printedAny = true;
  };

  const scheduleFlush = () => {
    if (flushScheduled || exiting) return;
    flushScheduled = true;
    setImmediate(() => {
      if (!exiting) flush();
    });
  };

  app.onUpdate = () => scheduleFlush();
  app.onExit = () => {
    if (exiting) return;
    exiting = true;
    reader.close();
  };
  app.onPermissionAsk = (req) => {
    // Make sure the preview/diff is printed before the prompt in line mode.
    flush();
    const summary = req.summary ? ' ' + req.summary : '';
    const scope = req.scope && req.scope.subagentType ? ` [${req.scope.subagentType}]` : '';
    write(
      `\n[permission] ${req.category}${scope}: ${req.tool}${summary}\n` +
        '許可しますか？ [y] 許可 / [n] 拒否 / [a] 以降ずっと許可: '
    );
    (async () => {
      const ans = await reader.nextLine();
      if (ans === null) {
        app.resolvePermission('aborted');
        return;
      }
      const k = ans.trim().toLowerCase();
      if (!stdin.isTTY) write('\n');
      if (k === 'y' || k === 'yes') app.resolvePermission('yes');
      else if (k === 'a' || k === 'always') app.resolvePermission('always');
      else if (k === 'n' || k === 'no') app.resolvePermission('no');
      else {
        write('y / n / a のいずれかを入力してください（拒否として扱います）。\n');
        app.resolvePermission('no');
      }
    })();
  };

  flush();
  await app.waitForBackground();
  flush();
  if (exiting) {
    reader.close();
    app.dispose();
    return;
  }
  write('\n> ');

  for (;;) {
    const line = await reader.nextLine();
    if (line === null) {
      if (app.isBusy()) app.abort();
      break;
    }
    if (exiting) break;
    const submitted = app.submit(line);
    if (!submitted) {
      if (line.trim()) write('(実行中です。完了後に送信してください)\n> ');
      else write('> ');
      continue;
    }
    // Let sendUserMessage / slash commands start and set busy flags.
    await sleep(0);
    while (app.isBusy() && !exiting) await sleep(15);
    await sleep(0);
    flush();
    if (exiting) break;
    write('\n> ');
  }

  exiting = true;
  reader.close();
  app.dispose();
}

module.exports = { runPlain, LineReader };
