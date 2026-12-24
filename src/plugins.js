'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Local plugins: every .amubuff/plugins/*.js file is require()d and may
 * export:
 * {
 *   name: 'my-plugin',
 *   description: '...',
 *   tools: [{ name, description, parameters, execute(args, ctx) }],
 *   commands: { 'command-name': 'template string' }
 * }
 * Plugins are local code running with the user's privileges, so only load
 * directories the user controls. A broken plugin (or a malformed tool /
 * command inside one) is collected into errors and loading continues.
 *
 * Returns {
 *   plugins: [{ name, description, file }],
 *   tools:   [{ ...tool, plugin }],
 *   commands: { name: template },   // later files win on name clashes
 *   errors:  [{ file, message }]
 * }
 * where file is relative to cwd ('.amubuff/plugins/<file>.js').
 */
function loadPlugins(cwd) {
  const result = { plugins: [], tools: [], commands: {}, errors: [] };
  const dir = path.join(cwd, '.amubuff', 'plugins');
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).sort();
  } catch {
    return result;
  }

  for (const fileName of names) {
    const absPath = path.join(dir, fileName);
    const relFile = `.amubuff/plugins/${fileName}`;
    let exported;
    try {
      // Drop the cache entry so reloading picks up edits to the plugin.
      delete require.cache[require.resolve(absPath)];
      exported = require(absPath);
    } catch (err) {
      result.errors.push({ file: relFile, message: err && err.message ? err.message : String(err) });
      continue;
    }

    if (!exported || typeof exported !== 'object') {
      result.errors.push({ file: relFile, message: 'Plugin must export an object' });
      continue;
    }

    const pluginName =
      typeof exported.name === 'string' && exported.name ? exported.name : fileName.slice(0, -3);
    result.plugins.push({
      name: pluginName,
      description: typeof exported.description === 'string' ? exported.description : '',
      file: relFile,
    });

    if (exported.tools !== undefined && !Array.isArray(exported.tools)) {
      result.errors.push({ file: relFile, message: 'Plugin tools must be an array' });
    } else {
      for (const tool of exported.tools || []) {
        if (!tool || typeof tool.name !== 'string' || !tool.name || typeof tool.execute !== 'function') {
          result.errors.push({
            file: relFile,
            message: `Invalid tool in plugin "${pluginName}": each tool needs a name and an execute function`,
          });
          continue;
        }
        result.tools.push({ ...tool, plugin: pluginName });
      }
    }

    if (exported.commands !== undefined && (typeof exported.commands !== 'object' || exported.commands === null)) {
      result.errors.push({ file: relFile, message: 'Plugin commands must be an object' });
    } else {
      for (const [commandName, template] of Object.entries(exported.commands || {})) {
        if (typeof template !== 'string') {
          result.errors.push({
            file: relFile,
            message: `Invalid command "${commandName}" in plugin "${pluginName}": template must be a string`,
          });
          continue;
        }
        result.commands[commandName] = template;
      }
    }
  }

  return result;
}

module.exports = {
  loadPlugins,
};
