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
function loadProfiles(cwd, options = {}) {
  const trusted = Boolean(options && options.trustWorkspace);
  const file = path.join(cwd, '.amubuff', 'profiles.json');
  let raw;
  try {
    // Trust boundary: profiles.json lives in the workspace, which may be
    // an untrusted repo. A symlinked profiles file (or .amubuff dir)
    // could pull in a file from outside the workspace, so refuse it
    // unless the workspace is trusted. Missing file is fine.
    if (!trusted) {
      for (const p of [path.join(cwd, '.amubuff'), file]) {
        try {
          if (fs.lstatSync(p).isSymbolicLink()) {
            throw new Error(`Invalid profiles file ${file}: symlinked profiles are not read from an untrusted workspace`);
          }
        } catch (err) {
          if (err && err.code === 'ENOENT') return { profiles: {}, routes: [] };
          throw err;
        }
      }
    }
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { profiles: {}, routes: [] };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid profiles file ${file}: ${err.message}`);
  }
  // Fail-closed: a malformed profiles file must not silently drop
  // restrictions, so shape errors throw instead of normalizing to empty.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid profiles file ${file}: top level must be an object`);
  }
  const data = parsed;
  if (data.profiles !== undefined && (typeof data.profiles !== 'object' || data.profiles === null || Array.isArray(data.profiles))) {
    throw new Error(`Invalid profiles file ${file}: "profiles" must be an object`);
  }
  if (data.routes !== undefined && !Array.isArray(data.routes)) {
    throw new Error(`Invalid profiles file ${file}: "routes" must be an array`);
  }
  const profiles = data.profiles || {};
  for (const [name, profile] of Object.entries(profiles)) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new Error(`Invalid profiles file ${file}: profile "${name}" must be an object`);
    }
    for (const key of ['tools', 'denyTools']) {
      if (profile[key] !== undefined && (!Array.isArray(profile[key]) || profile[key].some((v) => typeof v !== 'string'))) {
        throw new Error(`Invalid profiles file ${file}: profile "${name}".${key} must be an array of strings`);
      }
    }
    for (const key of ['readOnly', 'autoApprove']) {
      if (profile[key] !== undefined && typeof profile[key] !== 'boolean') {
        throw new Error(`Invalid profiles file ${file}: profile "${name}".${key} must be a boolean`);
      }
    }
    for (const key of ['model', 'workspace']) {
      if (profile[key] !== undefined && typeof profile[key] !== 'string') {
        throw new Error(`Invalid profiles file ${file}: profile "${name}".${key} must be a string`);
      }
    }
    if (!trusted) {
      // An untrusted repo must not grant itself privileges: restrictive
      // fields (readOnly/tools/denyTools, routes to them) are honoured,
      // but autoApprove (skip permission prompts) and workspace (move
      // the agent root outside this repo) require --trust-workspace.
      delete profile.autoApprove;
      delete profile.workspace;
    }
  }
  // Routes fail closed: a malformed route entry must not be silently
  // dropped, or the sender it was meant to restrict falls back to
  // unrestricted access.
  const routes = data.routes || [];
  for (const [i, route] of routes.entries()) {
    if (!route || typeof route !== 'object' || Array.isArray(route)) {
      throw new Error(`Invalid profiles file ${file}: routes[${i}] must be an object`);
    }
    if (typeof route.channel !== 'string' || !route.channel) {
      throw new Error(`Invalid profiles file ${file}: routes[${i}].channel must be a non-empty string`);
    }
    if ((typeof route.sender !== 'string' && typeof route.sender !== 'number')
        || String(route.sender) === '') {
      throw new Error(`Invalid profiles file ${file}: routes[${i}].sender must be a non-empty string or number`);
    }
    if (typeof route.profile !== 'string' || !route.profile) {
      throw new Error(`Invalid profiles file ${file}: routes[${i}].profile must be a non-empty string`);
    }
    if (!Object.prototype.hasOwnProperty.call(profiles, route.profile)) {
      throw new Error(`Invalid profiles file ${file}: routes[${i}] references unknown profile "${route.profile}"`);
    }
  }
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

  // Own-property lookup only: "__proto__" / "constructor" / "toString"
  // must not resolve through Object.prototype into an unrestricted
  // profile when no such profile is actually defined.
  const lookup = (profileName) => {
    if (!Object.prototype.hasOwnProperty.call(profiles, profileName)) return null;
    const profile = profiles[profileName];
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return null;
    return { name: profileName, ...profile };
  };

  if (name !== undefined && name !== null && name !== '') {
    return lookup(name);
  }

  // No sender identity, no route: a missing sender must not match a
  // route whose sender is literally "null"/"undefined" via String().
  if (channel === undefined || channel === null || sender === undefined || sender === null) {
    return null;
  }

  for (const route of routes) {
    if (!route || typeof route !== 'object') continue;
    if (route.channel === undefined || route.sender === undefined) continue;
    if (String(route.channel) !== String(channel)) continue;
    if (String(route.sender) !== String(sender)) continue;
    const profile = lookup(route.profile);
    if (profile) return profile;
    // Fail closed: this sender was routed to a profile that does not
    // exist (typo, deleted profile). Returning null here would grant
    // unrestricted access; deny all tools instead.
    return { name: String(route.profile), tools: ['__no_tools__'] };
  }
  return null;
}

// readOnly is an allowlist of known read-only tools. Anything else
// (write/edit/bash/task, memory_write, skill_save, browser_*, web_fetch,
// mcp__*, plugin tools) is denied, so new tools default to denied.
const READ_ONLY_ALLOWED = new Set([
  'read', 'grep', 'glob', 'repo_map', 'code_search', 'memory_search',
  'skill_list', 'skill_load', 'web_search', 'todoread', 'view_image',
]);

/**
 * Apply a profile to a list of tool names.
 * - profile.tools (non-empty) is an allowlist; an empty/absent list means
 *   "no allowlist restriction".
 * - profile.denyTools is always removed.
 * - profile.readOnly keeps only known read-only tools (allowlist).
 * Without a profile the names are returned unchanged (as a copy).
 */
function filterToolNames(names, profile) {
  const list = Array.isArray(names) ? names.slice() : [];
  if (!profile) return list;

  if (typeof profile !== 'object' || Array.isArray(profile)) return [];
  if (profile.tools !== undefined && !Array.isArray(profile.tools)) return [];
  if (profile.denyTools !== undefined && !Array.isArray(profile.denyTools)) return [];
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
    result = result.filter((name) => READ_ONLY_ALLOWED.has(name));
  }
  return result;
}

module.exports = {
  loadProfiles,
  resolveProfile,
  filterToolNames,
  READ_ONLY_ALLOWED,
};
