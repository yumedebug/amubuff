'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPlugins } = require('../src/plugins');
const { withTmpDir, writeFile } = require('./helpers');

test('loadPlugins returns empty result when the plugins dir is missing', withTmpDir((dir) => {
  assert.deepEqual(loadPlugins(dir), { plugins: [], tools: [], commands: {}, errors: [] });
}));

test('loadPlugins loads tools and commands, tagging tools with the plugin name', withTmpDir(async (dir) => {
  writeFile(dir, '.amubuff/plugins/hello.js', `
    'use strict';
    module.exports = {
      name: 'hello',
      description: 'Greeter plugin',
      tools: [{
        name: 'greet',
        description: 'Greet someone',
        parameters: { type: 'object', properties: { who: { type: 'string' } } },
        execute: async (args) => 'hello ' + (args.who || 'world'),
      }],
      commands: { hi: 'Say hello to $ARGUMENTS' },
    };
  `);
  writeFile(dir, '.amubuff/plugins/anon.js', `
    module.exports = { commands: { bye: 'Say bye' } };
  `);
  writeFile(dir, '.amubuff/plugins/ignored.txt', 'not a plugin');

  const loaded = loadPlugins(dir);
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(loaded.plugins.map((p) => p.name), ['anon', 'hello']);
  assert.equal(loaded.plugins[1].description, 'Greeter plugin');
  assert.equal(loaded.plugins[1].file, '.amubuff/plugins/hello.js');
  assert.equal(loaded.tools.length, 1);
  assert.equal(loaded.tools[0].name, 'greet');
  assert.equal(loaded.tools[0].plugin, 'hello');
  assert.equal(await loaded.tools[0].execute({ who: 'amubuff' }, {}), 'hello amubuff');
  assert.equal(loaded.commands.hi, 'Say hello to $ARGUMENTS');
  assert.equal(loaded.commands.bye, 'Say bye');
}));

test('broken plugins and malformed entries land in errors, loading continues', withTmpDir((dir) => {
  writeFile(dir, '.amubuff/plugins/broken.js', 'throw new Error("boom");');
  writeFile(dir, '.amubuff/plugins/badexport.js', 'module.exports = 42;');
  writeFile(dir, '.amubuff/plugins/mixed.js', `
    module.exports = {
      name: 'mixed',
      tools: [
        { name: 'ok', description: 'fine', parameters: {}, execute: () => 'ok' },
        { name: 'no-execute' },
        { execute: () => 'no name' },
      ],
      commands: { good: 'template', bad: 123 },
    };
  `);

  const loaded = loadPlugins(dir);
  assert.deepEqual(loaded.plugins.map((p) => p.name), ['mixed']);
  assert.deepEqual(loaded.tools.map((t) => t.name), ['ok']);
  assert.equal(loaded.commands.good, 'template');
  assert.equal(loaded.commands.bad, undefined);

  const byFile = {};
  for (const err of loaded.errors) (byFile[err.file] = byFile[err.file] || []).push(err.message);
  assert.match(byFile['.amubuff/plugins/broken.js'][0], /boom/);
  assert.match(byFile['.amubuff/plugins/badexport.js'][0], /export an object/);
  assert.equal(byFile['.amubuff/plugins/mixed.js'].length, 3);
}));

test('loadPlugins picks up edits on reload (no stale require cache)', withTmpDir((dir) => {
  writeFile(dir, '.amubuff/plugins/p.js', "module.exports = { name: 'v1' };");
  assert.equal(loadPlugins(dir).plugins[0].name, 'v1');
  writeFile(dir, '.amubuff/plugins/p.js', "module.exports = { name: 'v2' };");
  assert.equal(loadPlugins(dir).plugins[0].name, 'v2');
}));
