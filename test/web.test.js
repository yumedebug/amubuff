'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { webSearch, webFetch, stripHtml, parseDuckDuckGoLite } = require('../src/web');

function fakeResponse({ status = 200, json, text = '', contentType = 'text/html; charset=utf-8', url } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    async json() {
      return json;
    },
    async text() {
      return text;
    },
  };
}

test('stripHtml removes script/style, keeps block structure, decodes entities', () => {
  const html = [
    '<html><head><title>T</title><style>.x{color:red}</style></head>',
    '<body><script>alert("no")</script>',
    '<h1>Hello &amp; welcome</h1>',
    '<p>First&nbsp;line<br>second &#8212; line</p>',
    '<ul><li>one</li><li>two &lt;three&gt;</li></ul>',
    '<!-- comment --></body></html>',
  ].join('');
  const text = stripHtml(html);
  assert.match(text, /Hello & welcome/);
  assert.match(text, /First line\nsecond — line/);
  assert.match(text, /one\ntwo <three>/);
  assert.doesNotMatch(text, /alert|color:red|comment/);
  assert.equal(stripHtml(''), '');
  assert.equal(stripHtml(null), '');
});

test('webSearch uses Brave when BRAVE_API_KEY is set and sends the key as a header', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return fakeResponse({
      json: {
        web: {
          results: [
            { title: 'Result <b>One</b>', url: 'https://example.com/1', description: 'Snippet &amp; one' },
            { title: 'Result Two', url: 'https://example.com/2', description: 'Snippet two' },
            { title: 'Result Three', url: 'https://example.com/3', description: 'Snippet three' },
          ],
        },
      },
    });
  };
  const results = await webSearch('node test', {
    env: { BRAVE_API_KEY: 'dummy-brave-key', TAVILY_API_KEY: 'dummy-tavily-key' },
    fetchImpl,
    limit: 2,
  });
  assert.deepEqual(results, [
    { title: 'Result One', url: 'https://example.com/1', snippet: 'Snippet & one' },
    { title: 'Result Two', url: 'https://example.com/2', snippet: 'Snippet two' },
  ]);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?q=node%20test&count=2$/);
  assert.equal(calls[0].options.headers['X-Subscription-Token'], 'dummy-brave-key');
  assert.doesNotMatch(calls[0].url, /dummy-brave-key/);
});

test('webSearch uses Tavily when only TAVILY_API_KEY is set', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return fakeResponse({
      json: { results: [{ title: 'Tavily hit', url: 'https://example.org/a', content: 'Body text' }] },
    });
  };
  const results = await webSearch('query here', { env: { TAVILY_API_KEY: 'dummy-tavily-key' }, fetchImpl });
  assert.deepEqual(results, [{ title: 'Tavily hit', url: 'https://example.org/a', snippet: 'Body text' }]);
  assert.equal(calls[0].url, 'https://api.tavily.com/search');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer dummy-tavily-key');
  assert.deepEqual(JSON.parse(calls[0].options.body), { query: 'query here', max_results: 5, search_depth: 'basic' });
});

const DDG_HTML = `
<html><body><table>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage%3Fx%3D1&amp;rut=abc" class="result-link">Example &amp; Page</a></td></tr>
<tr><td class="result-snippet">First <b>snippet</b> here.</td></tr>
<tr><td><a href="https://direct.example.net/" class='result-link'>Direct Hit</a></td></tr>
<tr><td class='result-snippet'>Second snippet.</td></tr>
<tr><td><a href="https://nav.example.net/" class="nav-link">Not a result</a></td></tr>
</table></body></html>`;

test('parseDuckDuckGoLite extracts links, unwraps uddg redirects, pairs snippets', () => {
  assert.deepEqual(parseDuckDuckGoLite(DDG_HTML), [
    { title: 'Example & Page', url: 'https://example.com/page?x=1', snippet: 'First snippet here.' },
    { title: 'Direct Hit', url: 'https://direct.example.net/', snippet: 'Second snippet.' },
  ]);
  assert.equal(parseDuckDuckGoLite(DDG_HTML, 1).length, 1);
  assert.deepEqual(parseDuckDuckGoLite('<html><body>no results</body></html>'), []);
});

test('webSearch falls back to DuckDuckGo Lite without API keys', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return fakeResponse({ text: DDG_HTML });
  };
  const results = await webSearch('hello world', { env: {}, fetchImpl });
  assert.equal(results.length, 2);
  assert.equal(results[0].url, 'https://example.com/page?x=1');
  assert.equal(calls[0].url, 'https://lite.duckduckgo.com/lite/');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body, 'q=hello%20world');
});

test('webSearch returns { error, results: [] } instead of throwing on failure', async () => {
  const httpError = await webSearch('q', {
    env: { BRAVE_API_KEY: 'dummy' },
    fetchImpl: async () => fakeResponse({ status: 429 }),
  });
  assert.deepEqual(httpError.results, []);
  assert.match(httpError.error, /HTTP 429/);
  assert.doesNotMatch(httpError.error, /dummy/);

  const networkError = await webSearch('q', {
    env: {},
    fetchImpl: async () => {
      throw new Error('socket hang up');
    },
  });
  assert.deepEqual(networkError.results, []);
  assert.match(networkError.error, /socket hang up/);

  const empty = await webSearch('   ', { env: {}, fetchImpl: async () => fakeResponse({}) });
  assert.match(empty.error, /query is required/);
});

test('webFetch returns title and stripped text, honoring maxChars', async () => {
  const html =
    '<html><head><title>My &amp; Title</title></head><body>' +
    '<script>ignore()</script><h1>Heading</h1><p>' +
    'word '.repeat(100) +
    '</p></body></html>';
  const fetchImpl = async () => fakeResponse({ text: html, url: 'https://example.com/final' });
  const page = await webFetch('https://example.com/start', { fetchImpl, maxChars: 50 });
  assert.equal(page.url, 'https://example.com/final');
  assert.equal(page.title, 'My & Title');
  assert.equal(page.text.length, 50);
  assert.match(page.text, /^Heading\nword/);
  assert.equal(page.truncated, true);
  assert.equal(page.error, undefined);

  const full = await webFetch('https://example.com/start', { fetchImpl });
  assert.equal(full.truncated, undefined);
  assert.doesNotMatch(full.text, /ignore/);
});

test('webFetch rejects non-http schemes and reports HTTP errors without throwing', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return fakeResponse({ status: 404, text: 'not found' });
  };
  for (const bad of ['file:///etc/passwd', 'ftp://example.com/x', 'javascript:alert(1)', 'not a url', '']) {
    const res = await webFetch(bad, { fetchImpl });
    assert.equal(res.text, '');
    assert.ok(res.error, `expected error for ${bad}`);
  }
  assert.equal(called, false, 'fetch must not run for rejected URLs');

  const notFound = await webFetch('https://example.com/missing', { fetchImpl });
  assert.match(notFound.error, /HTTP 404/);
  assert.equal(notFound.title, '');
});

test('webFetch passes through plain-text bodies', async () => {
  const fetchImpl = async () => fakeResponse({ text: 'plain <not-a-tag> text\n', contentType: 'text/plain' });
  const res = await webFetch('https://example.com/readme.txt', { fetchImpl });
  assert.equal(res.text, 'plain <not-a-tag> text');
  assert.equal(res.title, '');
});
