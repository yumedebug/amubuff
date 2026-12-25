'use strict';

// Web 検索・取得（外部依存なし、Node 標準の fetch を使う）。
//
// 失敗時の戻り値（例外は投げない）:
//   webSearch: 成功時は [{ title, url, snippet }] の配列。
//              失敗時は { error: string, results: [] }。
//              呼び出し側は Array.isArray(result) で成否を判定できる。
//   webFetch:  成功時は { url, title, text }（切り詰めた場合は truncated: true も付く）。
//              失敗時は { url, title: '', text: '', error: string }。
//
// 検索プロバイダの優先順位:
//   1. BRAVE_API_KEY があれば Brave Search API
//   2. TAVILY_API_KEY があれば Tavily
//   3. どちらも無ければ DuckDuckGo Lite の HTML をパース（キー不要）
// API キーはヘッダでのみ送り、URL や戻り値・エラー文には含めない。

const dns = require('dns');
const net = require('net');

const USER_AGENT = 'amubuff/0.1 (+https://github.com/yumedebug/amubuff)';
const DEFAULT_TIMEOUT_MS = 15000;

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
};

function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

// HTML から本文テキストを取り出す簡易変換。完全な HTML パーサではないので、
// script/style 等の中身を落とし、ブロック要素を改行に寄せてタグを除去する。
function stripHtml(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|iframe|template|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|header|footer|main|nav|aside|li|ul|ol|tr|table|h[1-6]|blockquote|pre|figure|figcaption|form|fieldset)\s*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  const lines = s
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v\r]+/g, ' ').trim())
    .filter((line) => line.length > 0);
  return lines.join('\n');
}

function extractTitle(html) {
  const m = String(html ?? '').match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  if (!m) return '';
  return stripHtml(m[1]).replace(/\s+/g, ' ').trim();
}

function clampLimit(limit) {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n)) return 5;
  return Math.min(20, Math.max(1, n));
}

function isOkResponse(res) {
  if (!res) return false;
  if (typeof res.ok === 'boolean') return res.ok;
  return typeof res.status !== 'number' || (res.status >= 200 && res.status < 300);
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  if (typeof AbortController !== 'function') return fetchImpl(url, options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (timer.unref) timer.unref();
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(err) {
  if (err && err.name === 'AbortError') return 'request timed out';
  return err && err.message ? String(err.message) : String(err);
}

function normalizeResult(item) {
  if (!item || typeof item !== 'object') return null;
  const url = String(item.url ?? '').trim();
  const title = stripHtml(String(item.title ?? '')).replace(/\s+/g, ' ').trim();
  const snippet = stripHtml(String(item.snippet ?? '')).replace(/\s+/g, ' ').trim();
  if (!url) return null;
  return { title: title || url, url, snippet };
}

async function searchBrave(query, apiKey, { fetchImpl, limit, timeoutMs }) {
  const url = 'https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(query) + '&count=' + limit;
  const res = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': apiKey,
        'User-Agent': USER_AGENT,
      },
    },
    timeoutMs
  );
  if (!isOkResponse(res)) return { error: `Brave Search API returned HTTP ${res.status}`, results: [] };
  const data = await res.json();
  const items = data && data.web && Array.isArray(data.web.results) ? data.web.results : [];
  return items
    .map((r) => normalizeResult({ title: r && r.title, url: r && r.url, snippet: r && r.description }))
    .filter(Boolean)
    .slice(0, limit);
}

async function searchTavily(query, apiKey, { fetchImpl, limit, timeoutMs }) {
  const res = await fetchWithTimeout(
    fetchImpl,
    'https://api.tavily.com/search',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer ' + apiKey,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ query, max_results: limit, search_depth: 'basic' }),
    },
    timeoutMs
  );
  if (!isOkResponse(res)) return { error: `Tavily API returned HTTP ${res.status}`, results: [] };
  const data = await res.json();
  const items = data && Array.isArray(data.results) ? data.results : [];
  return items
    .map((r) => normalizeResult({ title: r && r.title, url: r && r.url, snippet: r && r.content }))
    .filter(Boolean)
    .slice(0, limit);
}

// DuckDuckGo Lite の結果リンクは //duckduckgo.com/l/?uddg=<encoded> 形式の
// リダイレクト URL になっていることがあるので、実 URL に戻す。
function unwrapDuckDuckGoUrl(href) {
  let url = decodeEntities(String(href ?? '').trim());
  if (url.startsWith('//')) url = 'https:' + url;
  try {
    const parsed = new URL(url);
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return parsed.toString();
  } catch {
    return url;
  }
}

function attrValue(attrs, name) {
  const re = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = String(attrs).match(re);
  if (!m) return '';
  return m[1] ?? m[2] ?? m[3] ?? '';
}

// DuckDuckGo Lite の HTML から結果を取り出す。class 名（result-link /
// result-snippet）に依存する簡易パースなので、サイト側の変更で壊れうる。
function parseDuckDuckGoLite(html, limit = 5) {
  const max = clampLimit(limit);
  const source = String(html ?? '');
  const links = [];
  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let m;
  while ((m = linkRe.exec(source)) !== null) {
    const attrs = m[1];
    if (!/\bresult-link\b/.test(attrValue(attrs, 'class'))) continue;
    const href = attrValue(attrs, 'href');
    if (!href) continue;
    links.push({ title: m[2], url: unwrapDuckDuckGoUrl(href) });
  }
  const snippets = [];
  const snippetRe = /<td\b([^>]*)>([\s\S]*?)<\/td\s*>/gi;
  while ((m = snippetRe.exec(source)) !== null) {
    if (!/\bresult-snippet\b/.test(attrValue(m[1], 'class'))) continue;
    snippets.push(m[2]);
  }
  return links
    .map((link, i) => normalizeResult({ title: link.title, url: link.url, snippet: snippets[i] ?? '' }))
    .filter(Boolean)
    .slice(0, max);
}

async function searchDuckDuckGoLite(query, { fetchImpl, limit, timeoutMs }) {
  const res = await fetchWithTimeout(
    fetchImpl,
    'https://lite.duckduckgo.com/lite/',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
        'User-Agent': USER_AGENT,
      },
      body: 'q=' + encodeURIComponent(query),
    },
    timeoutMs
  );
  if (!isOkResponse(res)) return { error: `DuckDuckGo Lite returned HTTP ${res.status}`, results: [] };
  const html = await res.text();
  return parseDuckDuckGoLite(html, limit);
}

// Web 検索。成功時は [{ title, url, snippet }]、失敗時は
// { error, results: [] } を返す（例外は投げない）。
async function webSearch(query, { env = process.env, fetchImpl = fetch, limit = 5, timeoutMs } = {}) {
  const q = String(query ?? '').trim();
  if (!q) return { error: 'query is required', results: [] };
  if (typeof fetchImpl !== 'function') return { error: 'fetch is not available', results: [] };
  const max = clampLimit(limit);
  const braveKey = env && typeof env.BRAVE_API_KEY === 'string' ? env.BRAVE_API_KEY.trim() : '';
  const tavilyKey = env && typeof env.TAVILY_API_KEY === 'string' ? env.TAVILY_API_KEY.trim() : '';
  try {
    if (braveKey) return await searchBrave(q, braveKey, { fetchImpl, limit: max, timeoutMs });
    if (tavilyKey) return await searchTavily(q, tavilyKey, { fetchImpl, limit: max, timeoutMs });
    return await searchDuckDuckGoLite(q, { fetchImpl, limit: max, timeoutMs });
  } catch (err) {
    return { error: `web search failed: ${errorMessage(err)}`, results: [] };
  }
}

// URL を取得してテキスト化する。成功時は { url, title, text }、
// 失敗時は { url, title: '', text: '', error }（例外は投げない）。
// http / https 以外のスキームは取得前に拒否する。
function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254) // link-local incl. cloud metadata
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) // CGNAT
      || a >= 224;
  }
  if (v === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (/^fe[89ab]/.test(lower)) return true; // link-local
    if (/^f[cd]/.test(lower)) return true; // unique local
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  return false;
}

// SSRF guard: reject credentials in URL, localhost/private/metadata hosts,
// and hostnames resolving to private addresses. DNS is checked only for
// the real fetch implementation (tests inject a fake).
async function assertPublicUrl(parsed, { checkDns }) {
  if (parsed.username || parsed.password) throw new Error('URLs with credentials are not allowed');
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`refusing to fetch local host: ${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`refusing to fetch private address: ${host}`);
    return;
  }
  if (checkDns) {
    const records = await dns.promises.lookup(host, { all: true });
    for (const rec of records) {
      if (isPrivateIp(rec.address)) throw new Error(`refusing to fetch ${host}: resolves to private address ${rec.address}`);
    }
  }
}

async function webFetch(url, { fetchImpl = fetch, maxChars = 8000, timeoutMs } = {}) {
  const input = String(url ?? '').trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { url: input, title: '', text: '', error: `invalid URL: ${input || '(empty)'}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: input, title: '', text: '', error: `unsupported URL scheme: ${parsed.protocol} (only http/https)` };
  }
  if (typeof fetchImpl !== 'function') {
    return { url: input, title: '', text: '', error: 'fetch is not available' };
  }
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : 8000;
  const checkDns = fetchImpl === fetch;
  try {
    // Follow redirects manually so every hop passes the SSRF guard.
    let current = parsed;
    let res = null;
    for (let hop = 0; hop <= 5; hop++) {
      await assertPublicUrl(current, { checkDns });
      res = await fetchWithTimeout(
        fetchImpl,
        current.toString(),
        {
          method: 'GET',
          redirect: 'manual',
          headers: { Accept: 'text/html, text/plain, application/json;q=0.9, */*;q=0.5', 'User-Agent': USER_AGENT },
        },
        timeoutMs
      );
      const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop === 5) return { url: input, title: '', text: '', error: 'too many redirects' };
        current = new URL(location, current);
        if (current.protocol !== 'http:' && current.protocol !== 'https:') {
          return { url: input, title: '', text: '', error: `unsupported redirect scheme: ${current.protocol}` };
        }
        continue;
      }
      break;
    }
    if (!isOkResponse(res)) {
      return { url: input, title: '', text: '', error: `HTTP ${res.status} when fetching ${input}` };
    }
    const body = await res.text();
    const contentType =
      res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '';
    const looksHtml = /html/i.test(contentType) || /^\s*(<!doctype|<html[\s>])/i.test(body);
    const title = looksHtml ? extractTitle(body) : '';
    let text = looksHtml ? stripHtml(body) : String(body).trim();
    const truncated = text.length > cap;
    if (truncated) text = text.slice(0, cap);
    const out = { url: typeof res.url === 'string' && res.url ? res.url : input, title, text };
    if (truncated) out.truncated = true;
    return out;
  } catch (err) {
    return { url: input, title: '', text: '', error: `web fetch failed: ${errorMessage(err)}` };
  }
}

module.exports = {
  webSearch,
  webFetch,
  isPrivateIp,
  stripHtml,
  decodeEntities,
  extractTitle,
  parseDuckDuckGoLite,
};
