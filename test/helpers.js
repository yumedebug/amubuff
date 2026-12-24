'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let counter = 0;

function tmpDir(prefix = 'amubuff-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix + process.pid + '-'));
  counter++;
  return dir;
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

function withTmpDir(fn) {
  return async () => {
    const dir = tmpDir();
    try {
      await fn(dir);
    } finally {
      rmrf(dir);
    }
  };
}

function writeFile(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

async function waitFor(predicate, { timeout = 5000, interval = 10, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

function mockConfig(dir, extraEnv = {}, extraArgs = {}) {
  const { loadConfig } = require('../src/config');
  return loadConfig({
    cwd: dir,
    env: { AMUBUFF_MOCK_DELAY_MS: '0', ...extraEnv },
    args: { mock: true, noMcp: true, ...extraArgs },
  });
}

module.exports = { tmpDir, rmrf, withTmpDir, writeFile, waitFor, mockConfig };
