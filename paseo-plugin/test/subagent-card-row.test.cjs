require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { installReactNativeStub } = require('./helpers/react-native-stub.cjs');

const restoreReactNative = installReactNativeStub();
let subagentCard;
let subagentPanel;
try {
  subagentCard = require('../client/subagent-card.tsx');
  subagentPanel = require('../client/subagent-panel.tsx');
} finally {
  restoreReactNative();
}

const {
  buildSubagentCardData,
  createSubagentStore,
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
} = subagentPanel;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

  // Legacy/unknown detail aligns with the full DSH tool set (including workflow).
  assert.equal(isDshSubagentItem(toolCall({ name: 'subagent', detail: { type: 'unknown', input: {} } })), true);
  assert.equal(isDshSubagentItem(toolCall({ name: 'subagent_fork', detail: { type: 'unknown', input: {} } })), true);
  assert.equal(isDshSubagentItem(toolCall({ name: 'workflow', detail: { type: 'unknown', input: {} } })), true);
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
  assert.equal(formatSubagentDuration('garbage', '2026-12-24T12:00:12.000Z', 'completed'), null);

  // Non-running entries need a valid updatedAt; never fall back to wall-clock time.
  assert.equal(
    formatSubagentDuration('2026-12-24T12:00:00.000Z', null, 'completed', Date.parse('2026-12-24T12:05:00.000Z')),
    null,
  );
  assert.equal(
    formatSubagentDuration('2026-12-24T12:00:00.000Z', 'garbage', 'failed', Date.parse('2026-12-24T12:05:00.000Z')),
    null,
  );
  // Running ignores updatedAt and uses nowMs.
  assert.equal(
    formatSubagentDuration('2026-12-24T12:00:00.000Z', 'garbage', 'running', Date.parse('2026-12-24T12:03:00.000Z')),
    '3m',
  );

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

test('resolvePanelSelection, listByParent, and openPanelWithFallback work as specified', () => {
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

test('resolveChatTurns uses clean chat and excludes tool/reasoning on fallback', () => {
  // Non-empty chat is copied and blank-only items are dropped.
  const withChat = makeInfo({
    status: 'completed',
    chat: [
      { id: 'c-1', role: 'user', text: 'Check migrations', timestamp: 10 },
      { id: 'c-empty', role: 'assistant', text: '   ' },
      { id: 'c-2', role: 'assistant', text: 'All clean', timestamp: 20 },
    ],
  });
  const chatTurns = resolveChatTurns(withChat);
  assert.deepEqual(chatTurns, [
    { id: 'c-1', role: 'user', text: 'Check migrations', timestamp: 10 },
    { id: 'c-2', role: 'assistant', text: 'All clean', timestamp: 20 },
  ]);
  // Returned items are copies.
  assert.notStrictEqual(chatTurns[0], withChat.chat[0]);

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

test('sameSubagentInfo compares model, reasoningEffort, status, lastOutput, and chat turns', () => {
  const base = makeInfo({
    model: 'model-a',
    reasoningEffort: 'high',
    chat: [
      { id: 'u-1', role: 'user', text: 'hi', timestamp: 100 },
      { id: 'a-1', role: 'assistant', text: 'hello', timestamp: 200 },
    ],
  });
  const identical = makeInfo({
    model: 'model-a',
    reasoningEffort: 'high',
    chat: [
      { id: 'u-1', role: 'user', text: 'hi', timestamp: 100 },
      { id: 'a-1', role: 'assistant', text: 'hello', timestamp: 200 },
    ],
  });
  assert.equal(sameSubagentInfo(base, identical), true);

  assert.equal(sameSubagentInfo(base, { ...identical, model: 'model-b' }), false);
  assert.equal(sameSubagentInfo(base, { ...identical, reasoningEffort: 'low' }), false);
  assert.equal(sameSubagentInfo(base, { ...identical, status: 'completed' }), false);
  assert.equal(sameSubagentInfo(base, { ...identical, lastOutput: 'finished reply' }), false);
  assert.equal(sameSubagentInfo(base, { ...identical, title: 'Renamed task' }), false);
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

test('applyRemove clears byKey, indices, and listByParent; missing keys are a no-op', () => {
  subagentStore.reset();
  const a1 = makeInfo({ subagentId: 'sub-a1', parentAgentId: 'parent-a', toolCallId: 'call-a1' });
  const a2 = makeInfo({ subagentId: 'sub-a2', parentAgentId: 'parent-a', toolCallId: 'call-a2' });
  const b1 = makeInfo({ subagentId: 'sub-b1', parentAgentId: 'parent-b', toolCallId: 'call-b1' });
  subagentStore.applySnapshot([a1, a2, b1]);

  let notifications = 0;
  let parentEvents = 0;
  const unsub = subagentStore.subscribe(() => { notifications += 1; });
  const unsubParent = subagentStore.subscribeParent('parent-a', () => { parentEvents += 1; });

  const versionBefore = subagentStore.getVersion();
  const parentABefore = subagentStore.getParentVersion('parent-a');
  const parentBBefore = subagentStore.getParentVersion('parent-b');

  subagentStore.applyRemove('parent-a', 'sub-a1');
  assert.equal(subagentStore.getByCallId('call-a1'), undefined);
  assert.equal(subagentStore.getBySubagentId('sub-a1', 'parent-a'), undefined);
  assert.equal(subagentStore.getBySubagentId('sub-a1'), undefined);
  assert.deepEqual(subagentStore.listByParent('parent-a').map((x) => x.subagentId), ['sub-a2']);
  assert.strictEqual(subagentStore.getByCallId('call-a2'), a2);
  assert.strictEqual(subagentStore.getBySubagentId('sub-a2'), a2);
  assert.strictEqual(subagentStore.getByCallId('call-b1'), b1);
  assert.equal(notifications, 1);
  assert.equal(parentEvents, 1);
  assert.equal(subagentStore.getVersion(), versionBefore + 1);
  assert.equal(subagentStore.getParentVersion('parent-a'), parentABefore + 1);
  assert.equal(subagentStore.getParentVersion('parent-b'), parentBBefore);

  // Removing a missing key changes nothing and notifies nobody.
  subagentStore.applyRemove('parent-a', 'missing');
  subagentStore.applyRemove('parent-missing', 'sub-a1');
  assert.equal(notifications, 1);
  assert.equal(parentEvents, 1);
  assert.equal(subagentStore.size(), 2);
  assert.equal(subagentStore.getVersion(), versionBefore + 1);
  assert.equal(subagentStore.getParentVersion('parent-a'), parentABefore + 1);
  assert.equal(subagentStore.getParentVersion('parent-b'), parentBBefore);

  unsubParent();
  unsub();
  subagentStore.reset();
});

test('remove events from the bound client subscription remove the entry end to end', () => {
  subagentStore.reset();
  let emitEvent;
  const client = {
    subscribe(_contract, _input, onEvent) {
      emitEvent = onEvent;
      return () => {};
    },
  };
  const unbind = subagentStore.bindClient(client);
  const unsub = subagentStore.subscribe(() => {});
  const info = makeInfo();
  emitEvent({ type: 'upsert', item: info });
  assert.strictEqual(subagentStore.getByCallId('call-1'), info);

  let parentEvents = 0;
  const unsubParent = subagentStore.subscribeParent('parent-1', () => { parentEvents += 1; });
  emitEvent({ type: 'remove', parentAgentId: 'parent-1', subagentId: 'sub-1' });
  assert.equal(subagentStore.size(), 0);
  assert.equal(subagentStore.getByCallId('call-1'), undefined);
  assert.equal(subagentStore.getBySubagentId('sub-1', 'parent-1'), undefined);
  assert.equal(subagentStore.getBySubagentId('sub-1'), undefined);
  assert.deepEqual(subagentStore.listByParent('parent-1'), []);
  assert.equal(parentEvents, 1);

  unsubParent();
  unsub();
  unbind();
  subagentStore.reset();
});

test('subscribeParent isolates parent slices and bumps only affected parent versions', () => {
  subagentStore.reset();
  const a1 = makeInfo({ subagentId: 'sub-a1', parentAgentId: 'parent-a', toolCallId: 'call-a1' });
  const b1 = makeInfo({ subagentId: 'sub-b1', parentAgentId: 'parent-b', toolCallId: 'call-b1' });

  let aEvents = 0;
  let bEvents = 0;
  let globalEvents = 0;
  const unsubA = subagentStore.subscribeParent('parent-a', () => { aEvents += 1; });
  const unsubB = subagentStore.subscribeParent('parent-b', () => { bEvents += 1; });
  const unsubGlobal = subagentStore.subscribe(() => { globalEvents += 1; });

  assert.equal(subagentStore.getParentVersion('parent-a'), 0);
  assert.equal(subagentStore.getParentVersion('parent-b'), 0);

  subagentStore.applyUpsert(b1);
  assert.equal(aEvents, 0);
  assert.equal(bEvents, 1);
  assert.equal(subagentStore.getParentVersion('parent-a'), 0);
  assert.equal(subagentStore.getParentVersion('parent-b'), 1);

  subagentStore.applyUpsert(a1);
  assert.equal(aEvents, 1);
  assert.equal(bEvents, 1);
  assert.equal(subagentStore.getParentVersion('parent-a'), 1);

  subagentStore.applyRemove('parent-a', 'sub-a1');
  assert.equal(aEvents, 2);
  assert.equal(bEvents, 1);
  assert.equal(subagentStore.getParentVersion('parent-a'), 2);
  assert.equal(subagentStore.getParentVersion('parent-b'), 1);
  assert.equal(globalEvents, 3);

  // Snapshots bump only the parents whose effective bucket changed.
  subagentStore.applySnapshot([makeInfo({ subagentId: 'sub-a1', parentAgentId: 'parent-a', toolCallId: 'call-a1' }), b1]);
  assert.equal(aEvents, 3);
  assert.equal(bEvents, 1);
  assert.equal(subagentStore.getParentVersion('parent-a'), 3);
  assert.equal(subagentStore.getParentVersion('parent-b'), 1);

  const a1Updated = makeInfo({
    subagentId: 'sub-a1',
    parentAgentId: 'parent-a',
    toolCallId: 'call-a1',
    title: 'Updated title',
  });
  subagentStore.applySnapshot([a1Updated, b1]);
  assert.equal(aEvents, 4);
  assert.equal(bEvents, 1);
  assert.equal(subagentStore.getParentVersion('parent-a'), 4);
  assert.equal(subagentStore.getParentVersion('parent-b'), 1);
  assert.equal(globalEvents, 5);

  unsubA();
  unsubB();
  unsubGlobal();
  subagentStore.reset();
});

test('bindClient reference-counts bindings so one cleanup keeps the last active client alive', () => {
  subagentStore.reset();
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  const client = {
    subscribe() {
      subscribeCalls += 1;
      return () => {
        unsubscribeCalls += 1;
      };
    },
  };

  const cleanup1 = subagentStore.bindClient(client);
  const cleanup2 = subagentStore.bindClient(client);
  const unsub = subagentStore.subscribe(() => {});
  assert.equal(subscribeCalls, 1);
  assert.equal(subagentStore.hasClientSubscription(), true);

  cleanup1();
  assert.equal(unsubscribeCalls, 0);
  assert.equal(subagentStore.hasClientSubscription(), true);
  assert.equal(subscribeCalls, 1);

  cleanup2();
  assert.equal(unsubscribeCalls, 1);
  assert.equal(subagentStore.hasClientSubscription(), false);

  // bindClient(null) clears the active client without reviving sync.
  const cleanupNull = subagentStore.bindClient(null);
  assert.equal(subagentStore.hasClientSubscription(), false);
  assert.equal(subscribeCalls, 1);
  cleanupNull();
  assert.equal(subscribeCalls, 1);

  unsub();
  assert.equal(unsubscribeCalls, 1);
  subagentStore.reset();
});

test('createSubagentStore reconnects after onClosed and after ready rejection', async () => {
  let subscribeCalls = 0;
  let onClosedOptions;
  const client = {
    subscribe(_contract, _input, _onEvent, options) {
      subscribeCalls += 1;
      onClosedOptions = options;
      return { ready: Promise.resolve(), release() {} };
    },
  };

  const store = createSubagentStore({ retryBaseMs: 5, retryMaxMs: 20 });
  store.bindClient(client);
  const unsub = store.subscribe(() => {});
  assert.equal(subscribeCalls, 1);
  assert.equal(typeof onClosedOptions.onClosed, 'function');

  onClosedOptions.onClosed({ error: new Error('closed') });
  await wait(30);
  assert.equal(subscribeCalls, 2, 'onClosed should rebuild the subscription');

  unsub();
  store.reset();
});

test('createSubagentStore reconnects when the subscription ready promise rejects', async () => {
  let subscribeCalls = 0;
  const client = {
    subscribe() {
      subscribeCalls += 1;
      if (subscribeCalls === 1) {
        return { ready: Promise.reject(new Error('refused')), release() {} };
      }
      return { ready: Promise.resolve(), release() {} };
    },
  };

  const store = createSubagentStore({ retryBaseMs: 5, retryMaxMs: 20 });
  store.bindClient(client);
  const unsub = store.subscribe(() => {});
  assert.equal(subscribeCalls, 1);
  await wait(30);
  assert.equal(subscribeCalls, 2, 'ready rejection should rebuild the subscription');

  unsub();
  store.reset();
});

test('pending reconnect is dropped when no listeners remain', async () => {
  let subscribeCalls = 0;
  let onClosedOptions;
  const client = {
    subscribe(_contract, _input, _onEvent, options) {
      subscribeCalls += 1;
      onClosedOptions = options;
      return { ready: Promise.resolve(), release() {} };
    },
  };

  const store = createSubagentStore({ retryBaseMs: 5, retryMaxMs: 20 });
  store.bindClient(client);
  const unsub = store.subscribe(() => {});
  assert.equal(subscribeCalls, 1);

  onClosedOptions.onClosed({ error: new Error('closed') });
  unsub();
  await wait(30);
  assert.equal(subscribeCalls, 1, 'no reconnect happens after the last listener leaves');
  store.reset();
});

/* --------------------- Regression: store lifecycle ------------------------- */

test('synchronous onClosed inside client.subscribe disposes the returned handle immediately without leaking it', async () => {
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  const client = {
    subscribe(_contract, _input, _onEvent, options) {
      subscribeCalls += 1;
      const callIndex = subscribeCalls;
      if (callIndex === 1) {
        // Close synchronously BEFORE returning the handle: failSync runs while
        // startSync's local `handle` is still null and bumps syncGeneration.
        options.onClosed({ error: new Error('closed synchronously') });
      }
      return () => {
        unsubscribeCalls += 1;
      };
    },
  };

  const store = createSubagentStore({ retryBaseMs: 20, retryMaxMs: 40 });
  store.bindClient(client);
  const unsub = store.subscribe(() => {});
  assert.equal(subscribeCalls, 1);
  assert.equal(unsubscribeCalls, 1, 'orphaned handle from sync-closed subscribe is disposed immediately');

  // Reconnect builds a fresh live subscription; the first handle is not disposed twice.
  await wait(50);
  assert.equal(subscribeCalls, 2, 'reconnect still establishes the replacement subscription');
  assert.equal(unsubscribeCalls, 1, 'live reconnect handle must remain open');

  unsub();
  store.reset();
  assert.equal(unsubscribeCalls, 2, 'only the live handle is disposed when the last listener leaves');
});

test('parentVersions entries are pruned once a parent bucket is empty and has no active listeners', () => {
  const store = createSubagentStore();

  // No listeners: removing the last sub-agent prunes parentVersions synchronously.
  store.applyUpsert(makeInfo({ subagentId: 's1', parentAgentId: 'p-ephemeral', toolCallId: 'c1' }));
  assert.equal(store.getParentVersion('p-ephemeral'), 1);
  store.applyRemove('p-ephemeral', 's1');
  assert.deepEqual(store.listByParent('p-ephemeral'), []);
  assert.equal(store.getParentVersion('p-ephemeral'), 0, 'stale version map entry is removed');

  // Snapshot removal also prunes versions for parents whose bucket disappeared.
  store.applyUpsert(makeInfo({ subagentId: 's2', parentAgentId: 'p-snap', toolCallId: 'c2' }));
  assert.equal(store.getParentVersion('p-snap'), 1);
  store.applySnapshot([]);
  assert.equal(store.getParentVersion('p-snap'), 0, 'applySnapshot prunes empty parents too');

  // Active listener keeps the bumped version observable until it unsubscribes.
  let events = 0;
  const off = store.subscribeParent('p-live', () => { events += 1; });
  store.applyUpsert(makeInfo({ subagentId: 's3', parentAgentId: 'p-live', toolCallId: 'c3' }));
  store.applyRemove('p-live', 's3');
  assert.equal(events, 2);
  assert.equal(store.getParentVersion('p-live'), 2, 'active listener still observes the bumped version');
  off();
  assert.equal(store.getParentVersion('p-live'), 0, 'version pruned once last parent listener unsubscribes');
  store.reset();
});

/* -------------- Regression: locked subagent cardId switching --------------- */

const React = require('react');

function depsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, i) => Object.is(item, b[i]));
}

function createHookHarness(defaultContext) {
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
    useReducer(reducer, initialArg, init) {
      const i = hookIndex++;
      if (!hooks[i]) {
        const slot = { value: init ? init(initialArg) : initialArg };
        slot.dispatch = (action) => {
          const next = reducer(slot.value, action);
          if (!Object.is(next, slot.value)) { slot.value = next; requestRender(); }
        };
        hooks[i] = slot;
      }
      return [hooks[i].value, hooks[i].dispatch];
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
    useContext(ctx) { return defaultContext !== undefined ? defaultContext : (ctx._currentValue ?? null); },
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

function collectStrings(node, out = []) {
  if (node == null || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectStrings(child, out);
    return out;
  }
  if (typeof node === 'object' && node.props) {
    collectStrings(node.props.children, out);
  }
  return out;
}

function loadRenderableSubagentCard() {
  const Module = require('node:module');
  const { createReactNativeStub: makeStub } = require('./helpers/react-native-stub.cjs');
  const originalLoad = Module._load;
  const i18nPath = require.resolve('../client/i18n.ts');
  const cardPath = require.resolve('../client/subagent-card.tsx');
  const savedI18n = require.cache[i18nPath];
  const savedCard = require.cache[cardPath];
  const rnStub = makeStub({ Platform: { OS: 'ios', select: (o) => o.ios ?? o.default } });
  delete require.cache[i18nPath];
  delete require.cache[cardPath];
  Module._load = function load(request) {
    if (request === 'react-native') return rnStub;
    if (request === '@getpaseo/plugin/client/react-native') {
      return { Icon: function Icon() { return null; } };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    return require('../client/subagent-card.tsx');
  } finally {
    Module._load = originalLoad;
    if (savedI18n) require.cache[i18nPath] = savedI18n;
    else delete require.cache[i18nPath];
    if (savedCard) require.cache[cardPath] = savedCard;
    else delete require.cache[cardPath];
  }
}

test('SubagentCardRow never renders the previous callId locked subagent on the switch render pass', () => {
  subagentStore.reset();
  const infoA = makeInfo({ subagentId: 'sub-A', parentAgentId: 'parent-1', toolCallId: 'call-A', title: 'Title Alpha' });
  const infoB = makeInfo({ subagentId: 'sub-B', parentAgentId: 'parent-1', toolCallId: 'call-B', title: 'Title Beta' });
  subagentStore.applyUpsert(infoA);
  subagentStore.applyUpsert(infoB);

  const freshCardModule = loadRenderableSubagentCard();
  const renderers = [];
  const cleanup = freshCardModule.contributeSubagentCards({
    addAgentPanel() { return () => {}; },
    addTimelineTransformer() { return () => {}; },
    addTimelineRenderer(renderer) { renderers.push(renderer); return () => {}; },
  });
  const hostContext = {
    subscribe: () => () => {},
    getSnapshot: () => ({}),
    getAgent: () => ({ workspaceId: 'ws-1' }),
  };
  const harness = createHookHarness(hostContext);
  const theme = { colors: new Proxy({}, { get: () => '#000' }) };
  try {
    const Guarded = renderers[0].Component;
    const propsFor = (callId, fallbackTitle) => {
      const props = {
        theme,
        layout: { compact: false, platform: 'ios' },
        host: { id: 'srv1', label: 'srv1' },
        agentId: 'parent-1',
        timestamp: new Date(0),
        item: {
          type: 'plugin',
          kind: SUBAGENT_CARD_TIMELINE_KIND,
          version: SUBAGENT_CARD_TIMELINE_VERSION,
          data: { callId, name: 'subagent', fallbackTitle, fallbackTask: '', fallbackStatus: 'running' },
        },
      };
      return { props, Inner: Guarded(props).props.children.type };
    };

    const a = propsFor('call-A', 'Fallback A');
    harness.render(a.Inner, a.props);
    assert.ok(collectStrings(harness.passes[harness.passes.length - 1]).includes('Title Alpha'), 'initial card shows A');

    // Switch callId on the SAME mounted component: the very first render pass
    // (before passive useEffect cleanup could reset `locked`) must already show B.
    const b = propsFor('call-B', 'Fallback B');
    harness.render(b.Inner, b.props);
    const firstSwitchPassText = collectStrings(harness.passes[0]);
    assert.ok(firstSwitchPassText.includes('Title Beta'), `expected Beta on first pass, got: ${firstSwitchPassText.join(' | ')}`);
    assert.equal(firstSwitchPassText.includes('Title Alpha'), false, 'old subagent title must not flash on callId switch');

    // Pure lock guard helper also rejects a lock from another callId.
    assert.equal(freshCardModule.activeLockForCallId({ callId: 'call-A', info: infoA }, 'call-B'), null);
    assert.deepEqual(freshCardModule.activeLockForCallId({ callId: 'call-A', info: infoA }, 'call-A')?.callId, 'call-A');
  } finally {
    harness.unmount();
    cleanup();
    subagentStore.reset();
  }
});
