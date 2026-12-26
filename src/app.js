'use strict';

const { Agent, hasJapanese } = require('./agent');
const { isAbortError } = require('./llm');
const { createRegistry, formatTodos } = require('./tools');
const { contentText } = require('./tokens');
const { expandCustomCommand } = require('./config');
const { saveModelSetting } = require('./config');
const { runUpdate } = require('./update');

const BUILTIN_COMMANDS = ['help', 'model', 'clear', 'resume', 'cost', 'todos', 'compact', 'update', 'plan', 'memory', 'skills', 'profile', 'export', 'exit', 'quit'];

// Command palette / help metadata. `args: true` means the palette leaves
// "/name " in the input so arguments can be typed before running.
const COMMAND_DEFS = [
  { name: 'help', description: 'ヘルプを表示（コマンド・キー操作・設定例）' },
  { name: 'model', description: '設定: モデルを選択・変更（ピッカー / モデルID指定）', argumentHint: '[model-id]', args: true },
  { name: 'clear', description: '会話をクリアして新しいセッションを開始' },
  { name: 'resume', description: '保存済みセッションの一覧・再開', argumentHint: '[番号|ID|latest]', args: true },
  { name: 'cost', description: 'トークン使用量と推定コストを表示' },
  { name: 'todos', description: 'Todo リストを表示' },
  { name: 'compact', description: '会話履歴を今すぐ要約して圧縮' },
  { name: 'update', description: 'amubuff 本体を最新版に更新（git pull）' },
  { name: 'plan', description: 'プランモード切替・計画の承認', argumentHint: '[on|off|approve]', args: true },
  { name: 'memory', description: '永続メモリの表示・検索・保存', argumentHint: '[検索語|add <文>]', args: true },
  { name: 'skills', description: '保存済みスキル一覧・有効化/無効化', argumentHint: '[enable|disable <名前>]', args: true },
  { name: 'profile', description: '設定: プロファイルの表示・切替', argumentHint: '[名前]', args: true },
  { name: 'export', description: 'セッションを pi 形式 JSONL で書き出し', argumentHint: '[path]', args: true },
  { name: 'exit', description: '終了' },
  { name: 'quit', description: '終了' },
];

const LOGO_LINES = [
  ' █████╗ ███╗   ███╗██╗   ██╗██████╗ ██╗   ██╗███████╗███████╗',
  '██╔══██╗████╗ ████║██║   ██║██╔══██╗██║   ██║██╔════╝██╔════╝',
  '███████║██╔████╔██║██║   ██║██████╔╝██║   ██║█████╗  █████╗  ',
  '██╔══██║██║╚██╔╝██║██║   ██║██╔══██╗██║   ██║██╔══╝  ██╔══╝  ',
  '██║  ██║██║ ╚═╝ ██║╚██████╔╝██████╔╝╚██████╔╝██║     ██║     ',
  '╚═╝  ╚═╝╚═╝     ╚═╝ ╚═════╝ ╚═════╝  ╚═════╝ ╚═╝     ╚═╝     ',
];
const LOGO_SMALL = [
  '▄▀█ █▀▄▀█ █ █ █▄▄ █ █ █▀▀ █▀▀',
  '█▀█ █ ▀ █ █▄█ █▄█ █▄█ █▀  █▀ ',
];

const PRICE_SOURCE_LABELS = {
  env: '環境変数 AMUBUFF_*_PRICE',
  builtin: '組み込み概算',
  catalog: 'モデルカタログ',
  'rate-card': 'プロバイダのレートカード',
  unknown: '不明',
};

function formatInt(n) {
  const v = Number(n) || 0;
  return Math.round(v).toLocaleString('en-US');
}

function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 10000) return (v / 1000).toFixed(1) + 'k';
  if (v >= 1000) return (v / 1000).toFixed(2) + 'k';
  return String(Math.round(v));
}

function formatCost(amount) {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return 'n/a';
  const v = Number(amount);
  if (v === 0) return '$0.0000';
  if (v < 0.01) return '$' + v.toFixed(6);
  if (v < 1) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}

function formatPrice(pricing) {
  if (!pricing) return '料金情報なし';
  return `入力 $${pricing.input} / 出力 $${pricing.output} / キャッシュ $${pricing.cacheRead} (USD per 1M tokens, ${PRICE_SOURCE_LABELS[pricing.source] || pricing.source || '不明'})`;
}

class App {
  constructor(options = {}) {
    this.config = options.config;
    this.store = options.store;
    this.mcp = options.mcp || null;
    const initialSession = options.session || this.store.create({ model: this.config.model });
    if (!this.config.model && initialSession.model) this.config.model = initialSession.model;
    if (this.config.model) initialSession.model = this.config.model;
    this._tabSeq = 0;
    this.tabs = [this._makeTab(initialSession)];
    this.activeTabIndex = 0;
    this._runTab = null;
    this._entriesOverride = null;
    this.onModelPicker = null;
    // entries/session delegate to the active tab so existing code keeps working.
    Object.defineProperty(this, 'entries', {
      get() { return this._entriesOverride || this.tabs[this.activeTabIndex].entries; },
      set(v) { (this._entriesOverrideTab || this.tabs[this.activeTabIndex]).entries = v; },
    });
    Object.defineProperty(this, 'session', {
      get() { return this.tabs[this.activeTabIndex].session; },
      set(v) { this.tabs[this.activeTabIndex].session = v; },
    });
    this.nextEntryId = 1;
    this.busy = false;
    this.commandBusy = false;
    this.pendingPermission = null;
    this.onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : () => {};
    this.onPermissionAsk = null;
    this.onExit = null;
    this._assistantEntries = new Map();
    this._toolEntries = new Map();
    this._subagents = new Map();
    this._compactionEntry = null;
    this._background = null;
    this._updateRunner = typeof options.updateRunner === 'function' ? options.updateRunner : runUpdate;
    this._debugLines = [];

    // Local plugins (.amubuff/plugins/*.js) are arbitrary code from the
    // workspace: only load them when the user trusted this workspace.
    this.plugins = { plugins: [], tools: [], commands: {}, errors: [] };
    this._trustNote = '';
    if (this.config.trustWorkspace) {
      try {
        const { loadPlugins } = require('./plugins');
        this.plugins = loadPlugins(this.config.cwd);
      } catch { /* plugins module optional */ }
    } else {
      const fs = require('fs');
      const path = require('path');
      const hasPlugins = (() => { try { return fs.readdirSync(path.join(this.config.cwd, '.amubuff', 'plugins')).some((n) => n.endsWith('.js')); } catch { return false; } })();
      const hasMcp = fs.existsSync(path.join(this.config.cwd, '.amubuff', 'mcp.json'));
      if (hasPlugins || hasMcp) {
        this._trustNote = '.amubuff/plugins / mcp.json は未信頼ワークスペースのため読み込んでいません（許可するには --trust-workspace）';
      }
    }
    this.pluginCommands = this.plugins.commands || {};
    let profile = null;
    this._profileError = '';
    try {
      const { loadProfiles, resolveProfile } = require('./profiles');
      const data = loadProfiles(this.config.cwd, { trustWorkspace: this.config.trustWorkspace });
      if (this.config.profileName) {
        profile = resolveProfile(data, { name: this.config.profileName });
        if (!profile) {
          // Fail-closed: an explicitly requested profile that does not
          // exist must not fall back to unrestricted access.
          this._profileError = `プロファイル "${this.config.profileName}" が見つかりません。全ツールを無効化しています`;
          profile = { name: this.config.profileName, tools: ['__no_tools__'] };
        }
      }
      this._profilesData = data;
    } catch (err) {
      this._profilesData = { profiles: {}, routes: [] };
      this._profileError = `プロファイル読み込みエラー: ${err.message}。全ツールを無効化しています`;
      profile = { name: this.config.profileName || '(invalid)', tools: ['__no_tools__'] };
    }
    if (profile && profile.model && !this.config.explicitModel) {
      this.config.model = profile.model;
      this.session.model = profile.model;
    }

    this.agent = new Agent({
      config: this.config,
      session: this.session,
      store: this.store,
      mcp: this.mcp,
      plugins: this.plugins,
      profile,
      onEvent: (ev) => this._handleEvent(ev),
      requestPermission: (req) => this._requestPermission(req),
      debug: (message) => this._debug(message),
    });
    this.usage = { ...this.session.usage };
    this.cost = this.agent.calculateCost(this.session.usage);
    this.tabs[0].usage = this.usage;
    this.tabs[0].cost = this.cost;
    this._resumed = Boolean(options.resumed);
    this._resumedInfo = options.resumedInfo || null;
  }

  _debug(message) {
    this._debugLines.push(`${new Date().toISOString()} ${message}`);
    if (this._debugLines.length > 500) this._debugLines.shift();
    if (this.config.debug && !this.config.mock) {
      // Debug output goes to stderr only before the TUI starts; keep the rest in memory.
    }
  }

  _notify() {
    try {
      this.onUpdate();
    } catch {
      // A rendering failure must never crash an in-flight agent run.
    }
  }

  isBusy() {
    return this.busy || this.commandBusy;
  }

  _makeTab(session) {
    return {
      id: ++this._tabSeq,
      session,
      entries: [],
      usage: { ...(session.usage || {}) },
      cost: null,
      inputState: null,
    };
  }

  get activeTab() {
    return this.tabs[this.activeTabIndex];
  }

  tabTitle(tab) {
    const t = tab || this.activeTab;
    const title = (t.session && t.session.title) || '';
    if (title) return title;
    const firstUser = (t.entries || []).find((e) => e.type === 'user' && e.text);
    if (firstUser) return String(firstUser.text).replace(/\s+/g, ' ').slice(0, 24);
    return `セッション ${t.id}`;
  }

  tabList() {
    return this.tabs.map((t, i) => ({
      index: i,
      id: t.id,
      title: this.tabTitle(t),
      active: i === this.activeTabIndex,
      running: Boolean(this.busy && this._runTab === t),
      sessionId: t.session && t.session.id,
    }));
  }

  _syncActiveTabUsage() {
    const t = this.activeTab;
    if (t) {
      t.usage = this.usage;
      t.cost = this.cost;
    }
  }

  switchTab(index) {
    const n = this.tabs.length;
    if (!n) return false;
    const target = ((index % n) + n) % n;
    if (target === this.activeTabIndex) return false;
    this._syncActiveTabUsage();
    this.activeTabIndex = target;
    const tab = this.activeTab;
    if (this.agent) {
      this.agent.session = tab.session;
      if (tab.session.model && tab.session.model !== this.config.model) {
        try { this.agent.setModel(tab.session.model); } catch { /* keep current */ }
      }
    }
    this.usage = tab.usage && Object.keys(tab.usage).length ? tab.usage : { ...tab.session.usage };
    this.cost = tab.cost || (this.agent ? this.agent.calculateCost(tab.session.usage) : null);
    this._notify();
    return true;
  }

  nextTab() { return this.switchTab(this.activeTabIndex + 1); }
  prevTab() { return this.switchTab(this.activeTabIndex - 1); }

  newTab() {
    this._syncActiveTabUsage();
    const session = this.store.create({ model: this.config.model });
    const tab = this._makeTab(session);
    tab.entries.push({ id: this.nextEntryId++, type: 'logo', kind: 'logo', text: LOGO_LINES.join('\n') });
    tab.entries.push({
      id: this.nextEntryId++, type: 'info', kind: 'clear',
      text: `新しいタブ（セッション: ${session.id}）。Ctrl+T 新規 / Ctrl+W 閉じる / Alt+1..9 切替`,
    });
    try { this.store.save(session); } catch { /* reported on next save */ }
    this.tabs.push(tab);
    this.switchTab(this.tabs.length - 1);
    return tab;
  }

  closeTab(index = this.activeTabIndex) {
    if (this.tabs.length <= 1) return false;
    const tab = this.tabs[index];
    if (!tab) return false;
    if (this.busy && this._runTab === tab) return false;
    const wasActive = index === this.activeTabIndex;
    this.tabs.splice(index, 1);
    if (wasActive) {
      this.activeTabIndex = Math.min(index, this.tabs.length - 1);
      const t = this.activeTab;
      if (this.agent) this.agent.session = t.session;
      this.usage = t.usage && Object.keys(t.usage).length ? t.usage : { ...t.session.usage };
      this.cost = t.cost || (this.agent ? this.agent.calculateCost(t.session.usage) : null);
    } else if (index < this.activeTabIndex) {
      this.activeTabIndex--;
    }
    this._notify();
    return true;
  }

  setModel(model) {
    const clean = String(model || '').replace(/^[`'"]|[`'"]$/g, '').trim();
    if (!clean) { this.addError('モデル名を指定してください: /model <model-id>'); return false; }
    this.agent.setModel(clean);
    this.session.model = clean;
    const saved = saveModelSetting(this.config.cwd, clean);
    try { this.store.save(this.session); } catch { /* reported elsewhere */ }
    this.usage = { ...this.session.usage };
    this.cost = this.agent.calculateCost(this.session.usage);
    this._syncActiveTabUsage();
    const price = this.agent._pricingFor(clean);
    const lines = [`モデルを "${clean}" に変更しました。`];
    lines.push(`コンテキスト上限: ${formatTokens(this.config.contextWindow)} tokens (${this.config.contextWindow.toLocaleString('en-US')})`);
    lines.push(price ? `料金 (概算): ${formatPrice({ ...price, cacheRead: price.cacheRead ?? price.input })}` : '料金情報: なし（AMUBUFF_INPUT_PRICE / AMUBUFF_OUTPUT_PRICE で設定可能）');
    if (!saved) lines.push('※ .amubuff/settings.json への保存に失敗しました（このセッション内では有効です）。');
    this.entries.push({ id: this.nextEntryId++, type: 'info', kind: 'model', text: lines.join('\n') });
    this._notify();
    return true;
  }

  addEntry(entry) {
    const e = { id: this.nextEntryId++, ...entry };
    this.entries.push(e);
    this._notify();
    return e;
  }

  addInfo(text, kind = 'info') {
    return this.addEntry({ type: 'info', text, kind });
  }

  addError(text) {
    return this.addEntry({ type: 'error', text, kind: 'error' });
  }

  async start() {
    const c = this.config;
    this.entries = [];
    this.addEntry({ type: 'logo', kind: 'logo', text: LOGO_LINES.join('\n') });
    this.addEntry({
      type: 'info',
      kind: 'banner',
      text: `amubuff v${c.version} — ${c.mock ? 'モックモード (APIキー不要)' : `${c.provider} / ${c.model || 'モデル未設定'}`}\n作業フォルダ: ${c.cwd}`,
    });
    this.addEntry({
      type: 'info',
      kind: 'hint',
      text: "Enter 送信 / Shift+Enter 改行 / Ctrl+C 中断（2回で終了） / PageUp・PageDown／マウスホイール ログスクロール / Ctrl+T 新規タブ / /model モデル選択 / /help コマンド一覧",
    });
    if (c.instructionFiles.length) {
      this.addEntry({
        type: 'info',
        kind: 'instructions',
        text: `プロジェクト指示を読み込みました: ${c.instructionFiles.map((f) => f.name).join(', ')}`,
      });
    }
    if (this.plugins.plugins.length) {
      this.addEntry({
        type: 'info',
        kind: 'plugins',
        text: `プラグイン: ${this.plugins.plugins.map((p) => p.name).join(', ')}`,
      });
    }
    for (const e of this.plugins.errors || []) {
      this.addError(`プラグイン読み込みエラー (${e.file}): ${e.message}`);
    }
    if (this._trustNote) this.addInfo(this._trustNote, 'trust');
    if (this._profileError) this.addError(this._profileError);
    if (this.agent.profile) {
      this.addEntry({
        type: 'info',
        kind: 'profile',
        text: `プロファイル: ${this.agent.profile.name}${this.agent.profile.readOnly ? '（読み取り専用）' : ''}`,
      });
    }
    if (c.customCommands.size) {
      this.addEntry({
        type: 'info',
        kind: 'commands',
        text: `カスタムコマンド: ${Array.from(c.customCommands.keys()).map((n) => '/' + n).join(', ')}`,
      });
    }
    if (this._resumed) {
      this.rebuildEntries();
      this.addEntry({
        type: 'info',
        kind: 'resume',
        text: this._resumedInfo || `セッションを再開しました: ${this.session.id} (${this.session.title || '無題'})`,
      });
    }
    if (c.mock) {
      this.addEntry({
        type: 'info',
        kind: 'mock',
        text: "モックモードで起動しました。例: read package.json / write hello.txt こんにちは / edit hello.txt こんにちは => hello / bash echo hi / explore。詳細は /help または「モック」と入力。",
      });
    }
    this._background = this._runBackground();
  }

  waitForBackground() {
    return this._background || Promise.resolve();
  }

  async _runBackground() {
    const tasks = [];
    if (this.mcp && this.config.trustWorkspace) {
      tasks.push(
        (async () => {
          try {
            await this.mcp.start();
            this.agent.registry = createRegistry({ mcp: this.mcp, plugins: this.plugins });
            for (const note of this.mcp.notes) this.addInfo(note, 'mcp');
            for (const error of this.mcp.errors) this.addError(`MCP: ${error}`);
          } catch (err) {
            this.addError(`MCP初期化エラー: ${err.message}`);
          }
        })()
      );
    }
    if (!this.config.model) {
      tasks.push(
        (async () => {
          this.addInfo('モデルが未設定です。利用可能なモデルを確認しています...', 'model');
          const chosen = await this.agent.autoSelectModel();
          if (chosen) {
            this.session.model = chosen;
            try {
              this.store.save(this.session);
            } catch {
              // Agent._persist already reports save errors.
            }
            this.usage = { ...this.session.usage };
            this.cost = this.agent.calculateCost(this.session.usage);
            this._notify();
          } else {
            this.addError(
              'モデルを自動選択できませんでした。AMUBUFF_MODEL を設定するか、/model <model-id> で指定してください。'
            );
          }
        })()
      );
    }
    await Promise.allSettled(tasks);
  }

  // --------------------------------------------------------------- permissions

  _requestPermission(req) {
    return new Promise((resolve) => {
      this.pendingPermission = { ...req, resolve };
      if (typeof this.onPermissionAsk === 'function') {
        try {
          this.onPermissionAsk(this.pendingPermission);
        } catch {
          // Plain-mode prompt failures are handled when the caller resolves.
        }
      }
      this._notify();
    });
  }

  resolvePermission(decision) {
    if (!this.pendingPermission) return false;
    const p = this.pendingPermission;
    this.pendingPermission = null;
    const d = decision === 'yes' || decision === 'always' || decision === 'aborted' ? decision : 'no';
    try {
      p.resolve(d);
    } catch {
      // ignore
    }
    this._notify();
    return true;
  }

  abort() {
    if (!this.busy) return false;
    try {
      this.agent.abort();
    } catch {
      // ignore
    }
    if (this.pendingPermission) {
      const p = this.pendingPermission;
      this.pendingPermission = null;
      try {
        p.resolve('aborted');
      } catch {
        // ignore
      }
    }
    this._notify();
    return true;
  }

  // -------------------------------------------------------------------- events

  _toolKey(ev) {
    const scope = ev.scope || null;
    return `${scope && scope.subagentId ? scope.subagentId : 'main'}:${ev.id}`;
  }

  _handleEvent(ev) {
    if (this._runTab && this._runTab !== this.activeTab && !this._entriesOverride) {
      this._entriesOverride = this._runTab.entries;
      this._entriesOverrideTab = this._runTab;
      try { this._handleEvent(ev); } finally { this._entriesOverride = null; this._entriesOverrideTab = null; }
      return;
    }
    const scope = ev.scope || null;
    const sub = scope && scope.subagentId;
    const label = sub ? `[${scope.subagentType}${scope.description ? ': ' + scope.description : ''}] ` : '';
    switch (ev.type) {
      case 'assistant_start': {
        if (sub) {
          const se = this._subagents.get(scope.subagentId);
          if (se) se.streaming = true;
        } else {
          const entry = { id: this.nextEntryId++, type: 'assistant', text: '', streaming: true, done: false };
          this.entries.push(entry);
          this._assistantEntries.set('main', entry);
        }
        break;
      }
      case 'assistant_delta': {
        if (sub) {
          const se = this._subagents.get(scope.subagentId);
          if (se) {
            se.text += ev.delta;
            se.streaming = true;
          }
        } else {
          let entry = this._assistantEntries.get('main');
          if (!entry) {
            entry = { id: this.nextEntryId++, type: 'assistant', text: '', streaming: true, done: false };
            this.entries.push(entry);
            this._assistantEntries.set('main', entry);
          }
          entry.text += ev.delta;
        }
        break;
      }
      case 'assistant_end': {
        if (sub) {
          const se = this._subagents.get(scope.subagentId);
          if (se) {
            se.streaming = false;
            if ((ev.toolCalls && ev.toolCalls.length) || ev.aborted || ev.error) {
              if (se.text && !se.text.endsWith('\n')) se.text += '\n';
            }
          }
          break;
        }
        const entry = this._assistantEntries.get('main');
        if (!entry) break;
        if (ev.content && !entry.text) entry.text = ev.content;
        entry.streaming = false;
        entry.done = true;
        if (ev.aborted) {
          entry.aborted = true;
          entry.text = entry.text ? entry.text + '\n(中断)' : '(中断)';
        } else if (ev.error) {
          entry.error = true;
          if (!entry.text) entry.text = '(応答の受信に失敗しました)';
        } else if (!entry.text && !(ev.toolCalls && ev.toolCalls.length)) {
          entry.text = '(空の応答)';
        }
        if (!entry.text && ev.toolCalls && ev.toolCalls.length) {
          const idx = this.entries.indexOf(entry);
          if (idx !== -1) this.entries.splice(idx, 1);
        }
        this._assistantEntries.delete('main');
        break;
      }
      case 'subagent_start': {
        const entry = {
          id: this.nextEntryId++,
          type: 'subagent',
          subagentId: scope.subagentId,
          subagentType: ev.subagentType,
          description: ev.description,
          prompt: ev.prompt,
          text: '',
          streaming: true,
          status: 'running',
        };
        this.entries.push(entry);
        this._subagents.set(scope.subagentId, entry);
        break;
      }
      case 'subagent_end': {
        const entry = this._subagents.get(scope.subagentId);
        if (entry) {
          entry.streaming = false;
          entry.status = ev.aborted ? 'aborted' : ev.ok ? 'done' : 'error';
          entry.turns = ev.turns;
          if (!entry.text.trim() && ev.text) entry.text = ev.text;
          else if ((ev.ok === false || ev.aborted) && ev.text && !entry.text.includes(ev.text.trim())) {
            entry.text += (entry.text ? '\n' : '') + ev.text;
          }
        }
        break;
      }
      case 'tool_call': {
        const entry = {
          id: ev.id,
          type: 'tool',
          name: ev.name,
          summary: ev.summary || '',
          args: ev.args || {},
          status: 'running',
          result: null,
          preview: null,
          sub: sub ? { subagentType: scope.subagentType, description: scope.description } : null,
        };
        this.entries.push(entry);
        this._toolEntries.set(this._toolKey(ev), entry);
        break;
      }
      case 'tool_preview': {
        const entry = this._toolEntries.get(this._toolKey(ev));
        if (entry) entry.preview = ev.preview;
        break;
      }
      case 'tool_result': {
        const entry = this._toolEntries.get(this._toolKey(ev));
        if (entry) {
          entry.result = ev.result;
          entry.status = ev.aborted ? 'aborted' : ev.denied ? 'denied' : ev.ok === false ? 'error' : 'done';
          if (entry.preview && entry.status === 'running') entry.status = 'done';
        }
        break;
      }
      case 'permission_result': {
        if (!ev.auto) {
          const waiting = this._toolEntries.get(this._toolKey({ scope: ev.scope, id: ev.toolCallId }));
          if (waiting) {
            if (ev.decision === 'no') waiting.status = 'denied';
            else if (ev.decision === 'aborted') waiting.status = 'aborted';
            else if (waiting.status === 'waiting') waiting.status = 'running';
          }
        }
        if (!ev.auto && this.pendingPermission && this.pendingPermission.toolCallId === ev.toolCallId) {
          this.pendingPermission = null;
        }
        break;
      }
      case 'usage': {
        if (this._runTab) { this._runTab.usage = { ...ev.usage }; this._runTab.cost = ev.cost; }
        if (!this._runTab || this._runTab === this.activeTab) {
          this.usage = { ...ev.usage };
          this.cost = ev.cost;
        }
        break;
      }
      case 'compaction_start': {
        const entry = {
          id: this.nextEntryId++,
          type: 'info',
          kind: 'compaction',
          text: `${label}コンテキストを圧縮しています... (約 ${formatInt(ev.beforeTokens)} tokens / 上限 ${formatInt(ev.limit)}、${ev.messages} 件のメッセージを要約)`,
          streaming: true,
        };
        this.entries.push(entry);
        this._compactionEntry = entry;
        break;
      }
      case 'compaction_end': {
        const entry = this._compactionEntry;
        this._compactionEntry = null;
        if (ev.ok) {
          const text = `${label}コンテキストを圧縮しました: 約 ${formatInt(ev.beforeTokens)} → ${formatInt(ev.afterTokens)} tokens (${ev.summarizedMessages} 件のメッセージを要約)`;
          if (entry) {
            entry.text = text;
            entry.streaming = false;
            entry.kind = 'compaction-done';
          } else {
            this.entries.push({ id: this.nextEntryId++, type: 'info', kind: 'compaction-done', text });
          }
        } else {
          const text = ev.aborted
            ? `${label}コンテキスト圧縮を中断しました。`
            : `${label}コンテキスト圧縮に失敗しました: ${ev.error || '不明なエラー'}`;
          if (entry) {
            entry.text = text;
            entry.streaming = false;
            entry.kind = ev.aborted ? 'compaction' : 'error';
          } else {
            this.entries.push({ id: this.nextEntryId++, type: ev.aborted ? 'info' : 'error', kind: 'compaction', text });
          }
        }
        break;
      }
      case 'notice': {
        const text = label + ev.message;
        if (ev.level === 'error') this.entries.push({ id: this.nextEntryId++, type: 'error', kind: 'notice', text });
        else this.entries.push({ id: this.nextEntryId++, type: 'info', kind: 'notice', text });
        break;
      }
      case 'todos': {
        // Todo tool results are already displayed as tool entries; header updates via session.todos.
        break;
      }
      default:
        break;
    }
    this._notify();
  }

  // All slash commands for the palette: builtins, plugin commands, custom commands.
  commandList() {
    const list = COMMAND_DEFS.map((d) => ({ ...d, kind: 'builtin' }));
    const seen = new Set(list.map((d) => d.name));
    for (const [name, template] of Object.entries(this.pluginCommands || {})) {
      if (seen.has(name)) continue;
      seen.add(name);
      list.push({
        name,
        description: 'プラグインコマンド',
        argumentHint: '[args]',
        args: /\$(ARGUMENTS|[1-9])\b/.test(String(template || '')),
        kind: 'plugin',
      });
    }
    const custom = this.config && this.config.customCommands ? Array.from(this.config.customCommands.values()) : [];
    for (const c of custom) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      list.push({
        name: c.name,
        description: c.description || 'カスタムコマンド',
        argumentHint: c.argumentHint || '',
        args: Boolean(c.argumentHint) || /\$(ARGUMENTS|[1-9])\b/.test(String(c.template || '')),
        kind: 'custom',
      });
    }
    return list;
  }

  // ------------------------------------------------------------------ submit

  submit(text) {
    if (this.isBusy()) return false;
    const raw = String(text ?? '').trim();
    if (!raw) return false;
    if (raw.startsWith('/')) {
      this._handleSlash(raw);
      return true;
    }
    this.sendUserMessage(raw, raw);
    return true;
  }

  async sendUserMessage(displayText, promptText) {
    if (this.isBusy()) return;
    this.busy = true;
    this._runTab = this.activeTab;
    if (this.agent) this.agent.session = this._runTab.session;
    this.pendingPermission = null;
    this._compactionEntry = null;
    this._assistantEntries.clear();
    this._toolEntries.clear();
    this._subagents.clear();
    this.entries.push({ id: this.nextEntryId++, type: 'user', text: displayText });
    this._notify();
    try {
      await this.agent.run(promptText, { displayText });
    } catch (err) {
      if (isAbortError(err)) {
        this.entries.push({ id: this.nextEntryId++, type: 'info', kind: 'aborted', text: '中断しました。' });
      } else {
        const message = err && err.message ? err.message : String(err);
        const hint = hasJapanese(message)
          ? ''
          : '\nヒント: AMUBUFF_API_KEY / AMUBUFF_BASE_URL / AMUBUFF_MODEL の設定を確認してください（/help で設定例）。';
        this.entries.push({ id: this.nextEntryId++, type: 'error', kind: 'agent-error', text: `エラー: ${message}${hint}` });
      }
    } finally {
      const runTab = this._runTab;
      this.busy = false;
      this._runTab = null;
      this.pendingPermission = null;
      if (runTab) {
        runTab.usage = { ...runTab.session.usage };
        runTab.cost = this.agent.calculateCost(runTab.session.usage);
      }
      this.usage = { ...this.session.usage };
      this.cost = this.agent.calculateCost(this.session.usage);
      this._syncActiveTabUsage();
      this._notify();
    }
  }

  // ------------------------------------------------------------------ history rebuild

  rebuildEntries() {
    this.entries = [];
    this._toolEntries.clear();
    this._assistantEntries.clear();
    this._subagents.clear();
    const toolById = new Map();
    const summarizeArgs = (name, rawArgs) => {
      try {
        const args = rawArgs ? JSON.parse(rawArgs) : {};
        const desc = this.agent.registry.get(name);
        if (desc && typeof desc.summarize === 'function') {
          const s = String(desc.summarize(args) || '');
          if (s) return s;
        }
        return rawArgs ? String(rawArgs).slice(0, 100) : '';
      } catch {
        return rawArgs ? String(rawArgs).slice(0, 100) : '';
      }
    };
    for (const m of this.session.messages) {
      if (!m || !m.role) continue;
      if (m.role === 'user') {
        const text = contentText(m.content);
        if (text.startsWith('[Conversation summary')) {
          this.entries.push({ id: this.nextEntryId++, type: 'info', kind: 'summary', text });
        } else {
          this.entries.push({ id: this.nextEntryId++, type: 'user', text });
        }
      } else if (m.role === 'assistant') {
        const text = contentText(m.content);
        if (text.trim()) {
          this.entries.push({ id: this.nextEntryId++, type: 'assistant', text, streaming: false, done: true });
        }
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            const name = (tc.function && tc.function.name) || 'tool';
            const rawArgs = (tc.function && tc.function.arguments) || '';
            const entry = {
              id: tc.id || 'call_' + this.nextEntryId,
              type: 'tool',
              name,
              summary: summarizeArgs(name, rawArgs),
              status: 'done',
              result: '',
              preview: null,
              sub: null,
              fromHistory: true,
            };
            this.entries.push(entry);
            toolById.set(entry.id, entry);
          }
        }
      } else if (m.role === 'tool') {
        const entry = toolById.get(m.tool_call_id);
        const result = contentText(m.content);
        if (entry) {
          entry.result = result;
          entry.status = /^Error:/.test(result) ? 'error' : 'done';
        } else {
          this.entries.push({ id: this.nextEntryId++, type: 'tool', name: 'tool', summary: '', status: 'done', result, preview: null, sub: null, fromHistory: true });
        }
      }
    }
  }

  loadSession(session) {
    this.session = session;
    if (this.config.model) {
      session.model = this.config.model;
    } else if (session.model) {
      this.config.model = session.model;
    }
    this.agent.session = session;
    this.agent.resetRuntime();
    this.busy = false;
    this.commandBusy = false;
    this.pendingPermission = null;
    this._compactionEntry = null;
    this.usage = { ...session.usage };
    this.cost = this.agent.calculateCost(session.usage);
    this.rebuildEntries();
    this.entries.push({
      id: this.nextEntryId++,
      type: 'info',
      kind: 'resume',
      text: `セッションを再開しました: ${session.id} — ${session.title || '無題'} (${session.messages.length} messages, model: ${this.config.model || '未設定'})`,
    });
    this._notify();
  }

  // ------------------------------------------------------------- slash commands

  async _handleSlash(raw) {
    const m = raw.match(/^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (!m) {
      this.addError('コマンドの書式が不正です。/help を確認してください。');
      return;
    }
    const name = m[1];
    const args = (m[2] || '').trim();
    try {
      switch (name) {
        case 'help':
          return this._cmdHelp();
        case 'model':
          return await this._cmdModel(args);
        case 'clear':
          return this._cmdClear();
        case 'resume':
          return this._cmdResume(args);
        case 'cost':
          return this._cmdCost();
        case 'todos':
          return this.addInfo(formatTodos(this.session.todos), 'todos');
        case 'compact':
          return await this._cmdCompact();
        case 'update':
          return await this._cmdUpdate();
        case 'plan':
          return await this._cmdPlan(args);
        case 'memory':
          return this._cmdMemory(args);
        case 'skills':
          return this._cmdSkills(args);
        case 'profile':
          return this._cmdProfile(args);
        case 'export':
          return this._cmdExport(args);
        case 'exit':
        case 'quit':
          if (typeof this.onExit === 'function') this.onExit();
          return;
        default: {
          const pluginCmd = this.pluginCommands && this.pluginCommands[name];
          if (pluginCmd) {
            const expanded = expandCustomCommand(String(pluginCmd), args);
            await this.sendUserMessage(`/${name}${args ? ' ' + args : ''}`, expanded);
            return;
          }
          const custom = this.config.customCommands.get(name);
          if (custom) {
            const expanded = expandCustomCommand(custom.template, args);
            if (!expanded) {
              this.addError(`カスタムコマンド /${name} の展開結果が空です。`);
              return;
            }
            const display = `/${name}${args ? ' ' + args : ''}`;
            await this.sendUserMessage(display, expanded);
            return;
          }
          this.addError(`不明なコマンド: /${name}。/help で利用可能なコマンドを確認してください。`);
        }
      }
    } catch (err) {
      this.addError(`/${name} の実行中にエラー: ${err && err.message ? err.message : String(err)}`);
    }
  }


  async _cmdPlan(args) {
    const arg = (args || '').trim().toLowerCase();
    if (arg === 'approve' || arg === 'go') {
      if (!this.agent.planMode) {
        this.addInfo('プランモードではありません。/plan on で開始できます。', 'plan');
        return;
      }
      this.agent.planMode = false;
      this.addInfo('計画を承認しました。実行に移ります。', 'plan');
      await this.sendUserMessage('/plan approve', 'The plan above is approved. Execute it now, step by step, verifying as you go.');
      return;
    }
    if (arg === 'off') {
      this.agent.planMode = false;
      this.addInfo('プランモードを終了しました。', 'plan');
      return;
    }
    this.agent.planMode = true;
    this.addInfo('プランモード開始: 読み取り専用で調査して計画を出します。承認は /plan approve、終了は /plan off。', 'plan');
  }

  _memoryStore() {
    const { MemoryStore, defaultMemoryDir } = require('./memory');
    const store = new MemoryStore({ dir: this.config.memoryDir || defaultMemoryDir(this.config.env, this.config.home) });
    store.ensure();
    return store;
  }

  _cmdMemory(args) {
    const store = this._memoryStore();
    const arg = (args || '').trim();
    if (arg.startsWith('add ')) {
      store.appendLongTerm(arg.slice(4).trim());
      this.agent._memoryCache = undefined;
      this.addInfo('MEMORY.md に保存しました。', 'memory');
      return;
    }
    if (arg) {
      const hits = store.search(arg, { limit: 8 });
      this.addInfo(hits.length ? hits.map((h) => `[${h.source}] ${h.snippet}`).join('\n') : 'メモリに一致なし。', 'memory');
      return;
    }
    const text = store.readLongTerm();
    this.addInfo(text ? `MEMORY.md:\n${text.slice(0, 4000)}` : 'MEMORY.md は空です。/memory add <文> で保存できます。', 'memory');
  }

  _cmdSkills(args) {
    const store = this._memoryStore();
    const parts = (args || '').trim().split(/\s+/).filter(Boolean);
    if ((parts[0] === 'enable' || parts[0] === 'disable') && parts[1]) {
      store.setSkillEnabled(parts[1], parts[0] === 'enable');
      this.addInfo(`スキル ${parts[1]} を${parts[0] === 'enable' ? '有効化' : '無効化'}しました。`, 'skills');
      return;
    }
    const skills = store.listSkills();
    this.addInfo(
      skills.length
        ? skills.map((s) => `${s.enabled === false ? '(disabled) ' : ''}${s.name}: ${s.description || ''}`).join('\n')
        : '保存済みスキルはありません（skill_save ツールで保存できます）。',
      'skills'
    );
  }

  _cmdProfile(args) {
    const { loadProfiles, resolveProfile } = require('./profiles');
    const data = loadProfiles(this.config.cwd, { trustWorkspace: this.config.trustWorkspace });
    const name = (args || '').trim();
    if (!name) {
      const names = Object.keys(data.profiles || {});
      const current = this.agent.profile ? this.agent.profile.name : '(なし)';
      this.addInfo(
        `現在のプロファイル: ${current}\n定義済み: ${names.length ? names.join(', ') : '(なし。 .amubuff/profiles.json で定義)'}`,
        'profile'
      );
      return;
    }
    if (name === 'off' || name === 'none') {
      this.agent.profile = null;
      this.addInfo('プロファイルを解除しました。', 'profile');
      return;
    }
    const profile = resolveProfile(data, { name });
    if (!profile) {
      this.addError(`プロファイルが見つかりません: ${name}`);
      return;
    }
    this.agent.profile = profile;
    if (profile.model) {
      this.agent.setModel(profile.model);
      this.session.model = profile.model;
    }
    this.addInfo(`プロファイル切替: ${profile.name}${profile.readOnly ? '（読み取り専用）' : ''}${profile.model ? ' model=' + profile.model : ''}`, 'profile');
  }

  _cmdExport(args) {
    const fs = require('fs');
    const path = require('path');
    const { exportSession } = require('./pi');
    const target = (args || '').trim() || path.join(this.config.cwd, `amubuff-session-${this.session.id}.jsonl`);
    const abs = path.isAbsolute(target) ? target : path.join(this.config.cwd, target);
    fs.writeFileSync(abs, exportSession(this.session), 'utf8');
    this.addInfo(`セッションを書き出しました: ${abs}（pi形式JSONL、実機互換は未検証）`, 'export');
  }

  _cmdHelp() {
    const custom = Array.from(this.config.customCommands.values());
    const lines = [
      'スラッシュコマンド:（入力欄で / を打つとコマンドパレットが開き、検索・↑↓・クリックで選べます）',
      '  /help              このヘルプを表示',
      '  /model             モデル選択ピッカーを開く（検索・↑↓・クリック、Escで取消）',
      '  /model <model-id>  モデルを変更（.amubuff/settings.json に保存）',
      '  /clear             会話をクリアして新しいセッションを開始',
      '  /resume            保存済みセッション一覧を表示',
      '  /resume <番号|ID|latest>  セッションを再開',
      '  /cost              トークン使用量と推定コストを表示',
      '  /todos             Todo リストを表示',
      '  /compact           会話履歴を今すぐ要約して圧縮',
      '  /update            amubuff 本体を最新版に更新（git pull --ff-only）',
      '  /plan [on|off|approve]  プランモード切替。approve で計画を実行に移す',
      '  /memory [検索語]   永続メモリ表示・検索。/memory add <文> で保存',
      '  /skills            保存済みスキル一覧。/skills enable|disable <名前>',
      '  /profile [名前]    プロファイル表示・切替（.amubuff/profiles.json）',
      '  /export [path]     セッションを pi 形式 JSONL で書き出し',
      '  /exit, /quit       終了',
    ];
    if (custom.length) {
      lines.push('', 'カスタムコマンド (.amubuff/commands/*.md):');
      for (const c of custom) {
        lines.push(`  /${c.name}${c.argumentHint ? ' ' + c.argumentHint : ' <args>'}  ${c.description}`);
      }
    }
    lines.push(
      '',
      'キー操作:',
      '  Enter          送信',
      '  Shift+Enter    改行（CSI-u 対応ターミナル。未対応環境では Ctrl+J または Alt+Enter でも改行）',
      '  Ctrl+C         実行中の処理を中断。待機中にもう一度押すと終了',
      '  ↑ / ↓          入力履歴（複数行入力中はカーソル移動）',
      '  PageUp/PageDown / マウスホイール  ログをスクロール',
      '  Ctrl+T         新規タブ / Ctrl+W タブを閉じる',
      '  Ctrl+Tab / Ctrl+Shift+Tab  次/前のタブ（端末により Alt+←/→ でも可）',
      '  Alt+1..9       番号でタブ切替（タブバーをクリックでも可）',
      '  権限確認中      y = 許可 / n = 拒否 / a = このカテゴリを以降ずっと許可',
      '',
      'モックモードの入力例: read package.json / write out.txt hello / edit out.txt hello => bye / bash echo hi / glob **/*.js / explore',
      '環境変数: AMUBUFF_API_KEY, AMUBUFF_BASE_URL, AMUBUFF_MODEL（詳細は README）'
    );
    this.addInfo(lines.join('\n'), 'help');
  }

  async _cmdModel(args) {
    if (!args) {
      if (this.busy || this.commandBusy) return;
      this.busy = true;
      this._notify();
      try {
        const models = await this.agent.listModels({ force: !this.agent.catalogLoaded });
        if (typeof this.onModelPicker === 'function') {
          this.onModelPicker(models);
          return;
        }
        const lines = [`利用可能なモデル (${models.length}):`];
        const maxShow = 60;
        for (const m of models.slice(0, maxShow)) {
          const mark = m.id === this.config.model ? '*' : ' ';
          let line = `${mark} ${m.id}`;
          if (m.contextLength) line += `  [${formatTokens(m.contextLength)} ctx]`;
          const price = this.agent._pricingFor(m.id);
          if (price) line += `  $${price.input}/$${price.output} per 1M`;
          lines.push(line);
        }
        if (models.length > maxShow) {
          lines.push(`... 他 ${models.length - maxShow} 件。 /model <model-id> で直接指定できます。`);
        }
        lines.push('', '変更: /model <model-id>');
        this.entries.push({ id: this.nextEntryId++, type: 'info', kind: 'models', text: lines.join('\n') });
      } catch (err) {
        this.entries.push({ id: this.nextEntryId++, type: 'error', kind: 'model-error', text: `モデル一覧の取得に失敗しました: ${err.message}` });
      } finally {
        this.busy = false;
        this._notify();
      }
      return;
    }
    this.setModel(args);
  }

  _cmdClear() {
    if (this.busy) return;
    this.session = this.store.create({ model: this.config.model });
    this.agent.session = this.session;
    this.agent.resetRuntime();
    this.pendingPermission = null;
    this._compactionEntry = null;
    this._assistantEntries.clear();
    this._toolEntries.clear();
    this._subagents.clear();
    this.usage = { ...this.session.usage };
    this.cost = this.agent.calculateCost(this.session.usage);
    this.entries = [{ id: this.nextEntryId++, type: 'logo', kind: 'logo', text: LOGO_LINES.join('\n') }];
    try {
      this.store.save(this.session);
    } catch {
      // reported by agent on next save
    }
    this.entries.push({
      id: this.nextEntryId++,
      type: 'info',
      kind: 'clear',
      text: `会話をクリアしました。新しいセッション: ${this.session.id}`,
    });
    this._notify();
  }

  _cmdResume(args) {
    if (this.busy) return;
    if (!args) {
      const all = this.store.list();
      if (!all.length) {
        this.addInfo('保存されたセッションはありません。', 'resume-list');
        return;
      }
      const lines = [`保存済みセッション (${all.length}):`];
      all.slice(0, 15).forEach((s, i) => {
        const mark = s.id === this.session.id ? '*' : ' ';
        const when = s.updatedAt ? s.updatedAt.replace('T', ' ').slice(0, 19) : '?';
        lines.push(`${mark} ${i + 1}. ${s.id}  ${when}  ${s.model || '-'}  ${s.messageCount} msg  ${s.title}`);
      });
      if (all.length > 15) lines.push(`... 他 ${all.length - 15} 件。/resume <ID>`);
      lines.push('', '再開: /resume <番号|ID|IDの先頭|latest>');
      this.addInfo(lines.join('\n'), 'resume-list');
      return;
    }
    const all = this.store.list();
    let target;
    if (args === 'latest') {
      target = this.store.latest();
    } else if (/^\d+$/.test(args)) {
      const idx = Number(args);
      if (idx < 1 || idx > all.length) throw new Error(`セッション番号が範囲外です (1-${all.length})`);
      target = this.store.load(all[idx - 1].id);
    } else {
      target = this.store.load(args);
    }
    if (!target) throw new Error('再開できるセッションがありません');
    this.loadSession(target);
  }

  _cmdCost() {
    const u = this.usage;
    const c = this.cost || this.agent.calculateCost(u);
    const price = this.agent._pricingFor(this.config.model);
    const lines = [
      `トークン使用量 — モデル: ${this.config.model || '未設定'}`,
      `  入力: ${formatInt(u.inputTokens)} tokens（うちキャッシュヒット: ${formatInt(u.cacheReadTokens)}）`,
      `  出力: ${formatInt(u.outputTokens)} tokens`,
      `  合計: ${formatInt(u.totalTokens)} tokens`,
      `  API呼び出し: ${formatInt(u.calls)} 回`,
    ];
    if (u.estimated) lines.push('  ※ 一部または全部のトークン数は、プロバイダが usage を返さなかったため概算です。');
    if (c.amount === null) {
      lines.push('', '推定コスト: 算出できません（料金情報がありません）。');
      lines.push('  AMUBUFF_INPUT_PRICE と AMUBUFF_OUTPUT_PRICE に 100万トークンあたりのUSD単価を設定すると算出されます。');
    } else {
      lines.push('', `推定コスト: ${formatCost(c.amount)} (入力 ${formatCost(c.inputCost)} + 出力 ${formatCost(c.outputCost)})`);
      lines.push(`  単価: ${formatPrice(c.pricing)}`);
      lines.push('  ※ 概算です。実際の請求額はプロバイダの料金ページ・請求書で確認してください。');
    }
    if (this.session.compactions) lines.push('', `コンテキスト圧縮: ${this.session.compactions} 回`);
    lines.push(`セッション: ${this.session.id} (${this.session.messages.length} messages)`);
    this.addInfo(lines.join('\n'), 'cost');
  }

  async _cmdCompact() {
    if (this.busy || this.commandBusy) return;
    if (!this.session.messages.length) {
      this.addInfo('圧縮する会話履歴がありません。', 'compaction');
      return;
    }
    this.busy = true;
    this.pendingPermission = null;
    this._notify();
    try {
      const res = await this.agent.compactNow();
      if (res && res.compacted === false && res.reason) this.addInfo(res.reason, 'compaction');
    } catch (err) {
      if (isAbortError(err)) this.addInfo('コンテキスト圧縮を中断しました。', 'compaction');
      else this.addError(`コンテキスト圧縮に失敗しました: ${err.message}`);
    } finally {
      this.busy = false;
      this.pendingPermission = null;
      this.usage = { ...this.session.usage };
      this.cost = this.agent.calculateCost(this.session.usage);
      this._notify();
    }
  }

  async _cmdUpdate() {
    if (this.busy || this.commandBusy) return;
    this.commandBusy = true;
    this.addInfo('amubuff の更新を確認しています… (git pull --ff-only)', 'update');
    try {
      const res = await this._updateRunner();
      if (!res.ok) {
        if (res.reason === 'not-git') {
          this.addError(
            `更新できません: インストール先 (${res.root}) が git リポジトリではありません。\n` +
              'git clone したフォルダで npm link した形だと /update が使えます。手動で最新版を入れ直してください。'
          );
        } else if (res.reason === 'git-not-found') {
          this.addError('更新できません: git コマンドが見つかりません。git をインストールしてください。');
        } else {
          this.addError(
            '更新に失敗しました。ローカルの変更や分岐があると --ff-only では取り込めません。' +
              (res.output ? `\n${res.output}` : '')
          );
        }
        return;
      }
      if (!res.updated) {
        this.addInfo(
          `すでに最新版です。${res.after ? ` (${res.after.slice(0, 7)})` : ''}` +
            (res.output ? `\n${res.output}` : ''),
          'update'
        );
        return;
      }
      const from = res.before ? res.before.slice(0, 7) : '?';
      const to = res.after ? res.after.slice(0, 7) : '?';
      this.addInfo(
        `amubuff を更新しました: ${from} → ${to}` +
          (res.output ? `\n${res.output}` : '') +
          '\n新しいコードを反映するには amubuff を再起動してください（会話は --continue で再開できます）。',
        'update'
      );
    } catch (err) {
      this.addError(`更新中にエラー: ${err && err.message ? err.message : String(err)}`);
    } finally {
      this.commandBusy = false;
      this._notify();
    }
  }

  dispose() {
    try {
      this.agent.dispose();
    } catch {
      // ignore
    }
    if (this.mcp) {
      try {
        this.mcp.stop();
      } catch {
        // ignore
      }
    }
  }
}

module.exports = {
  App,
  LOGO_LINES,
  LOGO_SMALL,
  BUILTIN_COMMANDS,
  COMMAND_DEFS,
  formatInt,
  formatTokens,
  formatCost,
  formatPrice,
  PRICE_SOURCE_LABELS,
};
