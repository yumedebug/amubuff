'use strict';

const fs = require('fs');
const path = require('path');

function escapeRegex(ch) {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? '\\' + ch : ch;
}

function expandBraces(pattern) {
  const m = pattern.match(/\{([^{}]+)\}/);
  if (!m) return [pattern];
  const parts = m[1].split(',');
  const results = [];
  for (const part of parts) {
    results.push(...expandBraces(pattern.slice(0, m.index) + part + pattern.slice(m.index + m[0].length)));
  }
  return results;
}

function globToRegexSource(pattern) {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // "**/" matches zero or more directory segments.
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i++;
    } else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close === -1) {
        out += '\\[';
        i++;
      } else {
        let body = pattern.slice(i + 1, close);
        if (body.startsWith('!')) body = '^' + body.slice(1);
        body = body.replace(/\\/g, '\\\\');
        out += '[' + body + ']';
        i = close + 1;
      }
    } else if (ch === '{') {
      const close = pattern.indexOf('}', i + 1);
      if (close === -1) {
        out += '\\{';
        i++;
      } else {
        const body = pattern.slice(i + 1, close);
        out += '(?:' + body.split(',').map((p) => p.split('').map(escapeRegex).join('')).join('|') + ')';
        i = close + 1;
      }
    } else {
      out += escapeRegex(ch);
      i++;
    }
  }
  return out;
}

function compileGlob(pattern) {
  let pat = String(pattern || '').replace(/\\/g, '/').trim();
  pat = pat.replace(/^\.\//, '');
  if (!pat) pat = '**/*';
  if (pat.endsWith('/')) pat += '**';
  const regexes = expandBraces(pat).map((p) => new RegExp('^' + globToRegexSource(p) + '$'));
  return { pattern: pat, regexes, hasSlash: pat.includes('/') };
}

/**
 * Match a POSIX-style relative path against a glob pattern.
 * Patterns without "/" are matched against the basename as well, so "*.js"
 * behaves like "**\/*.js" (convenient for grep's include filter).
 */
function matchGlob(relPath, patternOrCompiled, options = {}) {
  const rel = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  const compiled = typeof patternOrCompiled === 'string' ? compileGlob(patternOrCompiled) : patternOrCompiled;
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  for (const re of compiled.regexes) {
    if (re.test(rel)) return true;
    if (!compiled.hasSlash && options.basename !== false && re.test(base)) return true;
  }
  return false;
}

const DEFAULT_IGNORED_DIRS = new Set(['.git', 'node_modules', '.amubuff']);

function isProbablyBinary(buffer) {
  const len = Math.min(buffer.length, 8192);
  for (let i = 0; i < len; i++) if (buffer[i] === 0) return true;
  return false;
}

/**
 * Recursively list files under root. Returns POSIX relative paths (files only).
 */
function walkFiles(root, options = {}) {
  const ignoreDirs = options.ignoreDirs || DEFAULT_IGNORED_DIRS;
  const maxFiles = options.maxFiles || 100000;
  const results = [];
  let truncated = false;
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(root, relDir) : root;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) {
        // Do not follow symlinked directories (avoid cycles); symlinked files are fine to try.
        try {
          const st = fs.statSync(path.join(absDir, entry.name));
          if (st.isFile()) results.push(rel);
        } catch {
          // dangling link
        }
      } else if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name)) continue;
        if (entry.name === '.amubuff' && relDir === '') continue;
        stack.push(rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
      if (results.length >= maxFiles) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }
  results.sort();
  return { files: results, truncated };
}

// Secret-looking files must never be read or scanned, however they are
// reached: by their own name, or through a symlink with an innocuous name
// pointing at one. Shared by the read tool and every scanning tool
// (grep / glob / repo_map / code_search) so they enforce the same rules.
const SECRET_BASENAME_RE = new RegExp('^(' + [
  '\\.env(\\..*)?', '.*\\.env', '\\.envrc',
  '.*\\.(pem|key|p12|pfx|keystore|jks|ppk|kdbx|keytab|tfstate(\\..*)?)',
  'id_(rsa|dsa|ecdsa|ed25519|ecdsa_sk|ed25519_sk)(\\.pub)?',
  'credentials(\\..*)?', '.*credentials.*\\.(json|ya?ml|toml|ini|cfg|conf|txt|env)', '\\.git-credentials', '\\.vault-token',
  '\\.netrc', '\\.npmrc', '\\.pypirc', '\\.terraformrc', '\\.boto', '\\.s3cfg',
  'auth\\.json', 'service[-_]account.*\\.json', '.*[-_]service[-_]account.*\\.json',
  '\\.docker\\.json', 'kubeconfig', '.*\\.kubeconfig',
].join('|') + ')$', 'i');
const SECRET_DIR_RE = /(^|[\\/])(\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker)([\\/]|$)|(^|[\\/])\.config[\\/]gcloud([\\/]|$)/;

function isSecretPath(p) {
  const base = path.basename(String(p || ''));
  if (/(^|[._-])(example|sample|template|dist)([._-]|$)/i.test(base)
      && /(^|\.)env(\.|$)/i.test(base)) return false;
  return SECRET_BASENAME_RE.test(base) || SECRET_DIR_RE.test(String(p || ''));
}

function isInsideDir(dir, abs) {
  const rel = path.relative(dir, abs);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Build a predicate deciding whether a scan candidate may be read/listed.
 * Applies the read tool's rules to every candidate, symlink target
 * included: secret-looking names are refused (lexical and real path),
 * and the real path must stay inside the workspace root unless the user
 * opted in with allowOutside. Dangling links are refused.
 */
function createScanFilter(root, options = {}) {
  const rootAbs = path.resolve(String(root || '.'));
  let realRoot = rootAbs;
  try { realRoot = fs.realpathSync(rootAbs); } catch { /* keep lexical */ }
  const allowOutside = Boolean(options.allowOutside);
  return (abs) => {
    if (isSecretPath(abs)) return false;
    let real;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return false;
    }
    if (isSecretPath(real)) return false;
    if (!allowOutside && !isInsideDir(realRoot, real)) return false;
    return true;
  };
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

module.exports = {
  compileGlob,
  matchGlob,
  walkFiles,
  isProbablyBinary,
  formatBytes,
  isSecretPath,
  isInsideDir,
  createScanFilter,
  DEFAULT_IGNORED_DIRS,
};
