require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { installReactNativeStub } = require('./helpers/react-native-stub.cjs');

const restoreReactNative = installReactNativeStub();
let mod;
try {
  mod = require('../client/chat-bubble-genui.tsx');
} finally {
  restoreReactNative();
}

const React = require('react');
const {
  extractFiber,
  isPluginInstallationLike,
  findSnapshotOnFiber,
  walkFiberForBridge,
  captureHostBridge,
  readBridgeCache,
  resetBridgeCache,
  subscribeBridgeCache,
  getBridgeCacheVersion,
  resolveGenuiBridge,
  buildGenuiData,
  prepareGenuiPayload,
  buildRendererProps,
  configureGenuiPollForTests,
  getGenuiPollState,
  acquireGenuiPollForTests,
  shouldPollGenuiBridge,
  MAX_POLL_ATTEMPTS,
  GenuiBubbleBlock,
} = mod;

/* ----------------------------- helpers ---------------------------------- */

function makeInstallation(id, serverId, renderers) {
  return {
    id,
    serverId,
    invoke() {},
    subscribe() { return () => {}; },
    timelineRenderers: renderers ?? [],
  };
}

function genuiRenderer(Component, schema) {
  return { kind: 'genui-block', version: 1, Component, ...(schema ? { schema } : {}) };
}

const DSH_INSTALL = makeInstallation('dsh-paseo', 'srv1');
const SNAPSHOT_FN = () => [DSH_INSTALL];
const subscribeFn = () => () => {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(2);
  }
  throw new Error('timed out waiting for condition');
}

/* --------------------------- extractFiber --------------------------------- */

test('extractFiber reads the Web (__reactFiber$) and RN instance-handle fibers', () => {
  const fiber = { type: 'View', return: null };

  const nonEnum = {};
  Object.defineProperty(nonEnum, '__reactFiber$abc123', { value: fiber, enumerable: false, configurable: true });
  assert.equal(extractFiber(nonEnum), fiber, 'non-enumerable __reactFiber$ must be found via own names');

  const enumNode = { '__reactFiber$zzz': fiber };
  assert.equal(extractFiber(enumNode), fiber, 'enumerable __reactFiber$ found too');

  assert.equal(extractFiber({ __internalInstanceHandle: fiber }), fiber);
  assert.equal(extractFiber({ _internalInstanceHandle: fiber }), fiber);
  assert.equal(extractFiber({ _internalFiberInstanceHandleDEV: fiber }), fiber);

  assert.equal(extractFiber(null), null);
  assert.equal(extractFiber(undefined), null);
  assert.equal(extractFiber({}), null);
  assert.equal(extractFiber('nope'), null);
  assert.equal(extractFiber(42), null);
});

/* --------------------- isPluginInstallationLike --------------------------- */

test('isPluginInstallationLike enforces the full installation contract', () => {
  assert.equal(isPluginInstallationLike(DSH_INSTALL), true);
  assert.equal(isPluginInstallationLike(makeInstallation('genui', 'srv1', [])), true);
  assert.equal(isPluginInstallationLike(null), false);
  assert.equal(isPluginInstallationLike(undefined), false);
  assert.equal(isPluginInstallationLike('x'), false);
  assert.equal(isPluginInstallationLike({ id: 'a', serverId: 'b' }), false, 'missing invoke/subscribe/renderers');
  assert.equal(isPluginInstallationLike({ id: 1, serverId: 'b', invoke() {}, subscribe() {}, timelineRenderers: [] }), false, 'id must be string');
  assert.equal(isPluginInstallationLike({ id: 'a', serverId: 'b', invoke() {}, subscribe() {}, timelineRenderers: {} }), false, 'timelineRenderers must be array');
  assert.equal(isPluginInstallationLike({ id: 'a', serverId: 'b', invoke: 'x', subscribe() {}, timelineRenderers: [] }), false, 'invoke must be function');
});

/* ----------------------- findSnapshotOnFiber ------------------------------ */

test('findSnapshotOnFiber recovers getSnapshot from updateQueue.stores (React 19) and the hook chain', () => {
  const decoy = { value: 'not-an-array', getSnapshot: () => 'nope' };
  const throwing = { getSnapshot: () => { throw new Error('boom'); } };
  const real = { value: [DSH_INSTALL], getSnapshot: SNAPSHOT_FN };
  const storesFiber = { updateQueue: { stores: [decoy, throwing, real] } };
  assert.equal(findSnapshotOnFiber(storesFiber), SNAPSHOT_FN, 'picks the store whose getSnapshot yields installations');

  const hook2 = { memoizedState: { getSnapshot: SNAPSHOT_FN }, next: null };
  const hook1 = { memoizedState: 'plain-state', next: hook2 };
  assert.equal(findSnapshotOnFiber({ memoizedState: hook1 }), SNAPSHOT_FN);

  const qHook = { memoizedState: [DSH_INSTALL], queue: { value: [DSH_INSTALL], getSnapshot: SNAPSHOT_FN }, next: null };
  assert.equal(findSnapshotOnFiber({ memoizedState: qHook }), SNAPSHOT_FN);

  assert.equal(findSnapshotOnFiber({ updateQueue: { stores: [decoy, throwing] } }), null);
  assert.equal(findSnapshotOnFiber({ memoizedState: { memoizedState: { getSnapshot: () => [] }, next: null } }), null, 'empty array has no installation');
  assert.equal(findSnapshotOnFiber({}), null);
});

/* ----------------------- walkFiberForBridge ------------------------------- */

test('walkFiberForBridge finds the provider (memoizedProps.plugin) and getSnapshot up the .return chain', () => {
  function ProviderComp() {}
  const storeFiber = { type: function PluginTimelineItemView() {}, updateQueue: { stores: [{ getSnapshot: SNAPSHOT_FN }] }, return: null };
  const providerFiber = { type: ProviderComp, memoizedProps: { plugin: DSH_INSTALL }, return: storeFiber };
  const rendererFiber = { type: function ChatBubbleRow() {}, memoizedProps: {}, return: providerFiber };
  const hostFiber = { type: 'View', memoizedProps: { style: {} }, return: rendererFiber };
  const leafFiber = { type: 'View', return: hostFiber };

  const found = walkFiberForBridge(leafFiber);
  assert.equal(found.provider, ProviderComp);
  assert.equal(found.getSnapshot, SNAPSHOT_FN);
  assert.equal(found.subscribe, null);

  const badProvider = { type: function Other() {}, memoizedProps: { plugin: { nope: true } }, return: null };
  const badFound = walkFiberForBridge({ type: 'View', return: badProvider });
  assert.equal(badFound.provider, null);
  assert.equal(badFound.getSnapshot, null);
  assert.equal(badFound.subscribe, null);

  assert.deepEqual(walkFiberForBridge(null), { provider: null, getSnapshot: null, subscribe: null });
});

test('walkFiberForBridge picks outermost PluginInstallationProvider across nested o -> l -> outer chain, ignoring other plugins', () => {
  resetBridgeCache();
  const OTHER_INSTALL = makeInstallation('other-plugin', 'srv1');
  function o() {}
  function l() {}
  function PluginInstallationProvider() {}
  function OtherPluginInstallationProvider() {}
  function LayoutCtx() {}
  function ComposersCtx() {}
  function RpcCtx() {}
  function TranslationCtx() {}
  function PaseoApiCtx() {}
  function QueryClientCtx() {}
  function RegistryHost() {}

  const getSnapshot = () => [DSH_INSTALL];
  // Build from top (outermost) down to the leaf so `.return` points outward.
  let current = {
    type: OtherPluginInstallationProvider,
    memoizedProps: { plugin: OTHER_INSTALL },
    return: null,
  };
  const chain = [
    [RegistryHost, undefined, { updateQueue: { stores: [{ value: [DSH_INSTALL], getSnapshot, subscribe: subscribeFn }] } }],
    [PluginInstallationProvider, DSH_INSTALL],
    [QueryClientCtx, undefined],
    [PaseoApiCtx, undefined],
    [TranslationCtx, undefined],
    [RpcCtx, undefined],
    [l, DSH_INSTALL],
    [ComposersCtx, undefined],
    [LayoutCtx, undefined],
    [o, DSH_INSTALL],
    ['View', undefined],
  ];
  for (const [type, plugin, extra] of chain) {
    current = {
      type,
      ...(plugin !== undefined ? { memoizedProps: { plugin } } : {}),
      ...(extra ?? {}),
      return: current,
    };
  }
  const leafFiber = current;

  const found = walkFiberForBridge(leafFiber);
  assert.equal(found.provider, PluginInstallationProvider, 'walk selects outermost provider with same anchorPlugin');
  assert.notEqual(found.provider, o, 'must not stop at innermost o');
  assert.notEqual(found.provider, l, 'must not stop at middle l');
  assert.equal(found.getSnapshot, getSnapshot);
  assert.equal(found.subscribe, subscribeFn);

  const node = {};
  Object.defineProperty(node, '__reactFiber$nested', { value: leafFiber, enumerable: false, configurable: true });
  captureHostBridge(node);
  assert.equal(readBridgeCache().provider, PluginInstallationProvider, 'captureHostBridge caches outermost provider');
  assert.equal(readBridgeCache().getSnapshot, getSnapshot);
  assert.equal(readBridgeCache().subscribe, subscribeFn);
  resetBridgeCache();
});

test('walkFiberForBridge is depth-bounded (no infinite loop on a runaway chain)', () => {
  function ProviderComp() {}
  let top = { type: ProviderComp, memoizedProps: { plugin: DSH_INSTALL }, return: null };
  let node = top;
  for (let i = 0; i < 500; i++) {
    node = { type: 'View', return: node };
  }
  const found = walkFiberForBridge(node);
  assert.equal(found.provider, null);
});

test('walkFiberForBridge captures the optional subscribe alongside getSnapshot from the same carrier (A5)', () => {
  const storesFiber = {
    updateQueue: { stores: [{ value: [DSH_INSTALL], getSnapshot: SNAPSHOT_FN, subscribe: subscribeFn }] },
    return: null,
  };
  const fromStore = walkFiberForBridge({ type: 'View', return: storesFiber });
  assert.equal(fromStore.getSnapshot, SNAPSHOT_FN);
  assert.equal(fromStore.subscribe, subscribeFn, 'store.subscribe captured');

  const qHook = {
    memoizedState: [DSH_INSTALL],
    queue: { value: [DSH_INSTALL], getSnapshot: SNAPSHOT_FN, subscribe: subscribeFn },
    next: null,
  };
  const fromQueue = walkFiberForBridge({ type: 'View', memoizedState: qHook });
  assert.equal(fromQueue.getSnapshot, SNAPSHOT_FN);
  assert.equal(fromQueue.subscribe, subscribeFn, 'hook.queue.subscribe captured');

  const stateHook = {
    memoizedState: { getSnapshot: SNAPSHOT_FN, subscribe: subscribeFn },
    next: null,
  };
  const fromState = walkFiberForBridge({ type: 'View', memoizedState: stateHook });
  assert.equal(fromState.getSnapshot, SNAPSHOT_FN);
  assert.equal(fromState.subscribe, subscribeFn, 'hook.memoizedState.subscribe captured');

  // A non-function subscribe is ignored.
  const nonFn = { updateQueue: { stores: [{ getSnapshot: SNAPSHOT_FN, subscribe: 'nope' }] }, return: null };
  const ignored = walkFiberForBridge({ type: 'View', return: nonFn });
  assert.equal(ignored.getSnapshot, SNAPSHOT_FN);
  assert.equal(ignored.subscribe, null);
});

/* --------------- captureHostBridge: pure Fiber discovery ------------------ */

function makeBridgeChain(ProviderComp, snapshotFn = SNAPSHOT_FN, subscribe) {
  const store = { value: [DSH_INSTALL], getSnapshot: snapshotFn };
  if (subscribe !== undefined) store.subscribe = subscribe;
  const storeFiber = { type: function PluginTimelineItemView() {}, updateQueue: { stores: [store] }, return: null };
  const providerFiber = { type: ProviderComp, memoizedProps: { plugin: DSH_INSTALL }, return: storeFiber };
  const rendererFiber = { type: function ChatBubbleRow() {}, memoizedProps: {}, return: providerFiber };
  return { type: 'View', memoizedProps: { style: {} }, return: rendererFiber };
}

test('captureHostBridge populates the cache from a Web (__reactFiber$) chain', () => {
  resetBridgeCache();
  function ProviderComp() {}
  const node = {};
  Object.defineProperty(node, '__reactFiber$k', { value: makeBridgeChain(ProviderComp), enumerable: false, configurable: true });

  captureHostBridge(node);
  const cache = readBridgeCache();
  assert.equal(cache.provider, ProviderComp);
  assert.equal(cache.getSnapshot, SNAPSHOT_FN);
  assert.equal(cache.subscribe, null);

  captureHostBridge(null);
  assert.equal(readBridgeCache().provider, ProviderComp);
  resetBridgeCache();
});

test('captureHostBridge populates the cache from an RN (__internalInstanceHandle) chain', () => {
  resetBridgeCache();
  function ProviderComp() {}
  const node = { __internalInstanceHandle: makeBridgeChain(ProviderComp) };

  captureHostBridge(node);
  const cache = readBridgeCache();
  assert.equal(cache.provider, ProviderComp, 'provider recovered from the RN instance handle');
  assert.equal(cache.getSnapshot, SNAPSHOT_FN, 'getSnapshot recovered from updateQueue.stores');
  resetBridgeCache();
});

test('captureHostBridge captures subscribe together with getSnapshot (A5)', () => {
  resetBridgeCache();
  function ProviderComp() {}
  const node = { __internalInstanceHandle: makeBridgeChain(ProviderComp, SNAPSHOT_FN, subscribeFn) };

  captureHostBridge(node);
  const cache = readBridgeCache();
  assert.equal(cache.getSnapshot, SNAPSHOT_FN);
  assert.equal(cache.subscribe, subscribeFn, 'subscribe cached alongside getSnapshot');
  resetBridgeCache();
});

test('captureHostBridge never touches globalThis.__r (no Metro dependency)', () => {
  resetBridgeCache();
  function ProviderComp() {}
  const node = { __internalInstanceHandle: makeBridgeChain(ProviderComp) };

  let touched = false;
  Object.defineProperty(globalThis, '__r', {
    configurable: true,
    get() { touched = true; throw new Error('__r must not be read'); },
  });
  try {
    captureHostBridge(node);
    const cache = readBridgeCache();
    assert.equal(cache.provider, ProviderComp);
    assert.equal(cache.getSnapshot, SNAPSHOT_FN);
    assert.equal(touched, false, 'globalThis.__r was read during discovery');
  } finally {
    delete globalThis.__r;
    resetBridgeCache();
  }
});

test('captureHostBridge short-circuits once cached: different provider ignored until reset (A5)', () => {
  resetBridgeCache();
  function ProviderComp() {}
  const node = { __internalInstanceHandle: makeBridgeChain(ProviderComp) };

  let notifications = 0;
  const unsubscribe = subscribeBridgeCache(() => { notifications += 1; });
  try {
    captureHostBridge(node);
    const versionAfterFirst = getBridgeCacheVersion();
    assert.equal(notifications, 1);

    // Same references: no walk result change, no notification.
    captureHostBridge(node);
    captureHostBridge(node);
    assert.equal(notifications, 1, 'identical captures must not re-notify');
    assert.equal(getBridgeCacheVersion(), versionAfterFirst, 'version is stable when nothing changed');

    // Short-circuit: a full cache is not overwritten by a different provider.
    function OtherProvider() {}
    captureHostBridge({ __internalInstanceHandle: makeBridgeChain(OtherProvider) });
    assert.equal(notifications, 1, 'full cache short-circuits before discovery');
    assert.equal(getBridgeCacheVersion(), versionAfterFirst, 'no version bump while cached');
    assert.equal(readBridgeCache().provider, ProviderComp, 'cached provider stays until reset');

    // resetBridgeCache clears AND notifies subscribers.
    resetBridgeCache();
    assert.equal(notifications, 2, 'reset notifies subscribers');
    assert.deepEqual(readBridgeCache(), { provider: null, getSnapshot: null, subscribe: null });

    // After reset, a fresh capture is accepted again.
    captureHostBridge({ __internalInstanceHandle: makeBridgeChain(OtherProvider) });
    assert.equal(notifications, 3, 'fresh discovery after reset notifies');
    assert.equal(readBridgeCache().provider, OtherProvider);
  } finally {
    unsubscribe();
    resetBridgeCache();
  }
});

test('resetBridgeCache always notifies subscribers and bumps the version (A5)', () => {
  resetBridgeCache();
  let notifications = 0;
  const unsubscribe = subscribeBridgeCache(() => { notifications += 1; });
  try {
    const before = getBridgeCacheVersion();
    resetBridgeCache();
    assert.equal(notifications, 1);
    assert.equal(getBridgeCacheVersion(), before + 1);
  } finally {
    unsubscribe();
    resetBridgeCache();
  }
});

test('resetBridgeCache lets resolution recover with a fresh capture (pure layer)', () => {
  resetBridgeCache();
  function ProviderA() {}
  function ProviderB() {}
  function Renderer() {}
  const genuiInst = makeInstallation('genui', 'srv1', [genuiRenderer(Renderer)]);
  const snapA = () => [DSH_INSTALL];
  const snapB = () => [DSH_INSTALL, genuiInst];

  captureHostBridge({ __internalInstanceHandle: makeBridgeChain(ProviderA, snapA) });
  assert.equal(resolveGenuiBridge(readBridgeCache().provider, readBridgeCache().getSnapshot, 'srv1'), null);

  // Cache full: ProviderB (whose snapshot HAS genui) is ignored until reset.
  captureHostBridge({ __internalInstanceHandle: makeBridgeChain(ProviderB, snapB) });
  assert.equal(readBridgeCache().provider, ProviderA);
  assert.equal(resolveGenuiBridge(readBridgeCache().provider, readBridgeCache().getSnapshot, 'srv1'), null);

  // reset -> new capture walks again and picks up genui.
  resetBridgeCache();
  assert.deepEqual(readBridgeCache(), { provider: null, getSnapshot: null, subscribe: null });
  captureHostBridge({ __internalInstanceHandle: makeBridgeChain(ProviderB, snapB) });
  const cache = readBridgeCache();
  assert.equal(cache.provider, ProviderB);
  const target = resolveGenuiBridge(cache.provider, cache.getSnapshot, 'srv1');
  assert.ok(target);
  assert.equal(target.Renderer, Renderer);
  resetBridgeCache();
});

/* ------------------------- resolveGenuiBridge ----------------------------- */

test('resolveGenuiBridge returns the genui target or null (graceful degradation)', () => {
  function Provider() {}
  function Renderer() {}
  const schema = { safeParse: (v) => ({ success: true, data: v }) };
  const genui = makeInstallation('genui', 'srv1', [genuiRenderer(Renderer, schema)]);
  const snapWithGenui = () => [DSH_INSTALL, genui];

  const target = resolveGenuiBridge(Provider, snapWithGenui, 'srv1');
  assert.ok(target);
  assert.equal(target.installation, genui);
  assert.equal(target.Provider, Provider);
  assert.equal(target.Renderer, Renderer);
  assert.equal(target.schema, schema);

  assert.equal(resolveGenuiBridge(Provider, snapWithGenui, 'srv2'), null);
  assert.equal(resolveGenuiBridge(Provider, SNAPSHOT_FN, 'srv1'), null);
  assert.equal(resolveGenuiBridge(null, snapWithGenui, 'srv1'), null);
  assert.equal(resolveGenuiBridge(Provider, null, 'srv1'), null);
  assert.equal(resolveGenuiBridge(Provider, () => { throw new Error('x'); }, 'srv1'), null);
  const badRendererInst = makeInstallation('genui', 'srv1', [{ kind: 'genui-block', version: 1 }]);
  assert.equal(resolveGenuiBridge(Provider, () => [badRendererInst], 'srv1'), null);
  const wrongKind = makeInstallation('genui', 'srv1', [{ kind: 'other', version: 1, Component: Renderer }]);
  assert.equal(resolveGenuiBridge(Provider, () => [wrongKind], 'srv1'), null);
});

/* --------------------------- buildGenuiData ------------------------------- */

test('buildGenuiData maps the segment and only includes a real messageId', () => {
  const segment = { kind: 'block', language: 'ui', code: 'Card("x")', complete: true, fenceIndex: 2 };
  assert.deepEqual(buildGenuiData(segment, 'm1'), {
    language: 'ui', code: 'Card("x")', complete: true, fenceIndex: 2, messageId: 'm1',
  });
  assert.deepEqual(buildGenuiData(segment), {
    language: 'ui', code: 'Card("x")', complete: true, fenceIndex: 2,
  });
  assert.deepEqual(buildGenuiData(segment, ''), {
    language: 'ui', code: 'Card("x")', complete: true, fenceIndex: 2,
  }, 'empty messageId is dropped');
});

/* ------------------------ prepareGenuiPayload ----------------------------- */

test('prepareGenuiPayload applies the schema and degrades to null on rejection', () => {
  const data = { language: 'ui', code: 'X' };
  assert.equal(prepareGenuiPayload({ Renderer: () => {} }, data), data);
  const okSchema = { safeParse: () => ({ success: true, data: { parsed: true } }) };
  assert.deepEqual(prepareGenuiPayload({ Renderer: () => {}, schema: okSchema }, data), { parsed: true });
  const nodataSchema = { safeParse: () => ({ success: true }) };
  assert.equal(prepareGenuiPayload({ Renderer: () => {}, schema: nodataSchema }, data), data);
  const badSchema = { safeParse: () => ({ success: false }) };
  assert.equal(prepareGenuiPayload({ Renderer: () => {}, schema: badSchema }, data), null);
});

/* ------------------------ buildRendererProps: host ------------------------ */

test('buildRendererProps passes the FULL host ({ id, label }) through to genui', () => {
  function Renderer() {}
  const host = { id: 'srv1', label: 'My Ubuntu Server' };
  const theme = { colors: {} };
  const layout = { compact: false, platform: 'web' };
  const timestamp = new Date(0);
  const playAudio = async () => {};
  const props = { segment: { kind: 'block', language: 'ui', code: 'X', complete: true, fenceIndex: 0 }, agentId: 'agent-9', host, messageId: 'm1', theme, layout, timestamp, playAudio };
  const payload = { language: 'ui', code: 'X', complete: true, fenceIndex: 0, messageId: 'm1' };

  const out = buildRendererProps(props, payload);
  assert.equal(out.agentId, 'agent-9');
  assert.equal(out.theme, theme);
  assert.deepEqual(out.host, host, 'host must carry both id and label');
  assert.equal(out.host.label, 'My Ubuntu Server', 'label must not be dropped (was serverId-only before)');
  assert.equal(out.layout, layout);
  assert.equal(out.timestamp, timestamp);
  assert.equal(out.playAudio, playAudio);
  assert.deepEqual(out.item, { type: 'plugin', kind: 'genui-block', version: 1, data: payload });
});

/* --------------------------- A6 polling singleton ------------------------- */

test('A6 shared singleton poller: two unresolved blocks share one tick counter', async () => {
  configureGenuiPollForTests({ baseMs: 20, maxMs: 1000 });
  assert.deepEqual(getGenuiPollState(), { refs: 0, delayMs: 20, ticks: 0 });

  const release1 = acquireGenuiPollForTests();
  const release2 = acquireGenuiPollForTests();
  try {
    assert.equal(getGenuiPollState().refs, 2);
    await waitFor(() => getGenuiPollState().ticks >= 1);
    assert.equal(getGenuiPollState().ticks, 1, 'both blocks share one poller -> one tick per period');

    // Releasing one lease keeps the shared poller running.
    release1();
    assert.equal(getGenuiPollState().refs, 1);
    await waitFor(() => getGenuiPollState().ticks >= 2);
    assert.equal(getGenuiPollState().ticks, 2);
  } finally {
    release1();
    release2();
  }
  assert.equal(getGenuiPollState().refs, 0);
});

test('A6 poller backs off exponentially and caps at maxMs', async () => {
  configureGenuiPollForTests({ baseMs: 20, maxMs: 50 });
  const release = acquireGenuiPollForTests();
  try {
    assert.deepEqual(getGenuiPollState(), { refs: 1, delayMs: 20, ticks: 0 });
    await waitFor(() => getGenuiPollState().ticks >= 1);
    assert.equal(getGenuiPollState().ticks, 1);
    assert.equal(getGenuiPollState().delayMs, 40, 'delay doubles after first tick');

    await waitFor(() => getGenuiPollState().ticks >= 2);
    assert.equal(getGenuiPollState().ticks, 2);
    assert.equal(getGenuiPollState().delayMs, 50, 'delay capped at maxMs');

    await waitFor(() => getGenuiPollState().ticks >= 3);
    assert.equal(getGenuiPollState().delayMs, 50, 'delay stays at maxMs');
  } finally {
    release();
  }
  assert.deepEqual(getGenuiPollState(), { refs: 0, delayMs: 20, ticks: 0 });
});

test('A6 poller stops and resets backoff once all blocks resolve/unmount', async () => {
  configureGenuiPollForTests({ baseMs: 15, maxMs: 120 });
  let notifications = 0;
  const unsubscribe = subscribeBridgeCache(() => { notifications += 1; });
  const release = acquireGenuiPollForTests();
  try {
    await waitFor(() => getGenuiPollState().ticks >= 1);
  } finally {
    release();
  }
  const notificationsAtStop = notifications;
  const stateAtStop = getGenuiPollState();
  assert.equal(stateAtStop.refs, 0);
  assert.equal(stateAtStop.ticks, 0, 'ticks reset on stop');
  assert.equal(stateAtStop.delayMs, 15, 'backoff reset to base on stop');

  await sleep(150);
  assert.equal(getGenuiPollState().refs, 0);
  assert.equal(getGenuiPollState().ticks, 0, 'no ticks after stopping');
  assert.equal(notifications, notificationsAtStop, 'no bridge notifications after stopping');
  unsubscribe();
});

test('A6 blocks with a real cache.subscribe never poll', () => {
  const cache = { provider: function Provider() {}, getSnapshot: SNAPSHOT_FN, subscribe: null };
  assert.equal(shouldPollGenuiBridge(cache, false), true);
  assert.equal(
    shouldPollGenuiBridge({ ...cache, subscribe: subscribeFn }, false),
    false,
    'available subscribe -> no polling',
  );
  assert.equal(shouldPollGenuiBridge(cache, true), false, 'resolved bridge -> no polling');
  assert.equal(shouldPollGenuiBridge({ ...cache, provider: null }, false), false, 'no provider -> no polling');
  assert.equal(shouldPollGenuiBridge({ ...cache, getSnapshot: null }, false), false, 'no snapshot -> no polling');
});

/* ---------------------- Regression: subscribe backfill --------------------- */

test('captureHostBridge backfills a missing subscribe without overwriting cached provider/snapshot', () => {
  resetBridgeCache();
  function ProviderA() {}
  function ProviderB() {}
  const nodeNoSub = { __internalInstanceHandle: makeBridgeChain(ProviderA) };
  captureHostBridge(nodeNoSub);
  assert.equal(readBridgeCache().provider, ProviderA);
  assert.equal(readBridgeCache().subscribe, null);

  // Later capture exposes subscribe; cached provider/getSnapshot stay put.
  const sub2 = () => () => {};
  const nodeWithSub = { __internalInstanceHandle: makeBridgeChain(ProviderB, () => [DSH_INSTALL], sub2) };
  captureHostBridge(nodeWithSub);
  const filled = readBridgeCache();
  assert.equal(filled.provider, ProviderA, 'already-cached provider is not replaced during subscribe backfill');
  assert.equal(filled.getSnapshot, SNAPSHOT_FN);
  assert.equal(filled.subscribe, sub2, 'missing subscribe was backfilled');

  // Now all three are cached: a further capture with another subscribe short-circuits.
  let notifications = 0;
  const off = subscribeBridgeCache(() => { notifications += 1; });
  try {
    const sub3 = () => () => {};
    captureHostBridge({ __internalInstanceHandle: makeBridgeChain(ProviderB, SNAPSHOT_FN, sub3) });
    assert.equal(notifications, 0, 'full cache (including subscribe) short-circuits');
    assert.equal(readBridgeCache().subscribe, sub2);
  } finally {
    off();
    resetBridgeCache();
  }
});

/* ---------------------- Regression: bounded polling ------------------------ */

test('shared poller stops after MAX_POLL_ATTEMPTS and resets after all leases release', async () => {
  configureGenuiPollForTests({ baseMs: 5, maxMs: 15 });
  let notifications = 0;
  const unsubscribe = subscribeBridgeCache(() => { notifications += 1; });
  const release = acquireGenuiPollForTests();
  try {
    await waitFor(() => getGenuiPollState().ticks >= MAX_POLL_ATTEMPTS, 3000);
    // Give any stray timer room to fire once more if the cap were broken.
    await sleep(80);
    assert.equal(getGenuiPollState().ticks, MAX_POLL_ATTEMPTS, 'ticks stop at MAX_POLL_ATTEMPTS');
    const settledNotifications = notifications;
    await sleep(60);
    assert.equal(getGenuiPollState().ticks, MAX_POLL_ATTEMPTS, 'no timer wakeups after the attempt cap');
    assert.equal(notifications, settledNotifications, 'no bridge notifications after polling stops');
    assert.equal(getGenuiPollState().refs, 1, 'active lease is still tracked until released');
  } finally {
    release();
    unsubscribe();
  }
  assert.equal(getGenuiPollState().refs, 0);
  assert.equal(getGenuiPollState().ticks, 0);
  configureGenuiPollForTests({ baseMs: 500, maxMs: 8000 });
});

/* ---------------- Regression: genui uninstall fallback -------------------- */

function depsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, i) => Object.is(item, b[i]));
}

/** Minimal React-19 hooks dispatcher harness (mount / re-render / passive effects / unmount). */
function createHookHarness() {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooks = [];
  let hookIndex = 0;
  let pendingEffects = [];
  let rendering = false;
  let dirty = false;
  let currentFn = null;
  let currentProps = null;
  let passes = [];

  function requestRender() {
    if (rendering) { dirty = true; return; }
    flush();
  }

  const dispatcher = {
    useState(initial) {
      const i = hookIndex++;
      if (!hooks[i]) {
        const slot = { value: typeof initial === 'function' ? initial() : initial };
        slot.set = (next) => {
          const val = typeof next === 'function' ? next(slot.value) : next;
          if (!Object.is(val, slot.value)) { slot.value = val; requestRender(); }
        };
        hooks[i] = slot;
      }
      const slot = hooks[i];
      return [slot.value, slot.set];
    },
    useRef(initial) {
      const i = hookIndex++;
      if (!hooks[i]) hooks[i] = { current: initial };
      return hooks[i];
    },
    useMemo(factory, deps) {
      const i = hookIndex++;
      if (hooks[i] && depsEqual(hooks[i].deps, deps)) return hooks[i].value;
      const value = factory();
      hooks[i] = { value, deps };
      return value;
    },
    useCallback(cb, deps) { return dispatcher.useMemo(() => cb, deps); },
    useEffect(create, deps) {
      const i = hookIndex++;
      const prev = hooks[i];
      if (!prev || !depsEqual(prev.deps, deps)) {
        pendingEffects.push(() => {
          const target = hooks[i] || { deps: undefined };
          if (typeof target.cleanup === 'function') target.cleanup();
          const cleanup = create();
          target.deps = deps;
          target.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
          hooks[i] = target;
        });
      }
    },
    useLayoutEffect(create, deps) { return dispatcher.useEffect(create, deps); },
    useSyncExternalStore(subscribe, getSnapshot) {
      const value = getSnapshot();
      const latest = dispatcher.useRef({ value });
      latest.current.value = value;
      dispatcher.useEffect(() => {
        const check = () => {
          const next = getSnapshot();
          if (!Object.is(next, latest.current.value)) {
            latest.current.value = next;
            requestRender();
          }
        };
        const off = subscribe(check);
        check();
        return typeof off === 'function' ? off : undefined;
      }, [subscribe, getSnapshot]);
      return value;
    },
    useContext(ctx) { return ctx._currentValue ?? null; },
    useDebugValue() {},
    useId() { return 'test-id'; },
  };

  function renderOnce() {
    const prev = internals.H;
    internals.H = dispatcher;
    hookIndex = 0;
    pendingEffects = [];
    rendering = true;
    let output;
    try {
      output = currentFn(currentProps);
    } finally {
      rendering = false;
      internals.H = prev;
    }
    passes.push(output);
    const effects = pendingEffects;
    pendingEffects = [];
    for (const run of effects) run();
  }

  function flush() {
    let guardCount = 0;
    do {
      dirty = false;
      renderOnce();
      guardCount += 1;
      if (guardCount > 50) throw new Error('hook harness exceeded 50 synchronous renders');
    } while (dirty);
  }

  return {
    get passes() { return passes; },
    render(fn, props) {
      currentFn = fn;
      currentProps = props;
      passes = [];
      flush();
      return passes[passes.length - 1];
    },
    unmount() {
      for (const hook of hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          hook.cleanup();
          hook.cleanup = undefined;
        }
      }
    },
  };
}

test('GenuiBlockInner keeps host subscription after resolving and falls back when genui is disabled/uninstalled', () => {
  resetBridgeCache();
  const harness = createHookHarness();
  const hostListeners = new Set();
  let hostSubscribeCalls = 0;
  function hostSubscribe(listener) {
    hostSubscribeCalls += 1;
    hostListeners.add(listener);
    return () => hostListeners.delete(listener);
  }

  function ProviderComp() {}
  function GenuiRenderer() {}
  const genuiInst = makeInstallation('genui', 'srv1', [genuiRenderer(GenuiRenderer)]);
  let liveSnapshot = [DSH_INSTALL, genuiInst];
  const liveGetSnapshot = () => liveSnapshot;

  try {
    captureHostBridge({
      __internalInstanceHandle: makeBridgeChain(ProviderComp, liveGetSnapshot, hostSubscribe),
    });
    const Inner = GenuiBubbleBlock({
      segment: { kind: 'block', language: 'ui', code: 'Card("hi")', complete: true, fenceIndex: 0 },
    }).props.children.type;
    const blockProps = {
      segment: { kind: 'block', language: 'ui', code: 'Card("hi")', complete: true, fenceIndex: 0 },
      agentId: 'agent-1',
      host: { id: 'srv1', label: 'srv1' },
      theme: { colors: { foregroundMuted: '#888' } },
      layout: { compact: false, platform: 'web' },
      timestamp: new Date(0),
      playAudio: null,
    };

    const mounted = harness.render(Inner, blockProps);
    assert.equal(mounted.type, ProviderComp, 'renders genui through host Provider when installed');
    assert.equal(mounted.props.children.type, GenuiRenderer);
    assert.equal(hostListeners.size, 1, 'subscribed to the host registry store');

    // genui uninstalled/disabled at runtime -> host store notifies -> FallbackCode.
    liveSnapshot = [DSH_INSTALL];
    for (const listener of [...hostListeners]) listener();
    const afterDisable = harness.render(Inner, blockProps);
    assert.equal(afterDisable.type.name, 'FallbackCode', 'falls back to FallbackCode once genui disappears');
    assert.equal(hostListeners.size, 1, 'host subscription is KEPT while showing the fallback');

    // genui re-enabled -> host store notifies -> live renderer again.
    liveSnapshot = [DSH_INSTALL, genuiInst];
    for (const listener of [...hostListeners]) listener();
    const recovered = harness.render(Inner, blockProps);
    assert.equal(recovered.type, ProviderComp, 'recovers live genui renderer when it comes back');
    assert.equal(hostSubscribeCalls, 1, 'subscription effect was not torn down/recreated by found toggles');

    harness.unmount();
    assert.equal(hostListeners.size, 0, 'host subscription cleaned up on unmount');
  } finally {
    harness.unmount();
    resetBridgeCache();
  }
});
