'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// amubuff 本体のインストール先を、このファイルの実体パスから辿る。
// npm link 経由でも realpath でリンク先（clone したフォルダ）に解決される。
function findInstallRoot() {
  let self = __filename;
  try {
    self = fs.realpathSync(__filename);
  } catch {
    // realpath に失敗したらそのまま使う
  }
  return path.dirname(path.dirname(self));
}

function defaultExec(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error || null,
      });
    });
  });
}

function tailLines(text, max = 12) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  return lines.slice(-max).join('\n');
}

// git pull --ff-only で本体を更新する。
// 戻り値: { ok, updated, root, before, after, output, reason }
async function runUpdate(options = {}) {
  const root = options.root || findInstallRoot();
  const exec = options.exec || defaultExec;
  const timeoutMs = options.timeoutMs || 120000;

  if (!fs.existsSync(path.join(root, '.git'))) {
    return {
      ok: false,
      updated: false,
      root,
      reason: 'not-git',
      output: '',
    };
  }

  const gitOptions = {
    cwd: root,
    timeout: timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 1024 * 1024,
  };

  const head = async () => {
    const r = await exec('git', ['rev-parse', 'HEAD'], gitOptions);
    return r.code === 0 ? r.stdout.trim() : '';
  };

  const before = await head();
  const pull = await exec('git', ['pull', '--ff-only'], gitOptions);
  const output = tailLines([pull.stdout, pull.stderr].filter(Boolean).join('\n'));

  if (pull.code !== 0) {
    const notFound = pull.error && pull.error.code === 'ENOENT';
    return {
      ok: false,
      updated: false,
      root,
      before,
      reason: notFound ? 'git-not-found' : 'pull-failed',
      output,
    };
  }

  const after = await head();
  return {
    ok: true,
    updated: Boolean(before && after && before !== after),
    root,
    before,
    after,
    output,
  };
}

module.exports = { findInstallRoot, runUpdate };
