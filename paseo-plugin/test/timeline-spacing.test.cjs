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
  assert.equal(defaults.chatBubbles, true);
  assert.equal(defaults.providerMode, 'all');
  assert.deepEqual(defaults.enabledProviders, []);
  assert.equal(defaults.rowMarginY, -8);
  assert.equal(VISIBLE_ROW_GAP, 8);
});

test('v4 keeps the tool-row value when the two margins collapse', () => {
  assert.deepEqual(
    timelineStyleSettings.migrate({ toolRowMarginY: -8, liveReasoningRowMarginY: -8 }, 4),
    { rowMarginY: -8, enabled: true, subagentCards: true, chatBubbles: true, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({ toolRowMarginY: 4, liveReasoningRowMarginY: 16 }, 4),
    { rowMarginY: 4, enabled: true, subagentCards: true, chatBubbles: true, providerMode: 'all', enabledProviders: [] },
  );
});

test('v3 and older collapse without resetting deliberate tuning', () => {
  assert.deepEqual(
    timelineStyleSettings.migrate({ toolRowMarginY: -16, liveReasoningRowMarginY: 16 }, 3),
    { rowMarginY: -16, enabled: true, subagentCards: true, chatBubbles: true, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({ liveRowMarginY: 8 }, 1),
    { rowMarginY: 8, enabled: true, subagentCards: true, chatBubbles: true, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({}, 1),
    { rowMarginY: -8, enabled: true, subagentCards: true, chatBubbles: true, providerMode: 'all', enabledProviders: [] },
  );
  assert.deepEqual(
    timelineStyleSettings.migrate({ rowMarginY: 2 }, 5),
    { rowMarginY: 2, enabled: true, subagentCards: true, chatBubbles: true, providerMode: 'all', enabledProviders: [] },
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
      chatBubbles: true,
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

test('chatBubbles defaults on and survives migration', () => {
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
  assert.equal(timelineStyleSettings.schema.parse({}).chatBubbles, true);
  assert.equal(timelineStyleSettings.schema.parse({ chatBubbles: false }).chatBubbles, false);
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
