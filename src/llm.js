'use strict';

const crypto = require('crypto');
const { estimateTokens, contentText, estimateMessagesTokens, estimateToolsTokens } = require('./tokens');

class ApiError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'ApiError';
    this.isApiError = true;
    this.status = info.status || 0;
    this.code = info.code || '';
    this.type = info.type || '';
    this.body = info.body || '';
    this.retryable = Boolean(info.retryable);
  }
}

class AbortError extends Error {
  constructor(message = 'Aborted by user') {
    super(message);
    this.name = 'AbortError';
    this.isAbort = true;
  }
}

function isAbortError(err) {
  return Boolean(
    err && (err.isAbort || err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.code === 'ERR_CANCELED')
  );
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new AbortError());
      return;
    }
    const finish = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    const timer = setTimeout(finish, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function linkAbort(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const state = { timedOut: false, controller, cleanup: null };
  const timer = setTimeout(() => {
    timedOut = true;
    state.timedOut = true;
    try {
      controller.abort(new Error('Request timed out'));
    } catch {
      controller.abort();
    }
  }, timeoutMs);
  if (timer.unref) timer.unref();
  let onAbort = null;
  if (externalSignal) {
    onAbort = () => {
      try {
        controller.abort(externalSignal.reason || new Error('Aborted'));
      } catch {
        controller.abort();
      }
    };
    if (externalSignal.aborted) onAbort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  state.cleanup = () => {
    clearTimeout(timer);
    if (externalSignal && onAbort) externalSignal.removeEventListener('abort', onAbort);
  };
  state.timedOut = () => timedOut;
  return state;
}

function firstNumber(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

function normalizeApiUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const input = firstNumber(u.prompt_tokens, u.input_tokens, u.promptTokens, u.inputTokens);
  const output = firstNumber(u.completion_tokens, u.output_tokens, u.completionTokens, u.outputTokens);
  if (input === undefined && output === undefined) return null;
  const inTok = Math.max(0, Math.floor(input || 0));
  const outTok = Math.max(0, Math.floor(output || 0));
  const total = Math.max(0, Math.floor(firstNumber(u.total_tokens, u.totalTokens) ?? inTok + outTok));
  const cache = Math.max(
    0,
    Math.floor(
      firstNumber(
        u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens,
        u.input_tokens_details && u.input_tokens_details.cached_tokens,
        u.cache_read_input_tokens,
        u.cached_tokens,
        u.prompt_cache_hit_tokens
      ) || 0
    )
  );
  return {
    inputTokens: inTok,
    outputTokens: outTok,
    cacheReadTokens: Math.min(cache, inTok),
    totalTokens: total || inTok + outTok,
    calls: 1,
    estimated: false,
  };
}

function extractDeltaText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function parseErrorResponse(status, text) {
  let message = '';
  let code = '';
  let type = '';
  try {
    const json = JSON.parse(text);
    if (json && typeof json === 'object') {
      const e = json.error;
      if (e && typeof e === 'object') {
        message = e.message || e.msg || JSON.stringify(e);
        code = e.code || e.type || '';
        type = e.type || '';
      } else if (typeof e === 'string') {
        message = e;
      }
      if (!message) message = json.message || json.detail || '';
      if (!code) code = json.code || '';
    }
  } catch {
    message = String(text || '').replace(/\s+/g, ' ').trim();
  }
  if (typeof message !== 'string') {
    try {
      message = JSON.stringify(message);
    } catch {
      message = String(message);
    }
  }
  message = message.slice(0, 1200);
  const retryableStatus = [408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529].includes(status);
  const quota = /quota_exhausted|insufficient_quota|quota exceeded|billing/i.test(`${code} ${message}`);
  const retryable = retryableStatus && !quota;
  let full = `HTTP ${status}${code ? ` [${code}]` : ''}: ${message || 'API error'}`;
  if (status === 401 || status === 403) full += ' — APIキーと権限を確認してください (AMUBUFF_API_KEY)';
  if (status === 404) full += ' — AMUBUFF_BASE_URL と AMUBUFF_MODEL を確認してください';
  return { message: full, code: String(code || ''), type: String(type || ''), retryable };
}

function buildUsageFallback(messages, tools, content, toolCalls) {
  const input =
    estimateMessagesTokens(messages) + (tools && tools.length ? estimateToolsTokens(tools) : 0);
  const completion = estimateTokens(content || '') + estimateTokens(toolCalls || []);
  return {
    inputTokens: input,
    outputTokens: completion,
    cacheReadTokens: 0,
    totalTokens: input + completion,
    calls: 1,
    estimated: true,
  };
}

function normalizeToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls)) return [];
  const out = [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc = rawToolCalls[i] || {};
    const fn = tc.function || {};
    let args = fn.arguments;
    if (args === undefined || args === null) args = tc.arguments;
    if (typeof args !== 'string') {
      try {
        args = JSON.stringify(args || {});
      } catch {
        args = '{}';
      }
    }
    out.push({
      id: tc.id || `call_${crypto.randomBytes(6).toString('hex')}`,
      name: String(fn.name || tc.name || ''),
      arguments: args || '{}',
    });
  }
  return out;
}

class ApiLLM {
  constructor(config) {
    this.config = config;
    this.url = config.baseUrl.replace(/\/+$/, '') + '/chat/completions';
  }

  _headers() {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json',
      'User-Agent': `amubuff/${this.config.version || '0.0.0'}`,
    };
    // Local servers (Ollama / llama.cpp) often need no key: omit the header.
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;
    return headers;
  }

  async _backoff(attempt, signal, onRetry, message) {
    const delay = Math.min(8000, 600 * Math.pow(2, attempt));
    if (onRetry) onRetry(`APIエラーのため ${delay} ms 後に再試行します (${attempt + 1}/${this.config.maxRetries}): ${message.slice(0, 220)}`);
    await sleep(delay, signal);
  }

  async _request(body, { signal, onRetry, retryOnNetwork = true }) {
    const maxRetries = this.config.maxRetries;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal && signal.aborted) throw new AbortError();
      const linked = linkAbort(signal, this.config.requestTimeoutMs);
      let res;
      try {
        res = await fetch(this.url, {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify(body),
          signal: linked.controller.signal,
        });
      } catch (err) {
        const timedOut = linked.timedOut();
        linked.cleanup();
        if (signal && signal.aborted) throw new AbortError();
        const message = timedOut
          ? `リクエストがタイムアウトしました (${this.config.requestTimeoutMs} ms)`
          : `ネットワークエラー: ${err && err.message ? err.message : String(err)}`;
        lastError = new ApiError(message, { retryable: retryOnNetwork });
        if (retryOnNetwork && attempt < maxRetries) {
          await this._backoff(attempt, signal, onRetry, message);
          continue;
        }
        throw lastError;
      }
      if (!res.ok) {
        let text = '';
        try {
          text = await res.text();
        } catch {
          // ignore body read failure
        }
        linked.cleanup();
        const info = parseErrorResponse(res.status, text);
        lastError = new ApiError(info.message, {
          status: res.status,
          code: info.code,
          type: info.type,
          body: text,
          retryable: info.retryable,
        });
        if (info.retryable && attempt < maxRetries) {
          await this._backoff(attempt, signal, onRetry, info.message);
          continue;
        }
        throw lastError;
      }
      return { res, linked };
    }
    throw lastError || new ApiError('APIリクエストに失敗しました');
  }

  _mappedError(err, externalSignal, linked) {
    if (externalSignal && externalSignal.aborted) return new AbortError();
    if (isAbortError(err)) {
      if (linked && linked.timedOut()) {
        return new ApiError(`レスポンスがタイムアウトしました (${this.config.requestTimeoutMs} ms)`, {
          retryable: false,
        });
      }
      if (err instanceof ApiError) return err;
      return new AbortError();
    }
    if (err && err.isApiError) return err;
    return new ApiError(`ストリーム受信中にエラーが発生しました: ${err && err.message ? err.message : String(err)}`, {
      retryable: false,
    });
  }

  _completionFromJson(json, messages, tools, onDelta) {
    if (json && typeof json === 'object' && json.error) {
      const text = JSON.stringify(json);
      const info = parseErrorResponse(200, text);
      throw new ApiError(info.message.replace(/^HTTP 200\s*/, ''), { code: info.code, type: info.type, retryable: false });
    }
    const choice = json && Array.isArray(json.choices) ? json.choices[0] || {} : {};
    const msg = choice.message || {};
    const content = extractDeltaText(msg.content) || (typeof choice.text === 'string' ? choice.text : '');
    const toolCalls = normalizeToolCalls(msg.tool_calls);
    if (content && onDelta) onDelta(content);
    const usage = normalizeApiUsage(json && json.usage);
    const usageEstimated = !(usage && (usage.inputTokens > 0 || usage.outputTokens > 0));
    return {
      content,
      toolCalls,
      finishReason: choice.finish_reason || null,
      usage: usageEstimated ? buildUsageFallback(messages, tools, content, toolCalls) : usage,
      usageEstimated,
    };
  }

  async streamChat({ messages, tools, signal, onDelta, onRetry }) {
    const baseBody = {
      model: this.config.model,
      messages,
      stream: true,
      n: 1,
      max_tokens: this.config.maxOutputTokens,
    };
    if (tools && tools.length) baseBody.tools = tools;

    let omitStreamOptions = false;
    let requestResult = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const body = { ...baseBody };
      if (!omitStreamOptions) body.stream_options = { include_usage: true };
      try {
        requestResult = await this._request(body, { signal, onRetry });
        break;
      } catch (err) {
        const haystack = `${err && err.message ? err.message : ''} ${err && err.body ? err.body : ''}`;
        if (
          !omitStreamOptions &&
          err &&
          err.isApiError &&
          (err.status === 400 || err.status === 422) &&
          /stream_options|include_usage/i.test(haystack)
        ) {
          omitStreamOptions = true;
          continue;
        }
        throw err;
      }
    }

    const { res, linked } = requestResult;
    let reader = null;
    let streamFinished = false;
    try {
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json')) {
        const text = await res.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new ApiError('APIから不正なJSONが返りました', { body: text, retryable: false });
        }
        streamFinished = true;
        return this._completionFromJson(json, messages, tools, onDelta);
      }

      if (!res.body) throw new ApiError('APIレスポンスにボディがありません', { retryable: false });
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let rawText = '';
      let content = '';
      let finishReason = null;
      let usage = null;
      let done = false;
      const toolMap = new Map();

      const handleData = (dataRaw) => {
        const data = dataRaw.trim();
        if (!data) return;
        if (data === '[DONE]') {
          done = true;
          return;
        }
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          return;
        }
        if (json && json.error) {
          const info = parseErrorResponse(200, JSON.stringify(json));
          throw new ApiError(info.message.replace(/^HTTP 200\s*/, ''), {
            code: info.code,
            type: info.type,
            retryable: false,
          });
        }
        if (json && json.usage) {
          const u = normalizeApiUsage(json.usage);
          if (u && (u.inputTokens > 0 || u.outputTokens > 0 || u.calls > 0)) usage = u;
        }
        const choices = json && Array.isArray(json.choices) ? json.choices : [];
        for (const choice of choices) {
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta || {};
          const text = extractDeltaText(delta.content) || (typeof choice.text === 'string' ? choice.text : '');
          if (text) {
            content += text;
            if (onDelta) onDelta(text);
          }
          const tcs = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
          for (const tc of tcs) {
            if (!tc) continue;
            const idx = Number.isInteger(tc.index) ? tc.index : toolMap.size;
            let entry = toolMap.get(idx);
            if (!entry) {
              entry = { id: '', name: '', arguments: '' };
              toolMap.set(idx, entry);
            }
            if (tc.id) entry.id = String(tc.id);
            const fn = tc.function || {};
            if (typeof fn.name === 'string' && fn.name) entry.name += fn.name;
            else if (typeof tc.name === 'string' && tc.name) entry.name += tc.name;
            if (typeof fn.arguments === 'string') entry.arguments += fn.arguments;
            else if (fn.arguments !== undefined && fn.arguments !== null) {
              try {
                entry.arguments += JSON.stringify(fn.arguments);
              } catch {
                // ignore malformed fragment
              }
            }
          }
        }
      };

      const handleLine = (line) => {
        if (!line) return;
        const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
        if (clean.startsWith('data:')) {
          handleData(clean.slice(5));
        }
      };

      while (!done) {
        const { value, done: readDone } = await reader.read();
        if (readDone) break;
        const chunk = decoder.decode(value, { stream: true });
        if (rawText.length < 1024 * 1024) rawText += chunk;
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          handleLine(line);
          if (done) break;
        }
      }
      if (!done) {
        buffer += decoder.decode();
        if (buffer) {
          for (const line of buffer.split('\n')) handleLine(line);
        }
      }
      if (done) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
      }
      streamFinished = true;

      let toolCalls = Array.from(toolMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)
        .filter((v) => v.name);

      // Some gateways ignore stream=true and send a single JSON completion.
      if (!content && toolCalls.length === 0 && !finishReason && !usage && rawText.trim().startsWith('{')) {
        let json = null;
        try {
          json = JSON.parse(rawText.trim());
        } catch {
          json = null;
        }
        if (json) return this._completionFromJson(json, messages, tools, onDelta);
      }

      toolCalls = toolCalls.map((tc) => ({
        id: tc.id || `call_${crypto.randomBytes(6).toString('hex')}`,
        name: tc.name.trim(),
        arguments: tc.arguments || '{}',
      }));

      if (!content && toolCalls.length === 0 && !finishReason && !usage) {
        throw new ApiError('APIから空の応答が返りました', { retryable: false });
      }
      const usageEstimated = !(usage && (usage.inputTokens > 0 || usage.outputTokens > 0));
      return {
        content,
        toolCalls,
        finishReason,
        usage: usageEstimated ? buildUsageFallback(messages, tools, content, toolCalls) : usage,
        usageEstimated,
      };
    } catch (err) {
      if (reader && !streamFinished) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      }
      throw this._mappedError(err, signal, linked);
    } finally {
      linked.cleanup();
    }
  }

  async complete({ messages, maxTokens, signal, onRetry }) {
    const body = {
      model: this.config.model,
      messages,
      stream: false,
      n: 1,
      max_tokens: maxTokens || Math.min(2048, this.config.maxOutputTokens),
    };
    const { res, linked } = await this._request(body, { signal, onRetry });
    try {
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ApiError('要約APIから不正なJSONが返りました', { body: text, retryable: false });
      }
      if (json && json.error) {
        const info = parseErrorResponse(200, JSON.stringify(json));
        throw new ApiError(info.message.replace(/^HTTP 200\s*/, ''), { code: info.code, retryable: false });
      }
      const choice = json && Array.isArray(json.choices) ? json.choices[0] || {} : {};
      const msg = choice.message || {};
      const content = extractDeltaText(msg.content) || extractDeltaText(msg.reasoning_content) || (typeof choice.text === 'string' ? choice.text : '');
      if (!content.trim()) throw new ApiError('要約APIから空の応答が返りました', { retryable: false });
      const usage = normalizeApiUsage(json && json.usage);
      const usageEstimated = !(usage && (usage.inputTokens > 0 || usage.outputTokens > 0));
      return {
        content,
        finishReason: choice.finish_reason || null,
        usage: usageEstimated
          ? {
              inputTokens: estimateMessagesTokens(messages),
              outputTokens: estimateTokens(content),
              cacheReadTokens: 0,
              totalTokens: estimateMessagesTokens(messages) + estimateTokens(content),
              calls: 1,
              estimated: true,
            }
          : usage,
      };
    } catch (err) {
      throw this._mappedError(err, signal, linked);
    } finally {
      linked.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic mock provider for `--mock` (no API key, no network).
// ---------------------------------------------------------------------------

function hasJapanese(text) {
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(text);
}

class MockLLM {
  constructor(config) {
    this.config = config;
    const rawDelay = config.env && config.env.AMUBUFF_MOCK_DELAY_MS;
    const n = rawDelay === undefined ? 9 : Number(rawDelay);
    this.delayMs = Number.isFinite(n) ? Math.max(0, Math.min(200, Math.floor(n))) : 9;
    this.callSeq = 0;
  }

  async _pause(signal, ms) {
    const wait = ms === undefined ? this.delayMs : ms;
    if (wait <= 0) {
      if (signal && signal.aborted) throw new AbortError();
      return;
    }
    try {
      await sleep(wait, signal);
    } catch (err) {
      if (isAbortError(err)) throw new AbortError();
      throw err;
    }
  }

  async _streamText(text, signal, onDelta) {
    const chars = Array.from(String(text));
    const step = 6;
    for (let i = 0; i < chars.length; i += step) {
      await this._pause(signal, this.delayMs > 0 ? 6 : 0);
      if (onDelta) onDelta(chars.slice(i, i + step).join(''));
    }
  }

  _usage(messages, tools, content, toolCalls) {
    const input = estimateMessagesTokens(messages) + (tools && tools.length ? estimateToolsTokens(tools) : 0);
    const output = estimateTokens(content || '') + estimateTokens(toolCalls || []);
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: 0,
      totalTokens: input + output,
      calls: 1,
      estimated: true,
    };
  }

  _plan(text) {
    const s = String(text || '').trim();
    let m;
    if ((m = s.match(/^read\s+(\S+)/i))) return { tool: 'read', args: { path: m[1] }, preamble: 'ファイルを読み取ります。\n' };
    if ((m = s.match(/^write\s+(\S+)(?:\s+([\s\S]+))?$/i))) {
      return { tool: 'write', args: { path: m[1], content: m[2] !== undefined ? m[2] : 'Hello from amubuff mock!\n' }, preamble: 'ファイルを書き込みます。\n' };
    }
    if ((m = s.match(/^edit\s+(\S+)\s+([\s\S]+?)\s*=>\s*([\s\S]+)$/i))) {
      return { tool: 'edit', args: { path: m[1], old_string: m[2], new_string: m[3] }, preamble: '編集内容の差分を確認します。\n' };
    }
    if ((m = s.match(/^(?:bash|run)\s+([\s\S]+)$/i)) || (m = s.match(/^!([\s\S]+)$/))) {
      return { tool: 'bash', args: { command: m[1] }, preamble: 'コマンドを実行します。\n' };
    }
    if ((m = s.match(/^grep\s+(\S+)(?:\s+in\s+(\S+))?$/i))) {
      return { tool: 'grep', args: { pattern: m[1], ...(m[2] ? { include: m[2] } : {}) }, preamble: 'パターンを検索します。\n' };
    }
    if ((m = s.match(/^glob\s+(\S+)(?:\s+in\s+(\S+))?$/i))) {
      return { tool: 'glob', args: { pattern: m[1], ...(m[2] ? { path: m[2] } : {}) }, preamble: 'ファイルを探します。\n' };
    }
    if ((m = s.match(/^todos?\s+([\s\S]+)$/i))) {
      const items = m[1]
        .split(/[;\n]+/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => {
          if (/^\[x\]/i.test(x) || /^done:/i.test(x)) return { content: x.replace(/^\[x\]\s*|^done:\s*/i, '').trim(), status: 'completed' };
          if (/^\[~\]/.test(x) || /^doing:/i.test(x)) return { content: x.replace(/^\[~\]\s*|^doing:\s*/i, '').trim(), status: 'in_progress' };
          return { content: x.replace(/^\[ \]\s*/, '').trim(), status: 'pending' };
        });
      return { tool: 'todowrite', args: { todos: items }, preamble: 'Todo リストを更新します。\n' };
    }
    if ((m = s.match(/^explore(?:\s+([\s\S]+))?$/i))) {
      return {
        tool: 'task',
        args: {
          description: 'Explore workspace',
          subagent_type: 'explore',
          prompt: (m[1] || 'List the files in the workspace and summarize the project.').trim(),
        },
        preamble: 'explore サブエージェントに調査を依頼します。\n',
      };
    }
    if ((m = s.match(/^review(?:\s+([\s\S]+))?$/i))) {
      return {
        tool: 'task',
        args: {
          description: 'Review workspace',
          subagent_type: 'review',
          prompt: (m[1] || 'Review the workspace files and report likely bugs or risks.').trim(),
        },
        preamble: 'review サブエージェントにレビューを依頼します。\n',
      };
    }
    if ((m = s.match(/^(?:general|subagent)\s+([\s\S]+)$/i))) {
      return {
        tool: 'task',
        args: { description: 'General subagent task', subagent_type: 'general', prompt: m[1].trim() },
        preamble: 'general サブエージェントに作業を依頼します。\n',
      };
    }
    return null;
  }

  _helpText(userText) {
    if (hasJapanese(userText)) {
      return [
        'これはモック応答です（APIキー不要・ネットワークなし）。',
        '',
        'モックで試せる入力:',
        '  read <file>                     ファイル読み取り',
        '  write <file> <content>          ファイル書き込み（権限確認あり）',
        '  edit <file> <old> => <new>      差分プレビュー付き編集（権限確認あり）',
        '  bash <command> / !<command>     シェル実行（権限確認あり）',
        '  grep <pattern> [in <glob>]      正規表現検索',
        '  glob <pattern>                  ファイル検索',
        '  todo <task>; <task>             Todo 更新（[x] で完了、[~] で進行中）',
        '  explore / review / general <prompt>  サブエージェント',
        '',
        'スラッシュコマンド: /help /model /clear /resume /cost /todos /compact /exit',
        '入力例: write hello.txt こんにちは',
      ].join('\n');
    }
    return [
      'This is a mock response (no API key, no network).',
      '',
      'Things you can try in mock mode:',
      '  read <file>                     read a file',
      '  write <file> <content>          write a file (asks permission)',
      '  edit <file> <old> => <new>      edit with diff preview (asks permission)',
      '  bash <command> / !<command>     run a command (asks permission)',
      '  grep <pattern> [in <glob>]      regex search',
      '  glob <pattern>                  find files',
      '  todo <task>; <task>             update todos ([x] done, [~] in progress)',
      '  explore / review / general <prompt>  subagents',
      '',
      'Slash commands: /help /model /clear /resume /cost /todos /compact /exit',
      'Example: write hello.txt hello world',
    ].join('\n');
  }

  _summarizeAfterTool(toolName, result, jp) {
    const excerpt = (text, max) => {
      const s = String(text || '').trim();
      return s.length > max ? s.slice(0, max) + '…' : s;
    };
    if (jp) {
      switch (toolName) {
        case 'read':
          return `モック応答: ファイルを読み取りました。\n\n${excerpt(result, 900)}`;
        case 'write':
          return `モック応答: 書き込みが完了しました。\n${excerpt(result, 300)}`;
        case 'edit':
          return `モック応答: 編集が完了しました。\n${excerpt(result, 300)}`;
        case 'bash':
          return `モック応答: コマンドを実行しました。\n\n${excerpt(result, 900)}`;
        case 'grep':
        case 'glob':
          return `モック応答: 検索結果です。\n\n${excerpt(result, 900)}`;
        case 'todowrite':
        case 'todoread':
          return `モック応答: Todo を更新しました。\n\n${excerpt(result, 500)}`;
        case 'task':
          return `モック応答: サブエージェントの結果です。\n\n${excerpt(result, 1200)}`;
        default:
          return `モック応答: ツール実行結果です。\n\n${excerpt(result, 600)}`;
      }
    }
    switch (toolName) {
      case 'read':
        return `Mock response: file read.\n\n${excerpt(result, 900)}`;
      case 'write':
        return `Mock response: write completed.\n${excerpt(result, 300)}`;
      case 'edit':
        return `Mock response: edit completed.\n${excerpt(result, 300)}`;
      case 'bash':
        return `Mock response: command finished.\n\n${excerpt(result, 900)}`;
      case 'grep':
      case 'glob':
        return `Mock response: search results.\n\n${excerpt(result, 900)}`;
      case 'todowrite':
      case 'todoread':
        return `Mock response: todos updated.\n\n${excerpt(result, 500)}`;
      case 'task':
        return `Mock response: subagent result.\n\n${excerpt(result, 1200)}`;
      default:
        return `Mock response: tool result.\n\n${excerpt(result, 600)}`;
    }
  }

  async streamChat({ messages, tools, signal, onDelta, onRetry: _onRetry }) {
    this.callSeq++;
    await this._pause(signal);
    const toolNames = new Set((tools || []).map((t) => t && t.function && t.function.name));
    const last = messages[messages.length - 1] || {};
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const lastUserText = lastUser ? contentText(lastUser.content) : '';
    const jp = hasJapanese(lastUserText) || !lastUserText;
    const readOnlySubagent = toolNames.has('glob') && toolNames.has('read') && !toolNames.has('write') && !toolNames.has('task');

    if (last.role === 'tool') {
      let toolName = '';
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
          toolName = (m.tool_calls[0].function && m.tool_calls[0].function.name) || '';
          break;
        }
      }
      let text;
      if (readOnlySubagent) {
        text = jp
          ? `モックのサブエージェント調査結果です。ワークスペースで見つかったファイル:\n\n${contentText(last.content)}\n\n（実際のモデルでは read / grep / glob を使って詳細を調査し、根拠のあるレポートを返します）`
          : `Mock subagent report. Files found in the workspace:\n\n${contentText(last.content)}\n\n(With a real model, the subagent would use read/grep/glob to investigate further and return an evidence-based report.)`;
      } else {
        text = this._summarizeAfterTool(toolName, contentText(last.content), jp);
      }
      await this._streamText(text, signal, onDelta);
      return {
        content: text,
        toolCalls: [],
        finishReason: 'stop',
        usage: this._usage(messages, tools, text, []),
        usageEstimated: true,
      };
    }

    const plan = this._plan(lastUserText);
    if (readOnlySubagent && !(plan && toolNames.has(plan.tool) && plan.tool !== 'task')) {
      // Read-only subagents (explore/review) default to listing workspace files so
      // the mock flow exercises the real subagent tool loop.
      const preamble = jp ? 'モックのサブエージェントとしてワークスペースを確認します。\n' : 'Mock subagent inspecting the workspace.\n';
      await this._streamText(preamble, signal, onDelta);
      await this._pause(signal);
      const tc = {
        id: `call_mock_${this.callSeq}_glob`,
        name: 'glob',
        arguments: JSON.stringify({ pattern: '**/*' }),
      };
      return {
        content: preamble,
        toolCalls: [tc],
        finishReason: 'tool_calls',
        usage: this._usage(messages, tools, preamble, [tc]),
        usageEstimated: true,
      };
    }
    if (plan) {
      if (!toolNames.has(plan.tool)) {
        const text = `(mock) ツール "${plan.tool}" はこのコンテキストでは利用できません。利用可能: ${Array.from(toolNames).join(', ')}`;
        await this._streamText(text, signal, onDelta);
        return {
          content: text,
          toolCalls: [],
          finishReason: 'stop',
          usage: this._usage(messages, tools, text, []),
          usageEstimated: true,
        };
      }
      const preamble = plan.preamble || '';
      if (preamble) await this._streamText(preamble, signal, onDelta);
      await this._pause(signal);
      const args = JSON.stringify(plan.args);
      const tc = { id: `call_mock_${this.callSeq}`, name: plan.tool, arguments: args };
      return {
        content: preamble,
        toolCalls: [tc],
        finishReason: 'tool_calls',
        usage: this._usage(messages, tools, preamble, [tc]),
        usageEstimated: true,
      };
    }

    const text = this._helpText(lastUserText);
    await this._streamText(text, signal, onDelta);
    return {
      content: text,
      toolCalls: [],
      finishReason: 'stop',
      usage: this._usage(messages, tools, text, []),
      usageEstimated: true,
    };
  }

  async complete({ messages, signal }) {
    await this._pause(signal, this.delayMs > 0 ? 4 : 0);
    const user = messages[messages.length - 1] || {};
    const body = contentText(user.content || '');
    const excerpt = body.replace(/\s+/g, ' ').trim().slice(-300);
    const text = `モック要約: これまでの会話では、ユーザーがコーディング作業（ファイルの読み書き・編集・検索・コマンド実行など）を進め、その結果を確認しました。直近の文脈: ${excerpt}`;
    return {
      content: text,
      finishReason: 'stop',
      usage: {
        inputTokens: estimateMessagesTokens(messages),
        outputTokens: estimateTokens(text),
        cacheReadTokens: 0,
        totalTokens: estimateMessagesTokens(messages) + estimateTokens(text),
        calls: 1,
        estimated: true,
      },
    };
  }
}

module.exports = {
  ApiLLM,
  MockLLM,
  ApiError,
  AbortError,
  isAbortError,
  sleep,
  normalizeApiUsage,
  parseErrorResponse,
};
