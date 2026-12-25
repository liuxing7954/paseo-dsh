const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

/**
 * Guard against ES6 `class` in the client bundle.
 *
 * Paseo's native mobile clients (Hermes) evaluate `clientBundle` at runtime via
 * `Function(...)` (never through Metro's Babel pipeline). Hermes' dynamic code
 * parser rejects `class` expressions/declarations with a SyntaxError, and Paseo
 * catches plugin evaluation errors silently — leaving mobile devices running
 * an old cached bundle forever while desktop (Electron/V8) looks fine.
 *
 * Regression guard: assert no `class` keyword outside string literals in the
 * TypeScript client sources.
 */
function stripStrings(source) {
  return source.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
}

test('client plugin source contains no ES6 class keyword (Hermes Function() compatibility)', () => {
  const root = path.resolve(__dirname, '..');
  const files = [
    'index.client.tsx',
    ...fs.readdirSync(path.join(root, 'client'))
      .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
      .map((name) => path.join('client', name)),
    ...fs.readdirSync(path.join(root, 'shared'))
      .filter((name) => /\.ts$/.test(name) && !/\.test\.ts$/.test(name))
      .map((name) => path.join('shared', name)),
  ];

  const offenders = [];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    const stripped = stripStrings(text);
    // Match `class Name` or `class {` / `class extends` (declaration or expression), ignore type names like ErrorBoundaryClass.
    if (/\bclass\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\s*(?:extends\b|\{)|extends\b|\{)/.test(stripped)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], `ES6 class found in client bundle sources (breaks mobile Hermes): ${offenders.join(', ')}`);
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
  let createErrorBoundary;
  try {
    ({ createErrorBoundary } = require('../client/guard.tsx'));
  } finally {
    Module._load = originalLoad;
  }

  const Boundary = createErrorBoundary('test');
  assert.equal(typeof Boundary, 'function');
  assert.deepEqual(Boundary.getDerivedStateFromError(), { failed: true });
  assert.deepEqual(Boundary.getDerivedStateFromError(new Error('x')), { failed: true });
  const instance = new Boundary({ fallback: 'FALLBACK', children: 'CHILD' });
  assert.equal(instance.state.failed, false);
  assert.equal(instance.render(), 'CHILD');
  instance.setState({ failed: true });
  assert.equal(instance.render(), 'FALLBACK');
  assert.equal(typeof instance.componentDidCatch, 'function');
});
