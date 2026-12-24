'use strict';

const { makeSessionId, deriveTitle } = require('./session');

/**
 * Interop with pi-style session files (JSONL: one JSON object per line).
 *
 * NOTE: the exact on-disk format of a real pi installation has NOT been
 * verified against pi itself. This module implements the documented shape
 * we target — a { type: 'session', ... } header line followed by
 * { type: 'message', message: { role, content } } lines — and import is
 * deliberately tolerant (flat { role, content } lines and content-part
 * arrays are also accepted, broken lines are skipped). Verify against a
 * real pi session file before relying on round-tripping with pi.
 */

function contentToString(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
          // Keep non-text parts (images, tool results, ...) as JSON so no
          // information is silently dropped.
          return JSON.stringify(part);
        }
        return String(part);
      })
      .join('\n');
  }
  if (typeof content === 'object') return JSON.stringify(content);
  return String(content);
}

/**
 * Convert an amubuff session { id, title, model, messages: [{ role,
 * content, ... }] } to a pi-style JSONL string. Array/object message
 * content is flattened to a string (see contentToString); other message
 * fields (tool_calls, name, ...) are preserved inside the message object.
 */
function exportSession(session) {
  const s = session && typeof session === 'object' ? session : {};
  const header = {
    type: 'session',
    version: 1,
    id: typeof s.id === 'string' && s.id ? s.id : makeSessionId(),
    title: typeof s.title === 'string' ? s.title : '',
    model: typeof s.model === 'string' ? s.model : '',
    cwd: typeof s.cwd === 'string' ? s.cwd : '',
    timestamp: typeof s.createdAt === 'string' && s.createdAt ? s.createdAt : new Date().toISOString(),
  };
  const lines = [JSON.stringify(header)];
  const messages = Array.isArray(s.messages) ? s.messages : [];
  messages.forEach((message, index) => {
    if (!message || typeof message !== 'object' || typeof message.role !== 'string') return;
    const { role, content, timestamp, ...rest } = message;
    lines.push(
      JSON.stringify({
        type: 'message',
        id: `${header.id}-${index + 1}`,
        timestamp: typeof timestamp === 'string' && timestamp ? timestamp : header.timestamp,
        message: { ...rest, role, content: contentToString(content) },
      })
    );
  });
  return lines.join('\n') + '\n';
}

/**
 * Parse pi-style JSONL text into an amubuff session:
 * { id, title, model, cwd, messages, usage: {}, todos: [],
 *   createdAt, updatedAt }
 * Broken or unrecognized lines are skipped. The given cwd wins over the
 * header's cwd. Title falls back to the first user message.
 */
function importSession(text, cwd) {
  const now = new Date().toISOString();
  let header = {};
  const messages = [];
  let lastTimestamp = '';

  for (const line of String(text == null ? '' : text).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // Skip broken lines instead of failing the whole import.
    }
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'session') {
      header = entry;
      continue;
    }
    const raw = entry.type === 'message' && entry.message && typeof entry.message === 'object'
      ? entry.message
      : entry;
    if (typeof raw.role !== 'string' || !raw.role) continue;
    const { role, content, ...rest } = raw;
    messages.push({ ...rest, role, content: contentToString(content) });
    if (typeof entry.timestamp === 'string' && entry.timestamp) lastTimestamp = entry.timestamp;
  }

  const createdAt =
    typeof header.timestamp === 'string' && header.timestamp
      ? header.timestamp
      : typeof header.createdAt === 'string' && header.createdAt
        ? header.createdAt
        : now;
  const firstUser = messages.find((m) => m.role === 'user');

  return {
    id: typeof header.id === 'string' && /^[A-Za-z0-9_-]+$/.test(header.id) ? header.id : makeSessionId(),
    title:
      typeof header.title === 'string' && header.title
        ? header.title
        : firstUser
          ? deriveTitle(firstUser.content)
          : '',
    model: typeof header.model === 'string' ? header.model : '',
    cwd: cwd || (typeof header.cwd === 'string' && header.cwd ? header.cwd : process.cwd()),
    messages,
    usage: {},
    todos: [],
    createdAt,
    updatedAt: lastTimestamp || createdAt,
  };
}

module.exports = {
  exportSession,
  importSession,
  contentToString,
};
