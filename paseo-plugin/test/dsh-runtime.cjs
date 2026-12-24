/**
 * Boot helpers for tests that need the real DSH runtime.
 *
 * The bridge loads `@deepseek-ai/*` from the host installation rather than from
 * its own `node_modules`, so a test has to find that installation the same way
 * and register a resolver hook that points bare specifiers at it.
 *
 * Two install layouts exist:
 *   - 0.2.x: `<node_modules>/_resolver.mjs` sits beside the runtime packages.
 *   - 0.3.x: everything is nested under `@deepseek-ai/dsh/node_modules`.
 * The anchor is any file whose directory resolves `@deepseek-ai/*`, so the
 * nested `package.json` works for the newer layout.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

function installedDshBin() {
  if (process.env.DSH_BINARY !== undefined) return process.env.DSH_BINARY;
  try {
    if (process.platform === 'win32') return execFileSync('where', ['dsh'], { encoding: 'utf8' }).split('\n')[0].trim();
    return execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim();
  } catch {
    return undefined;
  }
}

function locateDsh() {
  const seen = [];
  const bin = installedDshBin();
  if (bin) {
    let resolved = path.resolve(bin);
    try { resolved = fs.realpathSync(resolved); } catch {}
    // The launcher may be the package's own file (realpath lands inside it).
    let dir = path.dirname(resolved);
    for (let depth = 0; depth < 5 && dir !== path.dirname(dir); depth += 1) {
      seen.push(dir);
      dir = path.dirname(dir);
    }
  }
  const usable = (nodeModules, anchor) => {
    const resolver = path.join(nodeModules, '_resolver.mjs');
    const nested = path.join(nodeModules, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai');
    const flat = path.join(nodeModules, '@deepseek-ai', 'dsh-brand');
    if (!fs.existsSync(nested) && !fs.existsSync(flat)) return undefined;
    const chosen = fs.existsSync(resolver) ? resolver : anchor;
    return { nodeModules, anchor: chosen, parentURL: pathToFileURL(chosen).href };
  };
  for (const dir of seen) {
    // Flat install: <prefix>/node_modules/@deepseek-ai/dsh.
    const flat = usable(path.join(dir, 'node_modules'), path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
    if (flat !== undefined) return flat;
    // npm global layout: <prefix>/bin/dsh beside <prefix>/lib/node_modules. The
    // bin may be a wrapper script rather than a symlink, so realpath alone
    // does not reach the package.
    const lib = path.join(dir, 'lib', 'node_modules');
    const global = usable(lib, path.join(lib, '@deepseek-ai', 'dsh', 'package.json'));
    if (global !== undefined) return global;
    // Running from inside the package: it nests its runtime under node_modules.
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      try {
        if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === '@deepseek-ai/dsh') {
          const nested = usable(path.join(dir, 'node_modules'), path.join(dir, 'package.json'));
          if (nested !== undefined) return nested;
        }
      } catch {}
    }
  }
  return undefined;
}

function runtimeResolver(parentURL) {
  const { registerHooks } = require('node:module');
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!specifier.startsWith('.') && !specifier.startsWith('node:') && !specifier.startsWith('file:')) {
        try { return nextResolve(specifier, { ...context, parentURL }); } catch {}
      }
      return nextResolve(specifier, context);
    },
  });
}

module.exports = { locateDsh, runtimeResolver };
