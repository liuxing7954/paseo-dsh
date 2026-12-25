require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');

function stubReactNative() {
  const stub = (name) => function Stub() { return null; };
  return {
    Animated: { View: stub('Animated.View'), Value: class {} },
    Easing: { inOut: (value) => value, ease: {}, easeInOut: (value) => value },
    Image: stub('Image'),
    Modal: stub('Modal'),
    Platform: { OS: 'web', select: (options) => options.web ?? options.default },
    Pressable: stub('Pressable'),
    ScrollView: stub('ScrollView'),
    StyleSheet: { create: (value) => value, flatten: (value) => value },
    Text: stub('Text'),
    TextInput: stub('TextInput'),
    useWindowDimensions: () => ({ width: 800, height: 600 }),
    View: stub('View'),
  };
}

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'react-native') return stubReactNative();
  return originalLoad.apply(this, arguments);
};

let subagentCard;
let subagentPanel;
try {
  subagentCard = require('../client/subagent-card.tsx');
  subagentPanel = require('../client/subagent-panel.tsx');
} finally {
  Module._load = originalLoad;
}

const {
  buildSubagentCardData,
  formatSubagentDuration,
  isDshSubagentItem,
  normalizeSubagentStatus,
  resolveChatTurns,
  sameSubagentInfo,
  subagentStore,
} = require('../client/subagent-card-store.ts');
const { applyTimelineStyle, sameTimelineStyle } = require('../client/timeline-style.ts');
const { TIMELINE_STYLE_DEFAULTS } = require('../shared/settings.ts');
const {
  SUBAGENT_CARD_TIMELINE_KIND,
  SUBAGENT_CARD_TIMELINE_VERSION,
  subagentCardDataSchema,
} = require('../shared/subagents-api.ts');

const { contributeSubagentCards } = subagentCard;
const {
  SUBAGENT_PANEL_ID,
  SUBAGENT_PANEL_QUALIFIED_ID,
  filterAndSortSubagents,
  formatEffortLabel,
  openNativeSubagentPanel,
  openPanelWithFallback,
  resolvePanelSelection,
  subagentPanelParamsSchema,
  toolEntryIconName,
} = subagentPanel;

function toolCall(fields) {
  return {
    type: 'tool_call',
    id: fields.id ?? `tool:${fields.callId ?? 'call-1'}`,
    callId: fields.callId,
    name: fields.name,
    status: fields.status ?? 'running',
    error: null,
    detail: fields.detail,
  };
}

function makeInfo(overrides = {}) {
  return {
    subagentId: 'sub-1',
    parentAgentId: 'parent-1',
    toolCallId: 'call-1',
    title: 'Audit migrations',
    description: 'Check every SQL file',
    status: 'running',
    activity: 'bash: ls migrations',
    toolCount: 2,
    createdAt: '2026-12-24T12:00:00.000Z',
    updatedAt: '2026-12-24T12:00:12.000Z',
    lastOutput: null,
    model: '',
    reasoningEffort: '',
    chat: [],
    liveReply: '',
    entries: [
      { id: 'e-1', kind: 'tool', text: 'read: schema.sql', status: 'completed', timestamp: 1000 },
    ],
    ...overrides,
  };
}

test('isDshSubagentItem matches DSH sub-agents and avoids foreign sub-agent tools', () => {
  // Non tool_call items are never matched.
  assert.equal(isDshSubagentItem({ type: 'reasoning', text: 'hi' }), false);
  assert.equal(isDshSubagentItem(null), false);

  // DSH sub_agent tool names and fixed label match.
  for (const name of ['subagent', 'subagent_fork', 'workflow']) {
    assert.equal(
      isDshSubagentItem(toolCall({ name, detail: { type: 'sub_agent', log: '' } })),
      true,
      `${name} should match`,
    );
  }
  assert.equal(
    isDshSubagentItem(toolCall({
      name: 'custom_delegate',
      detail: { type: 'sub_agent', subAgentType: 'Sub-agent / 子代理', log: '' },
    })),
    true,
  );

  // Antigravity / Claude sub-agent tools must never be claimed.
  for (const name of ['invoke_subagent', 'manage_subagents', 'task']) {
    assert.equal(
      isDshSubagentItem(toolCall({ name, detail: { type: 'sub_agent', subAgentType: 'Sub-agent / 子代理', log: '' } })),
      false,
      `${name} must stay untouched`,
    );
    assert.equal(
      isDshSubagentItem(toolCall({ name, detail: { type: 'unknown', input: {} } })),
      false,
      `${name} unknown detail must stay untouched`,
    );
  }

  // Generic sub_agent from another provider without DSH type label stays untouched.
  assert.equal(
    isDshSubagentItem(toolCall({ name: 'custom_delegate', detail: { type: 'sub_agent', subAgentType: 'Explore', log: '' } })),
    false,
  );

  // Legacy/unknown detail matches only `subagent` and `subagent_fork`.
  assert.equal(isDshSubagentItem(toolCall({ name: 'subagent', detail: { type: 'unknown', input: {} } })), true);
  assert.equal(isDshSubagentItem(toolCall({ name: 'subagent_fork', detail: { type: 'unknown', input: {} } })), true);
  assert.equal(isDshSubagentItem(toolCall({ name: 'workflow', detail: { type: 'unknown', input: {} } })), false);
  assert.equal(isDshSubagentItem(toolCall({ name: 'bash', detail: { type: 'shell', command: 'ls' } })), false);
});

test('pure mappers normalize statuses, durations, and build schema-valid card data', () => {
  assert.equal(normalizeSubagentStatus('completed'), 'completed');
  assert.equal(normalizeSubagentStatus('failed'), 'failed');
  assert.equal(normalizeSubagentStatus('error'), 'failed');
  assert.equal(normalizeSubagentStatus('canceled'), 'canceled');
  assert.equal(normalizeSubagentStatus('cancelled'), 'canceled');
  assert.equal(normalizeSubagentStatus('running'), 'running');
  assert.equal(normalizeSubagentStatus('pending'), 'running');

  assert.equal(
    formatSubagentDuration('2026-12-24T12:00:00.000Z', '2026-12-24T12:00:12.000Z', 'completed'),
    '12s',
  );
  assert.equal(
    formatSubagentDuration('2026-12-24T12:00:00.000Z', '2026-12-24T12:01:25.000Z', 'completed'),
    '1m25s',
  );
  assert.equal(
    formatSubagentDuration('2026-12-24T12:00:00.000Z', null, 'running', Date.parse('2026-12-24T12:02:00.000Z')),
    '2m',
  );
  assert.equal(
    formatSubagentDuration('2026-12-24T12:00:00.000Z', '2026-12-24T14:03:00.000Z', 'completed'),
    '2h3m',
  );
  assert.equal(formatSubagentDuration(null, null, 'running'), null);

  const built = buildSubagentCardData(toolCall({
    callId: 'call-99',
    name: 'subagent',
    status: 'error',
    detail: {
      type: 'sub_agent',
      subAgentType: 'Sub-agent / 子代理',
      description: 'Investigate auth\nsecond line',
      input: { prompt: 'p'.repeat(4500) },
      log: 'l'.repeat(2500),
    },
  }));
  assert.ok(built);
  assert.equal(subagentCardDataSchema.safeParse(built).success, true);
  assert.equal(built.callId, 'call-99');
  assert.equal(built.fallbackTitle, 'Investigate auth');
  assert.equal(built.fallbackTask, 'Investigate auth\nsecond line');
  assert.equal(built.fallbackStatus, 'failed');
  assert.equal(built.prompt.length, 4000);
  assert.equal(built.output.length, 2000);

  // Fallback to item.id when callId is missing, omit empty prompt/output, keep specific subAgentType.
  const minimal = buildSubagentCardData(toolCall({
    id: 'tool:fallback-id',
    name: 'workflow',
    status: 'cancelled',
    detail: {
      type: 'sub_agent',
      subAgentType: 'Reviewer',
      log: '',
    },
  }));
  assert.ok(minimal);
  assert.equal(minimal.callId, 'tool:fallback-id');
  assert.equal(minimal.fallbackTitle, 'Reviewer');
  assert.equal(minimal.fallbackTask, '');
  assert.equal(minimal.fallbackStatus, 'canceled');
  assert.equal('prompt' in minimal, false);
  assert.equal('output' in minimal, false);

  // Foreign tools produce null.
  assert.equal(
    buildSubagentCardData(toolCall({ callId: 'c', name: 'invoke_subagent', detail: { type: 'sub_agent', log: '' } })),
    null,
  );
});

test('dsh-subagent-card transformer is gated by subagentCards independently of enabled', () => {
  const active = new Map();
  const renderers = [];
  const panels = [];
  let panelDisposed = 0;
  const cleanup = contributeSubagentCards({
    addAgentPanel(panel) {
      panels.push(panel);
      return () => {
        panelDisposed += 1;
      };
    },
    addTimelineTransformer({ id, transform }) {
      active.set(id, transform);
      return () => {
        active.delete(id);
      };
    },
    addTimelineRenderer(renderer) {
      renderers.push(renderer);
      return () => {};
    },
  });

  try {
    assert.equal(panels.length, 1);
    assert.equal(panels[0].id, SUBAGENT_PANEL_ID);
    assert.equal(panels[0].icon, 'Bot');
    assert.equal(panels[0].identity({ agentId: 'parent-1', subagentId: 'sub-a' }), 'parent-1');
    assert.equal(panels[0].identity({ agentId: 'parent-1', callId: 'call-b' }), 'parent-1');
    assert.equal(panels[0].identity({ agentId: 'parent-2' }), 'parent-2');
    assert.equal(subagentPanelParamsSchema.safeParse({ subagentId: 'sub-1', callId: 'call-1' }).success, true);
    assert.equal(subagentPanelParamsSchema.safeParse({}).success, true);

    assert.equal(renderers.length, 1);
    assert.equal(renderers[0].kind, SUBAGENT_CARD_TIMELINE_KIND);
    assert.equal(renderers[0].version, SUBAGENT_CARD_TIMELINE_VERSION);
    assert.equal(active.has('dsh-subagent-card'), true);

    const sampleItem = toolCall({
      callId: 'call-sub-1',
      name: 'subagent',
      status: 'running',
      detail: {
        type: 'sub_agent',
        subAgentType: 'Sub-agent / 子代理',
        description: 'Scan routes',
        log: '',
      },
    });

    // Turning off the master timeline switch must NOT disable rich sub-agent cards.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, subagentCards: true });
    assert.equal(active.has('dsh-subagent-card'), true);
    const transformed = active.get('dsh-subagent-card')({ item: sampleItem, phase: 'streaming' });
    assert.equal(transformed.items.length, 1);
    assert.equal(transformed.items[0].kind, SUBAGENT_CARD_TIMELINE_KIND);
    assert.equal(transformed.items[0].data.callId, 'call-sub-1');
    assert.equal(transformed.items[0].data.fallbackTitle, 'Scan routes');

    // Foreign sub-agent returns undefined.
    assert.equal(
      active.get('dsh-subagent-card')({
        item: toolCall({ callId: 'c-task', name: 'task', detail: { type: 'sub_agent', log: '' } }),
        phase: 'complete',
      }),
      undefined,
    );

    // Turning off subagentCards detaches the transformer.
    const prevTransform = active.get('dsh-subagent-card');
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: true, subagentCards: false });
    assert.equal(active.has('dsh-subagent-card'), false);
    assert.equal(prevTransform({ item: sampleItem, phase: 'streaming' }), undefined);

    // Turning it back on re-attaches immediately.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, subagentCards: true });
    assert.equal(active.has('dsh-subagent-card'), true);
  } finally {
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
    cleanup();
    subagentStore.reset();
    assert.equal(active.size, 0);
    assert.equal(panelDisposed, 1);
  }
});

test('subagentStore deduplicates updates, preserves references, and ref-counts subscriptions', async () => {
  subagentStore.reset();
  let notifications = 0;
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  let rpcCalls = 0;
  let emitEvent;
  let resolveRpc;

  const client = {
    subscribe(_contract, _input, onEvent) {
      subscribeCalls += 1;
      emitEvent = onEvent;
      return () => {
        unsubscribeCalls += 1;
      };
    },
    rpc() {
      rpcCalls += 1;
      return new Promise((resolve) => {
        resolveRpc = resolve;
      });
    },
  };

  const unbind = subagentStore.bindClient(client);
  assert.equal(subagentStore.hasClientSubscription(), true);
  assert.equal(subscribeCalls, 0);

  const unsub1 = subagentStore.subscribe(() => { notifications += 1; });
  assert.equal(subscribeCalls, 1);
  assert.equal(rpcCalls, 1);

  const unsub2 = subagentStore.subscribe(() => {});
  assert.equal(subscribeCalls, 1, 'second listener reuses the active subscription');

  // Live upsert arrives before the initial RPC snapshot settles.
  const first = makeInfo();
  emitEvent({ type: 'upsert', item: first });
  assert.equal(notifications, 1);
  assert.strictEqual(subagentStore.getByCallId('call-1'), first);
  assert.strictEqual(subagentStore.getBySubagentId('sub-1', 'parent-1'), first);
  assert.strictEqual(subagentStore.getBySubagentId('sub-1'), first);

  // Late RPC snapshot must not overwrite live state.
  resolveRpc({ items: [makeInfo({ title: 'Stale title' })] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(subagentStore.getByCallId('call-1').title, 'Audit migrations');
  assert.equal(notifications, 1);

  // Equivalent upsert must not notify or replace reference.
  const clone = makeInfo({ entries: [{ ...first.entries[0] }] });
  assert.equal(sameSubagentInfo(first, clone), true);
  emitEvent({ type: 'upsert', item: clone });
  assert.equal(notifications, 1);
  assert.strictEqual(subagentStore.getByCallId('call-1'), first);

  // Snapshot keeps unchanged item references and adds new ones.
  const second = makeInfo({ subagentId: 'sub-2', toolCallId: 'call-2', title: 'Run tests' });
  emitEvent({ type: 'snapshot', items: [clone, second] });
  assert.equal(notifications, 2);
  assert.strictEqual(subagentStore.getBySubagentId('sub-1', 'parent-1'), first);
  assert.strictEqual(subagentStore.getByCallId('call-2'), second);

  // Unsubscribing the first listener keeps sync active; last releases it.
  unsub1();
  assert.equal(unsubscribeCalls, 0);
  unsub2();
  assert.equal(unsubscribeCalls, 1);

  // Unbinding cleanly resets client state.
  unbind();
  assert.equal(subagentStore.hasClientSubscription(), false);
  subagentStore.reset();
});

test('sameTimelineStyle compares subagentCards and locales expose required keys', () => {
  assert.equal(
    sameTimelineStyle(TIMELINE_STYLE_DEFAULTS, { ...TIMELINE_STYLE_DEFAULTS }),
    true,
  );
  assert.equal(
    sameTimelineStyle(TIMELINE_STYLE_DEFAULTS, { ...TIMELINE_STYLE_DEFAULTS, subagentCards: false }),
    false,
  );

  const read = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'client', 'locales', name), 'utf8'));
  const en = read('en.json');
  const zh = read('zh-CN.json');
  assert.equal(en.settings.subagentCards.label, 'Rich sub-agent cards');
  assert.equal(zh.settings.subagentCards.label, '子代理富卡片');
  assert.equal(en.timeline.subagentCard.starting, 'Starting…');
  assert.equal(zh.timeline.subagentCard.starting, '正在启动…');
  assert.equal(en.timeline.subagentCard.open, 'Open panel ›');
  assert.equal(zh.timeline.subagentCard.open, '打开面板 ›');
  assert.equal(en.timeline.subagentCard.tools_one, '{{count}} tool');
  assert.equal(en.timeline.subagentCard.tools_other, '{{count}} tools');
  assert.equal(zh.timeline.subagentCard.tools_other, '{{count}} 次工具');
  assert.equal(en.timeline.subagentPanel.title, 'Sub-agents');
  assert.equal(zh.timeline.subagentPanel.title, '子代理');
  assert.equal(en.timeline.subagentPanel.back, 'Back to list');
  assert.equal(zh.timeline.subagentPanel.back, '返回列表');
});

test('filterAndSortSubagents sorts running first then latest activity, and filters/searches properly', () => {
  const olderDone = makeInfo({
    subagentId: 'sub-old-done',
    toolCallId: 'call-old',
    title: 'Inspect docs',
    description: 'Review README formatting',
    status: 'completed',
    createdAt: '2026-12-24T10:00:00.000Z',
    updatedAt: '2026-12-24T10:05:00.000Z',
    activity: 'read: README.md',
  });
  const newerFailed = makeInfo({
    subagentId: 'sub-new-failed',
    toolCallId: 'call-fail',
    title: 'Build release',
    description: 'Compile bundle assets',
    status: 'failed',
    createdAt: '2026-12-24T11:00:00.000Z',
    updatedAt: '2026-12-24T11:10:00.000Z',
    activity: 'bash: npm run build',
  });
  const olderRunning = makeInfo({
    subagentId: 'sub-old-run',
    toolCallId: 'call-run-1',
    title: 'Audit SQL',
    description: 'Check migration scripts',
    status: 'running',
    createdAt: '2026-12-24T09:00:00.000Z',
    updatedAt: '2026-12-24T09:05:00.000Z',
    activity: 'grep: CREATE TABLE',
  });
  const newerRunning = makeInfo({
    subagentId: 'sub-new-run',
    toolCallId: 'call-run-2',
    title: 'Run checks',
    description: 'Execute unit tests',
    status: 'running',
    createdAt: '2026-12-24T09:30:00.000Z',
    updatedAt: '2026-12-24T10:00:00.000Z',
    activity: 'bash: node --test',
  });

  const items = [olderDone, newerFailed, olderRunning, newerRunning];
  assert.deepEqual(
    filterAndSortSubagents(items, 'all', '').map((x) => x.subagentId),
    ['sub-new-run', 'sub-old-run', 'sub-new-failed', 'sub-old-done'],
  );
  assert.deepEqual(
    filterAndSortSubagents(items, 'running', '').map((x) => x.subagentId),
    ['sub-new-run', 'sub-old-run'],
  );
  assert.deepEqual(
    filterAndSortSubagents(items, 'failed', '').map((x) => x.subagentId),
    ['sub-new-failed'],
  );
  assert.deepEqual(
    filterAndSortSubagents(items, 'all', 'readme').map((x) => x.subagentId),
    ['sub-old-done'],
  );
  assert.deepEqual(
    filterAndSortSubagents(items, 'all', 'call-run-1').map((x) => x.subagentId),
    ['sub-old-run'],
  );
  assert.deepEqual(
    filterAndSortSubagents(items, 'running', 'build').map((x) => x.subagentId),
    [],
  );
});

test('resolvePanelSelection, listByParent, toolEntryIconName, and openPanelWithFallback work as specified', () => {
  subagentStore.reset();
  const a1 = makeInfo({ subagentId: 'sub-a1', parentAgentId: 'parent-a', toolCallId: 'call-a1' });
  const a2 = makeInfo({ subagentId: 'sub-a2', parentAgentId: 'parent-a', toolCallId: 'call-a2' });
  const b1 = makeInfo({ subagentId: 'sub-b1', parentAgentId: 'parent-b', toolCallId: 'call-b1' });
  subagentStore.applySnapshot([a1, a2, b1]);

  // Strict parent isolation: never leak another session's sub-agents.
  assert.deepEqual(subagentStore.listByParent('parent-a').map((x) => x.subagentId), ['sub-a1', 'sub-a2']);
  assert.deepEqual(subagentStore.listByParent('parent-b').map((x) => x.subagentId), ['sub-b1']);
  assert.deepEqual(subagentStore.listByParent('parent-empty'), []);
  subagentStore.reset();

  const list = [a1, a2];
  assert.equal(resolvePanelSelection(list, { subagentId: 'sub-a2', callId: 'call-a1' }, 'sub-a1'), 'sub-a2');
  assert.equal(resolvePanelSelection(list, { subagentId: 'missing', callId: 'call-a2' }, 'sub-a1'), 'sub-a2');
  assert.equal(resolvePanelSelection(list, { callId: 'call-a1' }, null), 'sub-a1');
  assert.equal(resolvePanelSelection(list, {}, 'sub-a2'), 'sub-a2');
  assert.equal(resolvePanelSelection(list, {}, 'missing'), null);
  assert.equal(resolvePanelSelection(list, { callId: 'unknown' }, null), null);

  assert.equal(toolEntryIconName('bash: ls -la'), 'SquareTerminal');
  assert.equal(toolEntryIconName('read: src/index.ts'), 'FileText');
  assert.equal(toolEntryIconName('edit: package.json'), 'FileText');
  assert.equal(toolEntryIconName('search: foo'), 'Search');
  assert.equal(toolEntryIconName('custom_tool: ok'), 'Wrench');

  // openPanelWithFallback returns false without calling layout.open when parentAgentId is empty.
  let emptyCalls = 0;
  assert.equal(openPanelWithFallback({
    open() {
      emptyCalls += 1;
      return { tabId: 'tab-0', paneId: 'pane-0' };
    },
  }, '', { subagentId: 'sub-a1', callId: 'call-a1' }), false);
  assert.equal(emptyCalls, 0);

  // openPanelWithFallback includes agentId and tries qualified beside, qualified focused, bare beside, bare focused.
  const calls = [];
  const ok = openPanelWithFallback({
    open(target, options) {
      calls.push([target.panelId, target.params, options.placement.type, options.intent]);
      if (calls.length < 4) throw new Error('placement unsupported');
      return { tabId: 'tab-1', paneId: 'pane-1' };
    },
  }, 'parent-a', { subagentId: 'sub-a1', callId: 'call-a1' });
  assert.equal(ok, true);
  assert.deepEqual(calls, [
    [SUBAGENT_PANEL_QUALIFIED_ID, { agentId: 'parent-a', subagentId: 'sub-a1', callId: 'call-a1' }, 'beside', 'reveal'],
    [SUBAGENT_PANEL_QUALIFIED_ID, { agentId: 'parent-a', subagentId: 'sub-a1', callId: 'call-a1' }, 'focused', 'reveal'],
    [SUBAGENT_PANEL_ID, { agentId: 'parent-a', subagentId: 'sub-a1', callId: 'call-a1' }, 'beside', 'reveal'],
    [SUBAGENT_PANEL_ID, { agentId: 'parent-a', subagentId: 'sub-a1', callId: 'call-a1' }, 'focused', 'reveal'],
  ]);

  // Native fallback opens paseo/subagent with parentAgentId & subagentId.
  const nativeCalls = [];
  const nativeOk = openNativeSubagentPanel({
    open(target, options) {
      nativeCalls.push([target.panelId, target.params, options.placement.type]);
      return { tabId: 'tab-2', paneId: 'pane-2' };
    },
  }, a1);
  assert.equal(nativeOk, true);
  assert.deepEqual(nativeCalls, [
    ['paseo/subagent', { parentAgentId: 'parent-a', subagentId: 'sub-a1' }, 'beside'],
  ]);
});

test('formatEffortLabel maps known levels, trims case/whitespace, and passes through unknown values', () => {
  const t = (key) => key;
  assert.equal(formatEffortLabel('', t), 'timeline.subagentPanel.effortDefault');
  assert.equal(formatEffortLabel('   ', t), 'timeline.subagentPanel.effortDefault');
  assert.equal(formatEffortLabel(null, t), 'timeline.subagentPanel.effortDefault');
  assert.equal(formatEffortLabel(undefined, t), 'timeline.subagentPanel.effortDefault');
  assert.equal(formatEffortLabel('off', t), 'timeline.subagentPanel.effortOff');
  assert.equal(formatEffortLabel(' LOW ', t), 'timeline.subagentPanel.effortLow');
  assert.equal(formatEffortLabel('Medium', t), 'timeline.subagentPanel.effortMedium');
  assert.equal(formatEffortLabel('high', t), 'timeline.subagentPanel.effortHigh');
  assert.equal(formatEffortLabel('MAX', t), 'timeline.subagentPanel.effortMax');
  assert.equal(formatEffortLabel('xHigh', t), 'timeline.subagentPanel.effortXhigh');
  assert.equal(formatEffortLabel('  ultra  ', t), 'ultra');
});

test('resolveChatTurns uses clean chat, appends liveReply safely, and excludes tool/reasoning on fallback', () => {
  // Non-empty chat is copied and blank-only items are dropped.
  const withChat = makeInfo({
    status: 'completed',
    chat: [
      { id: 'c-1', role: 'user', text: 'Check migrations', timestamp: 10 },
      { id: 'c-empty', role: 'assistant', text: '   ' },
      { id: 'c-2', role: 'assistant', text: 'All clean', timestamp: 20 },
    ],
    liveReply: 'Should not append when completed',
  });
  const chatTurns = resolveChatTurns(withChat);
  assert.deepEqual(chatTurns, [
    { id: 'c-1', role: 'user', text: 'Check migrations', timestamp: 10 },
    { id: 'c-2', role: 'assistant', text: 'All clean', timestamp: 20 },
  ]);
  // Returned items are copies.
  assert.notStrictEqual(chatTurns[0], withChat.chat[0]);

  // Running with distinct liveReply appends live-reply assistant bubble.
  const withLive = makeInfo({
    status: 'running',
    chat: [{ id: 'c-1', role: 'user', text: 'Check migrations' }],
    liveReply: 'Scanning files…',
  });
  assert.deepEqual(resolveChatTurns(withLive), [
    { id: 'c-1', role: 'user', text: 'Check migrations' },
    { id: 'live-reply', role: 'assistant', text: 'Scanning files…' },
  ]);

  // Deduplicates liveReply when trailing assistant turn matches (ignoring outer whitespace).
  const withSameLive = makeInfo({
    status: 'running',
    chat: [
      { id: 'c-1', role: 'user', text: 'Check migrations' },
      { id: 'c-2', role: 'assistant', text: 'Scanning files…' },
    ],
    liveReply: '  Scanning files…  ',
  });
  assert.deepEqual(resolveChatTurns(withSameLive), [
    { id: 'c-1', role: 'user', text: 'Check migrations' },
    { id: 'c-2', role: 'assistant', text: 'Scanning files…' },
  ]);

  // Empty chat falls back to description/title + message entries ONLY (no tool or reasoning).
  const fallbackWithEntries = makeInfo({
    status: 'completed',
    description: 'Review auth middleware',
    lastOutput: 'Fallback output ignored because message entry exists',
    chat: [],
    entries: [
      { id: 't-1', kind: 'tool', text: 'bash: secret-tool-output', status: 'completed', timestamp: 1 },
      { id: 'r-1', kind: 'reasoning', text: 'internal-chain-of-thought', timestamp: 2 },
      { id: 'm-1', kind: 'message', text: 'Auth looks solid', timestamp: 3 },
      { id: 'm-blank', kind: 'message', text: '   ', timestamp: 4 },
    ],
  });
  const fallbackTurns = resolveChatTurns(fallbackWithEntries);
  assert.deepEqual(fallbackTurns, [
    { id: 'fallback-user', role: 'user', text: 'Review auth middleware' },
    { id: 'm-1', role: 'assistant', text: 'Auth looks solid', timestamp: 3 },
  ]);
  const combinedText = fallbackTurns.map((turn) => turn.text).join('\n');
  assert.equal(combinedText.includes('secret-tool-output'), false);
  assert.equal(combinedText.includes('internal-chain-of-thought'), false);
  assert.equal(combinedText.includes('Fallback output ignored'), false);

  // Empty chat with no message entries falls back to title + lastOutput.
  const fallbackOutputOnly = makeInfo({
    status: 'completed',
    description: null,
    title: 'Quick summary',
    lastOutput: 'Done in 2 steps.',
    chat: [],
    entries: [
      { id: 't-1', kind: 'tool', text: 'read: a.ts', status: 'completed' },
      { id: 'r-1', kind: 'reasoning', text: 'thinking...' },
    ],
  });
  assert.deepEqual(resolveChatTurns(fallbackOutputOnly), [
    { id: 'fallback-user', role: 'user', text: 'Quick summary' },
    { id: 'fallback-assistant', role: 'assistant', text: 'Done in 2 steps.' },
  ]);
});

test('sameSubagentInfo compares model, reasoningEffort, liveReply, and chat turns', () => {
  const base = makeInfo({
    model: 'model-a',
    reasoningEffort: 'high',
    liveReply: 'working',
    chat: [
      { id: 'u-1', role: 'user', text: 'hi', timestamp: 100 },
      { id: 'a-1', role: 'assistant', text: 'hello', timestamp: 200 },
    ],
  });
  const identical = makeInfo({
    model: 'model-a',
    reasoningEffort: 'high',
    liveReply: 'working',
    chat: [
      { id: 'u-1', role: 'user', text: 'hi', timestamp: 100 },
      { id: 'a-1', role: 'assistant', text: 'hello', timestamp: 200 },
    ],
  });
  assert.equal(sameSubagentInfo(base, identical), true);

  assert.equal(sameSubagentInfo(base, { ...identical, model: 'model-b' }), false);
  assert.equal(sameSubagentInfo(base, { ...identical, reasoningEffort: 'low' }), false);
  assert.equal(sameSubagentInfo(base, { ...identical, liveReply: 'done' }), false);
  assert.equal(sameSubagentInfo(base, { ...identical, chat: [identical.chat[0]] }), false);
  assert.equal(
    sameSubagentInfo(base, {
      ...identical,
      chat: [{ ...identical.chat[0], id: 'u-2' }, identical.chat[1]],
    }),
    false,
  );
  assert.equal(
    sameSubagentInfo(base, {
      ...identical,
      chat: [identical.chat[0], { ...identical.chat[1], role: 'user' }],
    }),
    false,
  );
  assert.equal(
    sameSubagentInfo(base, {
      ...identical,
      chat: [identical.chat[0], { ...identical.chat[1], text: 'updated' }],
    }),
    false,
  );
});
