'use strict';

const crypto = require('crypto');
const { pricingForModel } = require('./config');
const { ApiLLM, MockLLM, AbortError, isAbortError } = require('./llm');
const { createRegistry, SUBAGENT_TOOLS, formatTodos, truncateMiddle } = require('./tools');
const { addUsage, deriveTitle } = require('./session');
const {
  estimateTokens,
  contentText,
  estimateMessagesTokens,
  estimateToolsTokens,
} = require('./tokens');

const COMPACT_SYSTEM_PROMPT = `You are a precise conversation compactor for a terminal coding agent.
Summarize the transcript so the agent can continue working without the original messages.
Preserve, with concrete details:
- the user's goals, requirements, constraints and preferences
- decisions made and why
- files created, modified or inspected (exact paths, what changed, important code details)
- commands run and their important outcomes (tests, builds, git, errors)
- errors encountered and how they were handled
- discovered facts about the codebase and environment
- pending tasks, todos and open questions
Write in the primary language used by the user. Be concise but complete. Output only the summary.`;

function hasJapanese(text) {
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(String(text || ''));
}

function lastIndexOfRole(messages, role) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === role) return i;
  return -1;
}

function firstFinite(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

class Agent {
  constructor(options = {}) {
    this.config = options.config;
    this.session = options.session;
    this.store = options.store || null;
    this.mcp = options.mcp || null;
    this.registry = options.registry || createRegistry({ mcp: this.mcp, plugins: options.plugins || null });
    this.profile = options.profile || (this.config && this.config.profile) || null;
    this.planMode = false;
    this._memoryCache = undefined;
    this.llm = options.llm || (this.config.mock ? new MockLLM(this.config) : new ApiLLM(this.config));
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.requestPermission = options.requestPermission || null;
    this.debug = typeof options.debug === 'function' ? options.debug : () => {};
    this.permissions = { write: false, bash: false, mcp: false };
    this.activeAbort = null;
    this.running = false;
    this._subagentSeq = 0;
    this._disposeController = new AbortController();
    this.catalogModels = [];
    this.catalogPricing = new Map();
    this.catalogMeta = new Map();
    this.catalogLoaded = false;
    this.rateCardLoaded = false;
    this.rateCardPricing = new Map();
  }

  // ------------------------------------------------------------------ events

  _emit(event) {
    try {
      this.onEvent(event);
    } catch (err) {
      this.debug(`event handler error: ${err && err.stack ? err.stack : err}`);
    }
  }

  _persist() {
    if (!this.store) return;
    try {
      this.store.save(this.session);
    } catch (err) {
      this._emit({ type: 'notice', message: `セッションの保存に失敗しました: ${err.message}`, level: 'warn', scope: null });
    }
  }

  // ----------------------------------------------------------------- runtime

  _currentSignal() {
    return this.activeAbort ? this.activeAbort.signal : undefined;
  }

  _isAborted() {
    return Boolean(this.activeAbort && this.activeAbort.signal.aborted);
  }

  abort() {
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      try {
        this.activeAbort.abort(new AbortError());
      } catch {
        this.activeAbort.abort();
      }
    }
  }

  resetRuntime() {
    this.permissions = { write: false, bash: false, mcp: false };
    this.activeAbort = null;
    this.running = false;
  }

  _catalogSignal() {
    return this._currentSignal() || this._disposeController.signal;
  }

  dispose() {
    try {
      this._disposeController.abort();
    } catch {
      // ignore
    }
    this.abort();
  }

  // --------------------------------------------------------------- pricing

  _pricingFor(model) {
    if (this.config.pricingFromEnv) return { ...this.config.pricingFromEnv };
    const id = String(model || '');
    const lower = id.toLowerCase();
    const hit =
      this.rateCardPricing.get(id) ||
      this.rateCardPricing.get(lower) ||
      this.rateCardPricing.get(lower.split('/').pop());
    if (hit) return { ...hit };
    const catalogHit =
      this.catalogPricing.get(id) ||
      this.catalogPricing.get(lower) ||
      this.catalogPricing.get(lower.split('/').pop());
    if (catalogHit) return { ...catalogHit };
    return pricingForModel(model, {});
  }

  calculateCost(usage) {
    const u = usage || this.session.usage;
    const price = this._pricingFor(this.config.model);
    if (!price) return { amount: null, inputCost: null, outputCost: null, pricing: null, currency: 'USD' };
    const cached = Math.min(Math.max(0, u.cacheReadTokens || 0), Math.max(0, u.inputTokens || 0));
    const inputRate = Number(price.input) || 0;
    const outputRate = Number(price.output) || 0;
    const cacheRate = price.cacheRead !== undefined && price.cacheRead !== null ? Number(price.cacheRead) || 0 : inputRate;
    const inputCost = ((u.inputTokens || 0) - cached) * inputRate / 1e6 + cached * cacheRate / 1e6;
    const outputCost = (u.outputTokens || 0) * outputRate / 1e6;
    return {
      amount: inputCost + outputCost,
      inputCost,
      outputCost,
      pricing: { input: inputRate, output: outputRate, cacheRead: cacheRate, source: price.source || 'unknown' },
      currency: 'USD',
    };
  }

  usageSnapshot() {
    return {
      usage: { ...this.session.usage },
      cost: this.calculateCost(this.session.usage),
      model: this.config.model,
    };
  }

  _recordUsage(delta, estimated, opts) {
    const d = {
      ...delta,
      calls: (delta && delta.calls) || 1,
      estimated: Boolean(estimated || (delta && delta.estimated)),
    };
    this.session.usage = addUsage(this.session.usage, d);
    const scope = opts && opts.scope ? opts.scope : null;
    this._emit({
      type: 'usage',
      usage: { ...this.session.usage },
      last: d,
      cost: this.calculateCost(this.session.usage),
      model: this.config.model,
      scope,
    });
    if (!opts || !opts.subagent) this._persist();
  }

  // -------------------------------------------------------------- catalog

  async _fetchJson(url, { auth = true, timeoutMs = 20000, signal } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }, timeoutMs);
    if (timer.unref) timer.unref();
    const onAbort = () => {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const headers = { Accept: 'application/json', 'User-Agent': `amubuff/${this.config.version || '0.0.0'}` };
      if (auth && this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;
      const res = await fetch(url, { headers, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}: ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('レスポンスがJSONではありません');
      }
    } catch (err) {
      if (timedOut) throw new Error(`タイムアウトしました (${timeoutMs} ms): ${url}`);
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  _extractPricing(item) {
    if (!item || typeof item !== 'object') return null;
    const p = item.pricing && typeof item.pricing === 'object' ? item.pricing : item.price && typeof item.price === 'object' ? item.price : null;
    if (p) {
      // OpenRouter-style per-token prices.
      const promptPerToken = firstFinite(p.prompt, p.prompt_per_token, p.input_per_token);
      const completionPerToken = firstFinite(p.completion, p.completion_per_token, p.output_per_token);
      if (promptPerToken !== undefined && completionPerToken !== undefined) {
        const cachePerToken = firstFinite(p.input_cache_read, p.cache_read, p.cached_input);
        return {
          input: promptPerToken * 1e6,
          output: completionPerToken * 1e6,
          cacheRead: cachePerToken !== undefined ? cachePerToken * 1e6 : promptPerToken * 1e6,
          source: 'catalog',
        };
      }
      const input = firstFinite(
        p.input_per_million,
        p.input_per_mtok,
        p.prompt_per_million,
        p.prompt_per_mtok,
        p.input,
        p.prompt
      );
      const output = firstFinite(
        p.output_per_million,
        p.output_per_mtok,
        p.completion_per_million,
        p.completion_per_mtok,
        p.output,
        p.completion
      );
      if (input !== undefined && output !== undefined) {
        const cache = firstFinite(
          p.cache_read_per_million,
          p.cache_read_per_mtok,
          p.input_cache_read_per_million,
          p.cached_input_per_million,
          p.cache_read
        );
        return { input, output, cacheRead: cache !== undefined ? cache : input, source: 'catalog' };
      }
    }
    const input = firstFinite(item.input_price_per_million, item.input_price_per_mtok, item.prompt_price_per_million, item.prompt_price_per_mtok);
    const output = firstFinite(item.output_price_per_million, item.output_price_per_mtok, item.completion_price_per_million, item.completion_price_per_mtok);
    if (input !== undefined && output !== undefined) return { input, output, cacheRead: input, source: 'catalog' };
    return null;
  }

  _ingestCatalog(json) {
    const arr = Array.isArray(json)
      ? json
      : json && Array.isArray(json.data)
        ? json.data
        : json && Array.isArray(json.models)
          ? json.models
          : [];
    const models = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const id = item.id || item.name || item.model;
      if (typeof id !== 'string' || !id) continue;
      const pricing = this._extractPricing(item);
      const contextLength = firstFinite(
        item.context_length,
        item.context_window,
        item.max_context_tokens,
        item.max_context_length,
        item.contextLength,
        item.contextWindow,
        item.top_provider && item.top_provider.context_length
      );
      const meta = { id, pricing, contextLength: contextLength ? Math.floor(contextLength) : null };
      models.push(meta);
      this.catalogMeta.set(id, meta);
      this.catalogMeta.set(id.toLowerCase(), meta);
      this.catalogMeta.set(id.toLowerCase().split('/').pop(), meta);
      if (pricing) {
        this.catalogPricing.set(id, pricing);
        this.catalogPricing.set(id.toLowerCase(), pricing);
        this.catalogPricing.set(id.toLowerCase().split('/').pop(), pricing);
      }
    }
    this.catalogModels = models;
    return models;
  }

  _ingestRateCard(json) {
    const rows = json && typeof json === 'object' ? json.rows : null;
    if (!rows || typeof rows !== 'object') return;
    for (const [id, row] of Object.entries(rows)) {
      if (!row || typeof row !== 'object') continue;
      const prompt = firstFinite(row.prompt_rate_per_mtok, row.prompt_rate_per_million);
      const completion = firstFinite(row.completion_rate_per_mtok, row.completion_rate_per_million);
      if (prompt === undefined || completion === undefined) continue;
      const multiplier = (firstFinite(row.global_multiplier_ppm) ?? 1e6) / 1e6;
      const cache = firstFinite(row.prompt_cache_hit_rate_per_mtok, prompt);
      const pricing = {
        input: (prompt / 1e6) * multiplier,
        output: (completion / 1e6) * multiplier,
        cacheRead: (cache / 1e6) * multiplier,
        source: 'rate-card',
      };
      const lower = id.toLowerCase();
      this.rateCardPricing.set(id, pricing);
      this.rateCardPricing.set(lower, pricing);
      this.rateCardPricing.set(lower.split('/').pop(), pricing);
    }
  }

  async _loadRateCardOnce(signal) {
    if (this.rateCardLoaded) return;
    this.rateCardLoaded = true;
    try {
      const origin = new URL(this.config.baseUrl).origin;
      const json = await this._fetchJson(`${origin}/v1/rate-card`, { auth: false, timeoutMs: 15000, signal });
      this._ingestRateCard(json);
    } catch {
      // Optional: most providers do not expose a rate card.
    }
  }

  async listModels(options = {}) {
    if (this.config.mock) {
      this.catalogModels = [
        { id: 'mock-model', pricing: { input: 0, output: 0, cacheRead: 0, source: 'builtin' }, contextLength: 32000 },
      ];
      return this.catalogModels;
    }
    if (this.catalogLoaded && !options.force) {
      await this._loadRateCardOnce(this._catalogSignal());
      return this.catalogModels;
    }
    let listError = null;
    try {
      const json = await this._fetchJson(`${this.config.baseUrl.replace(/\/+$/, '')}/models`, {
        auth: true,
        timeoutMs: 20000,
        signal: this._catalogSignal(),
      });
      this.catalogLoaded = true;
      this._ingestCatalog(json);
    } catch (err) {
      listError = err;
    }
    await this._loadRateCardOnce(this._catalogSignal());
    if (listError) throw new Error(`モデル一覧を取得できません: ${listError.message}`);
    return this.catalogModels;
  }

  _metaFor(model) {
    const id = String(model || '');
    const lower = id.toLowerCase();
    return this.catalogMeta.get(id) || this.catalogMeta.get(lower) || this.catalogMeta.get(lower.split('/').pop()) || null;
  }

  setModel(model) {
    const clean = String(model || '').trim();
    if (!clean) throw new Error('モデル名を指定してください');
    this.config.model = clean;
    this.config.modelOrigin = 'command';
    const meta = this._metaFor(clean);
    if (meta && meta.contextLength && !this.config.contextWindowExplicit) {
      this.config.contextWindow = Math.min(4000000, Math.max(4096, meta.contextLength));
    }
    this.config.pricing = this._pricingFor(clean);
    this.session.model = clean;
    return this.usageSnapshot();
  }

  async autoSelectModel() {
    if (this.config.mock) {
      if (!this.config.model) this.setModel('mock-model');
      return this.config.model;
    }
    let models = [];
    try {
      models = await this.listModels();
    } catch (err) {
      this._emit({ type: 'notice', message: `モデル一覧の取得に失敗しました: ${err.message}`, level: 'warn', scope: null });
      return '';
    }
    const usable = models.filter(
      (m) =>
        m &&
        m.id &&
        !/embed|whisper|tts|audio|image|dall-e|moderation|rerank|transcribe|speech/i.test(m.id) &&
        !/vision-exp|vision-preview/i.test(m.id)
    );
    if (usable.length === 0) return '';
    let chosen = '';
    const isMalibu = /malibu\.tech/i.test(this.config.baseUrl);
    if (isMalibu) {
      const available = await this._availableMalibuModels();
      for (const id of available) {
        const hit = usable.find((m) => m.id === id || m.id.toLowerCase() === id.toLowerCase());
        if (hit) {
          chosen = hit.id;
          break;
        }
      }
    }
    if (!chosen) {
      const prefs = [
        'gpt-5-mini',
        'gpt-4o-mini',
        'gpt-5-nano',
        'claude-haiku',
        'gemini-2.5-flash',
        'deepseek-v3',
        'deepseek-chat',
        'qwen3-coder',
        'glm-4',
      ];
      for (const pref of prefs) {
        const hit = usable.find((m) => m.id.toLowerCase().includes(pref));
        if (hit) {
          chosen = hit.id;
          break;
        }
      }
    }
    if (!chosen) chosen = usable[0].id;
    this.setModel(chosen);
    this.config.modelOrigin = 'auto';
    this._emit({
      type: 'notice',
      message: `モデルが未設定だったため、利用可能なモデルから "${chosen}" を自動選択しました。変更するには /model <model-id> を使ってください。`,
      level: 'info',
      scope: null,
    });
    return chosen;
  }

  async _availableMalibuModels() {
    try {
      const origin = new URL(this.config.baseUrl).origin;
      const json = await this._fetchJson(`${origin}/v1/status`, { auth: false, timeoutMs: 15000, signal: this._catalogSignal() });
      const list = json && Array.isArray(json.models) ? json.models : [];
      return list.filter((m) => m && m.available === true && typeof m.id === 'string').map((m) => m.id);
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------- context

  _compactThreshold() {
    const c = this.config.contextWindow;
    const reserve = Math.max(256, this.config.maxOutputTokens) + 256;
    return Math.max(1024, Math.min(Math.floor(c * this.config.compactThreshold), c - reserve));
  }

  _effectiveAllowedTools(opts) {
    // Intersect every restriction: subagent allowlist, profile, plan mode.
    // A restriction that fails to evaluate denies everything (fail-closed).
    let names = null;
    if (opts && opts.allowedTools) names = Array.isArray(opts.allowedTools) ? opts.allowedTools.slice() : [];
    if (this.profile) {
      try {
        const { filterToolNames } = require('./profiles');
        const profileNames = filterToolNames(this.registry.names(), this.profile);
        names = names ? names.filter((n) => profileNames.includes(n)) : profileNames;
      } catch { return []; }
    }
    if (this.planMode) {
      const readOnly = ['read', 'grep', 'glob', 'repo_map', 'code_search', 'memory_search', 'skill_list', 'skill_load', 'web_search', 'todoread', 'view_image'];
      names = names ? names.filter((n) => readOnly.includes(n)) : readOnly.filter((n) => this.registry.has(n));
    }
    return names;
  }

  _toolDefs(opts) {
    return this.registry.openAiDefinitions(this._effectiveAllowedTools(opts));
  }

  _memoryText() {
    if (this._memoryCache !== undefined) return this._memoryCache;
    try {
      const { MemoryStore, defaultMemoryDir } = require('./memory');
      const store = new MemoryStore({ dir: this.config.memoryDir || defaultMemoryDir(this.config.env, this.config.home) });
      const text = store.readLongTerm();
      this._memoryCache = text ? text.slice(0, 8000) : '';
    } catch {
      this._memoryCache = '';
    }
    return this._memoryCache;
  }

  _estimateContext(messages, opts) {
    const system = this._buildSystemPrompt(opts || {});
    return estimateTokens(system) + estimateMessagesTokens(messages) + estimateToolsTokens(this._toolDefs(opts));
  }

  _buildSystemPrompt(opts = {}) {
    const cwd = this.config.cwd;
    const platform = `${process.platform} (${process.arch})`;
    const today = new Date().toISOString().slice(0, 10);
    const instructions = this.config.instructionFiles
      .map((f) => `--- ${f.name} ---\n${f.content}`)
      .join('\n\n');
    if (opts.subagent) {
      const type = opts.subagentType || 'general';
      const role =
        type === 'explore'
          ? 'You are an exploration subagent. You have read-only tools: read, grep and glob. Investigate quickly, gather concrete facts (file paths, line numbers, symbol names), and return a clear, structured report. Do not modify files.'
          : type === 'review'
            ? 'You are a code review subagent. You have read-only tools: read, grep and glob. Look for real bugs, regressions, security issues, missing tests and risky changes. Report findings with severity, file path, line number and reasoning. Do not modify files.'
            : 'You are a general-purpose subagent. You can read, search, write, edit, run shell commands and manage todos. File changes and shell commands still require the user\'s approval. Work autonomously until the task is complete, then report exactly what you did and what you verified.';
      return [
        `You are amubuff subagent "${type}" working in: ${cwd}`,
        `Platform: ${platform}. Today: ${today}.`,
        role,
        'You do not see the parent conversation. Everything you need is in the task prompt. Be concise and factual, and never claim you ran a check unless the tool output confirms it.',
        `Task label: ${opts.description || '(none)'}`,
        instructions ? `Project instructions (follow unless they conflict with this task):\n${instructions}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    }
    const todoText = this.session.todos && this.session.todos.length ? formatTodos(this.session.todos) : '(none)';
    return [
      'You are amubuff, an interactive terminal coding agent. You help the user with software engineering tasks in their workspace.',
      `Workspace: ${cwd}`,
      `Platform: ${platform}. Today: ${today}.`,
      [
        'Working rules:',
        '- Inspect the workspace before changing it. Use glob/grep to locate code and read to inspect files before editing.',
        '- Use edit for targeted changes (it shows the user a diff preview) and write for new files or full rewrites. Never use bash redirection to modify files when edit/write is appropriate.',
        '- Use bash for builds, tests, git and other terminal commands. Shell commands are non-interactive and require user approval; avoid interactive tools such as pagers or editors.',
        '- File writes/edits, shell commands and MCP tools require user approval. If the user denies an action, do not retry the same action; explain the situation or propose an alternative.',
        '- Use todowrite to plan and track multi-step work, and keep exactly one task in_progress. Mark tasks completed as you finish them.',
        '- Use the task tool for subagents: "explore" (read-only codebase exploration), "review" (read-only code review), or "general" (full tool access). Subagents do not see this conversation, so give them complete instructions and context.',
        '- When the user asks a question or requests an explanation, answer directly. When implementing, make the changes and verify them when possible.',
        '- Keep final responses concise: state what changed, which files, and what was verified. Never claim a test or command succeeded unless its output confirms it.',
        '- Conversation history may be compacted into a summary. Treat the summary as earlier context and continue seamlessly.',
      ].join('\n'),
      `Current todo list:\n${todoText}`,
      this._memoryText() ? `Persistent memory (MEMORY.md):\n${this._memoryText()}` : '',
      this.profile ? `Active profile: ${this.profile.name || 'custom'}${this.profile.readOnly ? ' (read-only: do not attempt file writes or shell commands)' : ''}` : '',
      this.planMode ? 'PLAN MODE: Investigate with read-only tools and present a concrete plan. Do NOT modify files or run mutating commands. End by asking the user to approve the plan (they can run /plan approve).' : '',
      instructions ? `Project instructions (AGENTS.md / AMUBUFF.md):\n${instructions}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  _serializeTranscript(messages) {
    const toolNames = new Map();
    for (const m of messages) {
      if (m && m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (tc && tc.id && tc.function && tc.function.name) toolNames.set(tc.id, tc.function.name);
        }
      }
    }
    const blocks = [];
    for (const m of messages) {
      if (!m) continue;
      if (m.role === 'user') {
        blocks.push(`USER:\n${contentText(m.content)}`);
      } else if (m.role === 'assistant') {
        let block = 'ASSISTANT:';
        const text = contentText(m.content);
        if (text) block += `\n${text}`;
        if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
          block += '\n[Tool calls]';
          for (const tc of m.tool_calls) {
            const fn = tc.function || {};
            const args = String(fn.arguments || '');
            block += `\n- ${tc.id || 'call'}: ${fn.name || '?'}(${args.length > 2500 ? args.slice(0, 2500) + '…' : args})`;
          }
        }
        blocks.push(block);
      } else if (m.role === 'tool') {
        let text = contentText(m.content);
        if (text.length > 6000) text = text.slice(0, 6000) + `\n[… ${text.length - 6000} characters truncated in compaction input]`;
        const name = toolNames.get(m.tool_call_id) || m.tool_call_id || 'tool';
        blocks.push(`TOOL RESULT [${name}]:\n${text}`);
      } else if (m.role === 'system') {
        blocks.push(`SYSTEM:\n${contentText(m.content).slice(0, 2000)}`);
      }
    }
    return blocks.join('\n\n');
  }

  async _summarizeMessages(prefixMessages, opts) {
    const transcript = this._serializeTranscript(prefixMessages);
    const budgetChars = Math.max(3000, Math.floor(this.config.contextWindow * 0.45 * 4) - 7000);
    const chunks = [];
    let remaining = transcript;
    while (remaining.length > budgetChars) {
      let cut = remaining.lastIndexOf('\n', budgetChars);
      if (cut < Math.floor(budgetChars * 0.5)) cut = budgetChars;
      chunks.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut);
    }
    if (remaining) chunks.push(remaining);
    const perCallMax = Math.max(384, Math.min(1400, Math.floor(this.config.contextWindow * 0.15), this.config.maxOutputTokens));
    let running = '';
    for (let i = 0; i < chunks.length; i++) {
      const parts = [];
      if (running) parts.push(`Existing summary so far:\n${running}\n`);
      if (chunks.length > 1) parts.push(`Transcript part ${i + 1} of ${chunks.length} to incorporate into the summary:\n`);
      else parts.push('Transcript to summarize:\n');
      parts.push(chunks[i]);
      parts.push('\n\nReturn the updated summary only.');
      const res = await this.llm.complete({
        messages: [
          { role: 'system', content: COMPACT_SYSTEM_PROMPT },
          { role: 'user', content: parts.join('\n') },
        ],
        maxTokens: perCallMax,
        signal: this._currentSignal(),
        onRetry: (message) => this._emit({ type: 'notice', message, level: 'warn', scope: opts.scope || null }),
      });
      running = String(res.content || '').trim();
      this._recordUsage(res.usage, Boolean(res.usage && res.usage.estimated), opts);
    }
    if (!running) throw new Error('要約結果が空でした');
    return running;
  }

  _findActiveToolCut(messages) {
    let i = messages.length - 1;
    while (i >= 0 && messages[i].role === 'tool') i--;
    if (i > 0 && messages[i].role === 'assistant' && Array.isArray(messages[i].tool_calls) && messages[i].tool_calls.length) {
      return i;
    }
    return -1;
  }

  async _compactMessages(messages, opts, { prePush = false, force = false } = {}) {
    const before = this._estimateContext(messages, opts);
    const threshold = this._compactThreshold();
    if (!force && before <= threshold) return false;
    const lastUser = lastIndexOfRole(messages, 'user');
    let cut = 0;
    let mode = '';
    if (prePush) {
      const keepBudget = Math.floor(this.config.contextWindow * 0.3);
      for (let i = lastUser; i > 0; i--) {
        if (messages[i].role !== 'user') continue;
        if (i > 0 && messages[i - 1].role === 'assistant' && !messages[i - 1].tool_calls) {
          // Normal user turn boundary.
        }
        if (estimateMessagesTokens(messages.slice(i)) <= keepBudget) {
          cut = i;
          mode = 'keep-recent-tail';
          break;
        }
      }
      if (!cut) {
        if (lastUser > 0) {
          cut = lastUser;
          mode = 'summarize-earlier-turns';
        } else {
          cut = messages.length;
          mode = 'summarize-all';
        }
      }
    } else if (lastUser > 0) {
      cut = lastUser;
      mode = 'summarize-earlier-turns';
    } else {
      const active = this._findActiveToolCut(messages);
      if (active > 0) {
        cut = active;
        mode = 'summarize-before-active-tools';
      }
    }
    if (cut <= 0) {
      const active = this._findActiveToolCut(messages);
      if (active > 0) {
        cut = active;
        mode = 'summarize-before-active-tools';
      } else {
        return false;
      }
    }

    const scope = opts.scope || null;
    const prefix = messages.slice(0, cut);
    this._emit({
      type: 'compaction_start',
      beforeTokens: before,
      threshold,
      limit: this.config.contextWindow,
      messages: prefix.length,
      mode,
      scope,
    });
    let summary;
    try {
      summary = await this._summarizeMessages(prefix, opts);
    } catch (err) {
      if (isAbortError(err)) {
        this._emit({ type: 'compaction_end', ok: false, aborted: true, beforeTokens: before, scope });
        throw new AbortError();
      }
      this._emit({ type: 'compaction_end', ok: false, error: err.message, beforeTokens: before, scope });
      this._emit({
        type: 'notice',
        message: `コンテキスト圧縮に失敗したため、履歴をそのまま続行します: ${err.message}`,
        level: 'warn',
        scope,
      });
      return false;
    }
    const summaryMsg = {
      role: 'user',
      content:
        '[Conversation summary — earlier messages were compacted to save context]\n\n' +
        summary +
        '\n\nContinue the work from this summary. Do not repeat it verbatim.',
    };
    const tail = messages.slice(cut);
    const replacement = [summaryMsg];
    if (!tail.length || tail[0].role !== 'assistant') {
      replacement.push({ role: 'assistant', content: 'Understood. I will continue from the summary and the remaining messages.' });
    }
    messages.splice(0, messages.length, ...replacement, ...tail);
    const after = this._estimateContext(messages, opts);
    this.session.compactions = (this.session.compactions || 0) + 1;
    if (!opts.subagent) this._persist();
    this._emit({
      type: 'compaction_end',
      ok: true,
      beforeTokens: before,
      afterTokens: after,
      summarizedMessages: prefix.length,
      mode,
      scope,
    });
    return true;
  }

  // ------------------------------------------------------------- permissions

  async _askPermission(req, opts) {
    const category = req.category;
    if (this.permissions[category]) return 'always';
    if (typeof this.requestPermission !== 'function') return 'no';
    const signal = this._currentSignal();
    if (signal && signal.aborted) return 'aborted';
    const decision = await new Promise((resolve) => {
      let settled = false;
      const done = (d) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(d);
      };
      const onAbort = () => done('aborted');
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        Promise.resolve(
          this.requestPermission({
            category,
            tool: req.tool,
            args: req.args,
            summary: req.summary,
            preview: req.preview,
            toolCallId: req.toolCallId,
            scope: opts.scope || null,
            subagentType: opts.subagentType || null,
          })
        ).then(done, () => done('no'));
      } catch {
        done('no');
      }
    });
    // Fail-closed: only an explicit yes/always grants permission. Any other
    // value (undefined, false, 'deny', ...) is a denial.
    const normalized = decision === 'yes' || decision === 'always' || decision === 'aborted' ? decision : 'no';
    if (normalized === 'always') this.permissions[category] = true;
    this._emit({
      type: 'permission_result',
      category,
      tool: req.tool,
      toolCallId: req.toolCallId,
      decision: normalized,
      auto: false,
      scope: opts.scope || null,
    });
    return normalized;
  }

  // --------------------------------------------------------------- tool loop

  _toolContext(opts) {
    return {
      cwd: this.config.cwd,
      config: this.config,
      signal: this._currentSignal(),
      todos: this.session.todos,
      setTodos: (todos) => {
        this.session.todos = todos;
        this._persist();
        this._emit({ type: 'todos', todos, scope: opts.scope || null });
      },
      emit: opts.emit,
      askPermission: (req) => this._askPermission(req, opts),
      runSubagent: (params) => this._runSubagent(params, opts),
    };
  }

  _appendToolResult(messages, id, content, opts, extra = {}) {
    const text = truncateMiddle(String(content ?? ''), this.config.toolOutputChars);
    messages.push({ role: 'tool', tool_call_id: id, content: text });
    if (!opts.subagent) this._persist();
    opts.emit({
      type: 'tool_result',
      id,
      name: extra.name || '',
      result: text,
      ok: extra.ok !== false,
      denied: Boolean(extra.denied),
      aborted: Boolean(extra.aborted),
    });
    return text;
  }

  async _executeToolCall(tc, messages, opts) {
    const emit = opts.emit;
    const id = tc.id || `call_${crypto.randomBytes(6).toString('hex')}`;
    const name = tc.name || '';
    let args;
    try {
      const raw = String(tc.arguments ?? '').trim();
      args = raw ? JSON.parse(raw) : {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be a JSON object');
    } catch (err) {
      const summary = '(invalid JSON arguments)';
      emit({ type: 'tool_call', id, name, args: {}, summary });
      const result = `Error: invalid JSON arguments for tool "${name}": ${err.message}. Raw arguments: ${String(tc.arguments || '').slice(0, 500)}`;
      this._appendToolResult(messages, id, result, opts, { name, ok: false });
      return;
    }

    const desc = this.registry.get(name);
    let summary = '';
    try {
      summary = desc && typeof desc.summarize === 'function' ? String(desc.summarize(args) || '') : '';
    } catch {
      summary = '';
    }
    if (!summary) summary = desc ? '' : '(unknown tool)';
    emit({ type: 'tool_call', id, name, args, summary });

    if (!desc) {
      const result = `Error: unknown tool "${name}". Available tools: ${this.registry.names().join(', ')}`;
      this._appendToolResult(messages, id, result, opts, { name, ok: false });
      return;
    }
    const effectiveAllowed = this._effectiveAllowedTools(opts);
    if (effectiveAllowed && !effectiveAllowed.includes(name)) {
      const result = `Error: tool "${name}" is not available${this.planMode ? ' in plan mode' : ' to this subagent/profile'}. Allowed tools: ${effectiveAllowed.join(', ')}`;
      this._appendToolResult(messages, id, result, opts, { name, ok: false });
      return;
    }

    const ctx = this._toolContext(opts);
    let preview = null;
    if (typeof desc.prepare === 'function') {
      try {
        preview = await desc.prepare(args, ctx);
      } catch (err) {
        const result = `Error: ${err && err.message ? err.message : String(err)}`;
        this._appendToolResult(messages, id, result, opts, { name, ok: false });
        return;
      }
    }
    if (preview) emit({ type: 'tool_preview', id, name, preview });

    if (desc.category) {
      const decision = await this._askPermission(
        { category: desc.category, tool: name, args, summary, preview, toolCallId: id },
        opts
      );
      if ((decision !== 'yes' && decision !== 'always') || this._isAborted()) {
        const aborted = decision === 'aborted' || this._isAborted();
        const result = aborted
          ? 'Aborted by user. The action was not executed.'
          : 'Permission denied by user. The action was not executed. Do not retry without asking the user first.';
        this._appendToolResult(messages, id, result, opts, { name, ok: false, denied: !aborted, aborted });
        return;
      }
    }

    if (this._isAborted()) {
      this._appendToolResult(messages, id, 'Aborted by user. The action was not executed.', opts, {
        name,
        ok: false,
        aborted: true,
      });
      return;
    }

    let result;
    let ok = true;
    let images = null;
    try {
      const raw = await desc.execute(args, ctx);
      if (raw && typeof raw === 'object' && Array.isArray(raw.__amubuff_images)) {
        images = raw.__amubuff_images;
        result = String(raw.text || 'Image attached.');
      } else {
        result = typeof raw === 'string' ? raw : JSON.stringify(raw);
      }
    } catch (err) {
      if (isAbortError(err)) {
        result = 'Aborted by user. The action was not executed.';
        ok = false;
      } else {
        result = `Error: ${err && err.message ? err.message : String(err)}`;
        ok = false;
      }
    }
    if (/^Error:/.test(result)) ok = false;
    this._appendToolResult(messages, id, result, opts, { name, ok });
    if (images && images.length) {
      // Vision: attach as a user message with image_url parts (OpenAI format).
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Attached image from view_image tool:' },
          ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
        ],
      });
      if (!opts.subagent) this._persist();
    }
  }

  async _runSubagent(params, parentOpts) {
    const id = `sub${++this._subagentSeq}`;
    const subagentType = params.subagentType;
    const description = params.description || 'subagent';
    const childScope = { subagentId: id, subagentType, description };
    const emit = (event) => this._emit({ ...event, scope: childScope });
    emit({ type: 'subagent_start', subagentType, description, prompt: params.prompt });
    const allowed = SUBAGENT_TOOLS[subagentType] || SUBAGENT_TOOLS.general;
    const messages = [{ role: 'user', content: params.prompt }];
    const childOpts = {
      subagent: true,
      subagentType,
      description,
      allowedTools: allowed,
      maxTurns: this.config.subagentMaxTurns,
      emit,
      scope: childScope,
    };
    try {
      const res = await this._runLoop(messages, childOpts);
      let text = String(res.text || '').trim();
      if (!text) {
        text =
          res.finishReason === 'max_turns'
            ? 'Subagent stopped at the maximum turn limit without a final report.'
            : '(subagent returned no text)';
      }
      emit({ type: 'subagent_end', text, ok: !res.stopped, turns: res.turns, finishReason: res.finishReason });
      return text;
    } catch (err) {
      emit({ type: 'subagent_end', text: err && err.message ? err.message : String(err), ok: false, aborted: isAbortError(err) });
      if (isAbortError(err)) throw new AbortError();
      throw err;
    }
  }

  async _runLoop(messages, opts) {
    const maxTurns = opts.maxTurns || this.config.maxTurns;
    let turn = 0;
    let finalText = '';
    while (turn < maxTurns) {
      turn++;
      if (this._isAborted()) throw new AbortError();
      if (turn > 1) {
        await this._compactMessages(messages, opts, { prePush: false });
        if (this._isAborted()) throw new AbortError();
      }
      const toolDefs = this._toolDefs(opts);
      const requestMessages = [{ role: 'system', content: this._buildSystemPrompt(opts) }, ...messages];
      opts.emit({ type: 'assistant_start', turn });
      let result;
      try {
        result = await this.llm.streamChat({
          messages: requestMessages,
          tools: toolDefs,
          signal: this._currentSignal(),
          onDelta: (delta) => opts.emit({ type: 'assistant_delta', delta }),
          onRetry: (message) => opts.emit({ type: 'notice', message, level: 'warn' }),
        });
      } catch (err) {
        if (isAbortError(err)) {
          opts.emit({ type: 'assistant_end', content: '', toolCalls: [], aborted: true });
          throw new AbortError();
        }
        opts.emit({ type: 'assistant_end', content: '', toolCalls: [], error: true, message: err && err.message ? err.message : String(err) });
        throw err;
      }
      const content = result.content || '';
      const toolCalls = (result.toolCalls || []).map((t) => ({
        id: t.id || `call_${crypto.randomBytes(6).toString('hex')}`,
        name: String(t.name || ''),
        arguments: String(t.arguments ?? '{}'),
      }));
      this._recordUsage(result.usage, Boolean(result.usageEstimated), opts);
      opts.emit({
        type: 'assistant_end',
        content,
        toolCalls: toolCalls.map((t) => ({ id: t.id, name: t.name, arguments: t.arguments })),
        finishReason: result.finishReason || null,
        aborted: false,
      });

      if (toolCalls.length === 0) {
        finalText = content;
        messages.push({ role: 'assistant', content });
        if (!opts.subagent) this._persist();
        return { text: finalText, turns: turn, finishReason: result.finishReason || 'stop', stopped: false };
      }

      messages.push({
        role: 'assistant',
        content: content || null,
        tool_calls: toolCalls.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: t.arguments },
        })),
      });
      if (!opts.subagent) this._persist();

      for (const tc of toolCalls) {
        await this._executeToolCall(tc, messages, opts);
      }
      if (this._isAborted()) throw new AbortError();
    }
    const message = `最大ターン数 (${maxTurns}) に達したため停止しました。続ける場合はメッセージを送信してください。`;
    opts.emit({ type: 'notice', message, level: 'error' });
    return { text: finalText, turns: turn, finishReason: 'max_turns', stopped: true };
  }

  // -------------------------------------------------------------------- run

  async compactNow() {
    if (this.running) throw new Error('エージェントは実行中です');
    if (!this.session.messages.length) return { compacted: false, reason: '圧縮する会話履歴がありません。' };
    const opts = {
      subagent: false,
      allowedTools: null,
      maxTurns: this.config.maxTurns,
      scope: null,
      emit: (event) => this._emit({ ...event, scope: null }),
    };
    const before = this._estimateContext(this.session.messages, opts);
    this.running = true;
    this.activeAbort = new AbortController();
    try {
      const ok = await this._compactMessages(this.session.messages, opts, { prePush: true, force: true });
      if (!ok) return { compacted: false, reason: '要約できる履歴がありませんでした。' };
      return { compacted: true, beforeTokens: before, afterTokens: this._estimateContext(this.session.messages, opts) };
    } finally {
      this.running = false;
      this.activeAbort = null;
    }
  }

  async run(text, options = {}) {
    if (this.running) throw new Error('エージェントは実行中です');
    if (!this.config.model) {
      throw new Error('モデルが設定されていません。AMUBUFF_MODEL を設定するか、/model <model-id> で選択してください。');
    }
    this.running = true;
    this.activeAbort = new AbortController();
    const opts = {
      subagent: false,
      allowedTools: null,
      maxTurns: this.config.maxTurns,
      scope: null,
      emit: (event) => this._emit({ ...event, scope: null }),
    };
    try {
      if (!this.session.model) this.session.model = this.config.model;
      if (!this.session.title) this.session.title = deriveTitle(options.displayText ?? text);
      await this._compactMessages(this.session.messages, opts, { prePush: true });
      if (this._isAborted()) throw new AbortError();
      this.session.messages.push({ role: 'user', content: text });
      this._persist();
      return await this._runLoop(this.session.messages, opts);
    } finally {
      this.running = false;
      this.activeAbort = null;
    }
  }
}

module.exports = { Agent, hasJapanese, COMPACT_SYSTEM_PROMPT };
