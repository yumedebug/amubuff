'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { tokenize } = require('./search');

const SKILL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Where persistent memory lives: $AMUBUFF_HOME/workspace when AMUBUFF_HOME
 * is set, otherwise ~/.config/amubuff/workspace.
 */
function defaultMemoryDir(env = process.env, home = os.homedir()) {
  const amubuffHome = env && typeof env.AMUBUFF_HOME === 'string' ? env.AMUBUFF_HOME.trim() : '';
  if (amubuffHome) return path.join(amubuffHome, 'workspace');
  return path.join(home, '.config', 'amubuff', 'workspace');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dateKey(date) {
  if (typeof date === 'string') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid date: ${date}`);
    return date;
  }
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${date}`);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function readFileOrEmpty(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function appendWithSeparation(file, text) {
  const existing = readFileOrEmpty(file);
  let prefix = '';
  if (existing && !existing.endsWith('\n')) prefix = '\n';
  const body = String(text == null ? '' : text).replace(/\s+$/, '');
  fs.appendFileSync(file, prefix + body + '\n', 'utf8');
}

function chunkText(content) {
  // Paragraphs are the unit of search; very long paragraphs fall back to
  // individual lines so snippets stay relevant.
  const chunks = [];
  for (const paragraph of content.split(/\n\s*\n/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    if (trimmed.length <= 400) {
      chunks.push(trimmed);
    } else {
      for (const line of trimmed.split('\n')) {
        if (line.trim()) chunks.push(line.trim());
      }
    }
  }
  return chunks;
}

function makeSnippet(chunk, queryLower, queryTokens) {
  const flat = chunk.replace(/\s+/g, ' ').trim();
  if (flat.length <= 200) return flat;
  const lower = flat.toLowerCase();
  let at = queryLower ? lower.indexOf(queryLower) : -1;
  if (at === -1) {
    for (const token of queryTokens) {
      at = lower.indexOf(token);
      if (at !== -1) break;
    }
  }
  if (at === -1) at = 0;
  const start = Math.max(0, at - 60);
  const end = Math.min(flat.length, start + 200);
  return (start > 0 ? '...' : '') + flat.slice(start, end) + (end < flat.length ? '...' : '');
}

/**
 * Persistent memory + skills under one directory:
 *   <dir>/MEMORY.md            long-term memory
 *   <dir>/memory/YYYY-MM-DD.md daily notes
 *   <dir>/skills/<name>/SKILL.md
 *   <dir>/skills/<name>/.disabled  present while the skill is disabled
 */
class MemoryStore {
  constructor(options = {}) {
    this.dir = options.dir || defaultMemoryDir();
  }

  ensure() {
    fs.mkdirSync(path.join(this.dir, 'memory'), { recursive: true });
    fs.mkdirSync(path.join(this.dir, 'skills'), { recursive: true });
    return this.dir;
  }

  longTermPath() {
    return path.join(this.dir, 'MEMORY.md');
  }

  dailyPath(date = new Date()) {
    return path.join(this.dir, 'memory', `${dateKey(date)}.md`);
  }

  readLongTerm() {
    return readFileOrEmpty(this.longTermPath());
  }

  appendLongTerm(text) {
    this.ensure();
    appendWithSeparation(this.longTermPath(), text);
    return this.longTermPath();
  }

  appendDaily(text, date = new Date()) {
    this.ensure();
    const d = date instanceof Date ? date : new Date(date);
    const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    const body = String(text == null ? '' : text).trim();
    const entry = '- [' + time + '] ' + body.replace(/\n/g, '\n  ');
    appendWithSeparation(this.dailyPath(d), entry);
    return this.dailyPath(d);
  }

  readDaily(date = new Date()) {
    return readFileOrEmpty(this.dailyPath(date));
  }

  /**
   * Hybrid search over MEMORY.md and memory/*.md: BM25 over paragraph
   * chunks, an exact-substring bonus, and a recency bonus for daily notes
   * (newer dates rank higher at equal relevance). Japanese queries match
   * by character 2-grams, so partial phrases are found.
   * Returns [{ source, score, snippet }] sorted by score descending,
   * where source is 'MEMORY.md' or 'memory/YYYY-MM-DD.md'.
   */
  search(query, options = {}) {
    const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 5;
    const queryTokens = [...new Set(tokenize(query))];
    if (!queryTokens.length) return [];
    const queryLower = String(query).trim().toLowerCase();

    const sources = [{ source: 'MEMORY.md', file: this.longTermPath(), date: null }];
    let dailyNames = [];
    try {
      dailyNames = fs
        .readdirSync(path.join(this.dir, 'memory'))
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
        .sort();
    } catch {
      dailyNames = [];
    }
    for (const name of dailyNames) {
      sources.push({
        source: `memory/${name}`,
        file: path.join(this.dir, 'memory', name),
        date: name.slice(0, 10),
      });
    }

    const chunks = [];
    for (const { source, file, date } of sources) {
      const content = readFileOrEmpty(file);
      if (!content.trim()) continue;
      for (const chunk of chunkText(content)) {
        const tokens = tokenize(chunk);
        if (!tokens.length) continue;
        const tf = new Map();
        for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1);
        chunks.push({ source, date, chunk, tokens, tf });
      }
    }
    if (!chunks.length) return [];

    const docFreq = new Map();
    for (const chunk of chunks) {
      for (const token of queryTokens) {
        if (chunk.tf.has(token)) docFreq.set(token, (docFreq.get(token) || 0) + 1);
      }
    }
    const avgLength = chunks.reduce((sum, c) => sum + c.tokens.length, 0) / chunks.length;
    const k1 = 1.5;
    const b = 0.75;
    const today = dateKey(new Date());

    const results = [];
    for (const chunk of chunks) {
      let score = 0;
      for (const token of queryTokens) {
        const tf = chunk.tf.get(token) || 0;
        if (!tf) continue;
        const df = docFreq.get(token) || 0;
        const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
        const norm = tf + k1 * (1 - b + (b * chunk.tokens.length) / (avgLength || 1));
        score += idf * ((tf * (k1 + 1)) / norm);
      }
      if (score <= 0) continue;
      if (queryLower && chunk.chunk.toLowerCase().includes(queryLower)) score += 1;
      if (chunk.date) {
        const ageDays = Math.max(
          0,
          (Date.parse(today) - Date.parse(chunk.date)) / (24 * 60 * 60 * 1000)
        );
        score += 0.5 * Math.exp(-ageDays / 30);
      }
      results.push({
        source: chunk.source,
        score,
        snippet: makeSnippet(chunk.chunk, queryLower, queryTokens),
      });
    }

    results.sort((a, b2) => b2.score - a.score || a.source.localeCompare(b2.source));
    return results.slice(0, limit);
  }

  skillDir(name) {
    if (!SKILL_NAME_PATTERN.test(String(name || ''))) {
      throw new Error(`Invalid skill name: ${name} (use letters, digits, "-" and "_" only)`);
    }
    return path.join(this.dir, 'skills', name);
  }

  saveSkill(name, content) {
    const dir = this.skillDir(name);
    this.ensure();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'SKILL.md');
    const body = String(content == null ? '' : content);
    fs.writeFileSync(file, body.endsWith('\n') || body === '' ? body : body + '\n', 'utf8');
    return file;
  }

  listSkills() {
    const skillsRoot = path.join(this.dir, 'skills');
    let entries;
    try {
      entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const skills = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SKILL_NAME_PATTERN.test(entry.name)) continue;
      const dir = path.join(skillsRoot, entry.name);
      const content = readFileOrEmpty(path.join(dir, 'SKILL.md'));
      skills.push({
        name: entry.name,
        description: skillDescription(content),
        enabled: !fs.existsSync(path.join(dir, '.disabled')),
      });
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));
    return skills;
  }

  loadSkill(name) {
    if (!SKILL_NAME_PATTERN.test(String(name || ''))) return null;
    const file = path.join(this.dir, 'skills', name, 'SKILL.md');
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  setSkillEnabled(name, enabled) {
    const dir = this.skillDir(name);
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
      throw new Error(`Skill not found: ${name}`);
    }
    const marker = path.join(dir, '.disabled');
    if (enabled) {
      try {
        fs.unlinkSync(marker);
      } catch {
        // Already enabled.
      }
    } else {
      fs.writeFileSync(marker, '', 'utf8');
    }
    return Boolean(enabled);
  }
}

function skillDescription(content) {
  const lines = String(content || '').split('\n');
  // YAML frontmatter description wins when present.
  if (lines[0] && lines[0].trim() === '---') {
    for (let i = 1; i < lines.length && lines[i].trim() !== '---'; i++) {
      const match = lines[i].match(/^description:\s*(.+)$/);
      if (match) return match[1].trim().replace(/^["']|["']$/g, '');
    }
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '---') continue;
    return trimmed.replace(/^#+\s*/, '');
  }
  return '';
}

module.exports = {
  defaultMemoryDir,
  MemoryStore,
};
