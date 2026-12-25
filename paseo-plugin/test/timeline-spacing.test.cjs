require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  LANGUAGE_DEFAULTS,
  TIMELINE_STYLE_DEFAULTS,
  TIMELINE_STYLE_KEYS,
  isTimelineActiveForProvider,
  languageSettings,
  shouldTransformTimeline,
  timelineStyleSettings,
} = require('../shared/settings.ts');

// Paseo closes every plugin row with a fixed 16px gap. The margin setting is
// added on top of it, so -8 puts a completed tool row and the streaming
// thinking row the same ~8px away from the row above.
const HOST_ROW_GAP = 16;
const VISIBLE_ROW_GAP = HOST_ROW_GAP + TIMELINE_STYLE_DEFAULTS.rowMarginY;

test('one margin keeps streaming and completed rows in lockstep', () => {
  const defaults = timelineStyleSettings.schema.parse({});
  assert.equal(timelineStyleSettings.version, 7);
  assert.deepEqual(TIMELINE_STYLE_DEFAULTS, defaults, 'TIMELINE_STYLE_DEFAULTS must mirror the schema');
  assert.deepEqual(
    [...TIMELINE_STYLE_KEYS].sort(),
    Object.keys(defaults)
      .filter((key) => !['enabled', 'subagentCards', 'chatBubbles', 'providerMode', 'enabledProviders'].includes(key))
      .sort(),
    'the settings screen must expose every numeric schema field exactly once',
  );

  assert.equal(defaults.enabled, true);
  assert.equal(defaults.subagentCards, true);
  assert.equal(defaults.chatBubbles, false);
  assert.equal(defaults.providerMode, 'all');
  assert.deepEqual(defaults.enabledProviders, []);
  assert.equal(defaults.rowMarginY, -8);
  assert.equal(VISIBLE_ROW_GAP, 8);
});

test('v4 keeps the tool-row value when the two margins collapse', () => {
  assert.deepEqual(
    timelineStyleSettings.migrate({ toolRowMarginY: -8, liveReasoningRowMarginY: -8 }, 4),
    { rowMarginY: -8, enabled: true, subagentCards: true, chatBubbles: false, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({ toolRowMarginY: 4, liveReasoningRowMarginY: 16 }, 4),
    { rowMarginY: 4, enabled: true, subagentCards: true, chatBubbles: false, providerMode: 'all', enabledProviders: [] },
  );
});

test('v3 and older collapse without resetting deliberate tuning', () => {
  assert.deepEqual(
    timelineStyleSettings.migrate({ toolRowMarginY: -16, liveReasoningRowMarginY: 16 }, 3),
    { rowMarginY: -16, enabled: true, subagentCards: true, chatBubbles: false, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({ liveRowMarginY: 8 }, 1),
    { rowMarginY: 8, enabled: true, subagentCards: true, chatBubbles: false, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({}, 1),
    { rowMarginY: -8, enabled: true, subagentCards: true, chatBubbles: false, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({ rowMarginY: 2 }, 5),
    { rowMarginY: 2, enabled: true, subagentCards: true, chatBubbles: false, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({
      rowMarginY: 2,
      enabled: false,
      providerMode: 'selected',
      enabledProviders: ['deepseek-harness-native', '', 42],
    }, 6),
    {
      rowMarginY: 2,
      enabled: false,
      subagentCards: true,
      chatBubbles: false,
      providerMode: 'selected',
      enabledProviders: ['deepseek-harness-native'],
    },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({
      rowMarginY: 2,
      enabled: false,
      subagentCards: false,
      chatBubbles: true,
      providerMode: 'selected',
      enabledProviders: ['deepseek-harness-native'],
    }, 7),
    {
      rowMarginY: 2,
      enabled: false,
      subagentCards: false,
      chatBubbles: true,
      providerMode: 'selected',
      enabledProviders: ['deepseek-harness-native'],
    },
  );
});

test('chatBubbles defaults off and explicit choices survive migration', () => {
  assert.deepEqual(
    timelineStyleSettings.migrate({ rowMarginY: 2, subagentCards: true, chatBubbles: false }, 7),
    {
      rowMarginY: 2,
      enabled: true,
      subagentCards: true,
      chatBubbles: false,
      providerMode: 'all',
      enabledProviders: [],
    },
  );
  assert.equal(timelineStyleSettings.schema.parse({}).chatBubbles, false);
  assert.equal(timelineStyleSettings.schema.parse({ chatBubbles: false }).chatBubbles, false);
  assert.equal(timelineStyleSettings.schema.parse({ chatBubbles: true }).chatBubbles, true);
  // An explicit on saved in a v7 file survives the migrate fallback.
  assert.equal(timelineStyleSettings.migrate({ chatBubbles: true }, 7).chatBubbles, true);
});

test('master toggle and provider scope gate both transformers and per-row styles', () => {
  assert.equal(shouldTransformTimeline({ enabled: true, providerMode: 'all', enabledProviders: [] }), true);
  assert.equal(shouldTransformTimeline({ enabled: false, providerMode: 'all', enabledProviders: [] }), false);
  assert.equal(shouldTransformTimeline({ enabled: true, providerMode: 'selected', enabledProviders: [] }), false);
  assert.equal(shouldTransformTimeline({ enabled: true, providerMode: 'selected', enabledProviders: ['claude'] }), true);

  assert.equal(isTimelineActiveForProvider({ enabled: true, providerMode: 'all', enabledProviders: [] }, 'claude'), true);
  assert.equal(isTimelineActiveForProvider({ enabled: false, providerMode: 'all', enabledProviders: [] }, 'claude'), false);
  assert.equal(isTimelineActiveForProvider({ enabled: true, providerMode: 'selected', enabledProviders: ['claude'] }, 'claude'), true);
  assert.equal(isTimelineActiveForProvider({ enabled: true, providerMode: 'selected', enabledProviders: ['claude'] }, 'codex'), false);
  assert.equal(isTimelineActiveForProvider({ enabled: true, providerMode: 'selected', enabledProviders: ['claude'] }, null), false);
});

test('language defaults to auto and accepts only the bundled catalogs', () => {
  assert.deepEqual(LANGUAGE_DEFAULTS, languageSettings.schema.parse({}));
  assert.deepEqual(languageSettings.schema.parse({ language: 'en' }), { language: 'en' });
  assert.deepEqual(languageSettings.schema.parse({ language: 'zh-CN' }), { language: 'zh-CN' });
  assert.throws(() => languageSettings.schema.parse({ language: 'fr' }));
  // The load-time read uses the settings RPC, which only shares the host store.
  assert.equal(languageSettings.scope, 'host');
});

/* ---------------- Regression: timeline-style bootstrap -------------------- */

function loadFreshTimelineStyle() {
  const { installReactNativeStub } = require('./helpers/react-native-stub.cjs');
  const restoreRn = installReactNativeStub();
  const modulePath = require.resolve('../client/timeline-style.ts');
  const guardPath = require.resolve('../client/guard.tsx');
  const savedModule = require.cache[modulePath];
  const savedGuard = require.cache[guardPath];
  delete require.cache[modulePath];
  delete require.cache[guardPath];
  try {
    return require('../client/timeline-style.ts');
  } finally {
    restoreRn();
    if (savedModule) require.cache[modulePath] = savedModule;
    else delete require.cache[modulePath];
    if (savedGuard) require.cache[guardPath] = savedGuard;
    else delete require.cache[guardPath];
  }
}

test('applyStoredTimelineStyle marks style bootstrapped even when stored values equal defaults', () => {
  const style = loadFreshTimelineStyle();
  assert.equal(style.isTimelineStyleBootstrapped(), false);
  style.applyStoredTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS }, 'rev-1');
  assert.equal(style.isTimelineStyleBootstrapped(), true, 'stored defaults still count as bootstrapped');

  const style2 = loadFreshTimelineStyle();
  assert.equal(style2.isTimelineStyleBootstrapped(), false);
  style2.applyStoredTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, rowMarginY: -4 });
  assert.equal(style2.isTimelineStyleBootstrapped(), true, 'stored non-default values also mark bootstrapped');
});

test('bootstrapTimelineStyle deduplicates concurrent startup reads into one RPC', async () => {
  const style = loadFreshTimelineStyle();
  let rpcCalls = 0;
  let resolveRpc;
  const rpcPromise = new Promise((resolve) => { resolveRpc = resolve; });
  const client = {
    rpc() {
      rpcCalls += 1;
      return rpcPromise;
    },
  };

  const p1 = style.bootstrapTimelineStyle(client);
  const p2 = style.bootstrapTimelineStyle(client);
  const p3 = style.bootstrapTimelineStyle(client);
  assert.equal(p1, p2, 'concurrent bootstrap calls return the same in-flight Promise');
  assert.equal(p2, p3);

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(rpcCalls, 1, 'only one settings.timeline-style.read RPC is issued for 3 concurrent callers');
  assert.equal(style.isTimelineStyleBootstrapped(), false, 'still pending until the RPC settles');

  resolveRpc({ status: 'ready', values: { chatBubbles: true }, revision: 'boot-r1' });
  await Promise.all([p1, p2, p3]);
  assert.equal(style.isTimelineStyleBootstrapped(), true);
  assert.equal(style.getTimelineStyle().chatBubbles, true);
  assert.equal(rpcCalls, 1);

  // Once settled, the in-flight slot is cleared so a later explicit refresh still works.
  style.bootstrapTimelineStyle(client);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(rpcCalls, 2, 'a later non-concurrent bootstrap after settlement is not stuck on an old promise');
});

test('bootstrapTimelineStyle marks bootstrapped on RPC rejection and clears in-flight state', async () => {
  const style = loadFreshTimelineStyle();
  let calls = 0;
  const client = {
    rpc() {
      calls += 1;
      return Promise.reject(new Error('settings unavailable'));
    },
  };
  await style.bootstrapTimelineStyle(client);
  assert.equal(style.isTimelineStyleBootstrapped(), true);
  await style.bootstrapTimelineStyle(client);
  assert.equal(calls, 2, 'in-flight promise is released after rejection so a retry can run');
});
