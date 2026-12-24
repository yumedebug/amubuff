'use strict';

// bash ツールの実行先切り替え（local / docker / podman / ssh）。
//
// 環境変数:
//   AMUBUFF_SANDBOX         local | docker | podman | ssh（未設定は local）
//   AMUBUFF_SANDBOX_IMAGE   docker/podman のイメージ（既定 node:20-slim）
//   AMUBUFF_SANDBOX_SSH     ssh の接続先 user@host（ssh のとき必須）
//
// resolveSandbox は設定ミスを例外ではなく { kind, error } で返す。
// ただし wrapCommand は error 付きサンドボックスでは例外を投げる。
// 設定ミスのまま黙ってローカル実行に落ちるのを防ぐため。

const DEFAULT_IMAGE = 'node:20-slim';
const KINDS = ['local', 'docker', 'podman', 'ssh'];

// ssh の接続先として受け付ける形。オプション注入（先頭の -）や
// シェルメタ文字を含む値を弾くため、文字種を絞る。
const SSH_TARGET_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/;

function resolveSandbox(env = process.env) {
  const source = env || {};
  const raw = String(source.AMUBUFF_SANDBOX ?? '').trim().toLowerCase();
  const kind = raw === '' ? 'local' : raw;

  if (!KINDS.includes(kind)) {
    return {
      kind,
      error: `Unknown AMUBUFF_SANDBOX "${raw}". Use one of: ${KINDS.join(', ')}.`,
    };
  }
  if (kind === 'local') return { kind: 'local' };

  if (kind === 'docker' || kind === 'podman') {
    const image = String(source.AMUBUFF_SANDBOX_IMAGE ?? '').trim() || DEFAULT_IMAGE;
    if (image.startsWith('-') || /\s/.test(image)) {
      return { kind, image, error: `Invalid AMUBUFF_SANDBOX_IMAGE "${image}".` };
    }
    return { kind, image };
  }

  // ssh
  const target = String(source.AMUBUFF_SANDBOX_SSH ?? '').trim();
  if (!target) {
    return {
      kind: 'ssh',
      error: 'AMUBUFF_SANDBOX=ssh requires AMUBUFF_SANDBOX_SSH=user@host.',
    };
  }
  if (!SSH_TARGET_RE.test(target)) {
    return {
      kind: 'ssh',
      target,
      error: `Invalid AMUBUFF_SANDBOX_SSH "${target}". Expected user@host.`,
    };
  }
  return { kind: 'ssh', target };
}

// POSIX シェル向けの単一引用符クォート。値の中の ' は '\'' に展開する。
function shellQuote(value) {
  return "'" + String(value ?? '').replace(/'/g, "'\\''") + "'";
}

// コマンドを実行先に合わせて包む。
//   local        -> null（呼び出し側が今まで通りローカルシェルで実行する）
//   docker/podman -> { file, args }（cwd を /workspace にマウントして sh -lc）
//   ssh          -> { file: 'ssh', args: [target, "cd '<cwd>' && <command>"] }
// command 自体はシェルコードとしてそのまま渡す（実行先のシェルで解釈される）。
// cwd だけはクォートして、パス中の空白や引用符で壊れないようにする。
// error 付き・未知 kind のサンドボックスでは例外を投げる。
function wrapCommand(command, sandbox, cwd) {
  const sb = sandbox || { kind: 'local' };
  if (sb.error) throw new Error(sb.error);
  const workdir = String(cwd ?? process.cwd());

  switch (sb.kind) {
    case 'local':
    case undefined:
    case null:
    case '':
      return null;
    case 'docker':
    case 'podman':
      return {
        file: sb.kind,
        args: [
          'run',
          '--rm',
          '-v',
          workdir + ':/workspace',
          '-w',
          '/workspace',
          sb.image || DEFAULT_IMAGE,
          'sh',
          '-lc',
          String(command ?? ''),
        ],
      };
    case 'ssh': {
      if (!sb.target || !SSH_TARGET_RE.test(sb.target)) {
        throw new Error('AMUBUFF_SANDBOX=ssh requires AMUBUFF_SANDBOX_SSH=user@host.');
      }
      return {
        file: 'ssh',
        args: [sb.target, 'cd ' + shellQuote(workdir) + ' && ' + String(command ?? '')],
      };
    }
    default:
      throw new Error(`Unknown sandbox kind "${sb.kind}". Use one of: ${KINDS.join(', ')}.`);
  }
}

// 人間向けの1行説明（TUI のステータス表示などを想定）。
function describeSandbox(sandbox) {
  const sb = sandbox || { kind: 'local' };
  const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  let text;
  switch (sb.kind) {
    case 'docker':
    case 'podman':
      text = `${sb.kind} (image ${oneLine(sb.image) || DEFAULT_IMAGE}, workspace mounted at /workspace)`;
      break;
    case 'ssh':
      text = sb.target ? `ssh (${oneLine(sb.target)})` : 'ssh (target not configured)';
      break;
    case 'local':
    case undefined:
    case null:
    case '':
      text = 'local (host shell)';
      break;
    default:
      text = oneLine(sb.kind) + ' (unknown sandbox)';
      break;
  }
  if (sb.error) text += ': ' + oneLine(sb.error);
  return text;
}

module.exports = {
  resolveSandbox,
  wrapCommand,
  describeSandbox,
  shellQuote,
  DEFAULT_IMAGE,
};
