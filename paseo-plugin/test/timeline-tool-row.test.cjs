require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');

// The client module imports react-native primitives. Nothing here renders, so a
// minimal stub is enough to exercise the pure row logic and the transformer.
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
    useWindowDimensions: () => ({ width: 800, height: 600 }),
    View: stub('View'),
  };
}

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'react-native') return stubReactNative();
  return originalLoad.apply(this, arguments);
};
let timeline;
try {
  timeline = require('../client/timeline.tsx');
} finally {
  Module._load = originalLoad;
}

const { contributeTimeline, toolKindOf, toolLook } = timeline;
const { applyTimelineStyle, getTimelineStyle } = require('../client/timeline-style.ts');
const { TIMELINE_STYLE_DEFAULTS } = require('../shared/settings.ts');

function collect() {
  const transformers = new Map();
  const renderers = [];
  contributeTimeline({
    addTimelineTransformer({ id, transform }) { transformers.set(id, transform); return () => {}; },
    addTimelineRenderer(renderer) { renderers.push(renderer); return () => {}; },
  });  return { transformers, renderers };
}

const { transformers, renderers } = collect();
const toolTransformer = transformers.get('dsh-tool-row');
const toolRenderer = renderers.find((entry) => entry.kind === 'dsh-tool');

function toolCall(fields) {
  return {
    type: 'tool_call',
    id: `tool:${fields.callId ?? 'call-1'}`,
    callId: fields.callId ?? 'call-1',
    name: fields.name,
    status: fields.status ?? 'completed',
    error: null,
    detail: fields.detail,
  };
}

test('the dsh-tool transformer yields DSH sub-agents when subagentCards is enabled', () => {
  assert.equal(getTimelineStyle().subagentCards, true);
  for (const name of ['subagent', 'subagent_fork', 'workflow']) {
    const result = toolTransformer({
      item: toolCall({ callId: `call-yield-${name}`, name, detail: { type: 'sub_agent', description: `Run ${name}`, log: '' } }),
      phase: 'streaming',
    });
    assert.equal(result, undefined, `${name} must yield to dsh-subagent-card`);
  }
  const labeled = toolTransformer({
    item: toolCall({
      callId: 'call-yield-label',
      name: 'custom_delegate',
      detail: { type: 'sub_agent', subAgentType: 'Sub-agent / 子代理', description: 'Run delegate', log: '' },
    }),
    phase: 'complete',
  });
  assert.equal(labeled, undefined, 'Sub-agent / 子代理 label must yield to dsh-subagent-card');

  // Foreign sub-agent tools are still handled by dsh-tool-row, not yielded.
  const foreign = toolTransformer({
    item: toolCall({
      callId: 'call-foreign',
      name: 'task',
      detail: { type: 'sub_agent', subAgentType: 'Explore', description: 'Explore repo', log: '' },
    }),
    phase: 'complete',
  });
  assert.equal(foreign?.items[0]?.kind, 'dsh-tool');
});

test('the dsh-tool transformer claims sub-agent launches when subagentCards is disabled', () => {
  applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, subagentCards: false });
  try {
    const running = toolTransformer({
      item: toolCall({
        name: 'subagent',
        status: 'running',
        detail: {
          type: 'sub_agent',
          subAgentType: 'Sub-agent / 子代理',
          description: 'Audit the migrations',
          childSessionId: 'child-1',
          log: '',
        },
      }),
      phase: 'streaming',
    });
    assert.equal(running.items.length, 1);
    assert.equal(running.items[0].type, 'plugin');
    assert.equal(running.items[0].kind, 'dsh-tool');
    assert.equal(running.items[0].data.name, 'subagent');
    assert.equal(running.items[0].data.detail.type, 'sub_agent');
    assert.equal(running.items[0].data.phase, 'streaming');

    // Fork and workflow delegations share the detail type through the bridge.
    for (const name of ['subagent_fork', 'workflow', 'custom_delegate']) {
      const result = toolTransformer({
        item: toolCall({ callId: `call-${name}`, name, detail: { type: 'sub_agent', description: `Run ${name}`, log: '' } }),
        phase: 'complete',
      });
      assert.equal(result?.items[0]?.kind, 'dsh-tool', `${name} must not fall back to the host card`);
    }
  } finally {
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
  }
});

test('semantic host cards stay native; every other tool call reaches the shared row or the wrench fallback', () => {
  const plan = toolTransformer({
    item: toolCall({ name: 'exit_plan_mode', detail: { type: 'plan', text: '# Plan\n- step' } }),
    phase: 'complete',
  });
  assert.equal(plan, undefined, 'the plan card renders Markdown and keeps its host UI');

  const worktree = toolTransformer({
    item: toolCall({ name: 'worktree_setup', detail: { type: 'worktree_setup', worktreePath: '/tmp/wt', branchName: 'feat', log: '', commands: [] } }),
    phase: 'complete',
  });
  assert.equal(worktree, undefined, 'the worktree setup card is a host-owned action card');

  const unknown = toolTransformer({
    item: toolCall({ name: 'mystery_tool', detail: { type: 'unknown', input: { query: 'x' }, output: null } }),
    phase: 'complete',
  });
  assert.equal(unknown?.items[0]?.kind, 'dsh-tool');
});

test('a sub-agent row is a compact localized row with the Bot icon and the description as target', () => {
  const data = {
    name: 'subagent',
    status: 'completed',
    detail: {
      type: 'sub_agent',
      subAgentType: 'Sub-agent / 子代理',
      description: 'Audit the migrations',
      childSessionId: 'child-1',
      log: 'started subagent child-1',
    },
  };
  assert.equal(toolKindOf(data.name, data.detail), 'subagent');
  assert.deepEqual(toolLook(data), {
    icon: 'Bot',
    verb: 'timeline.tool.subagent',
    target: 'Audit the migrations',
  });
  assert.equal(toolRenderer.schema.safeParse(data).success, true);

  // A provider that names a specific sub-agent type keeps that name visible
  // instead of flattening every delegation to the generic verb.
  const named = { name: 'task', status: 'completed', detail: { type: 'sub_agent', subAgentType: 'Explore', description: 'Audit the migrations', log: '' } };
  assert.deepEqual(toolLook(named), {
    icon: 'Bot',
    verb: { text: 'Explore' },
    target: 'Audit the migrations',
  });

  // Rows persisted before the sub_agent detail type, or a fork still waiting
  // for its child link, keep the sub-agent row by tool name.
  const legacy = { name: 'subagent_fork', status: 'running', detail: { type: 'unknown', input: { description: 'Fork the repo', prompt: 'Do the work' }, output: null } };
  assert.equal(toolKindOf(legacy.name, legacy.detail), 'subagent');
  assert.deepEqual(toolLook(legacy), {
    icon: 'Bot',
    verb: 'timeline.tool.subagent',
    target: 'Fork the repo',
  });

  const promptOnly = { name: 'subagent', status: 'running', detail: { type: 'unknown', input: { prompt: 'Investigate\nsecond line' }, output: null } };
  assert.equal(toolLook(promptOnly).target, 'Investigate');

  // A tool the client has never seen still lands on the generic wrench row.
  const fallback = toolLook({ name: 'mystery_tool', status: 'completed', detail: { type: 'unknown', input: { path: 'src/a.ts' }, output: null } });
  assert.deepEqual(fallback, {
    icon: 'Wrench',
    verb: { text: 'mystery_tool' },
    target: 'src/a.ts',
  });
});

test('the sub-agent verb exists in both catalogs', () => {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'client', 'locales', name), 'utf8'));
  assert.equal(read('en.json').timeline.tool.subagent, 'Sub-agent');
  assert.equal(read('zh-CN.json').timeline.tool.subagent, '子代理');
});

test('a real DSH subagent call goes from TimelineBuilder through the transformer into the plugin row', () => {
  const { TimelineBuilder } = require('../server/timeline.ts');
  const timeline = new TimelineBuilder();
  const callId = 'call_1022174735470011_0';
  timeline.consume({
    type: 'tool/call',
    data: {
      callId,
      name: 'subagent',
      arguments: { description: '黄果短剧 API 漏洞发现', name: 'vuln-scan-1', prompt: 'Investigate the API' },
    },
  });
  const [toolItem] = timeline.consume({
    type: 'tool/result',
    data: { message: { toolCallId: callId, content: [{ type: 'text', text: 'started subagent vuln-scan-1' }] } },
  });
  assert.equal(toolItem.detail.type, 'sub_agent');
  assert.equal(toolItem.detail.description, '黄果短剧 API 漏洞发现');

  applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, subagentCards: false });
  try {
    const transformed = toolTransformer({ item: toolItem, phase: 'complete' });
    assert.equal(transformed.items[0].kind, 'dsh-tool');
    assert.equal(transformed.items[0].data.detail.type, 'sub_agent');
    const look = toolLook(transformed.items[0].data);
    assert.deepEqual(look, {
      icon: 'Bot',
      verb: 'timeline.tool.subagent',
      target: '黄果短剧 API 漏洞发现',
    });
  } finally {
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
  }
});

test('disabling the master toggle or leaving selected providers empty detaches transformers', () => {
  const active = new Set();
  let disposedCount = 0;
  const cleanup = contributeTimeline({
    addTimelineTransformer({ id }) {
      active.add(id);
      return () => {
        active.delete(id);
        disposedCount += 1;
      };
    },
    addTimelineRenderer() { return () => {}; },
  });

  try {
    assert.deepEqual([...active].sort(), ['dsh-reasoning-row', 'dsh-todo-row', 'dsh-tool-row']);

    applyTimelineStyle({ ...getTimelineStyle(), enabled: false });
    assert.equal(active.size, 0);
    assert.equal(disposedCount, 3);

    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: true, providerMode: 'selected', enabledProviders: [] });
    assert.equal(active.size, 0);

    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: true, providerMode: 'selected', enabledProviders: ['deepseek-harness-native'] });
    assert.deepEqual([...active].sort(), ['dsh-reasoning-row', 'dsh-todo-row', 'dsh-tool-row']);
  } finally {
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
    cleanup();
    assert.equal(active.size, 0);
  }
});

