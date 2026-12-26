'use strict';

// Headless task runner used by the daemon / channels. One Agent per task so
// profile routing (channel + sender -> profile) can change tool access.

const { Agent } = require('./agent');
const { SessionStore } = require('./session');

function createTaskRunner({ config, log = () => {} } = {}) {
  const store = new SessionStore(config.cwd);
  // Repo-local plugins are arbitrary code: trusted workspaces only.
  let plugins = null;
  if (config.trustWorkspace) {
    try {
      plugins = require('./plugins').loadPlugins(config.cwd);
    } catch {
      plugins = null;
    }
  }
  let profilesData = { profiles: {}, routes: [] };
  let profilesError = null;
  try {
    profilesData = require('./profiles').loadProfiles(config.cwd, { trustWorkspace: config.trustWorkspace });
  } catch (err) {
    profilesError = err; // fail-closed in runTask
  }

  return async function runTask(text, meta = {}) {
    if (profilesError) throw new Error(`プロファイル読み込みエラー: ${profilesError.message}`);
    const { resolveProfile } = require('./profiles');
    let profile = resolveProfile(profilesData, { channel: meta.channel, sender: meta.sender, name: meta.profile });
    if (!profile && meta.profile) throw new Error(`プロファイル "${meta.profile}" が見つかりません`);
    if (!profile && config.profileName) {
      profile = resolveProfile(profilesData, { name: config.profileName });
      if (!profile) throw new Error(`プロファイル "${config.profileName}" が見つかりません`);
    }
    const taskConfig = { ...config };
    if (profile && profile.model) taskConfig.model = profile.model;
    if (profile && profile.workspace) taskConfig.cwd = profile.workspace;
    const session = store.create({ model: taskConfig.model });
    const autoApprove =
      Boolean(meta.autoApprove) ||
      Boolean(profile && profile.autoApprove) ||
      String((config.env || {}).AMUBUFF_DAEMON_AUTO_APPROVE || '') === '1';
    const agent = new Agent({
      config: taskConfig,
      session,
      store,
      plugins,
      profile,
      onEvent: (ev) => {
        if (ev.type === 'tool_call') log(`[tool] ${ev.name} ${ev.summary || ''}`);
      },
      // Mutating tools are denied in daemon mode unless explicitly opted in.
      requestPermission: async () => (autoApprove ? 'yes' : 'no'),
    });
    if (autoApprove) agent.permissions = { write: true, bash: true, mcp: true };
    try {
      const res = await agent.run(String(text));
      return String(res.text || '').trim() || '(no response)';
    } finally {
      agent.dispose();
    }
  };
}

module.exports = { createTaskRunner };
