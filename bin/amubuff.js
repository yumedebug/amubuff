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
  amubuff daemon start|stop|status|run   常駐デーモン（heartbeat/cron/キュー/Webhook/UI）
  amubuff cron add "<schedule>" "<prompt>" | cron list | cron remove <id>
  amubuff queue add "<text>" | queue list
  amubuff memory [検索語] | memory add "<文>"
  amubuff skills [enable|disable <名前>]
  amubuff pi export [path] | pi import <path>

オプション:
  -m, --model <id>       使用するモデルを指定（AMUBUFF_MODEL より優先）
  -c, --continue         直前のセッションを再開
  -r, --resume [id]      セッションを再開（id 省略時は最新。番号・ID・IDの先頭一致）
      --mock             モックモード（APIキー不要・ネットワークなし）
      --no-mcp           .amubuff/mcp.json の MCP サーバーを起動しない
      --plain            TUI ではなく行単位のプレーンモードで実行
      --profile <name>   プロファイルを指定（.amubuff/profiles.json）
      --trust-workspace  .amubuff/plugins と .amubuff/mcp.json の実行を許可（既定は無効）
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
  const opts = { mock: false, noMcp: false, continue: false, resume: null, model: '', plain: false, help: false, version: false, prompt: '', profile: '', trustWorkspace: false };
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
    else if (a === '--trust-workspace') opts.trustWorkspace = true;
    else if (a === '--profile') {
      if (i + 1 >= argv.length) throw new Error('--profile にはプロファイル名が必要です');
      opts.profile = argv[++i];
    } else if (a.startsWith('--profile=')) opts.profile = a.slice('--profile='.length);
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


// ------------------------------------------------------------- subcommands

async function handleSubcommand(argv) {
  const [cmd, sub, ...rest] = argv;
  const cwd = process.cwd();
  const fs = require('fs');
  const os = require('os');

  if (cmd === 'memory' || cmd === 'skills') {
    const { MemoryStore, defaultMemoryDir } = require('../src/memory');
    const store = new MemoryStore({ dir: defaultMemoryDir(process.env, os.homedir()) });
    store.ensure();
    if (cmd === 'memory') {
      if (sub === 'add') {
        store.appendLongTerm(rest.join(' '));
        process.stdout.write('MEMORY.md に保存しました\n');
      } else if (sub) {
        const hits = store.search([sub, ...rest].join(' '), { limit: 8 });
        process.stdout.write(hits.length ? hits.map((h) => `[${h.source}] ${h.snippet}`).join('\n') + '\n' : '一致なし\n');
      } else {
        process.stdout.write((store.readLongTerm() || '(MEMORY.md は空)') + '\n');
      }
    } else {
      if ((sub === 'enable' || sub === 'disable') && rest[0]) {
        store.setSkillEnabled(rest[0], sub === 'enable');
        process.stdout.write(`スキル ${rest[0]} を${sub === 'enable' ? '有効化' : '無効化'}しました\n`);
      } else {
        const skills = store.listSkills();
        process.stdout.write(
          skills.length
            ? skills.map((s) => `${s.enabled === false ? '(disabled) ' : ''}${s.name}: ${s.description || ''}`).join('\n') + '\n'
            : '保存済みスキルはありません\n'
        );
      }
    }
    return true;
  }

  if (cmd === 'pi') {
    const store = new SessionStore(cwd);
    if (sub === 'export') {
      const session = store.latest();
      if (!session) throw new Error('書き出せるセッションがありません');
      const { exportSession } = require('../src/pi');
      const target = rest[0] || `amubuff-session-${session.id}.jsonl`;
      fs.writeFileSync(path.isAbsolute(target) ? target : path.join(cwd, target), exportSession(session), 'utf8');
      process.stdout.write(`書き出しました: ${target}\n`);
      return true;
    }
    if (sub === 'import') {
      if (!rest[0]) throw new Error('使い方: amubuff pi import <path>');
      const { importSession } = require('../src/pi');
      const session = importSession(fs.readFileSync(path.isAbsolute(rest[0]) ? rest[0] : path.join(cwd, rest[0]), 'utf8'), cwd);
      store.save(session);
      process.stdout.write(`取り込みました: ${session.id} (${session.messages.length} messages)。amubuff --resume ${session.id} で再開できます\n`);
      return true;
    }
    throw new Error('使い方: amubuff pi export [path] | pi import <path>');
  }

  if (cmd === 'daemon' || cmd === 'cron' || cmd === 'queue') {
    const { Daemon, TaskQueue, daemonPaths, startDaemonProcess, stopDaemonProcess, resolveDaemon } = require('../src/daemon');
    const home = process.env.AMUBUFF_HOME || path.join(os.homedir(), '.config', 'amubuff');
    const paths = daemonPaths(home);

    if (cmd === 'queue') {
      const queue = new TaskQueue({ file: paths.queueFile });
      if (sub === 'add') {
        const task = queue.add(rest.join(' '), 'cli');
        process.stdout.write(`キューに追加: ${task.id}\n`);
      } else {
        const tasks = queue.list();
        process.stdout.write(tasks.length ? tasks.map((t) => `${t.id} [${t.status}] ${t.text}`).join('\n') + '\n' : 'キューは空です\n');
      }
      return true;
    }

    if (cmd === 'cron') {
      fs.mkdirSync(path.dirname(paths.cronFile), { recursive: true });
      let jobs = [];
      try { jobs = JSON.parse(fs.readFileSync(paths.cronFile, 'utf8')); } catch { jobs = []; }
      if (!Array.isArray(jobs)) jobs = [];
      if (sub === 'add') {
        const [schedule, ...promptParts] = rest;
        if (!schedule || !promptParts.length) throw new Error('使い方: amubuff cron add "<schedule>" "<prompt>"');
        const job = { id: 'cron_' + Date.now().toString(36), schedule, prompt: promptParts.join(' '), enabled: true };
        jobs.push(job);
        fs.writeFileSync(paths.cronFile, JSON.stringify(jobs, null, 2) + '\n', 'utf8');
        process.stdout.write(`cron追加: ${job.id} ${schedule} — ${job.prompt}\n`);
      } else if (sub === 'remove') {
        jobs = jobs.filter((j) => j.id !== rest[0]);
        fs.writeFileSync(paths.cronFile, JSON.stringify(jobs, null, 2) + '\n', 'utf8');
        process.stdout.write('削除しました\n');
      } else {
        process.stdout.write(jobs.length ? jobs.map((j) => `${j.id} ${j.schedule} ${j.enabled === false ? '(disabled) ' : ''}${j.prompt}`).join('\n') + '\n' : 'cronジョブはありません\n');
      }
      return true;
    }

    // daemon
    const daemonPort = Number(process.env.AMUBUFF_DAEMON_PORT || 18790);
    if (sub === 'status') {
      const st = await resolveDaemon({ home, port: daemonPort });
      process.stdout.write(st.running ? `稼働中 (pid ${st.pids.join(', ')})\n` : '停止中\n');
      return true;
    }
    if (sub === 'stop') {
      const res = await stopDaemonProcess({ home, port: daemonPort });
      if (res.stopped) process.stdout.write(`停止しました (pid ${res.pids.join(', ')})\n`);
      else if (res.error === 'not running') process.stdout.write('稼働中のデーモンはありません\n');
      else { process.stdout.write(`${res.error}\n`); process.exitCode = 1; }
      return true;
    }
    if (sub === 'start') {
      const res = await startDaemonProcess({ home, cwd, binPath: __filename, port: daemonPort });
      if (!res.ok) throw new Error(`デーモン起動失敗: ${res.error}`);
      process.stdout.write(res.alreadyRunning
        ? `既に稼働中です (pid ${res.pid})。UI: http://127.0.0.1:${daemonPort}/\n`
        : `デーモン起動 (pid ${res.pid})。UI: http://127.0.0.1:${daemonPort}/\n`);
      return true;
    }
    if (sub === 'run') {
      const args = parseArgs(rest);
      const config = loadConfig({ cwd, env: process.env, args });
      if (!config.mock && !config.apiKey && !config.noKey) {
        throw new Error('APIキーがありません（AMUBUFF_API_KEY 等、またはローカルサーバーURLを設定）');
      }
      const { createTaskRunner } = require('../src/runner');
      const log = (m) => process.stdout.write(`[${new Date().toISOString()}] ${m}\n`);
      const runTask = createTaskRunner({ config, log });
      let channels = null;
      try {
        const { Channels } = require('../src/channels');
        channels = new Channels({
          config: config.channels,
          log,
          onMessage: async (msg) => {
            const result = await runTask(msg.text, { channel: msg.channel, sender: msg.sender, source: msg.channel });
            try {
              if (msg.channel === 'telegram') await channels.sendTelegram(msg.sender, result);
              else if (msg.channel === 'discord') await channels.sendDiscord(result);
              else if (msg.channel === 'slack') await channels.sendSlack(result);
              else if (msg.channel === 'line' && msg.replyToken) await channels.replyLine(msg.replyToken, result);
              else if (msg.channel === 'line') await channels.sendLine(msg.sender, result);
            } catch (err) {
              log(`channel reply error: ${err.message}`);
            }
            return result;
          },
        });
      } catch (err) {
        log(`channels disabled: ${err.message}`);
      }
      const daemon = new Daemon({
        cwd,
        home,
        runTask,
        channels,
        config: { gatewayToken: config.gatewayToken },
        log,
      });
      await daemon.start({ port: config.daemonPort });
      log(`amubuff daemon listening on http://127.0.0.1:${config.daemonPort}/ (channels: ${channels ? channels.enabledChannels().join(', ') || 'none' : 'none'})`);
      if (channels && channels.enabledChannels().includes('telegram')) {
        channels.startTelegramPolling().catch((err) => log(`telegram polling error: ${err.message}`));
      }
      await new Promise((resolve) => {
        const shutdown = async () => {
          try { if (channels) channels.stopTelegramPolling(); } catch { /* ignore */ }
          await daemon.stop();
          resolve();
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      });
      return true;
    }
    throw new Error('使い方: amubuff daemon start|stop|status|run');
  }

  return false;
}

async function main() {
  const argv = process.argv.slice(2);
  if (['daemon', 'cron', 'queue', 'memory', 'skills', 'pi'].includes(argv[0])) {
    try {
      await handleSubcommand(argv);
    } catch (err) {
      printErr(err && err.message ? err.message : String(err));
      process.exitCode = 1;
    }
    return;
  }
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

  if (!config.mock && !config.apiKey && !config.noKey) {
    printErr('APIキーが見つかりません。次のいずれかを設定してください:');
    printErr('  AMUBUFF_API_KEY=...（AMUBUFF_BASE_URL / AMUBUFF_MODEL も指定可）');
    printErr('  TOKENROUTER_API_KEY=... または MALIBU_API_KEY=...');
    printErr('ローカルサーバー（Ollama/llama.cpp）: AMUBUFF_BASE_URL=http://localhost:11434/v1 AMUBUFF_MODEL=<model> amubuff');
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
