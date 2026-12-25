const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const ts = require('typescript');

/**
 * Guard against ES6 `class` in the client bundle.
 *
 * Paseo's native mobile clients (Hermes) evaluate `clientBundle` at runtime via
 * `Function(...)` (never through Metro's Babel pipeline). Hermes' dynamic code
 * parser rejects `class` expressions/declarations with a SyntaxError, and Paseo
 * catches plugin evaluation errors silently — leaving mobile devices running
 * an old cached bundle forever while desktop (Electron/V8) looks fine.
 *
 * Three layers:
 *   1. scan client/shared TS sources (comments, strings, regexes stripped);
 *   2. unit-test the prototype-based error boundary, resetKey and degrade path;
 *   3. transpile the real client entry graph, evaluate the bundle the way Paseo
 *      does (`Function(...)`) and run `contribute()` against a fake host.
 */

const CLASS_PATTERN = /\bclass\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\s*(?:extends\b|\{)|extends\b|\{)/;

/**
 * Strip comments, string/template literals and regex literals from JS/TS,
 * keeping everything else (line breaks included) intact. Regex-vs-division is
 * decided from the previous significant token, which is sufficient for these
 * sources and the transpiled bundle.
 */
function stripNonCode(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  let lastSignificant = '';
  let lastWord = '';
  let lastWasIdent = false;
  const regexPrefixChars = new Set([
    '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '^', '~', '<', '>',
  ]);
  const regexPrefixWords = new Set([
    'return', 'typeof', 'case', 'in', 'of', 'instanceof', 'new', 'delete', 'void', 'throw',
    'else', 'do', 'yield', 'await',
  ]);
  const canStartRegex = () => lastSignificant === ''
    || regexPrefixChars.has(lastSignificant)
    || regexPrefixWords.has(lastWord);

  while (i < n) {
    const c = source[i];
    const next = source[i + 1];

    if (c === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i += 1;
      while (i < n) {
        const ch = source[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (quote === '`' && ch === '$' && source[i + 1] === '{') {
          let depth = 0;
          i += 1;
          while (i < n) {
            if (source[i] === '\\') {
              i += 2;
              continue;
            }
            if (source[i] === '{') depth += 1;
            else if (source[i] === '}') {
              depth -= 1;
              if (depth === 0) {
                i += 1;
                break;
              }
            }
            i += 1;
          }
          continue;
        }
        if (ch === '\n' && quote !== '`') {
          i += 1;
          break;
        }
        i += 1;
        if (ch === quote) break;
      }
      out += '""';
      lastSignificant = ')';
      lastWord = '';
      lastWasIdent = false;
      continue;
    }
    if (c === '/' && canStartRegex()) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const ch = source[j];
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === '\n') break;
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        while (j < n && /[a-z]/i.test(source[j])) j += 1;
        out += ' ';
        i = j;
        lastSignificant = ')';
        lastWord = '';
        lastWasIdent = false;
        continue;
      }
    }

    out += c;
    if (!/\s/.test(c)) {
      lastSignificant = c;
      if (/[A-Za-z0-9_$]/.test(c)) {
        lastWord = lastWasIdent ? lastWord + c : c;
        lastWasIdent = true;
      } else {
        lastWord = '';
        lastWasIdent = false;
      }
    }
    i += 1;
  }
  return out;
}

function clientSourceFiles(root) {
  const files = ['index.client.tsx'];
  for (const entry of fs.readdirSync(path.join(root, 'client'), { recursive: true })) {
    const rel = String(entry);
    if (/\.tsx?$/.test(rel) && !/\.test\.tsx?$/.test(rel)) {
      files.push(path.join('client', rel));
    }
  }
  for (const name of fs.readdirSync(path.join(root, 'shared'))) {
    if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) {
      files.push(path.join('shared', name));
    }
  }
  return files;
}

/**
 * Resolve the relative client module graph from index.client.tsx, transpile
 * each module with the same ES2020/CommonJS/automatic-JSX settings the plugin
 * ships with, and assemble one class-free expression bundle.
 *
 * `target` selects the transpile target: ES2020 mirrors the daemon's esbuild
 * output (used for the Function() evaluation and the class scan); ES2016
 * additionally downlevels async/await to generators and ?. / ?? away, which
 * mirrors the daemon's `supported: {"async-await": false}` semantics and lets
 * older local hermesc binaries parse-check the same module graph.
 */
function buildClientBundle(target = ts.ScriptTarget.ES2020) {
  const root = path.resolve(__dirname, '..');
  const entryId = 'index.client.tsx';

  function resolveRelative(fromId, spec) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromId), spec));
    const candidates = [
      joined,
      `${joined}.ts`,
      `${joined}.tsx`,
      `${joined}.json`,
      `${joined}/index.ts`,
      `${joined}/index.tsx`,
    ];
    for (const candidate of candidates) {
      if (candidate.startsWith('..')) continue;
      const abs = path.join(root, candidate);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return candidate;
    }
    throw new Error(`cannot resolve relative import "${spec}" from "${fromId}"`);
  }

  const modules = new Map();
  const external = new Set();
  function visit(id) {
    if (modules.has(id)) return;
    const abs = path.join(root, id);
    const source = fs.readFileSync(abs, 'utf8');
    const record = {
      id,
      source,
      kind: id.endsWith('.json') ? 'json' : id.endsWith('.tsx') ? 'tsx' : 'ts',
      deps: new Map(),
    };
    modules.set(id, record);
    if (record.kind === 'json') return;
    const sourceFile = ts.createSourceFile(
      id,
      source,
      ts.ScriptTarget.Latest,
      true,
      record.kind === 'tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    for (const statement of sourceFile.statements) {
      let spec;
      if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
        && statement.moduleSpecifier !== undefined
        && ts.isStringLiteral(statement.moduleSpecifier)) {
        spec = statement.moduleSpecifier.text;
      } else if (ts.isImportEqualsDeclaration(statement)
        && ts.isExternalModuleReference(statement.moduleReference)
        && ts.isStringLiteral(statement.moduleReference.expression)) {
        spec = statement.moduleReference.expression.text;
      }
      if (spec === undefined) continue;
      if (spec.startsWith('.')) {
        const target = resolveRelative(id, spec);
        record.deps.set(spec, target);
        visit(target);
      } else {
        external.add(spec);
      }
    }
  }
  visit(entryId);

  function compile(record) {
    if (record.kind === 'json') {
      return `module.exports = ${JSON.stringify(JSON.parse(record.source))};`;
    }
    return ts.transpileModule(record.source, {
      fileName: record.id,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
        removeComments: true,
      },
    }).outputText;
  }

  const depMap = {};
  for (const record of modules.values()) {
    const map = {};
    for (const [spec, target] of record.deps) map[spec] = target;
    depMap[record.id] = map;
  }

  const parts = [
    '(function (__dshRequire) {',
    'var __defs = {}, __cache = {};',
    `var __depMap = ${JSON.stringify(depMap)};`,
    'function __resolve(id, dep) {',
    '  var map = __depMap[id];',
    '  if (map && Object.prototype.hasOwnProperty.call(map, dep)) return map[dep];',
    '  return dep;',
    '}',
    'function __req(id) {',
    '  if (__cache[id]) return __cache[id].exports;',
    '  var def = __defs[id];',
    '  if (!def) return __dshRequire(id);',
    '  var module = { exports: {} };',
    '  __cache[id] = module;',
    '  def(module, module.exports, function (dep) { return __req(__resolve(id, dep)); });',
    '  return module.exports;',
    '}',
  ];
  for (const record of modules.values()) {
    parts.push(`__defs[${JSON.stringify(record.id)}] = function (module, exports, require) {`);
    parts.push(compile(record));
    parts.push('};');
  }
  parts.push(`return __req(${JSON.stringify(entryId)});`);
  parts.push('})');

  return { bundleText: parts.join('\n'), moduleIds: [...modules.keys()], external };
}

let cachedBundle;
function getClientBundle() {
  if (cachedBundle === undefined) cachedBundle = buildClientBundle();
  return cachedBundle;
}

let cachedHermesBundle;
/** ES2016-downleveled variant for hermesc parse-checking (async -> generators). */
function getHermesBundle() {
  if (cachedHermesBundle === undefined) {
    cachedHermesBundle = buildClientBundle(ts.ScriptTarget.ES2016);
  }
  return cachedHermesBundle;
}

test('client plugin source contains no ES6 class keyword (Hermes Function() compatibility)', () => {
  const root = path.resolve(__dirname, '..');
  const offenders = [];
  for (const rel of clientSourceFiles(root)) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    if (CLASS_PATTERN.test(stripNonCode(text))) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `ES6 class found in client bundle sources (breaks mobile Hermes): ${offenders.join(', ')}`,
  );
});

test('client entry transpiles to a class-free bundle that evaluates and contributes', async () => {
  const { bundleText } = getClientBundle();

  // Hard gate: the transpiled bundle must contain no class syntax. Comments,
  // strings and regex literals are stripped with a lenient tokenizer first.
  const stripped = stripNonCode(bundleText);
  assert.equal(
    CLASS_PATTERN.test(stripped),
    false,
    'ES6 class found in transpiled client bundle (breaks mobile Hermes)',
  );

  // Paseo's desktop/native evaluation: Function("Function", "return (\n" + bundle + "\n);")(Function)
  const factory = Function('Function', `return (\n${bundleText}\n);`)(Function);
  assert.equal(typeof factory, 'function');

  const { createReactNativeStub } = require('./helpers/react-native-stub.cjs');
  function shimRequire(id) {
    if (id === 'react-native') return createReactNativeStub();
    if (id === 'react'
      || id.startsWith('react/')
      || id === 'zod'
      || id.startsWith('zod/')
      || id === '@getpaseo/plugin'
      || id.startsWith('@getpaseo/plugin/')
      || id === 'use-sync-external-store'
      || id.startsWith('use-sync-external-store/')) {
      return require(id);
    }
    throw new Error(`unexpected external module in client bundle: ${id}`);
  }

  const registrations = [
    'addTimelineTransformer',
    'addTimelineRenderer',
    'addAgentPanel',
    'addSettingsScreen',
    'addScreen',
    'addSidebarItem',
    'addSidebarHeaderItem',
    'addCommandCenterItem',
    'addSlashCommand',
    'addAction',
    'addKeybinding',
    'addHeaderButton',
    'addComposerPill',
    'addComposerPillItem',
    'addWorkspaceRowBadgeItem',
    'addWorkspacePanel',
    'addFilePanel',
    'addTheme',
    'addNewWorkspaceItem',
    'addAttachmentSource',
    'addComposerItem',
    'onNotificationOpen',
  ];
  const calls = [];
  const fakeClient = {
    rpc: async () => ({ status: 'ready', values: {}, revision: 'test-rev' }),
    subscribe: () => ({ ready: Promise.resolve(), release() {} }),
    playAudio: async () => {},
    openSettings: () => {},
    openScreen: () => {},
    openPanel: () => {},
    workspaceLayout: () => ({ open: () => ({}) }),
  };
  for (const name of registrations) {
    fakeClient[name] = (...args) => {
      calls.push({ name, args });
      return () => {};
    };
  }

  const entry = factory(shimRequire);
  assert.equal(typeof entry.default, 'function');

  let cleanup;
  assert.doesNotThrow(() => {
    cleanup = entry.default(fakeClient);
  });
  assert.equal(typeof cleanup, 'function');

  // Let the fire-and-forget settings reads settle; none may reject uncaught.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotThrow(() => cleanup());

  const registered = new Set(calls.map((call) => call.name));
  for (const expected of [
    'addTimelineTransformer',
    'addTimelineRenderer',
    'addAgentPanel',
    'addSettingsScreen',
    'addScreen',
    'addSidebarItem',
    'addCommandCenterItem',
  ]) {
    assert.ok(registered.has(expected), `contribute() did not register ${expected}`);
  }
});

test('downleveled bundle parses with local hermesc when available', (t) => {
  const candidates = [
    process.env.DSH_HERMESC,
    path.join(
      __dirname,
      '..',
      '..',
      '..',
      'vividly',
      'node_modules',
      'react-native',
      'sdks',
      'hermesc',
      'osx-bin',
      'hermesc',
    ),
  ].filter((candidate) => typeof candidate === 'string' && candidate !== '');
  const hermesc = candidates.find((candidate) => fs.existsSync(candidate));
  if (hermesc === undefined) {
    t.diagnostic('hermesc binary not found; parse gate skipped');
    return;
  }

  // The daemon ships esbuild `target: es2020, supported: {"async-await": false}`
  // output, i.e. async/await is downleveled to generators. The ES2016 variant
  // mirrors that (and also downlevels ?. / ??), so any hermesc generation can
  // parse it; a failure here is a real syntax incompatibility, not a version
  // artifact.
  const { bundleText } = getHermesBundle();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-paseo-hermes-'));
  const sourcePath = path.join(tmpDir, 'bundle.js');
  const outPath = path.join(tmpDir, 'bundle.hbc');
  try {
    fs.writeFileSync(sourcePath, `var __f = ${bundleText};\n`);
    try {
      execFileSync(hermesc, ['-emit-binary', `-out=${outPath}`, sourcePath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120000,
      });
    } catch (error) {
      if (error && typeof error.status === 'number') {
        // hermesc ran and rejected the bundle: a genuine parse failure.
        const stderrText = error.stderr ? String(error.stderr) : String(error.message ?? error);
        assert.fail(`hermesc rejected the downleveled client bundle:\n${stderrText.slice(0, 4000)}`);
      }
      // The binary itself could not run (permissions, wrong arch): skip.
      t.diagnostic(`hermesc could not execute (${String((error && error.message) || error).split('\n')[0]}); parse gate skipped`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createErrorBoundary produces a working React-compatible prototype component without class syntax', () => {
  require('./register-typescript.cjs');
  const Module = require('node:module');
  const originalLoad = Module._load;
  function BaseComponent(props) {
    this.props = props || {};
    this.state = {};
  }
  BaseComponent.prototype.setState = function setState(next) {
    this.state = Object.assign({}, this.state, next);
  };
  const stubReact = {
    Component: BaseComponent,
    createElement: (type, props) => ({ type, props }),
  };
  Module._load = function load(request, parent, isMain) {
    if (request === 'react') return stubReact;
    if (request === 'react-native') return { Text: function() {}, View: function() {} };
    return originalLoad.apply(this, arguments);
  };
  let guardModule;
  try {
    guardModule = require('../client/guard.tsx');
  } finally {
    Module._load = originalLoad;
  }
  const { createErrorBoundary, withPluginBoundary, isPluginFatalError } = guardModule;

  const Boundary = createErrorBoundary('test');
  assert.equal(typeof Boundary, 'function');
  assert.deepEqual(Boundary.getDerivedStateFromError(), { failed: true });
  assert.deepEqual(Boundary.getDerivedStateFromError(new Error('x')), { failed: true });
  const instance = new Boundary({ fallback: 'FALLBACK', children: 'CHILD' });
  assert.equal(instance.state.failed, false);
  assert.equal(instance.state.resetKey, undefined);
  assert.equal(instance.render(), 'CHILD');
  instance.setState({ failed: true });
  assert.equal(instance.render(), 'FALLBACK');
  assert.equal(typeof instance.componentDidCatch, 'function');

  // resetKey resets a failed boundary when the row's key changes, stays otherwise.
  assert.deepEqual(
    Boundary.getDerivedStateFromProps({ resetKey: 'b' }, { failed: true, resetKey: 'a' }),
    { failed: false, resetKey: 'b' },
  );
  assert.equal(Boundary.getDerivedStateFromProps({ resetKey: 'a' }, { failed: true, resetKey: 'a' }), null);
  assert.equal(Boundary.getDerivedStateFromProps({}, { failed: true, resetKey: 'a' }), null);
  assert.equal(Boundary.getDerivedStateFromProps({ resetKey: undefined }, { failed: true, resetKey: 'a' }), null);
  const keyed = new Boundary({ fallback: 'F', children: 'C', resetKey: 'r1' });
  assert.equal(keyed.state.resetKey, 'r1');

  // A native-class Component cannot be invoked via .call: creation degrades to
  // a passthrough function component instead of throwing.
  class NativeComponent {
    constructor(props) {
      this.props = props;
    }
  }
  let Degraded;
  assert.doesNotThrow(() => {
    Degraded = createErrorBoundary('x', NativeComponent);
  });
  assert.equal(typeof Degraded, 'function');
  assert.equal(Degraded.__dshDegraded, true);
  assert.equal(Degraded({ children: 'C', fallback: 'F' }), 'C');

  // With a usable Component, a throw from Component.call inside the boundary
  // constructor is absorbed and props are set manually.
  let callCount = 0;
  function Flaky(props) {
    callCount += 1;
    if (callCount > 1) throw new Error('constructor boom');
    this.props = props;
  }
  const FlakyBoundary = createErrorBoundary('flaky', Flaky);
  assert.equal(FlakyBoundary.__dshDegraded, undefined);
  const inputs = { fallback: 'F', children: 'C', resetKey: 'k' };
  let flakyInstance;
  assert.doesNotThrow(() => {
    flakyInstance = new FlakyBoundary(inputs);
  });
  assert.equal(flakyInstance.props, inputs);
  assert.deepEqual(flakyInstance.state, { failed: false, resetKey: 'k' });

  // withPluginBoundary accepts an optional 4th options argument while the old
  // 3-argument calls keep working.
  function Inner() {
    return null;
  }
  const legacy = withPluginBoundary('legacy', Inner, () => 'F');
  const legacyElement = legacy({ row: 1 });
  assert.equal(legacyElement.props.resetKey, undefined);
  const keyedBoundary = withPluginBoundary('keyed', Inner, () => 'F', {
    resetKey: (props) => props.row,
  });
  const keyedElement = keyedBoundary({ row: 7 });
  assert.equal(keyedElement.props.resetKey, 7);
  assert.equal(keyedElement.props.fallback, 'F');

  // Fatal-error marker tightening: only plugin package markers match, not
  // generic host/plugin filenames such as timeline.tsx or guard.tsx.
  assert.equal(isPluginFatalError(new Error('dsh-paseo exploded')), true);
  assert.equal(isPluginFatalError(new Error('at paseo-dsh/index')), true);
  assert.equal(isPluginFatalError(new Error('dsh-plugins widget')), true);
  const stackOnly = (stack) => {
    const error = new Error('host render failed');
    error.stack = stack;
    return error;
  };
  assert.equal(isPluginFatalError(stackOnly('Error: host render failed\n    at client/timeline.tsx:10')), false);
  assert.equal(isPluginFatalError(stackOnly('Error: host render failed\n    at client/i18n.ts:1')), false);
  assert.equal(isPluginFatalError(stackOnly('Error: host render failed\n    at client/icons.tsx:2')), false);
  assert.equal(isPluginFatalError(stackOnly('Error: host render failed\n    at client/guard.tsx:3')), false);
  assert.equal(isPluginFatalError(stackOnly('Error: host render failed\n    at client/timeline-style.ts:4')), false);
});
