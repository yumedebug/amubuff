'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Profiles isolate model / tool access per user or channel.
 * Config file: <cwd>/.amubuff/profiles.json
 * {
 *   "profiles": {
 *     "name": { "model": "...", "readOnly": false, "tools": [],
 *               "denyTools": [], "workspace": "...", "autoApprove": false }
 *   },
 *   "routes": [{ "channel": "...", "sender": "...", "profile": "name" }]
 * }
 * A missing file yields { profiles: {}, routes: [] }. A file that exists
 * but is not valid JSON throws, so a typo cannot silently drop a
 * restrictive profile.
 */
function loadProfiles(cwd) {
  const file = path.join(cwd, '.amubuff', 'profiles.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { profiles: {}, routes: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid profiles file ${file}: ${err.message}`);
  }
  const data = parsed && typeof parsed === 'object' ? parsed : {};
  const profiles =
    data.profiles && typeof data.profiles === 'object' && !Array.isArray(data.profiles)
      ? data.profiles
      : {};
  const routes = Array.isArray(data.routes)
    ? data.routes.filter((route) => route && typeof route === 'object')
    : [];
  return { profiles, routes };
}

/**
 * Pick a profile. An explicit name wins; otherwise the first route whose
 * channel and sender both match (compared as strings) is used. Returns
 * { name, ...profile }, or null when nothing matches. An explicit name
 * that does not exist returns null rather than falling back to routing.
 */
function resolveProfile(data, options = {}) {
  const profiles = (data && data.profiles) || {};
  const routes = (data && data.routes) || [];
  const { channel, sender, name } = options;

  if (name !== undefined && name !== null && name !== '') {
    const profile = profiles[name];
    return profile ? { name, ...profile } : null;
  }

  for (const route of routes) {
    if (route.channel === undefined || route.sender === undefined) continue;
    if (String(route.channel) !== String(channel)) continue;
    if (String(route.sender) !== String(sender)) continue;
    const profile = profiles[route.profile];
    if (profile) return { name: route.profile, ...profile };
  }
  return null;
}

const READ_ONLY_DENIED = new Set(['write', 'edit', 'bash', 'task']);

/**
 * Apply a profile to a list of tool names.
 * - profile.tools (non-empty) is an allowlist; an empty/absent list means
 *   "no allowlist restriction".
 * - profile.denyTools is always removed.
 * - profile.readOnly removes write/edit/bash/task and every mcp__* tool.
 * Without a profile the names are returned unchanged (as a copy).
 */
function filterToolNames(names, profile) {
  const list = Array.isArray(names) ? names.slice() : [];
  if (!profile) return list;

  let result = list;
  if (Array.isArray(profile.tools) && profile.tools.length) {
    const allowed = new Set(profile.tools);
    result = result.filter((name) => allowed.has(name));
  }
  if (Array.isArray(profile.denyTools) && profile.denyTools.length) {
    const denied = new Set(profile.denyTools);
    result = result.filter((name) => !denied.has(name));
  }
  if (profile.readOnly) {
    result = result.filter((name) => !READ_ONLY_DENIED.has(name) && !String(name).startsWith('mcp__'));
  }
  return result;
}

module.exports = {
  loadProfiles,
  resolveProfile,
  filterToolNames,
};
