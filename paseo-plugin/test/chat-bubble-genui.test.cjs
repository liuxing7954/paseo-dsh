require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');

/**
 * Unit tests for the zero-hardcoded-ID genui bridge discovery in
 * `chat-bubble-genui.tsx`.
 *
 * These exercise the PURE discovery/resolution functions (no React renderer is
 * mounted), which is where the old hardcoded-Metro-ID bug lived:
 *   - Fiber extraction on Web (`__reactFiber$`) and RN (`__internalInstanceHandle`)
 *   - `getSnapshot` discovery via React 19 `updateQueue.stores` AND the hook chain
 *   - upward walk that recovers `PluginInstallationProvider` + `getSnapshot`
 *   - `captureHostBridge` populating the module cache from a Web AND an RN fiber,
 *     with NO dependency on `globalThis.__r`, and idempotent (repeat captures do
 *     not re-notify subscribers)
 *   - `resolveGenuiBridge` / `prepareGenuiPayload` graceful degradation
 *   - full `host` ({ id, label }) pass-through to the renderer props
 */

function stubReactNative() {
  const stub = () => function Stub() { return null; };
  return {
    Platform: { OS: 'web', select: (o) => o.web ?? o.default },
    StyleSheet: { create: (v) => v, flatten: (v) => v },
    Text: stub(),
    View: stub(),
  };
}

const originalLoad = Module._load;
Module._load = function load(request) {
  if (request === 'react-native') return stubReactNative();
  return originalLoad.apply(this, arguments);
};
let mod;
try {
  mod = require('../client/chat-bubble-genui.tsx');
} finally {
  Module._load = originalLoad;
}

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

/* --------------------------- extractFiber --------------------------------- */

test('extractFiber reads the Web (__reactFiber$) and RN instance-handle fibers', () => {
  const fiber = { type: 'View', return: null };

  // Web / Electron (React DOM 19): own, possibly NON-enumerable __reactFiber$ key.
  const nonEnum = {};
  Object.defineProperty(nonEnum, '__reactFiber$abc123', { value: fiber, enumerable: false, configurable: true });
  assert.equal(extractFiber(nonEnum), fiber, 'non-enumerable __reactFiber$ must be found via own names');

  const enumNode = { '__reactFiber$zzz': fiber };
  assert.equal(extractFiber(enumNode), fiber, 'enumerable __reactFiber$ found too');

  // React Native Fabric / Paper handles.
  assert.equal(extractFiber({ __internalInstanceHandle: fiber }), fiber);
  assert.equal(extractFiber({ _internalInstanceHandle: fiber }), fiber);
  assert.equal(extractFiber({ _internalFiberInstanceHandleDEV: fiber }), fiber);

  // Misses degrade to null (never throw).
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
  // (1) updateQueue.stores: a decoy store (bad getSnapshot) then the real one.
  const decoy = { value: 'not-an-array', getSnapshot: () => 'nope' };
  const throwing = { getSnapshot: () => { throw new Error('boom'); } };
  const real = { value: [DSH_INSTALL], getSnapshot: SNAPSHOT_FN };
  const storesFiber = { updateQueue: { stores: [decoy, throwing, real] } };
  assert.equal(findSnapshotOnFiber(storesFiber), SNAPSHOT_FN, 'picks the store whose getSnapshot yields installations');

  // (2) hook chain via memoizedState.{getSnapshot} (spec path), second hook.
  const hook2 = { memoizedState: { getSnapshot: SNAPSHOT_FN }, next: null };
  const hook1 = { memoizedState: 'plain-state', next: hook2 };
  assert.equal(findSnapshotOnFiber({ memoizedState: hook1 }), SNAPSHOT_FN);

  // (3) hook chain via hook.queue.{getSnapshot} (React useSyncExternalStore inst).
  const qHook = { memoizedState: [DSH_INSTALL], queue: { value: [DSH_INSTALL], getSnapshot: SNAPSHOT_FN }, next: null };
  assert.equal(findSnapshotOnFiber({ memoizedState: qHook }), SNAPSHOT_FN);

  // (4) Nothing valid -> null (never returns a getter that yields non-installations).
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

  // A provider whose plugin prop is NOT installation-like is skipped.
  const badProvider = { type: function Other() {}, memoizedProps: { plugin: { nope: true } }, return: null };
  const badFound = walkFiberForBridge({ type: 'View', return: badProvider });
  assert.equal(badFound.provider, null);
  assert.equal(badFound.getSnapshot, null);

  // null start fiber is safe.
  assert.deepEqual(walkFiberForBridge(null), { provider: null, getSnapshot: null });
});

test('walkFiberForBridge is depth-bounded (no infinite loop on a runaway chain)', () => {
  function ProviderComp() {}
  // Build a chain far longer than MAX_FIBER_DEPTH with the provider only at the very top.
  let top = { type: ProviderComp, memoizedProps: { plugin: DSH_INSTALL }, return: null };
  let node = top;
  for (let i = 0; i < 500; i++) {
    node = { type: 'View', return: node };
  }
  const found = walkFiberForBridge(node);
  // Provider is beyond the depth cap, so it is not reached — but the walk terminates.
  assert.equal(found.provider, null);
});

/* --------------- captureHostBridge: pure Fiber discovery ------------------ */

// Build a realistic ancestor chain: host View -> renderer -> Provider(plugin) ->
// item view that called useSyncExternalStore (updateQueue.stores carries getSnapshot).
function makeBridgeChain(ProviderComp) {
  const storeFiber = { type: function PluginTimelineItemView() {}, updateQueue: { stores: [{ value: [DSH_INSTALL], getSnapshot: SNAPSHOT_FN }] }, return: null };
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

  // unmount callback (null) is a no-op that does not throw or clear the cache.
  captureHostBridge(null);
  assert.equal(readBridgeCache().provider, ProviderComp);
  resetBridgeCache();
});

test('captureHostBridge populates the cache from an RN (__internalInstanceHandle) chain', () => {
  resetBridgeCache();
  function ProviderComp() {}
  // React Native host instance: the fiber handle lives on __internalInstanceHandle.
  const node = { __internalInstanceHandle: makeBridgeChain(ProviderComp) };

  captureHostBridge(node);
  const cache = readBridgeCache();
  assert.equal(cache.provider, ProviderComp, 'provider recovered from the RN instance handle');
  assert.equal(cache.getSnapshot, SNAPSHOT_FN, 'getSnapshot recovered from updateQueue.stores');
  resetBridgeCache();
});

test('captureHostBridge never touches globalThis.__r (no Metro dependency)', () => {
  resetBridgeCache();
  function ProviderComp() {}
  const node = { __internalInstanceHandle: makeBridgeChain(ProviderComp) };

  // If any code path reads globalThis.__r, this getter throws and (because
  // captureHostBridge wraps its body in guard()) the cache would stay empty —
  // failing the assertions below. Discovery is Fiber-only, so it must succeed.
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

test('captureHostBridge is idempotent: repeat captures do not re-notify subscribers', () => {
  resetBridgeCache();
  function ProviderComp() {}
  const node = { __internalInstanceHandle: makeBridgeChain(ProviderComp) };

  let notifications = 0;
  const unsubscribe = subscribeBridgeCache(() => { notifications += 1; });
  try {
    captureHostBridge(node); // first discovery -> one version bump -> one notification
    const versionAfterFirst = getBridgeCacheVersion();
    assert.equal(notifications, 1);

    // Same provider/getSnapshot references -> no change -> no further notifications.
    captureHostBridge(node);
    captureHostBridge(node);
    assert.equal(notifications, 1, 'identical captures must not re-notify');
    assert.equal(getBridgeCacheVersion(), versionAfterFirst, 'version is stable when nothing changed');

    // A genuinely different provider is a real change and notifies once.
    function OtherProvider() {}
    captureHostBridge({ __internalInstanceHandle: makeBridgeChain(OtherProvider) });
    assert.equal(notifications, 2, 'a real provider change notifies');
    assert.equal(readBridgeCache().provider, OtherProvider);
  } finally {
    unsubscribe();
    resetBridgeCache();
  }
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

  // serverId mismatch -> null (multi-host: only this host's genui counts).
  assert.equal(resolveGenuiBridge(Provider, snapWithGenui, 'srv2'), null);
  // genui not installed -> null.
  assert.equal(resolveGenuiBridge(Provider, SNAPSHOT_FN, 'srv1'), null);
  // no provider -> null even if genui present.
  assert.equal(resolveGenuiBridge(null, snapWithGenui, 'srv1'), null);
  // no snapshot source -> null.
  assert.equal(resolveGenuiBridge(Provider, null, 'srv1'), null);
  // snapshot fn that throws -> null (no crash).
  assert.equal(resolveGenuiBridge(Provider, () => { throw new Error('x'); }, 'srv1'), null);
  // renderer without a Component function -> null.
  const badRendererInst = makeInstallation('genui', 'srv1', [{ kind: 'genui-block', version: 1 }]);
  assert.equal(resolveGenuiBridge(Provider, () => [badRendererInst], 'srv1'), null);
  // wrong kind/version -> null.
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
  // No schema -> data passes through unchanged.
  assert.equal(prepareGenuiPayload({ Renderer: () => {} }, data), data);
  // Schema success -> parsed.data returned.
  const okSchema = { safeParse: () => ({ success: true, data: { parsed: true } }) };
  assert.deepEqual(prepareGenuiPayload({ Renderer: () => {}, schema: okSchema }, data), { parsed: true });
  // Schema success but no data -> falls back to the original data.
  const nodataSchema = { safeParse: () => ({ success: true }) };
  assert.equal(prepareGenuiPayload({ Renderer: () => {}, schema: nodataSchema }, data), data);
  // Schema failure -> null (drives FallbackCode).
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
