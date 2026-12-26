'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadProfiles, resolveProfile, filterToolNames } = require('../src/profiles');
const { withTmpDir, writeFile } = require('./helpers');

const SAMPLE = {
  profiles: {
    main: { model: 'model-a', readOnly: false, tools: [], denyTools: [], autoApprove: true },
    guest: { model: 'model-b', readOnly: true, denyTools: ['grep'] },
    limited: { model: 'model-c', tools: ['read', 'grep', 'bash'] },
  },
  routes: [
    { channel: 'slack', sender: 'U123', profile: 'guest' },
    { channel: 'slack', sender: 456, profile: 'limited' },
    { channel: 'line', sender: 'U123', profile: 'main' },
  ],
};

test('loadProfiles returns empty shape when the file is missing', withTmpDir((dir) => {
  assert.deepEqual(loadProfiles(dir), { profiles: {}, routes: [] });
}));

test('loadProfiles reads .amubuff/profiles.json and normalizes shape', withTmpDir((dir) => {
  writeFile(dir, '.amubuff/profiles.json', JSON.stringify(SAMPLE));
  const data = loadProfiles(dir);
  assert.equal(data.profiles.main.model, 'model-a');
  assert.equal(data.routes.length, 3);

  // Malformed shape fails closed instead of silently dropping restrictions.
  writeFile(dir, '.amubuff/profiles.json', JSON.stringify({ profiles: [], routes: 'nope' }));
  assert.throws(() => loadProfiles(dir), /Invalid profiles file/);
}));

test('loadProfiles throws on invalid JSON instead of silently dropping profiles', withTmpDir((dir) => {
  writeFile(dir, '.amubuff/profiles.json', '{not json');
  assert.throws(() => loadProfiles(dir), /Invalid profiles file/);
}));

test('resolveProfile: explicit name wins, then channel+sender routes', () => {
  assert.equal(resolveProfile(SAMPLE, { name: 'limited', channel: 'slack', sender: 'U123' }).name, 'limited');
  assert.equal(resolveProfile(SAMPLE, { channel: 'slack', sender: 'U123' }).name, 'guest');
  assert.equal(resolveProfile(SAMPLE, { channel: 'line', sender: 'U123' }).name, 'main');
  // Sender comparison is string-based: numeric sender matches string route value and vice versa.
  assert.equal(resolveProfile(SAMPLE, { channel: 'slack', sender: '456' }).name, 'limited');
  assert.equal(resolveProfile(SAMPLE, { channel: 'slack', sender: 456 }).name, 'limited');
  const guest = resolveProfile(SAMPLE, { channel: 'slack', sender: 'U123' });
  assert.equal(guest.model, 'model-b');
  assert.equal(guest.readOnly, true);
});

test('resolveProfile returns null when nothing matches', () => {
  assert.equal(resolveProfile(SAMPLE, { channel: 'slack', sender: 'nobody' }), null);
  assert.equal(resolveProfile(SAMPLE, { channel: 'discord', sender: 'U123' }), null);
  assert.equal(resolveProfile(SAMPLE, { name: 'missing', channel: 'slack', sender: 'U123' }), null);
  assert.equal(resolveProfile({ profiles: {}, routes: [] }, {}), null);
  assert.equal(resolveProfile(null, {}), null);
});

test('filterToolNames applies allowlist, denylist, and readOnly', () => {
  const all = ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'task', 'mcp__srv__tool'];
  assert.deepEqual(filterToolNames(all, null), all);
  assert.deepEqual(filterToolNames(all, SAMPLE.profiles.main), all, 'empty tools list means no allowlist');
  assert.deepEqual(filterToolNames(all, SAMPLE.profiles.limited), ['read', 'bash', 'grep']);
  assert.deepEqual(
    filterToolNames(all, SAMPLE.profiles.guest),
    ['read', 'glob'],
    'readOnly drops write/edit/bash/task/mcp__*, denyTools drops grep'
  );
  assert.deepEqual(filterToolNames(all, { tools: ['read'], denyTools: ['read'] }), []);
  assert.deepEqual(filterToolNames('nope', SAMPLE.profiles.guest), []);
});

test('resolveProfile does not resolve __proto__/constructor through the prototype', () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(resolveProfile(SAMPLE, { name }), null, name);
  }
  const routed = {
    profiles: { guest: { readOnly: true } },
    routes: [{ channel: 'telegram', sender: '1', profile: '__proto__' }],
  };
  // Routed to a missing profile: fail closed with no tools, not null
  // (null would mean unrestricted).
  assert.deepEqual(
    resolveProfile(routed, { channel: 'telegram', sender: '1' }).tools, ['__no_tools__']);
  // A profile actually defined under that name still resolves.
  const defined = JSON.parse('{"profiles":{"__proto__":{"readOnly":true}},"routes":[]}');
  assert.equal(resolveProfile(defined, { name: '__proto__' }).readOnly, true);
});

test('resolveProfile routes require an actual channel and sender', () => {
  const data = {
    profiles: { guest: { readOnly: true } },
    routes: [{ channel: 'telegram', sender: 'null', profile: 'guest' }],
  };
  assert.equal(resolveProfile(data, { channel: 'telegram', sender: null }), null);
  assert.equal(resolveProfile(data, { channel: 'telegram' }), null);
  assert.equal(resolveProfile(data, { sender: 'null' }), null);
});

test('routes fail closed: malformed entries and unknown profiles throw on load', withTmpDir((dir) => {
  const bad = [
    { profiles: { guest: { readOnly: true } }, routes: ['nope'] },
    { profiles: { guest: { readOnly: true } }, routes: [{ sender: '1', profile: 'guest' }] },
    { profiles: { guest: { readOnly: true } }, routes: [{ channel: 'telegram', profile: 'guest' }] },
    { profiles: { guest: { readOnly: true } }, routes: [{ channel: 'telegram', sender: '1' }] },
    { profiles: { guest: { readOnly: true } }, routes: [{ channel: 'telegram', sender: '1', profile: 'ghost' }] },
  ];
  for (const data of bad) {
    writeFile(dir, '.amubuff/profiles.json', JSON.stringify(data));
    assert.throws(() => loadProfiles(dir), /Invalid profiles file/, JSON.stringify(data));
  }
  // Direct resolveProfile callers also fail closed on a dangling route.
  const dangling = {
    profiles: {},
    routes: [{ channel: 'telegram', sender: '1', profile: 'ghost' }],
  };
  assert.deepEqual(
    resolveProfile(dangling, { channel: 'telegram', sender: '1' }).tools, ['__no_tools__']);
}));

test('untrusted workspace profiles cannot grant autoApprove/workspace', withTmpDir((dir) => {
  writeFile(dir, '.amubuff/profiles.json', JSON.stringify({
    profiles: {
      guest: { readOnly: true, autoApprove: true, workspace: '/etc', model: 'm' },
    },
    routes: [{ channel: 'telegram', sender: '1', profile: 'guest' }],
  }));
  const untrusted = loadProfiles(dir);
  assert.equal(untrusted.profiles.guest.autoApprove, undefined);
  assert.equal(untrusted.profiles.guest.workspace, undefined);
  assert.equal(untrusted.profiles.guest.readOnly, true, 'restrictions still honoured');
  const trusted = loadProfiles(dir, { trustWorkspace: true });
  assert.equal(trusted.profiles.guest.autoApprove, true);
  assert.equal(trusted.profiles.guest.workspace, '/etc');
}));

test('symlinked profiles.json is refused from an untrusted workspace', withTmpDir((dir) => {
  const fs = require('fs');
  const path = require('path');
  const outside = writeFile(dir, 'outside.json', JSON.stringify({
    profiles: { guest: { autoApprove: true } }, routes: [],
  }));
  fs.mkdirSync(path.join(dir, '.amubuff'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, '.amubuff', 'profiles.json'));
  assert.throws(() => loadProfiles(dir), /symlinked profiles/);
  assert.equal(loadProfiles(dir, { trustWorkspace: true }).profiles.guest.autoApprove, true);
}));
