'use strict';

const fs = require('fs');
const path = require('path');

const { walkFiles, isProbablyBinary, createScanFilter, DEFAULT_IGNORED_DIRS } = require('./glob');

const IGNORED_DIRS = new Set([
  ...DEFAULT_IGNORED_DIRS,
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  'target',
]);

const MAX_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_FILES = 5000;

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.wasm', '.class', '.o', '.a',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac', '.ogg',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.db', '.sqlite', '.sqlite3',
]);

const SOURCE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.go', '.rs', '.java', '.kt', '.kts', '.scala',
  '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.cs',
  '.rb', '.php', '.swift', '.sh', '.bash', '.zsh',
  '.lua', '.pl', '.r', '.ex', '.exs', '.erl', '.hs', '.ml', '.clj', '.vue', '.svelte',
]);

function isJapaneseChar(ch) {
  const code = ch.codePointAt(0);
  return (
    (code >= 0x3040 && code <= 0x309f) || // hiragana
    (code >= 0x30a0 && code <= 0x30ff) || // katakana (incl. prolonged sound mark)
    (code >= 0x3400 && code <= 0x4dbf) || // CJK ext A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK
    (code >= 0xf900 && code <= 0xfaff) // CJK compatibility
  );
}

function splitIdentifier(word) {
  // parseHTTPResponse -> [parse, http, response]; snake_case -> [snake, case]
  const parts = [];
  for (const chunk of word.split('_')) {
    if (!chunk) continue;
    const split = chunk
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(' ');
    for (const part of split) if (part) parts.push(part.toLowerCase());
  }
  return parts;
}

/**
 * Tokenize text for BM25-style search.
 * - ASCII alphanumeric words are lowercased; identifiers also contribute
 *   their camelCase / snake_case parts.
 * - Runs of Japanese characters become character 2-grams (a single
 *   character stays a unigram), so partial Japanese queries still match.
 */
function tokenize(text) {
  const tokens = [];
  const chars = Array.from(String(text == null ? '' : text));
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (/[A-Za-z0-9_]/.test(ch)) {
      let j = i;
      while (j < chars.length && /[A-Za-z0-9_]/.test(chars[j])) j++;
      const word = chars.slice(i, j).join('');
      const lower = word.toLowerCase();
      tokens.push(lower);
      for (const part of splitIdentifier(word)) {
        if (part !== lower) tokens.push(part);
      }
      i = j;
    } else if (isJapaneseChar(ch)) {
      let j = i;
      while (j < chars.length && isJapaneseChar(chars[j])) j++;
      const run = chars.slice(i, j);
      if (run.length === 1) {
        tokens.push(run[0]);
      } else {
        for (let k = 0; k + 1 < run.length; k++) tokens.push(run[k] + run[k + 1]);
      }
      i = j;
    } else {
      i++;
    }
  }
  return tokens;
}

function listFiles(cwd, maxFiles, options = {}) {
  // Walk a bit beyond the cap so the alphabetical slice is stable, but do
  // not enumerate an unbounded tree just to build a map.
  const walkCap = Math.min(Math.max(maxFiles * 10, maxFiles), 20000);
  const { files, truncated } = walkFiles(cwd, { ignoreDirs: IGNORED_DIRS, maxFiles: walkCap });
  // Same boundary + secret-file rules as the read tool, applied to every
  // candidate (symlink target included) before the cap, so .env and
  // symlinks escaping the workspace never reach the map or the snippets.
  const scannable = createScanFilter(cwd, { allowOutside: Boolean(options.allowOutside) });
  const allowed = files.filter((file) => scannable(path.join(cwd, file)));
  return { files: allowed.slice(0, maxFiles), truncated: truncated || allowed.length > maxFiles, total: allowed.length };
}

function readTextFile(absPath) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  let buffer;
  try {
    buffer = fs.readFileSync(absPath);
  } catch {
    return null;
  }
  if (isProbablyBinary(buffer)) return null;
  return buffer.toString('utf8');
}

const SYMBOL_PATTERN =
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class|interface|enum|struct|trait|impl|type|def|fn|func|const|let|var|public|private|protected|static)\b|^\s*(?:module\.exports|exports\.[A-Za-z_$][\w$]*)\s*=/;

function extractSymbols(content, maxSymbols = 40) {
  const symbols = [];
  for (const line of content.split('\n')) {
    if (symbols.length >= maxSymbols) break;
    const trimmed = line.trim();
    if (!trimmed || trimmed.length > 300) continue;
    if (SYMBOL_PATTERN.test(line)) {
      symbols.push(trimmed.length > 160 ? trimmed.slice(0, 157) + '...' : trimmed);
    }
  }
  return symbols;
}

/**
 * Build a compact text map of the repository: the file list plus, for each
 * source file, its top-level-looking symbol lines. Intended as context for
 * the model, so it is plain text and capped at maxFiles files.
 */
function buildRepoMap(cwd, options = {}) {
  const maxFiles = Number.isFinite(options.maxFiles) && options.maxFiles > 0 ? Math.floor(options.maxFiles) : 200;
  const { files, truncated } = listFiles(cwd, maxFiles, options);

  const lines = [];
  lines.push(`# Repository map (${files.length} files${truncated ? ', truncated' : ''})`);
  lines.push('');
  lines.push('## Files');
  for (const file of files) lines.push(`- ${file}`);

  const symbolSections = [];
  for (const file of files) {
    if (!SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const content = readTextFile(path.join(cwd, file));
    if (content == null) continue;
    const symbols = extractSymbols(content);
    if (!symbols.length) continue;
    symbolSections.push(`### ${file}`);
    for (const symbol of symbols) symbolSections.push(`- ${symbol}`);
  }
  if (symbolSections.length) {
    lines.push('');
    lines.push('## Symbols');
    lines.push(...symbolSections);
  }
  return lines.join('\n') + '\n';
}

function termFrequencies(tokens) {
  const tf = new Map();
  for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1);
  return tf;
}

/**
 * BM25 search over the text files under cwd. Returns one result per file
 * (its best matching line), best score first:
 * [{ file, line, score, snippet }] with 1-based line numbers.
 * Binary, oversized, and ignored-directory files are skipped.
 */
function bm25Search(cwd, query, options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 10;
  const queryTokens = [...new Set(tokenize(query))];
  if (!queryTokens.length) return [];
  const queryLower = String(query).trim().toLowerCase();

  const { files } = listFiles(cwd, MAX_SEARCH_FILES, options);
  const docs = [];
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;
    if (file.endsWith('.min.js') || file.endsWith('.min.css')) continue;
    const content = readTextFile(path.join(cwd, file));
    if (content == null) continue;
    const tokens = tokenize(content);
    if (!tokens.length) continue;
    docs.push({ file, content, tokens, tf: termFrequencies(tokens) });
  }
  if (!docs.length) return [];

  const docFreq = new Map();
  for (const doc of docs) {
    for (const token of queryTokens) {
      if (doc.tf.has(token)) docFreq.set(token, (docFreq.get(token) || 0) + 1);
    }
  }
  const avgLength = docs.reduce((sum, doc) => sum + doc.tokens.length, 0) / docs.length;
  const k1 = 1.5;
  const b = 0.75;

  const results = [];
  for (const doc of docs) {
    let score = 0;
    for (const token of queryTokens) {
      const tf = doc.tf.get(token) || 0;
      if (!tf) continue;
      const df = docFreq.get(token) || 0;
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
      const norm = tf + k1 * (1 - b + (b * doc.tokens.length) / (avgLength || 1));
      score += idf * ((tf * (k1 + 1)) / norm);
    }
    if (score <= 0) continue;
    // Exact phrase and filename matches are strong signals on top of BM25.
    if (queryLower && doc.content.toLowerCase().includes(queryLower)) score += 1;
    const pathTokens = new Set(tokenize(doc.file));
    for (const token of queryTokens) if (pathTokens.has(token)) score += 0.5;

    let bestLine = 1;
    let bestLineScore = -1;
    let bestSnippet = '';
    const lines = doc.content.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const lineTokens = new Set(tokenize(lines[idx]));
      let lineScore = 0;
      for (const token of queryTokens) if (lineTokens.has(token)) lineScore++;
      if (queryLower && lines[idx].toLowerCase().includes(queryLower)) lineScore += 2;
      if (lineScore > bestLineScore) {
        bestLineScore = lineScore;
        bestLine = idx + 1;
        bestSnippet = lines[idx].trim();
      }
    }
    if (bestSnippet.length > 200) bestSnippet = bestSnippet.slice(0, 197) + '...';
    results.push({ file: doc.file, line: bestLine, score, snippet: bestSnippet });
  }

  results.sort((a, b2) => b2.score - a.score || a.file.localeCompare(b2.file));
  return results.slice(0, limit);
}

module.exports = {
  tokenize,
  buildRepoMap,
  bm25Search,
  extractSymbols,
};
