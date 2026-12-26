'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { generateDiff } = require('./diff');
const { compileGlob, matchGlob, walkFiles, isProbablyBinary, formatBytes, isSecretPath, isInsideDir, createScanFilter } = require('./glob');

const MAX_READ_LIMIT = 2000;
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_GREP_MATCHES = 200;
const MAX_GLOB_RESULTS = 200;
const MAX_GLOB_SCAN = 50000;

function truncateMiddle(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const marker = `\n... [${s.length - max} characters omitted] ...\n`;
  if (max <= marker.length + 16) return s.slice(0, Math.max(0, max));
  const remaining = max - marker.length;
  const head = Math.floor(remaining * 0.6);
  const tail = remaining - head;
  return s.slice(0, head) + marker + s.slice(s.length - tail);
}

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Resolve a tool path and enforce the workspace boundary. Symlinks are
// followed for the existing portion so a link inside the workspace cannot
// smuggle reads/writes outside it. Pass { allowOutside: true } only when
// the user explicitly opted in (AMUBUFF_ALLOW_OUTSIDE_WORKSPACE=1).
function resolveToolPath(cwd, p, options = {}) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('path is required');
  const root = path.resolve(cwd);
  const abs = path.resolve(root, expandHome(p.trim()));
  if (options.allowOutside) return abs;
  if (!isInsideDir(root, abs)) {
    throw new Error(`Path is outside the workspace: ${p.trim()} (set AMUBUFF_ALLOW_OUTSIDE_WORKSPACE=1 to allow)`);
  }
  // Dangling-symlink check: realpath fails on a link whose target does
  // not exist yet, so the ancestor walk below would wave it through and
  // a later write would create the target outside the workspace. Walk
  // every component with lstat; any symlink component (dangling or not)
  // must resolve, lexically, to a target inside the workspace.
  {
    let realRoot = root;
    try { realRoot = fs.realpathSync(root); } catch { /* keep lexical */ }
    const relParts = path.relative(root, abs).split(path.sep).filter(Boolean);
    let cur = root;
    for (const part of relParts) {
      cur = path.join(cur, part);
      // Follow the whole symlink chain at this component: a link to an
      // in-workspace link that itself points outside (dangling or not)
      // must not slip through.
      for (let depth = 0; depth < 40; depth++) {
        let st;
        try { st = fs.lstatSync(cur); } catch { break; } // rest does not exist yet
        if (!st.isSymbolicLink()) break;
        let target;
        try { target = fs.readlinkSync(cur); } catch { break; }
        const targetAbs = path.resolve(path.dirname(cur), target);
        // Compare against both the lexical and real workspace root: the
        // target may be spelled through either.
        if (!isInsideDir(root, targetAbs) && !isInsideDir(realRoot, targetAbs)) {
          throw new Error(`Path escapes the workspace through a symlink: ${p.trim()}`);
        }
        cur = targetAbs;
      }
    }
  }
  // Symlink check on the deepest existing ancestor.
  let probe = abs;
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      let realRoot = root;
      try { realRoot = fs.realpathSync(root); } catch { /* keep lexical */ }
      if (!isInsideDir(realRoot, real)) {
        throw new Error(`Path escapes the workspace through a symlink: ${p.trim()}`);
      }
      break;
    } catch (err) {
      if (err && /escapes the workspace/.test(err.message)) throw err;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return abs;
}

function pathOptions(ctx) {
  return { allowOutside: Boolean(ctx && ctx.config && ctx.config.allowOutsideWorkspace) };
}

function assertNotSecret(abs, rel) {
  if (isSecretPath(abs)) throw new Error(`Refusing to read a secret-looking file: ${rel}`);
  // A dangling symlink has no realpath; check its lexical target so a
  // write through it cannot create e.g. .env under an innocuous name.
  try {
    let cur = abs;
    for (let depth = 0; depth < 40 && fs.lstatSync(cur).isSymbolicLink(); depth++) {
      cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
      if (isSecretPath(cur)) {
        throw new Error(`Refusing to read a secret-looking file: ${rel}`);
      }
    }
  } catch (err) {
    if (err && /secret-looking/.test(err.message)) throw err;
  }
  // A symlink with an innocuous name must not smuggle in a secret file:
  // check the real target too, not just the lexical path.
  try {
    if (isSecretPath(fs.realpathSync(abs))) {
      throw new Error(`Refusing to read a secret-looking file: ${rel}`);
    }
  } catch (err) {
    if (err && /secret-looking/.test(err.message)) throw err;
    // Missing file: the caller's own stat reports it.
  }
}

function toDisplayPath(cwd, abs) {
  const rel = path.relative(cwd, abs);
  if (rel === '') return '.';
  if (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return abs.split(path.sep).join('/');
}

function requireString(args, key, { allowEmpty = false } = {}) {
  const value = args ? args[key] : undefined;
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw new Error(`${key} is required and must be a string`);
  }
  return value;
}

function optionalString(args, key) {
  const value = args ? args[key] : undefined;
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  return value;
}

function countLines(text) {
  if (text === '') return 0;
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

function formatTodos(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return 'No todos.';
  const marks = { pending: '[ ]', in_progress: '[~]', completed: '[x]' };
  return todos
    .map((t, i) => `${marks[t.status] || '[ ]'} ${i + 1}. ${t.content}${t.priority ? ` (${t.priority})` : ''}`)
    .join('\n');
}

function normalizeTodos(input) {
  if (!Array.isArray(input)) throw new Error('todos must be an array');
  if (input.length > 100) throw new Error('todos must contain 100 items or fewer');
  return input.map((item, i) => {
    if (!item || typeof item !== 'object') throw new Error(`todos[${i}] must be an object`);
    const content = String(item.content ?? '').trim();
    if (!content) throw new Error(`todos[${i}].content is required`);
    let status = String(item.status ?? 'pending').toLowerCase().replace(/[\s-]/g, '_');
    if (status === 'inprogress' || status === 'doing') status = 'in_progress';
    if (status === 'done' || status === 'complete') status = 'completed';
    if (!['pending', 'in_progress', 'completed'].includes(status)) status = 'pending';
    const out = { content, status };
    if (item.priority && ['high', 'medium', 'low'].includes(String(item.priority).toLowerCase())) {
      out.priority = String(item.priority).toLowerCase();
    }
    return out;
  });
}

function normalizeEditArgs(raw) {
  const args = { ...(raw || {}) };
  if (args.path === undefined && args.file_path !== undefined) args.path = args.file_path;
  if (args.old_string === undefined && args.oldString !== undefined) args.old_string = args.oldString;
  if (args.new_string === undefined && args.newString !== undefined) args.new_string = args.newString;
  if (args.replace_all === undefined && args.replaceAll !== undefined) args.replace_all = args.replaceAll;
  return args;
}

function computeEdit(cwd, rawArgs, options) {
  const args = normalizeEditArgs(rawArgs);
  const abs = resolveToolPath(cwd, requireString(args, 'path'), options);
  assertNotSecret(abs, toDisplayPath(cwd, abs));
  const oldString = requireString(args, 'old_string');
  const newString = requireString(args, 'new_string', { allowEmpty: true });
  const replaceAll = args.replace_all === true || args.replace_all === 'true';
  if (oldString === newString) throw new Error('old_string and new_string are identical; nothing to change');
  let oldContent;
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error('not a regular file');
    oldContent = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new Error(`File not found: ${toDisplayPath(cwd, abs)}`);
    throw new Error(`Cannot read ${toDisplayPath(cwd, abs)}: ${err.message}`);
  }
  const parts = oldContent.split(oldString);
  const count = parts.length - 1;
  if (count === 0) {
    throw new Error(`old_string was not found in ${toDisplayPath(cwd, abs)}. Read the file again and copy the exact text.`);
  }
  if (!replaceAll && count > 1) {
    throw new Error(
      `old_string matched ${count} times in ${toDisplayPath(cwd, abs)}. Include more surrounding context to make it unique, or set replace_all=true.`
    );
  }
  const newContent = replaceAll ? parts.join(newString) : oldContent.replace(oldString, () => newString);
  const rel = toDisplayPath(cwd, abs);
  const diff = generateDiff(oldContent, newContent, rel);
  return { abs, rel, oldContent, newContent, diff, count, replaceAll, args };
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function shellForPlatform() {
  if (process.platform === 'win32') return { shell: process.env.ComSpec || 'cmd.exe', argsFor: (cmd) => ['/d', '/s', '/c', cmd] };
  const candidates = [process.env.SHELL, '/bin/bash', '/usr/bin/bash', '/bin/sh'].filter(Boolean);
  for (const c of candidates) {
    if (c.startsWith('/') && isExecutable(c)) return { shell: c, argsFor: (cmd) => ['-c', cmd] };
  }
  return { shell: '/bin/sh', argsFor: (cmd) => ['-c', cmd] };
}

function killTree(child, signal) {
  if (!child || child.killed) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already gone.
    }
  }
}

function runBash(command, { cwd, timeoutMs, signal, maxOutputChars, argv = null }) {
  return new Promise((resolve, reject) => {
    const { shell, argsFor } = shellForPlatform();
    const detached = process.platform !== 'win32';
    let child;
    try {
      child = spawn(argv ? argv.file : shell, argv ? argv.args : argsFor(command), {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached,
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    const cap = 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let overflow = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const terminate = () => {
      killTree(child, 'SIGTERM');
      killTimer = setTimeout(() => killTree(child, 'SIGKILL'), 750);
      if (killTimer.unref) killTimer.unref();
    };
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.stdout.on('data', (chunk) => {
      if (stdout.length < cap) stdout += chunk.toString('utf8');
      else overflow = true;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < cap) stderr += chunk.toString('utf8');
      else overflow = true;
    });
    child.on('error', (err) => finish(reject, new Error(`Failed to start shell (${shell}): ${err.message}`)));
    child.on('close', (code, sig) => {
      let out = `exit code: ${code === null ? `signal ${sig || 'unknown'}` : code}`;
      if (timedOut) out += ` (timed out after ${timeoutMs} ms)`;
      if (aborted) out += ' (aborted)';
      if (stdout.trim()) out += `\n\nstdout:\n${stdout.replace(/\s+$/, '')}`;
      if (stderr.trim()) out += `\n\nstderr:\n${stderr.replace(/\s+$/, '')}`;
      if (!stdout.trim() && !stderr.trim()) out += '\n(no output)';
      if (overflow) out += '\n\n[output exceeded 1 MiB and was truncated]';
      finish(resolve, truncateMiddle(out, maxOutputChars));
    });
  });
}


// After write/edit: syntax-check the file and optionally run a verify command.
async function verifyAfterEdit(ctx, abs) {
  if (!ctx.config || ctx.config.autoVerify === false) return '';
  const notes = [];
  const ext = path.extname(abs).toLowerCase();
  try {
    if (ext === '.json') {
      JSON.parse(fs.readFileSync(abs, 'utf8'));
      notes.push('verify: JSON OK');
    } else if (['.js', '.mjs', '.cjs'].includes(ext)) {
      // execFile with an argv array: the file name never reaches a shell,
      // so a crafted name cannot inject commands.
      const out = await new Promise((resolve) => {
        execFile(process.execPath, ['--check', abs], { cwd: ctx.cwd, timeout: 30000, signal: ctx.signal }, (err, stdout, stderr) => {
          resolve(err ? `exit code: ${err.code ?? 1}\n${stderr || stdout || err.message}` : 'exit code: 0');
        });
      });
      notes.push(out.startsWith('exit code: 0') ? 'verify: node --check OK' : `verify: node --check FAILED\n${truncateMiddle(out, 4000)}`);
    }
  } catch (err) {
    notes.push(`verify: FAILED (${err.message})`);
  }
  if (ctx.config.verifyCmd) {
    // A verify command is a shell command: it needs the same bash-category
    // approval as the bash tool, not just the write approval.
    let allowed = false;
    if (typeof ctx.askPermission === 'function') {
      const decision = await ctx.askPermission({
        category: 'bash', tool: 'verify', args: { command: ctx.config.verifyCmd },
        summary: ctx.config.verifyCmd, preview: null, toolCallId: null,
      });
      allowed = decision === 'yes' || decision === 'always';
    }
    if (!allowed) {
      notes.push('verify command skipped: bash permission not granted');
      return notes.length ? '\n' + notes.join('\n') : '';
    }
    const out = await runBash(ctx.config.verifyCmd, {
      cwd: ctx.cwd, timeoutMs: ctx.config.bashTimeoutMs, signal: ctx.signal,
      maxOutputChars: ctx.config.toolOutputChars,
    });
    notes.push(`verify command (${ctx.config.verifyCmd}):\n${out}`);
  }
  return notes.length ? '\n' + notes.join('\n') : '';
}

function memoryStoreFor(ctx) {
  const { MemoryStore, defaultMemoryDir } = require('./memory');
  const dir = (ctx.config && ctx.config.memoryDir) || defaultMemoryDir(ctx.config && ctx.config.env, ctx.config && ctx.config.home);
  const store = new MemoryStore({ dir });
  store.ensure();
  return store;
}

function buildBuiltinDescriptors() {
  const descriptors = {};

  descriptors.read = {
    name: 'read',
    category: null,
    description:
      'Read a text file from the workspace. Output lines are numbered. Use offset (1-based line number) and limit for large files. Always read a file before editing it.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, absolute or relative to the workspace' },
        offset: { type: 'integer', description: '1-based line number to start reading from', minimum: 1 },
        limit: { type: 'integer', description: 'Maximum number of lines to return (default 2000)', minimum: 1, maximum: MAX_READ_LIMIT },
      },
      required: ['path'],
    },
    normalizeArgs(raw) {
      const args = { ...(raw || {}) };
      if (args.path === undefined && args.file_path !== undefined) args.path = args.file_path;
      return args;
    },
    summarize(args) {
      const a = args || {};
      let s = String(a.path ?? '?');
      if (a.offset) s += ` from line ${a.offset}`;
      if (a.limit) s += ` limit ${a.limit}`;
      return s;
    },
    async execute(rawArgs, ctx) {
      const args = this.normalizeArgs(rawArgs);
      const abs = resolveToolPath(ctx.cwd, requireString(args, 'path'), pathOptions(ctx));
      const rel = toDisplayPath(ctx.cwd, abs);
      assertNotSecret(abs, rel);
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        throw new Error(`File not found: ${rel}`);
      }
      if (stat.isDirectory()) throw new Error(`${rel} is a directory. Use glob or grep to list files.`);
      if (!stat.isFile()) throw new Error(`${rel} is not a regular file`);
      if (stat.size > MAX_READ_BYTES) {
        throw new Error(`${rel} is too large to read (${formatBytes(stat.size)}; limit ${formatBytes(MAX_READ_BYTES)}). Use grep or bash instead.`);
      }
      const buf = fs.readFileSync(abs);
      if (isProbablyBinary(buf)) throw new Error(`${rel} appears to be a binary file and cannot be read as text`);
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/);
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
      if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return `${rel} is empty (0 lines).`;
      const offset = Math.max(1, Number.isFinite(Number(args.offset)) ? Math.floor(Number(args.offset)) : 1);
      const limit = Math.min(MAX_READ_LIMIT, Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : MAX_READ_LIMIT));
      if (offset > lines.length) throw new Error(`offset ${offset} is beyond the end of ${rel} (${lines.length} lines)`);
      const end = Math.min(lines.length, offset + limit - 1);
      const width = String(end).length;
      const out = [];
      for (let i = offset; i <= end; i++) {
        out.push(`${String(i).padStart(width, ' ')}| ${lines[i - 1]}`);
      }
      let result = out.join('\n');
      if (end < lines.length) {
        result += `\n\n[showing lines ${offset}-${end} of ${lines.length}; use offset=${end + 1} to read more]`;
      }
      return truncateMiddle(result, ctx.config.toolOutputChars);
    },
  };

  descriptors.write = {
    name: 'write',
    category: 'write',
    description:
      'Create a new file or completely overwrite an existing file with the given content. Parent directories are created automatically. For partial changes to an existing file, prefer edit.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, absolute or relative to the workspace' },
        content: { type: 'string', description: 'Full content to write' },
      },
      required: ['path', 'content'],
    },
    normalizeArgs(raw) {
      const args = { ...(raw || {}) };
      if (args.path === undefined && args.file_path !== undefined) args.path = args.file_path;
      if (args.content === undefined && args.contents !== undefined) args.content = args.contents;
      return args;
    },
    summarize(args) {
      const a = args || {};
      const content = typeof a.content === 'string' ? a.content : '';
      return `${a.path ?? '?'} (${countLines(content)} lines, ${formatBytes(Buffer.byteLength(content, 'utf8'))})`;
    },
    async prepare(rawArgs, ctx) {
      const args = this.normalizeArgs(rawArgs);
      const abs = resolveToolPath(ctx.cwd, requireString(args, 'path'), pathOptions(ctx));
      const content = requireString(args, 'content', { allowEmpty: true });
      const rel = toDisplayPath(ctx.cwd, abs);
      assertNotSecret(abs, rel);
      let old = null;
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new Error(`${rel} is a directory`);
        if (!st.isFile()) throw new Error(`${rel} is not a regular file`);
        old = fs.readFileSync(abs, 'utf8');
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
      const diff = generateDiff(old, content, rel);
      const preview = {
        kind: 'write',
        title: old === null ? `write (new file) ${rel}` : `write (overwrite) ${rel}`,
        diff: diff.changed ? diff.text : '',
        additions: diff.additions,
        deletions: diff.deletions,
        note: diff.changed ? '' : '内容に変更はありません（同じ内容で上書きします）',
        truncated: diff.truncated,
        newFile: old === null,
      };
      return preview;
    },
    async execute(rawArgs, ctx) {
      const args = this.normalizeArgs(rawArgs);
      const abs = resolveToolPath(ctx.cwd, requireString(args, 'path'), pathOptions(ctx));
      const content = requireString(args, 'content', { allowEmpty: true });
      const rel = toDisplayPath(ctx.cwd, abs);
      assertNotSecret(abs, rel);
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new Error(`${rel} is a directory`);
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      return `Wrote ${rel} (${countLines(content)} lines, ${formatBytes(Buffer.byteLength(content, 'utf8'))}).` + (await verifyAfterEdit(ctx, abs));
    },
  };

  descriptors.edit = {
    name: 'edit',
    category: 'write',
    description:
      'Replace an exact string in an existing file. old_string must match exactly once unless replace_all is true. The user is shown a diff preview and must approve before the file is changed. Read the file first.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, absolute or relative to the workspace' },
        old_string: { type: 'string', description: 'Exact text to replace (include enough context to be unique)' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    normalizeArgs: normalizeEditArgs,
    summarize(rawArgs) {
      const a = normalizeEditArgs(rawArgs);
      return `${a.path ?? '?'}${a.replace_all ? ' (replace all)' : ''}`;
    },
    async prepare(rawArgs, ctx) {
      const computed = computeEdit(ctx.cwd, rawArgs, pathOptions(ctx));
      return {
        kind: 'edit',
        title: `edit ${computed.rel}`,
        diff: computed.diff.text,
        additions: computed.diff.additions,
        deletions: computed.diff.deletions,
        truncated: computed.diff.truncated,
        path: computed.rel,
      };
    },
    async execute(rawArgs, ctx) {
      const computed = computeEdit(ctx.cwd, rawArgs, pathOptions(ctx));
      fs.writeFileSync(computed.abs, computed.newContent, 'utf8');
      return `Edited ${computed.rel} (+${computed.diff.additions} -${computed.diff.deletions} lines).` + (await verifyAfterEdit(ctx, computed.abs));
    },
  };

  descriptors.bash = {
    name: 'bash',
    category: 'bash',
    description:
      'Execute a shell command in the workspace directory (non-interactive; stdin is closed). Returns exit code, stdout and stderr. Use for builds, tests, git, listing and other terminal commands. Commands time out after the configured limit. The user must approve each command unless they choose "always".',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        timeout: { type: 'integer', description: 'Optional timeout in milliseconds (bounded by the configured maximum)', minimum: 1000 },
      },
      required: ['command'],
    },
    normalizeArgs(raw) {
      const args = { ...(raw || {}) };
      if (args.command === undefined && args.cmd !== undefined) args.command = args.cmd;
      return args;
    },
    summarize(rawArgs) {
      const a = rawArgs || {};
      const cmd = String(a.command ?? a.cmd ?? '').replace(/\s+/g, ' ').trim();
      return cmd.length > 120 ? cmd.slice(0, 117) + '...' : cmd || '?';
    },
    async execute(rawArgs, ctx) {
      const args = this.normalizeArgs(rawArgs);
      const command = requireString(args, 'command').trim();
      if (!command) throw new Error('command is required');
      let timeoutMs = ctx.config.bashTimeoutMs;
      if (Number.isFinite(Number(args.timeout))) {
        timeoutMs = Math.min(timeoutMs, Math.max(1000, Math.floor(Number(args.timeout))));
      }
      let argv = null;
      try {
        const { resolveSandbox, wrapCommand } = require('./sandbox');
        const sandbox = resolveSandbox(ctx.config.env || process.env);
        if (sandbox && sandbox.error) throw new Error(sandbox.error);
        argv = sandbox ? wrapCommand(command, sandbox, ctx.cwd) : null;
      } catch (err) {
        if (!/Cannot find module/.test(err.message)) throw err;
      }
      return runBash(command, {
        cwd: ctx.cwd,
        timeoutMs,
        signal: ctx.signal,
        maxOutputChars: ctx.config.toolOutputChars,
        argv,
      });
    },
  };

  descriptors.grep = {
    name: 'grep',
    category: null,
    description:
      'Search text files in the workspace with a JavaScript regular expression. Skips .git, node_modules, .amubuff and binary files. Returns up to 200 matches as path:line:text. Use include (glob like "*.js") to filter files.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for (JavaScript syntax)' },
        path: { type: 'string', description: 'Optional file or directory to search (default: workspace root)' },
        include: { type: 'string', description: 'Optional glob filter for file paths, e.g. "*.ts" or "src/**/*.js"' },
      },
      required: ['pattern'],
    },
    normalizeArgs(raw) {
      const args = { ...(raw || {}) };
      if (args.pattern === undefined && args.query !== undefined) args.pattern = args.query;
      return args;
    },
    summarize(rawArgs) {
      const a = rawArgs || {};
      return `/${a.pattern ?? a.query ?? '?'}/${a.include ? ` in ${a.include}` : ''}${a.path ? ` @ ${a.path}` : ''}`;
    },
    async execute(rawArgs, ctx) {
      const args = this.normalizeArgs(rawArgs);
      const pattern = requireString(args, 'pattern');
      let regex;
      try {
        regex = new RegExp(pattern);
      } catch (err) {
        throw new Error(`Invalid regular expression: ${err.message}`);
      }
      const include = optionalString(args, 'include');
      const includeCompiled = include ? compileGlob(include) : null;
      const targetAbs = args.path ? resolveToolPath(ctx.cwd, args.path, pathOptions(ctx)) : ctx.cwd;
      let stat;
      try {
        stat = fs.statSync(targetAbs);
      } catch {
        throw new Error(`Path not found: ${toDisplayPath(ctx.cwd, targetAbs)}`);
      }

      let candidates;
      if (stat.isFile()) {
        assertNotSecret(targetAbs, toDisplayPath(ctx.cwd, targetAbs));
        candidates = [{ rel: path.basename(targetAbs), abs: targetAbs }];
        if (includeCompiled && !matchGlob(candidates[0].rel, includeCompiled)) candidates = [];
      } else if (stat.isDirectory()) {
        const walked = walkFiles(targetAbs, { maxFiles: 100000 });
        // Every candidate gets the read tool's boundary + secret checks,
        // symlink target included (walkFiles lists symlinked files).
        const scannable = createScanFilter(ctx.cwd, pathOptions(ctx));
        candidates = [];
        for (const rel of walked.files) {
          if (!scannable(path.join(targetAbs, rel))) continue;
          if (includeCompiled && !matchGlob(rel, includeCompiled)) continue;
          candidates.push({ rel, abs: path.join(targetAbs, rel) });
        }
      } else {
        throw new Error(`${toDisplayPath(ctx.cwd, targetAbs)} is not a regular file or directory`);
      }

      const matches = [];
      let truncated = false;
      let scanned = 0;
      for (const file of candidates) {
        if (matches.length >= MAX_GREP_MATCHES) {
          truncated = true;
          break;
        }
        let buf;
        try {
          const st = fs.statSync(file.abs);
          if (!st.isFile() || st.size > MAX_READ_BYTES) continue;
          buf = fs.readFileSync(file.abs);
        } catch {
          continue;
        }
        if (isProbablyBinary(buf)) continue;
        scanned++;
        const lines = buf.toString('utf8').split(/\r?\n/);
        const label = stat.isFile() ? toDisplayPath(ctx.cwd, targetAbs) : toDisplayPath(ctx.cwd, path.join(targetAbs, file.rel));
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            const preview = lines[i].length > 500 ? lines[i].slice(0, 500) + ' …' : lines[i];
            matches.push(`${label}:${i + 1}:${preview}`);
            if (matches.length >= MAX_GREP_MATCHES) {
              truncated = true;
              break;
            }
          }
        }
      }
      if (matches.length === 0) return `No matches found for /${pattern}/ (${scanned} files scanned).`;
      let out = matches.join('\n');
      if (truncated) out += `\n\n[stopped after ${MAX_GREP_MATCHES} matches; narrow the pattern, include, or path]`;
      return truncateMiddle(out, ctx.config.toolOutputChars);
    },
  };

  descriptors.glob = {
    name: 'glob',
    category: null,
    description:
      'Find files by glob pattern (e.g. "**/*.js", "src/**/*.ts", "*.md"). Returns matching file paths sorted by modification time (newest first), up to 200. Skips .git, node_modules and .amubuff.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern relative to path/workspace' },
        path: { type: 'string', description: 'Optional directory to search (default: workspace root)' },
      },
      required: ['pattern'],
    },
    summarize(rawArgs) {
      const a = rawArgs || {};
      return `${a.pattern ?? '?'}${a.path ? ` @ ${a.path}` : ''}`;
    },
    async execute(rawArgs, ctx) {
      const args = rawArgs || {};
      const pattern = requireString(args, 'pattern');
      const compiled = compileGlob(pattern);
      const rootAbs = args.path ? resolveToolPath(ctx.cwd, args.path, pathOptions(ctx)) : ctx.cwd;
      let stat;
      try {
        stat = fs.statSync(rootAbs);
      } catch {
        throw new Error(`Path not found: ${toDisplayPath(ctx.cwd, rootAbs)}`);
      }
      const scannable = createScanFilter(ctx.cwd, pathOptions(ctx));
      if (!stat.isDirectory()) {
        const rel = path.basename(rootAbs);
        return scannable(rootAbs) && matchGlob(rel, compiled)
          ? toDisplayPath(ctx.cwd, rootAbs)
          : 'No files found matching pattern.';
      }
      const walked = walkFiles(rootAbs, { maxFiles: MAX_GLOB_SCAN });
      const found = [];
      for (const rel of walked.files) {
        if (!scannable(path.join(rootAbs, rel))) continue;
        if (!matchGlob(rel, compiled)) continue;
        let mtime = 0;
        try {
          mtime = fs.statSync(path.join(rootAbs, rel)).mtimeMs;
        } catch {
          // ignore races
        }
        found.push({ rel, mtime });
      }
      if (found.length === 0) return 'No files found matching pattern.';
      found.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
      const shown = found.slice(0, MAX_GLOB_RESULTS);
      const lines = shown.map((f) => toDisplayPath(ctx.cwd, path.join(rootAbs, f.rel)));
      if (found.length > MAX_GLOB_RESULTS) lines.push(`[showing ${MAX_GLOB_RESULTS} of ${found.length} matches]`);
      else if (walked.truncated) lines.push(`[file scan stopped after ${MAX_GLOB_SCAN} files]`);
      return truncateMiddle(lines.join('\n'), ctx.config.toolOutputChars);
    },
  };

  descriptors.todowrite = {
    name: 'todowrite',
    category: null,
    description:
      'Create or replace the session todo list. Use it to plan and track multi-step work. Always send the complete list. Exactly one task may be in_progress at a time.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: 'The complete todo list',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'Task description' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              priority: { type: 'string', enum: ['high', 'medium', 'low'] },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
    summarize(rawArgs) {
      const todos = Array.isArray(rawArgs && rawArgs.todos) ? rawArgs.todos : [];
      const done = todos.filter((t) => t && (t.status === 'completed' || t.status === 'done')).length;
      return `${done}/${todos.length} completed`;
    },
    async execute(rawArgs, ctx) {
      const todos = normalizeTodos(rawArgs && rawArgs.todos);
      ctx.setTodos(todos);
      return 'Todo list updated:\n' + formatTodos(todos);
    },
  };

  descriptors.todoread = {
    name: 'todoread',
    category: null,
    description: 'Read the current session todo list.',
    parameters: { type: 'object', properties: {} },
    summarize() {
      return '';
    },
    async execute(_args, ctx) {
      return formatTodos(ctx.todos);
    },
  };

  descriptors.task = {
    name: 'task',
    category: null,
    description:
      'Launch a subagent for a self-contained task and receive its final report. Subagents do not see this conversation, so put all needed context in prompt. Types: "explore" (read-only search/analysis: read, grep, glob), "review" (read-only code review: read, grep, glob), "general" (full tools except task: read, write, edit, bash, grep, glob, todo; write/edit/bash still require user permission).',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Short 3-8 word label for the subagent task' },
        subagent_type: { type: 'string', enum: ['explore', 'review', 'general'], description: 'Subagent type' },
        prompt: { type: 'string', description: 'Complete, self-contained instructions and context for the subagent' },
      },
      required: ['description', 'subagent_type', 'prompt'],
    },
    summarize(rawArgs) {
      const a = rawArgs || {};
      const d = String(a.description || '').replace(/\s+/g, ' ').trim();
      return `[${a.subagent_type || 'general'}] ${d || 'subagent'}`;
    },
    async execute(rawArgs, ctx) {
      if (typeof ctx.runSubagent !== 'function') throw new Error('Subagents are not available in this context');
      const a = rawArgs || {};
      const description = requireString(a, 'description').trim();
      const type = String(a.subagent_type || 'general').toLowerCase();
      if (!['explore', 'review', 'general'].includes(type)) {
        throw new Error(`Unknown subagent_type "${a.subagent_type}". Use explore, review, or general.`);
      }
      const prompt = requireString(a, 'prompt');
      return ctx.runSubagent({ description, subagentType: type, prompt });
    },
  };


  // ---------------------------------------------------- extended tools
  const simple = (name, category, description, properties, required, summarize, execute) => {
    descriptors[name] = {
      name, category, description,
      parameters: { type: 'object', properties, required: required || [] },
      summarize: summarize || (() => ''),
      execute,
    };
  };

  simple('repo_map', null,
    'Show a map of the repository: file tree plus key symbols (functions/classes/exports) per source file. Use first to orient in an unfamiliar codebase.',
    {}, [], () => 'repository map',
    async (_args, ctx) => {
      const { buildRepoMap } = require('./search');
      return truncateMiddle(buildRepoMap(ctx.cwd, { allowOutside: pathOptions(ctx).allowOutside }), ctx.config.toolOutputChars);
    });

  simple('code_search', null,
    'Search the codebase by relevance (BM25) instead of exact regex. Good for "where is X handled" questions.',
    { query: { type: 'string' }, limit: { type: 'integer' } }, ['query'],
    (a) => String((a && a.query) || ''),
    async (args, ctx) => {
      const { bm25Search } = require('./search');
      const hits = bm25Search(ctx.cwd, requireString(args, 'query'), { limit: Number(args.limit) || 10, allowOutside: pathOptions(ctx).allowOutside });
      if (!hits.length) return 'No relevant code found.';
      return truncateMiddle(hits.map((h) => `${h.file}:${h.line} (score ${h.score.toFixed(2)}) ${h.snippet}`).join('\n'), ctx.config.toolOutputChars);
    });

  simple('memory_search', null,
    'Search persistent memory (MEMORY.md and daily notes) for facts saved in earlier sessions.',
    { query: { type: 'string' } }, ['query'], (a) => String((a && a.query) || ''),
    async (args, ctx) => {
      const hits = memoryStoreFor(ctx).search(requireString(args, 'query'), { limit: 8 });
      if (!hits.length) return 'No memory matches.';
      return hits.map((h) => `[${h.source}] ${h.snippet}`).join('\n');
    });

  simple('memory_write', 'write',
    'Save a durable fact to persistent memory. scope "long" appends to MEMORY.md, "daily" appends to today\'s note.',
    { text: { type: 'string' }, scope: { type: 'string', enum: ['long', 'daily'] } }, ['text'],
    (a) => String((a && a.text) || '').slice(0, 80),
    async (args, ctx) => {
      const store = memoryStoreFor(ctx);
      const text = requireString(args, 'text');
      if (args.scope === 'daily') { store.appendDaily(text); return 'Saved to daily note.'; }
      store.appendLongTerm(text);
      return 'Saved to MEMORY.md.';
    });

  simple('skill_list', null, 'List saved skills (reusable procedures) in persistent memory.',
    {}, [], () => 'skills',
    async (_args, ctx) => {
      const skills = memoryStoreFor(ctx).listSkills();
      if (!skills.length) return 'No skills saved yet.';
      return skills.map((s) => `${s.enabled === false ? '(disabled) ' : ''}${s.name}: ${s.description || ''}`).join('\n');
    });

  simple('skill_save', 'write',
    'Save a reusable procedure as a skill (SKILL.md). Name: letters, digits, - and _ only.',
    { name: { type: 'string' }, content: { type: 'string' } }, ['name', 'content'],
    (a) => String((a && a.name) || ''),
    async (args, ctx) => {
      memoryStoreFor(ctx).saveSkill(requireString(args, 'name'), requireString(args, 'content'));
      return `Skill saved: ${args.name}`;
    });

  simple('skill_load', null, 'Load a saved skill by name and follow its procedure.',
    { name: { type: 'string' } }, ['name'], (a) => String((a && a.name) || ''),
    async (args, ctx) => {
      const content = memoryStoreFor(ctx).loadSkill(requireString(args, 'name'));
      return content === null ? `Skill not found: ${args.name}` : truncateMiddle(content, ctx.config.toolOutputChars);
    });

  simple('web_search', null,
    'Search the web. Uses Brave/Tavily when an API key is configured, otherwise DuckDuckGo Lite.',
    { query: { type: 'string' } }, ['query'], (a) => String((a && a.query) || ''),
    async (args, ctx) => {
      const { webSearch } = require('./web');
      const res = await webSearch(requireString(args, 'query'), { env: ctx.config.env || process.env });
      const hits = Array.isArray(res) ? res : res.results || [];
      if (!hits.length) return `No web results.${res && res.error ? ' (' + res.error + ')' : ''}`;
      return hits.map((h) => `${h.title}\n${h.url}\n${h.snippet || ''}`).join('\n\n');
    });

  simple('web_fetch', 'bash', 'Fetch a web page and return its text content.',
    { url: { type: 'string' } }, ['url'], (a) => String((a && a.url) || ''),
    async (args, ctx) => {
      const { webFetch } = require('./web');
      const res = await webFetch(requireString(args, 'url'));
      return truncateMiddle(`${res.title || ''}\n${res.url}\n\n${res.text}`, ctx.config.toolOutputChars);
    });

  const browserTool = (name, description, properties, required, fn) => {
    simple(name, 'bash', description, properties, required,
      (a) => String((a && (a.url || a.expression)) || '').slice(0, 80),
      async (args, ctx) => {
        const { CdpClient } = require('./browser');
        const client = new CdpClient({ endpoint: ctx.config.browserEndpoint });
        try {
          await client.connect();
          return truncateMiddle(String(await fn(client, args)), ctx.config.toolOutputChars);
        } finally {
          try { client.close(); } catch { /* ignore */ }
        }
      });
  };
  browserTool('browser_navigate', 'Navigate the attached Chrome (CDP, AMUBUFF_BROWSER_ENDPOINT) to a URL and return the page text.',
    { url: { type: 'string' } }, ['url'],
    async (client, args) => { await client.navigate(requireString(args, 'url')); return client.pageText(); });
  browserTool('browser_eval', 'Evaluate JavaScript in the attached Chrome page (CDP) and return the result.',
    { expression: { type: 'string' } }, ['expression'],
    async (client, args) => JSON.stringify(await client.evaluate(requireString(args, 'expression'))));
  browserTool('browser_text', 'Return the visible text of the current page in the attached Chrome (CDP).',
    {}, [], async (client) => client.pageText());

  simple('view_image', null,
    'Attach an image file (png/jpeg/gif/webp) so a vision-capable model can see it. Optional prompt describes what to look at.',
    { path: { type: 'string' }, prompt: { type: 'string' } }, ['path'],
    (a) => String((a && a.path) || ''),
    async (args, ctx) => {
      const abs = resolveToolPath(ctx.cwd, requireString(args, 'path'), pathOptions(ctx));
      assertNotSecret(abs, toDisplayPath(ctx.cwd, abs));
      const ext = path.extname(abs).toLowerCase();
      const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext];
      if (!mime) throw new Error(`Unsupported image type: ${ext}`);
      const buf = fs.readFileSync(abs);
      if (buf.length > 8 * 1024 * 1024) throw new Error('Image too large (limit 8 MiB)');
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
      return {
        __amubuff_images: [dataUrl],
        text: `Image attached: ${toDisplayPath(ctx.cwd, abs)}${args.prompt ? ' — ' + args.prompt : ''}. (Requires a vision-capable model; otherwise the image is ignored.)`,
      };
    });

  return descriptors;
}

const BUILTIN_DESCRIPTORS = buildBuiltinDescriptors();
const SUBAGENT_TOOLS = {
  explore: ['read', 'grep', 'glob', 'repo_map', 'code_search', 'memory_search', 'web_search', 'web_fetch'],
  review: ['read', 'grep', 'glob', 'repo_map', 'code_search'],
  general: ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'todowrite', 'todoread', 'repo_map', 'code_search', 'memory_search', 'web_search', 'web_fetch'],
};

function createRegistry({ mcp = null, plugins = null } = {}) {
  const tools = new Map();
  for (const [name, desc] of Object.entries(BUILTIN_DESCRIPTORS)) {
    tools.set(name, desc);
  }
  if (mcp) {
    for (const mt of mcp.getToolDescriptors()) {
      tools.set(mt.name, mt);
    }
  }
  if (plugins && Array.isArray(plugins.tools)) {
    for (const pt of plugins.tools) {
      if (!pt || !pt.name || typeof pt.execute !== 'function') continue;
      tools.set(pt.name, {
        name: pt.name,
        category: ['write', 'bash', 'mcp'].includes(pt.category) ? pt.category : 'bash',
        description: pt.description || `Plugin tool ${pt.name}`,
        parameters: pt.parameters || { type: 'object', properties: {} },
        summarize: pt.summarize || (() => pt.plugin ? `plugin:${pt.plugin}` : ''),
        execute: pt.execute,
      });
    }
  }
  return {
    tools,
    get(name) {
      return tools.get(name);
    },
    has(name) {
      return tools.has(name);
    },
    names() {
      return Array.from(tools.keys());
    },
    openAiDefinitions(filterNames) {
      const names = filterNames ? new Set(filterNames) : null;
      const defs = [];
      for (const [name, desc] of tools) {
        if (names && !names.has(name)) continue;
        defs.push({
          type: 'function',
          function: {
            name,
            description: desc.description,
            parameters: desc.parameters || { type: 'object', properties: {} },
          },
        });
      }
      return defs;
    },
    async prepare(name, args, ctx) {
      const desc = tools.get(name);
      if (!desc) throw new Error(`Unknown tool: ${name}`);
      const normalized = desc.normalizeArgs ? desc.normalizeArgs(args || {}) : args || {};
      if (typeof desc.prepare === 'function') return desc.prepare.call(desc, normalized, ctx);
      return null;
    },
    async execute(name, args, ctx) {
      const desc = tools.get(name);
      if (!desc) throw new Error(`Unknown tool: ${name}`);
      const normalized = desc.normalizeArgs ? desc.normalizeArgs(args || {}) : args || {};
      return desc.execute.call(desc, normalized, ctx);
    },
  };
}

module.exports = {
  BUILTIN_DESCRIPTORS,
  SUBAGENT_TOOLS,
  createRegistry,
  truncateMiddle,
  resolveToolPath,
  isSecretPath,
  toDisplayPath,
  formatTodos,
  normalizeTodos,
  normalizeEditArgs,
  computeEdit,
  runBash,
  shellForPlatform,
  expandHome,
  MAX_READ_LIMIT,
};
