#!/usr/bin/env node
'use strict';

const path = require('path');
const { loadConfig, VERSION } = require('../src/config');
const { SessionStore } = require('../src/session');
const { McpManager } = require('../src/mcp');
const { App } = require('../src/app');
const { Tui } = require('../src/tui');
const { runPlain } = require('../src/plain');

const HELP = `amubuff v${VERSION} — ゼロ依存のターミナル AI コーディングエージェント

使い方:
  amubuff [options] [prompt]

オプション:
  -m, --model <id>       使用するモデルを指定（AMUBUFF_MODEL より優先）
  -c, --continue         直前のセッションを再開
  -r, --resume [id]      セッションを再開（id 省略時は最新。番号・ID・IDの先頭一致）
      --mock             モックモード（APIキー不要・ネットワークなし）
      --no-mcp           .amubuff/mcp.json の MCP サーバーを起動しない
      --plain            TUI ではなく行単位のプレーンモードで実行
  -h, --help             このヘルプを表示
  -V, --version          バージョンを表示

環境変数（主なもの）:
  AMUBUFF_API_KEY        APIキー（未指定時は TOKENROUTER_API_KEY / MALIBU_API_KEY などにフォールバック）
  AMUBUFF_BASE_URL       OpenAI 互換 API のベースURL（例: https://api.tokenrouter.com/v1）
  AMUBUFF_MODEL          モデルID
  AMUBUFF_INPUT_PRICE    入力 100万トークンあたりの USD 単価（コスト概算用）
  AMUBUFF_OUTPUT_PRICE   出力 100万トークンあたりの USD 単価
  AMUBUFF_MOCK=1         --mock と同じ
  その他は README を参照。

例:
  AMUBUFF_API_KEY=... AMUBUFF_MODEL=gpt-4o-mini amubuff
  amubuff --mock
  amubuff --continue
`;

function parseArgs(argv) {
  const opts = { mock: false, noMcp: false, continue: false, resume: null, model: '', plain: false, help: false, version: false, prompt: '' };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--mock') opts.mock = true;
    else if (a === '--no-mcp') opts.noMcp = true;
    else if (a === '--plain') opts.plain = true;
    else if (a === '-c' || a === '--continue') opts.continue = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-V' || a === '--version') opts.version = true;
    else if (a === '-m' || a === '--model') {
      if (i + 1 >= argv.length) throw new Error(`${a} にはモデルIDが必要です`);
      opts.model = argv[++i];
    } else if (a.startsWith('--model=')) opts.model = a.slice('--model='.length);
    else if (a === '-r' || a === '--resume') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        opts.resume = next;
        i++;
      } else {
        opts.resume = '';
      }
    } else if (a.startsWith('--resume=')) opts.resume = a.slice('--resume='.length);
    else if (a === '-p' || a === '--print') {
      // Accepted for convenience: run a single prompt in plain mode and exit.
      const next = argv[++i];
      if (next === undefined) throw new Error(`${a} にはプロンプトが必要です`);
      positional.push(next);
      opts.print = true;
    } else if (a.startsWith('-') && a !== '-') {
      throw new Error(`不明なオプション: ${a}（--help を参照）`);
    } else {
      positional.push(a);
    }
  }
  opts.prompt = positional.join(' ').trim();
  return opts;
}

function printErr(message) {
  process.stderr.write(`amubuff: ${message}\n`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    printErr(err.message);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  let config;
  try {
    config = loadConfig({ cwd: process.cwd(), env: process.env, args });
  } catch (err) {
    printErr(err.message);
    process.exitCode = 2;
    return;
  }

  if (!config.mock && !config.apiKey) {
    printErr('APIキーが見つかりません。次のいずれかを設定してください:');
    printErr('  AMUBUFF_API_KEY=...（AMUBUFF_BASE_URL / AMUBUFF_MODEL も指定可）');
    printErr('  TOKENROUTER_API_KEY=... または MALIBU_API_KEY=...');
    printErr('APIキーなしで動作を試すには: amubuff --mock');
    process.exitCode = 1;
    return;
  }

  const store = new SessionStore(config.cwd);
  let session = null;
  let resumedInfo = '';
  const wantContinue = args.continue || args.resume !== null;
  if (wantContinue) {
    try {
      if (args.resume) {
        let id = args.resume;
        if (/^\d+$/.test(id)) {
          const all = store.list();
          const idx = Number(id);
          if (idx < 1 || idx > all.length) throw new Error(`セッション番号が範囲外です (1-${all.length})`);
          id = all[idx - 1].id;
        }
        session = store.load(id);
      } else {
        session = store.latest();
      }
      if (session) {
        resumedInfo = `セッションを再開しました: ${session.id} — ${session.title || '無題'} (${session.messages.length} messages)`;
        if (!config.model && session.model) {
          config.model = session.model;
          config.pricing = require('../src/config').pricingForModel(config.model, process.env);
        }
      } else {
        resumedInfo = '';
        process.stderr.write('amubuff: 再開できるセッションがありません。新しいセッションを開始します。\n');
      }
    } catch (err) {
      printErr(`セッションを再開できません: ${err.message}`);
      process.exitCode = 1;
      return;
    }
  }

  const mcp = config.skipMcp
    ? null
    : new McpManager({
        configPath: config.mcpConfigPath,
        cwd: config.cwd,
        timeoutMs: config.mcpTimeoutMs,
        debug: config.debug ? (m) => process.stderr.write(`[debug] ${m}\n`) : () => {},
      });

  const app = new App({
    config,
    store,
    session,
    mcp,
    resumed: Boolean(session),
    resumedInfo,
  });

  // Support `amubuff "prompt"` by queueing the first line in plain mode. In TUI
  // mode the prompt is placed into the input buffer after the UI is ready.
  let resolveDone;
  const done = new Promise((r) => {
    resolveDone = r;
  });
  const origDispose = app.dispose.bind(app);
  app.dispose = () => {
    origDispose();
    app.onExit = null;
    resolveDone();
  };

  const useTui = !args.plain && !args.print && Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);

  // `--print "prompt"` works in non-TTY environments (single-shot plain mode).
  const singleShot = Boolean(args.print && args.prompt);

  if (useTui) {
    const tui = new Tui(app, { noColor: Boolean(process.env.NO_COLOR) });
    const quit = () => {
      app.onExit = null;
      tui.shutdown();
      resolveDone();
    };
    app.onExit = quit;
    await app.start();
    if (args.prompt) {
      tui._setInput(args.prompt);
    }
    tui.start().then(() => resolveDone());
  } else {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (args.prompt && !singleShot) {
      // Feed the prompt as if it were the first line of stdin, then continue reading.
      const { PassThrough } = require('stream');
      const merged = new PassThrough();
      stdin.pipe(merged);
      merged.write(args.prompt + '\n');
      await app.start();
      await runPlain(app, { stdin: merged, stdout });
      app.dispose();
      return;
    }
    if (singleShot) {
      // Single prompt, then EOF: pipe the prompt through a PassThrough-like stream.
      const { Readable } = require('stream');
      const input = Readable.from([args.prompt + '\n']);
      input.isTTY = false;
      await app.start();
      await runPlain(app, { stdin: input, stdout });
      app.dispose();
      return;
    }
    await app.start();
    await runPlain(app, { stdin, stdout });
    app.dispose();
    return;
  }

  await done;
}

main().catch((err) => {
  printErr(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
