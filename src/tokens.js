'use strict';

// Conservative, provider-independent token estimates. Real usage numbers from
// the API are always preferred; these are used for compaction decisions and as
// a clearly-marked fallback when a provider omits streaming usage.

function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  let text;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p;
        if (p && typeof p === 'object' && typeof p.text === 'string') return p.text;
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function estimateMessageTokens(message) {
  if (!message) return 0;
  let total = 6;
  total += estimateTokens(message.role || '');
  total += estimateTokens(contentText(message.content));
  if (message.name) total += estimateTokens(message.name);
  if (message.tool_call_id) total += estimateTokens(message.tool_call_id);
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      total += 6;
      total += estimateTokens(tc.id || '');
      if (tc.function) {
        total += estimateTokens(tc.function.name || '');
        total += estimateTokens(tc.function.arguments || '');
      }
    }
  }
  return total;
}

function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

function estimateToolsTokens(tools) {
  return estimateTokens(tools || []);
}

module.exports = { estimateTokens, contentText, estimateMessageTokens, estimateMessagesTokens, estimateToolsTokens };
