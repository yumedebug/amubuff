'use strict';

// Headless task runner used by the daemon / channels. One Agent per task so
// profile routing (channel + sender -> profile) can change tool access.

const { Agent } = require('./agent');
const { SessionStore } = require('./session');

function createTaskRunner({ config, log = () => {} } = {}) {
  const store = new SessionStore(config.cwd);
  let plugins = null;
  try {
    plugins = require('./plugins').loadPlugins(config.cwd);
  } catch {
    plugins = null;
  }
  let profilesData = { profiles: {}, routes: [] };
  try {
    profilesData = require('./profiles').loadProfiles(config.cwd);
  } catch {
    /* optional */
  }

  return async function runTask(text, meta = {}) {
    let profile = null;
    try {
      const { resolveProfile } = require('./profiles');
      profile =
        resolveProfile(profilesData, { channel: meta.channel, sender: meta.sender, name: meta.profile }) ||
        (config.profileName ? resolveProfile(profilesData, { name: config.profileName }) : null);
    } catch {
      profile = null;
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
