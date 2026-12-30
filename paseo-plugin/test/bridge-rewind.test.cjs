const assert = require('node:assert/strict');
const { test } = require('node:test');
const { locateDsh, runtimeResolver } = require('./dsh-runtime.cjs');

const HIGH = { provider: 'fixture', model: 'reasoning', reasoningEffort: 'high' };
const LOW = { ...HIGH, reasoningEffort: 'low' };

async function bridgeApi(t) {
  const runtime = locateDsh();
  if (runtime === undefined) {
    t.skip('installed dsh runtime not found for the bridge to load');
    return undefined;
  }
  const hook = runtimeResolver(runtime.parentURL);
  t.after(() => hook.deregister?.());
  return import('../../dsh-bridge/lib/server.js');
}

function history() {
  return [
    { seq: 0, type: 'model/selection', data: LOW },
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { id: 'u1' } },
    { seq: 3, type: 'assistant/message', data: {} },
    { seq: 4, type: 'turn/end', data: { turn: 1 } },
    { seq: 5, type: 'turn/start', data: { turn: 2 } },
    { seq: 6, type: 'user/message', data: { id: 'u2' } },
    { seq: 7, type: 'turn/end', data: { turn: 2 } },
  ];
}

function fixture(api, options = {}) {
  const {
    events = history(),
    planActive = true,
    storedPreset = 'stored',
    createDataError,
    startError,
    sessionDataPresent = true,
    createFromDataPresent = true,
    directCreatePresent = true,
    presetsPresent = true,
  } = options;
  const order = [];
  const createdData = [];
  const fromData = [];
  const direct = [];
  const planSets = [];
  const resolved = [];
  const mounted = [];
  const selections = [];
  let inboxCleared = 0;
  const installs = [];
  const disposals = [];
  let selected = { ...HIGH };
  const oldAgent = {
    id: 'root',
    model: { current: () => ({ ...HIGH }), select: () => {} },
    inbox: { clear: () => {} },
  };
  const oldControl = { dispose: () => disposals.push('old') };
  const live = new Map([['root', oldAgent]]);
  const newAgent = {
    id: undefined,
    model: {
      current: () => ({ ...selected }),
      select(selection) { selections.push({ ...selection }); selected = { ...selection }; },
    },
    inbox: { clear: () => { inboxCleared += 1; } },
  };
  const source = {
    id: 'root',
    header: { id: 'root', cwd: '/tmp/project' },
    seq: events.at(-1)?.seq ?? -1,
    snapshotEvents: () => events.slice(),
  };
  const sessionData = sessionDataPresent ? {
    async create(id, meta, createOptions) {
      order.push('sessionData.create');
      if (createDataError !== undefined) throw createDataError;
      const data = {
        header: { id },
        flushCalls: 0,
        closeCalls: 0,
        async flush() { this.flushCalls += 1; },
        async close() { this.closeCalls += 1; },
      };
      createdData.push({ id, meta, options: createOptions, data });
      return data;
    },
  } : undefined;
  const installContext = () => ({
    on(event, fn, onOptions) {
      installs.push({ event, options: onOptions });
      return () => disposals.push('new');
    },
  });
  const ctx = {
    on() { return () => {}; },
    get(name) {
      if (name === 'sessions') return { get: id => String(id) === 'root' ? source : undefined };
      if (name === 'sessionData') return sessionData;
      if (name === 'planMode') {
        return {
          get: agent => {
            if (agent !== oldAgent) throw new Error('plan mode read on an unexpected agent');
            return { active: planActive };
          },
          set: (agent, active) => { planSets.push([agent, active]); return 'changed'; },
        };
      }
      if (name === 'agentPresets') {
        if (!presetsPresent) return undefined;
        return {
          resolve: async stored => { resolved.push(stored); return { id: 'resolved-preset' }; },
          mount: async (agentCtx, id) => { mounted.push([agentCtx, id]); },
        };
      }
      if (name === 'sessionProjections') {
        return {
          stateOf: (session, key) => {
            assert.equal(session, source);
            assert.equal(key, 'agentPreset');
            return storedPreset;
          },
        };
      }
      return undefined;
    },
    agents: {
      get: id => live.get(String(id)),
    },
  };
  if (directCreatePresent) {
    ctx.agents.create = async input => {
      order.push('agents.create');
      direct.push(input);
      newAgent.id = String(input.sessionId);
      if (input.setup !== undefined) {
        order.push('setup');
        await input.setup(installContext(), newAgent);
      }
      live.set(String(input.sessionId), newAgent);
      return { agent: newAgent, dispose: async () => {} };
    };
  }
  if (createFromDataPresent) {
    ctx.agents.createFromData = async (data, startOptions) => {
      order.push('createFromData');
      fromData.push({ data, options: startOptions });
      newAgent.id = String(data.header.id);
      if (startError !== undefined) {
        // The agent loop owns the data on entry and closes it before rejecting.
        await data.close();
        throw startError;
      }
      if (startOptions.setup !== undefined) {
        order.push('setup');
        await startOptions.setup(installContext(), newAgent);
      }
      live.set(String(data.header.id), newAgent);
      return { agent: newAgent, dispose: async () => {} };
    };
  }
  const bridge = Object.create(api.PaseoHarnessServer.prototype);
  Object.assign(bridge, {
    ctx,
    cwd: '/tmp/project',
    sessions: new Map([['root', { handle: { agent: oldAgent }, control: oldControl }]]),
    controls: new Map([['root', oldControl]]),
    retiredHandles: [],
  });
  return {
    bridge, ctx, events, source, oldAgent, oldControl, newAgent, order,
    createdData, fromData, direct, planSets, resolved, mounted, selections, installs, disposals,
    inboxCleared: () => inboxCleared,
  };
}

test('rewind sends writable SessionData through createFromData with mode create and preserves branch behavior', async t => {
  const api = await bridgeApi(t);
  if (!api) return;
  const f = fixture(api);
  const originalSeed = f.events.slice(0, 5);

  const result = await f.bridge.rewind({ sessionId: 'root', seq: 6 });

  assert.deepEqual(f.order, ['sessionData.create', 'createFromData', 'setup']);
  assert.equal(f.direct.length, 0, 'the empty-session create path must not run when SessionData is available');
  assert.equal(f.createdData.length, 1);
  const [{ id, meta, options, data }] = f.createdData;
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(result, { sessionId: id });
  assert.deepEqual(meta, {
    cwd: '/tmp/project',
    agentPreset: 'resolved-preset',
    isSeeded: true,
    parentSession: 'root',
  });
  assert.equal('origin' in meta, false, 'a normal branch must not be recorded as a subagent');
  assert.deepEqual(options, { seed: originalSeed, inheritedEventCount: 5 });
  assert.equal('parentSource' in options, false);

  assert.equal(f.fromData.length, 1);
  assert.equal(f.fromData[0].data, data, 'the same writable SessionData object is handed to createFromData');
  assert.equal(f.fromData[0].options.mode, 'create', '0.3 requires this mode; 0.4 tolerates create and rejects only restore');
  assert.deepEqual(f.fromData[0].options.agentOptions, HIGH);
  assert.equal(typeof f.fromData[0].options.setup, 'function');
  assert.deepEqual(Object.keys(f.fromData[0].options).sort(), ['agentOptions', 'mode', 'setup']);
  assert.equal(data.flushCalls, 0, 'the agent loop flushes the seed and inherited marker itself');
  assert.equal(data.closeCalls, 0, 'ownership stays with the started agent');

  assert.deepEqual(f.resolved, ['stored']);
  assert.equal(f.mounted.length, 1);
  assert.equal(f.mounted[0][1], 'resolved-preset');
  assert.equal(f.installs.length, 1);
  assert.equal(f.installs[0].event, 'agent/pre-step');
  assert.deepEqual(f.installs[0].options, { prepend: true });
  assert.deepEqual(f.planSets, [[f.newAgent, true]]);
  assert.equal(f.inboxCleared(), 1);
  assert.deepEqual(f.selections, [HIGH], 'the live route overrides the older recorded seed choice');
  assert.deepEqual(f.newAgent.model.current(), HIGH);
  assert.equal(f.bridge.sessions.get('root').handle.agent, f.newAgent);
  assert.equal(typeof f.bridge.controls.get('root').dispose, 'function');
  assert.notEqual(f.bridge.controls.get('root'), f.oldControl);
  assert.deepEqual(f.disposals, ['old']);
  assert.deepEqual(f.bridge.retiredHandles, [{ agent: f.oldAgent }]);
});

test('rewind with a 0.3-like mode requirement still succeeds because the new path passes mode create', async t => {
  const api = await bridgeApi(t);
  if (!api) return;
  const f = fixture(api);
  const realCreateFromData = f.ctx.agents.createFromData;
  f.ctx.agents.createFromData = async (data, options) => {
    if (options?.mode !== 'create') throw new Error('mode is required for createFromData');
    return realCreateFromData(data, options);
  };
  const result = await f.bridge.rewind({ sessionId: 'root', seq: 6 });
  assert.equal(result.sessionId, f.createdData[0].id);
  assert.equal(f.fromData.length, 1);
  assert.equal(f.fromData[0].data.header.id, result.sessionId);
});

test('rewind rejects loudly and leaves the old session intact when SessionData creation fails', async t => {
  const api = await bridgeApi(t);
  if (!api) return;
  const failure = new Error('session data unavailable');
  const f = fixture(api, { createDataError: failure });
  await assert.rejects(() => f.bridge.rewind({ sessionId: 'root', seq: 6 }), error => error === failure);
  assert.deepEqual(f.order, ['sessionData.create']);
  assert.equal(f.fromData.length, 0);
  assert.equal(f.direct.length, 0);
  assert.equal(f.bridge.sessions.get('root').handle.agent, f.oldAgent);
  assert.equal(f.bridge.controls.get('root'), f.oldControl);
  assert.deepEqual(f.bridge.retiredHandles, []);
  assert.deepEqual(f.disposals, []);
  assert.deepEqual(f.planSets, []);
});

test('rewind lets createFromData own and close data on startup failure without touching the live session', async t => {
  const api = await bridgeApi(t);
  if (!api) return;
  const failure = new Error('agent startup failed');
  const f = fixture(api, { startError: failure });
  await assert.rejects(() => f.bridge.rewind({ sessionId: 'root', seq: 6 }), error => error === failure);
  assert.deepEqual(f.order, ['sessionData.create', 'createFromData']);
  assert.equal(f.fromData.length, 1);
  const { data } = f.createdData[0];
  assert.equal(data.closeCalls, 1, 'the runtime closes data once; the bridge must not double-close it');
  assert.equal(data.flushCalls, 0);
  assert.equal(f.bridge.sessions.get('root').handle.agent, f.oldAgent);
  assert.equal(f.bridge.controls.get('root'), f.oldControl);
  assert.deepEqual(f.bridge.retiredHandles, []);
  assert.deepEqual(f.disposals, []);
  assert.deepEqual(f.planSets, []);
  assert.deepEqual(f.selections, [], 'no selection event is written on a failed branch');
});

for (const variant of [
  { label: 'no SessionData API', surface: { sessionDataPresent: false, createFromDataPresent: false } },
  { label: 'SessionData without createFromData', surface: { sessionDataPresent: true, createFromDataPresent: false } },
  { label: 'createFromData without SessionData', surface: { sessionDataPresent: false, createFromDataPresent: true } },
]) {
  test(`rewind falls back to agents.create when the runtime has ${variant.label}`, async t => {
    const api = await bridgeApi(t);
    if (!api) return;
    const f = fixture(api, { ...variant.surface, presetsPresent: false, planActive: false });
    const result = await f.bridge.rewind({ sessionId: 'root', seq: 6 });
    assert.deepEqual(f.order, ['agents.create', 'setup']);
    assert.equal(f.createdData.length, 0);
    assert.equal(f.fromData.length, 0);
    assert.equal(f.direct.length, 1);
    const request = f.direct[0];
    assert.match(request.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(result, { sessionId: request.sessionId });
    assert.deepEqual(request.meta, { cwd: '/tmp/project', isSeeded: true, parentSession: 'root' });
    assert.equal('origin' in request.meta, false);
    assert.equal('agentPreset' in request.meta, false);
    assert.deepEqual(request.agentOptions, HIGH);
    assert.equal(typeof request.setup, 'function');
    assert.deepEqual(request.seed, f.events.slice(0, 5));
    assert.equal(request.inheritedEventCount, 5);
    assert.deepEqual(Object.keys(request).sort(), ['agentOptions', 'inheritedEventCount', 'meta', 'seed', 'sessionId', 'setup']);
    assert.deepEqual(f.selections, [HIGH]);
    assert.deepEqual(f.planSets, []);
    assert.equal(f.bridge.sessions.get('root').handle.agent, f.newAgent);
    assert.deepEqual(f.bridge.retiredHandles, [{ agent: f.oldAgent }]);
  });
}

test('rewind still refuses to cross the first message before creating any data', async t => {
  const api = await bridgeApi(t);
  if (!api) return;
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u1' } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ];
  const f = fixture(api, { events });
  await assert.rejects(
    () => f.bridge.rewind({ sessionId: 'root', seq: 1 }),
    /cannot rewind past the very first message/,
  );
  assert.deepEqual(f.order, []);
  assert.equal(f.bridge.sessions.get('root').handle.agent, f.oldAgent);
  assert.deepEqual(f.bridge.retiredHandles, []);
});

test('rewind cancels an open turn, waits for its end, then seeds only through the prior turn', async t => {
  const api = await bridgeApi(t);
  if (!api) return;
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'turn/end', data: { turn: 1 } },
    { seq: 2, type: 'turn/start', data: { turn: 2 } },
    { seq: 3, type: 'user/message', data: { id: 'u2' } },
  ];
  const f = fixture(api, { events });
  const cancels = [];
  f.oldAgent.cancel = kind => {
    cancels.push(kind);
    f.events.push({ seq: 4, type: 'turn/end', data: { turn: 2 } });
    f.source.seq = 4;
  };
  await f.bridge.rewind({ sessionId: 'root', seq: 3 });
  assert.deepEqual(cancels, [{ kind: 'user' }]);
  assert.deepEqual(f.order, ['sessionData.create', 'createFromData', 'setup']);
  assert.deepEqual(f.createdData[0].options, {
    seed: [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'turn/end', data: { turn: 1 } },
    ],
    inheritedEventCount: 2,
  });
  assert.deepEqual(f.bridge.retiredHandles, [{ agent: f.oldAgent }]);
});
