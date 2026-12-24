'use strict';

// Small zero-dependency line diff (Myers O(ND)) used for edit/write previews.

function splitForDiff(text, treatMissingAsEmpty) {
  if (text === null || text === undefined) return [];
  const norm = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (norm === '') return treatMissingAsEmpty ? [] : [];
  const lines = norm.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function myers(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ type: 'insert', line }));
  if (m === 0) return a.map((line) => ({ type: 'delete', line }));

  const max = n + m;
  let v = new Map([[1, 0]]);
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x;
      const down = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1));
      if (down) x = v.get(k + 1) ?? 0;
      else x = (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  const ops = [];
  let x = n;
  let y = m;
  for (let d = foundD; d >= 0; d--) {
    const vd = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && (vd.get(k - 1) ?? -1) < (vd.get(k + 1) ?? -1))) prevK = k + 1;
    else prevK = k - 1;
    const prevX = vd.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: 'equal', line: a[x - 1] });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) {
        ops.push({ type: 'insert', line: b[y - 1] });
        y--;
      } else {
        ops.push({ type: 'delete', line: a[x - 1] });
        x--;
      }
    }
  }
  ops.reverse();
  return ops;
}

function diffOps(oldLines, newLines) {
  let start = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (start < minLen && oldLines[start] === newLines[start]) start++;
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld--;
    endNew--;
  }
  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'equal', line: oldLines[i] });
  for (const op of myers(oldLines.slice(start, endOld), newLines.slice(start, endNew))) ops.push(op);
  for (let i = endOld; i < oldLines.length; i++) ops.push({ type: 'equal', line: oldLines[i] });
  return ops;
}

/**
 * Generate a unified diff between two texts.
 * @param {string|null} oldText null means the file does not exist
 * @param {string} newText
 * @param {string} displayPath
 * @param {{context?: number, maxLines?: number}} [options]
 * @returns {{text: string, additions: number, deletions: number, changed: boolean, truncated: boolean}}
 */
function generateDiff(oldText, newText, displayPath, options = {}) {
  const context = options.context ?? 3;
  const maxLines = options.maxLines ?? 500;
  const oldLines = splitForDiff(oldText, oldText === null);
  const newLines = splitForDiff(newText);
  const ops = diffOps(oldLines, newLines);

  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.type === 'insert') additions++;
    else if (op.type === 'delete') deletions++;
  }
  const changed = additions > 0 || deletions > 0 || oldText === null;
  if (!changed) {
    return { text: '', additions: 0, deletions: 0, changed: false, truncated: false };
  }

  // Prefix sums of old/new line counts before each op index.
  const oldBefore = new Array(ops.length + 1);
  const newBefore = new Array(ops.length + 1);
  oldBefore[0] = 0;
  newBefore[0] = 0;
  for (let i = 0; i < ops.length; i++) {
    oldBefore[i + 1] = oldBefore[i] + (ops[i].type === 'insert' ? 0 : 1);
    newBefore[i + 1] = newBefore[i] + (ops[i].type === 'delete' ? 0 : 1);
  }

  const changeIdx = [];
  for (let i = 0; i < ops.length; i++) if (ops[i].type !== 'equal') changeIdx.push(i);

  const hunks = [];
  if (changeIdx.length === 0) {
    // Only trailing-newline / empty-file metadata changed. Show a minimal marker.
    hunks.push({ start: 0, end: Math.min(ops.length, 1) });
  } else {
    let first = changeIdx[0];
    let last = changeIdx[0];
    const flush = () => {
      hunks.push({ start: Math.max(0, first - context), end: Math.min(ops.length, last + context + 1) });
    };
    for (let i = 1; i < changeIdx.length; i++) {
      const idx = changeIdx[i];
      if (idx - last > context * 2 + 1) {
        flush();
        first = idx;
      }
      last = idx;
    }
    flush();
  }

  const out = [];
  out.push(`--- ${oldText === null ? '/dev/null' : 'a/' + displayPath}`);
  out.push(`+++ b/${displayPath}`);

  let truncated = false;
  let outCount = 0;
  const pushLine = (line) => {
    if (outCount >= maxLines) {
      truncated = true;
      return false;
    }
    out.push(line);
    outCount++;
    return true;
  };

  outer: for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    for (let i = hunk.start; i < hunk.end; i++) {
      if (ops[i].type !== 'insert') oldCount++;
      if (ops[i].type !== 'delete') newCount++;
    }
    const oldStart = oldCount === 0 ? oldBefore[hunk.start] : oldBefore[hunk.start] + 1;
    const newStart = newCount === 0 ? newBefore[hunk.start] : newBefore[hunk.start] + 1;
    if (!pushLine(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)) break;
    for (let i = hunk.start; i < hunk.end; i++) {
      const op = ops[i];
      const prefix = op.type === 'equal' ? ' ' : op.type === 'insert' ? '+' : '-';
      if (!pushLine(prefix + op.line)) break outer;
    }
  }
  if (truncated) out.push(`... (diff truncated after ${maxLines} lines)`);

  return { text: out.join('\n'), additions, deletions, changed: true, truncated };
}

module.exports = { generateDiff, diffOps, myers };
