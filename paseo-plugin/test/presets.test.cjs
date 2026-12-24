const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { locateDsh, runtimeResolver } = require('./dsh-runtime.cjs');
require('./register-typescript.cjs');
const { DshProcess } = require('../server/dsh-process.ts');
const { ensurePaseoProfile } = require('../server/bootstrap.ts');

const PRESET_ROW = { id: 'standard' };

/** A registry double: `list()` answers whatever `rows` holds right now. */
function registry(rows) {
  return { defaultId: 'standard', list: async () => [...rows] };
}

/** A bridge over a fake context; `notes` collects what it would send Paseo. */
async function bridge(t, agentPresets) {
  const runtime = locateDsh();
  if (runtime === undefined) { t.skip('installed dsh runtime not found for the bridge to load'); return null; }
  const hook = runtimeResolver(runtime.parentURL);
  t.after(() => hook.deregister?.());
  const { PaseoHarnessServer } = await import('../../dsh-bridge/lib/server.js');
  const notes = [];
  const ctx = {
    on() { return () => {}; },
    get(name) { return name === 'agentPresets' ? agentPresets : undefined; },
  };
  const server = new PaseoHarnessServer(ctx, { notify(method, params) { notes.push({ method, params }); } });
  t.after(() => server.shutdown());
  return { server, notes };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const presetsChanged = note => note.method === 'paseo/presets/changed';

test('without a preset registry the bridge reports presets unavailable and announces nothing', { timeout: 20000 }, async t => {
  const b = await bridge(t, undefined);
  if (!b) return;
  assert.deepEqual(await b.server.presets({ sessionId: 's' }), { available: false, presets: [], current: null, default: null });
  await sleep(1200);
  assert.deepEqual(b.notes, []);
});

test('a preset registered after the roster was read is announced once, with the full roster', { timeout: 20000 }, async t => {
  const rows = [PRESET_ROW];
  const b = await bridge(t, registry(rows));
  if (!b) return;
  const first = await b.server.presets({ sessionId: 's' });
  assert.equal(first.available, true);
  assert.deepEqual(first.presets, [PRESET_ROW]);
  // Past the first poll, as a plugin that finds `agentPresets` a moment after startup would.
  await sleep(700);
  rows.push({ id: 'late', name: 'Late' });
  await sleep(1100);
  const announced = b.notes.filter(presetsChanged);
  assert.equal(announced.length, 1, 'one announcement per change');
  assert.deepEqual(announced[0].params.presets.map(p => p.id), ['standard', 'late']);
  assert.equal(announced[0].params.current, 'standard');
  // The roster is unchanged from here: nothing more is sent.
  await sleep(1100);
  assert.equal(b.notes.filter(presetsChanged).length, 1);
});

test('a change that lands before the first poll is still announced', { timeout: 20000 }, async t => {
  const rows = [PRESET_ROW];
  const b = await bridge(t, registry(rows));
  if (!b) return;
  await b.server.presets({ sessionId: 's' });
  rows.push({ id: 'immediate' });
  await sleep(1100);
  const announced = b.notes.filter(presetsChanged);
  assert.equal(announced.length, 1);
  assert.deepEqual(announced[0].params.presets.map(p => p.id), ['standard', 'immediate']);
});

test('a preset that turns unusable is announced, and shutdown ends the poll', { timeout: 20000 }, async t => {
  const rows = [PRESET_ROW, { id: 'extra' }];
  const b = await bridge(t, registry(rows));
  if (!b) return;
  await b.server.presets({ sessionId: 's' });
  await sleep(650);
  rows[1] = { id: 'extra', broken: 'plugin failed to mount' };
  await sleep(900);
  assert.equal(b.notes.filter(presetsChanged).length, 1, 'a broken marker is a roster change');
  await b.server.shutdown();
  rows.push({ id: 'after-shutdown' });
  await sleep(900);
  assert.equal(b.notes.filter(presetsChanged).length, 1, 'nothing is announced after shutdown');
});

/**
 * A profile exactly as the plugin provisions it on first load, plus a route
 * that resolves but is never called: reading presets needs no model.
 */
function provisionedProfile(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo dsh presets ')));
  const previousHome = process.env.DSH_HOME;
  const previousProfile = process.env.DSH_PASEO_PROFILE;
  process.env.DSH_HOME = home;
  process.env.DSH_PASEO_PROFILE = 'preset-test';
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousProfile === undefined) delete process.env.DSH_PASEO_PROFILE; else process.env.DSH_PASEO_PROFILE = previousProfile;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const profile = ensurePaseoProfile();
  fs.writeFileSync(path.join(profile.dir, 'cordis.patch.yml'), `- id: llm-pi-ai
  config:
    providers:
      preset-test:
        displayName: Preset test
        apiKeyEnv: PRESET_TEST_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:9/v1
        models:
          - id: preset-test-model
            name: preset-test-model
            reasoningEfforts: false
- id: agent-default-model
  config:
    provider: preset-test
    model: preset-test-model
`);
  const cwd = path.join(home, 'working directory');
  fs.mkdirSync(cwd);
  return { home, profile, cwd };
}

function processFor(t, cwd, extra = {}) {
  let exited;
  const exit = new Promise(resolve => { exited = resolve; });
  const logs = [], changes = [];
  const child = new DshProcess({
    cwd, sessionId: 'preset-session', route: { provider: 'preset-test', model: 'preset-test-model' },
    env: { PRESET_TEST_KEY: 'not-a-key' },
    onEvent() {}, onStatus() {}, onQuestion: async () => ({ answers: [] }),
    onLog: line => logs.push(line), onProtocolError() {},
    onPresetsChanged: info => changes.push(info),
    onExit: () => exited(),
    ...extra,
  });
  t.after(() => child.kill());
  return { child, exit, logs, changes };
}

test('a profile provisioned on first load offers the standard preset', { timeout: 90000 }, async t => {
  if (locateDsh() === undefined) return t.skip('installed dsh runtime not found');
  const f = provisionedProfile(t);
  const s = processFor(t, f.cwd);
  await s.child.start();
  const info = await s.child.presets();
  assert.equal(info.available, true);
  assert.equal(info.default, 'standard');
  assert.equal(info.current, 'standard');
  assert.deepEqual(info.presets.map(p => p.id), ['standard']);
  await s.child.shutdown();
});

test('a preset a plugin registers late reaches the session without reopening it', { timeout: 90000 }, async t => {
  if (locateDsh() === undefined) return t.skip('installed dsh runtime not found');
  const f = provisionedProfile(t);
  // A plugin that registers a preset itself once the registry service is up,
  // after the bridge has answered the first roster read.
  const late = path.join(f.profile.dir, 'node_modules', 'paseo-preset-late-test');
  fs.mkdirSync(late, { recursive: true });
  fs.writeFileSync(path.join(late, 'package.json'), JSON.stringify({ name: 'paseo-preset-late-test', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(late, 'index.js'), `export const name = 'paseo-preset-late-test';
export const inject = ['agentPresets'];
export function apply(ctx) {
  const timer = setTimeout(async () => {
    try { await ctx.agentPresets.register({ id: 'late', name: 'Late', plugins: [] }); }
    catch (error) { process.stderr.write('paseo-preset-late-test: ' + String(error?.message ?? error) + '\\n'); }
  }, 800);
  ctx.effect(() => () => clearTimeout(timer));
}
`);
  fs.appendFileSync(path.join(f.profile.dir, 'cordis.patch.yml'), `- insert:
    - id: preset-late-test
      name: 'paseo-preset-late-test'
`);
  const s = processFor(t, f.cwd);
  await s.child.start();
  const first = await s.child.presets();
  assert.deepEqual(first.presets.map(p => p.id), ['standard'], 'the late preset is not there yet');
  const started = Date.now();
  while (s.changes.length === 0 && Date.now() - started < 20000) await sleep(100);
  assert.equal(s.changes.length, 1, s.logs.join('\n'));
  assert.deepEqual(s.changes[0].presets.map(p => p.id), ['standard', 'late']);
  assert.equal(s.changes[0].available, true);
  assert.deepEqual((await s.child.presets()).presets.map(p => p.id), ['standard', 'late']);
  await s.child.shutdown();
});

test('a malformed roster notification is reported, not applied', { timeout: 20000 }, async t => {
  if (process.platform === 'win32') return t.skip('the stand-in bridge is a POSIX script');
  // A stand-in bridge writes both a malformed and a well-formed announcement
  // before answering anything, so the frames go through the real parser.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo dsh presets malformed ')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'dsh-presets-stand-in.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
send({ jsonrpc: '2.0', method: 'paseo/presets/changed', params: { available: true, presets: [{ id: 7 }] } });
send({ jsonrpc: '2.0', method: 'paseo/presets/changed', params: { available: true, presets: [{ id: 'ok' }], current: null, default: 'ok' } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  send({ jsonrpc: '2.0', id: frame.id, result: {} });
});
`);
  fs.chmodSync(bin, 0o755);
  const applied = [], errors = [];
  let exited;
  const exit = new Promise(resolve => { exited = resolve; });
  const child = new DshProcess({
    cwd: dir, sessionId: 'malformed', route: { provider: 'preset-test', model: 'preset-test-model' },
    env: { DSH_BINARY: bin },
    onEvent() {}, onStatus() {}, onQuestion: async () => ({ answers: [] }),
    onLog() {}, onProtocolError: message => errors.push(message),
    onPresetsChanged: info => applied.push(info),
    onExit: () => exited(),
  });
  t.after(() => child.kill());
  await child.start();
  await sleep(100);
  assert.deepEqual(applied.map(info => info.presets[0].id), ['ok']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /malformed paseo\/presets\/changed/);
  await child.shutdown();
});

/**
 * A stand-in bridge for the plugin layer: answers the handshake, reports the
 * roster named by `STANDIN_INITIAL` on the first `paseo/presets` read, then
 * announces `STANDIN_LATE`. Every later read answers `STANDIN_LATE` and
 * announces it again, so an unchanged roster can be exercised too.
 */
function standInBridge(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo dsh presets stand-in ')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'dsh-presets-stand-in.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const roster = name => JSON.parse(process.env[name]).map(id => ({ id }));
let reads = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  const reply = result => send({ jsonrpc: '2.0', id: frame.id, result });
  if (frame.method === 'initialize') reply({ serverInfo: { name: 'stand-in', version: '0' }, route: { provider: 'p', model: 'm', reasoningEffort: null } });
  else if (frame.method === 'paseo/presets') {
    reply({ available: true, default: 'standard', current: 'standard', presets: reads++ === 0 ? roster('STANDIN_INITIAL') : roster('STANDIN_LATE') });
    setTimeout(() => send({ jsonrpc: '2.0', method: 'paseo/presets/changed', params: { available: true, default: 'standard', current: 'standard', presets: roster('STANDIN_LATE') } }), 300);
  } else if (frame.method === 'paseo/config/set') reply({ provider: 'p', model: 'm', reasoningEffort: null });
  else if (frame.method === 'paseo/commands') reply({ commands: [] });
  else if (frame.method === 'paseo/permission') reply({ available: false, current: null, presets: [] });
  else if (frame.method === 'shutdown') { reply({}); process.exit(0); }
  else reply({});
});
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

async function standInSession(t, initial, late) {
  if (process.platform === 'win32') return t.skip('the stand-in bridge is a POSIX script');
  const { DshSession } = require('../server/session.ts');
  const events = [];
  const session = new DshSession({
    sessionId: 'stand-in', cwd: os.tmpdir(), route: { provider: 'p', model: 'm' }, mode: 'build',
    env: { DSH_BINARY: standInBridge(t), STANDIN_INITIAL: JSON.stringify(initial), STANDIN_LATE: JSON.stringify(late) },
    models: [], thinkingOptions: [], capabilities: [], pluginId: 'dsh-paseo',
    emit: event => events.push(event), log() {},
  });
  t.after(() => session.close());
  await session.open();
  const configs = () => events.filter(e => e.type === 'session.config');
  const presetOptions = () => configs().at(-1)?.config.settings.find(s => s.id === 'preset')?.options.map(o => o.value);
  return { session, events, configs, presetOptions };
}

test('the composer offers the roster the bridge reports, as a Preset select', { timeout: 20000 }, async t => {
  const s = await standInSession(t, ['standard'], ['standard']);
  if (!s) return;
  assert.deepEqual(s.configs(), [], 'nothing is published before the provider announces the session');
  await s.session.loadPresets();
  s.session.configLive();
  const setting = s.session.configState().settings.find(item => item.id === 'preset');
  assert.deepEqual(setting.options, [{ label: 'standard', value: 'standard' }]);
  assert.equal(setting.value, 'standard');
});

test('a roster change announced before the session is live is folded into the first published config', { timeout: 20000 }, async t => {
  const s = await standInSession(t, ['standard'], ['standard', 'late']);
  if (!s) return;
  await s.session.loadPresets();
  await sleep(500);
  assert.deepEqual(s.configs(), [], 'no session.config before configLive()');
  s.session.configLive();
  // The provider publishes the config itself right after configLive().
  s.events.push({ type: 'session.config', sessionId: 'stand-in', config: s.session.configState() });
  assert.deepEqual(s.presetOptions(), ['standard', 'late'], 'the late preset is already in the first config');
});

test('a roster change announced after the session is live republishes the config once', { timeout: 20000 }, async t => {
  const s = await standInSession(t, ['standard'], ['standard', 'late']);
  if (!s) return;
  await s.session.loadPresets();
  s.session.configLive();
  await sleep(500);
  assert.equal(s.configs().length, 1, 'exactly one republish for the new preset');
  assert.deepEqual(s.presetOptions(), ['standard', 'late']);
  // A second read announces the same roster again: the composer already shows it.
  await s.session.loadPresets();
  await sleep(500);
  assert.equal(s.configs().length, 1, 'an unchanged roster is not republished');
});

test('an empty roster publishes no Preset select, and nothing is republished while it stays empty', { timeout: 20000 }, async t => {
  const s = await standInSession(t, [], []);
  if (!s) return;
  await s.session.loadPresets();
  s.session.configLive();
  await sleep(500);
  assert.equal(s.session.configState().settings.some(item => item.id === 'preset'), false);
  assert.deepEqual(s.configs(), []);
});
