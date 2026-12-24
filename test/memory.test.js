'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { MemoryStore, defaultMemoryDir } = require('../src/memory');
const { withTmpDir } = require('./helpers');

test('defaultMemoryDir prefers AMUBUFF_HOME and falls back to ~/.config/amubuff', () => {
  assert.equal(
    defaultMemoryDir({ AMUBUFF_HOME: '/some/home' }, '/home/user'),
    path.join('/some/home', 'workspace')
  );
  assert.equal(
    defaultMemoryDir({}, '/home/user'),
    path.join('/home/user', '.config', 'amubuff', 'workspace')
  );
  assert.equal(
    defaultMemoryDir({ AMUBUFF_HOME: '  ' }, '/home/user'),
    path.join('/home/user', '.config', 'amubuff', 'workspace')
  );
});

test('ensure creates the directory and skills/; missing files read as empty', withTmpDir((dir) => {
  const store = new MemoryStore({ dir: path.join(dir, 'ws') });
  assert.equal(store.readLongTerm(), '');
  assert.equal(store.readDaily(new Date(2026, 0, 2)), '');
  assert.deepEqual(store.listSkills(), []);
  store.ensure();
  assert.ok(fs.statSync(path.join(dir, 'ws')).isDirectory());
  assert.ok(fs.statSync(path.join(dir, 'ws', 'skills')).isDirectory());
}));

test('appendLongTerm and appendDaily/readDaily round-trip with timestamps', withTmpDir((dir) => {
  const store = new MemoryStore({ dir });
  store.appendLongTerm('first fact');
  store.appendLongTerm('second fact');
  assert.equal(store.readLongTerm(), 'first fact\nsecond fact\n');

  const date = new Date(2026, 11, 24, 9, 30, 5);
  store.appendDaily('morning note', date);
  store.appendDaily('later note', new Date(2026, 11, 24, 21, 0, 0));
  const daily = store.readDaily(date);
  assert.match(daily, /- \[09:30:05\] morning note/);
  assert.match(daily, /- \[21:00:00\] later note/);
  assert.ok(fs.existsSync(path.join(dir, 'memory', '2026-12-24.md')));
  assert.equal(store.readDaily('2026-12-24'), daily);
}));

test('search finds English and Japanese partial matches, ranked by score', withTmpDir((dir) => {
  const store = new MemoryStore({ dir });
  store.appendLongTerm('The deploy target is Cloudflare Workers.\n\nUnrelated paragraph about cooking rice.');
  store.appendDaily('今日は卓球部の練習でバックハンドを重点的に練習した', new Date());

  const en = store.search('cloudflare deploy');
  assert.ok(en.length >= 1);
  assert.equal(en[0].source, 'MEMORY.md');
  assert.match(en[0].snippet, /Cloudflare/);
  assert.ok(en[0].score > 0);

  // Partial Japanese query (substring of a longer run) must still hit.
  const ja = store.search('卓球部の練習');
  assert.ok(ja.length >= 1);
  assert.match(ja[0].source, /^memory\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.match(ja[0].snippet, /卓球部/);

  assert.deepEqual(store.search('zzz-no-such-term'), []);
  assert.deepEqual(store.search(''), []);
  assert.ok(store.search('the', { limit: 1 }).length <= 1);
}));

test('search gives newer daily notes a recency bonus at equal relevance', withTmpDir((dir) => {
  const store = new MemoryStore({ dir });
  const text = 'release checklist item alpha';
  store.appendDaily(text, new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
  store.appendDaily(text, new Date());
  const results = store.search('release checklist');
  assert.equal(results.length, 2);
  assert.ok(results[0].score > results[1].score);
  assert.ok(results[0].source > results[1].source, 'newer daily file ranks first');
}));

test('skills: save/list/load, description extraction, enable/disable', withTmpDir((dir) => {
  const store = new MemoryStore({ dir });
  store.saveSkill('deploy-flow', '# Deploy flow\n\nSteps go here.');
  store.saveSkill('plain', 'Just a first line\nmore text');
  store.saveSkill('frontmatter', '---\nname: frontmatter\ndescription: From frontmatter\n---\n# Heading');

  const skills = store.listSkills();
  assert.deepEqual(skills.map((s) => s.name), ['deploy-flow', 'frontmatter', 'plain']);
  assert.equal(skills[0].description, 'Deploy flow');
  assert.equal(skills[1].description, 'From frontmatter');
  assert.equal(skills[2].description, 'Just a first line');
  assert.ok(skills.every((s) => s.enabled));

  assert.match(store.loadSkill('deploy-flow'), /Steps go here\./);
  assert.equal(store.loadSkill('missing'), null);
  assert.equal(store.loadSkill('../etc'), null);

  store.setSkillEnabled('plain', false);
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'plain', '.disabled')));
  assert.equal(store.listSkills().find((s) => s.name === 'plain').enabled, false);
  store.setSkillEnabled('plain', true);
  assert.equal(store.listSkills().find((s) => s.name === 'plain').enabled, true);
}));

test('saveSkill rejects names outside [A-Za-z0-9_-]', withTmpDir((dir) => {
  const store = new MemoryStore({ dir });
  for (const bad of ['../evil', 'a/b', 'a b', 'a.md', '', '日本語']) {
    assert.throws(() => store.saveSkill(bad, 'x'), /Invalid skill name/);
  }
  assert.throws(() => store.setSkillEnabled('missing-skill', false), /Skill not found/);
}));
