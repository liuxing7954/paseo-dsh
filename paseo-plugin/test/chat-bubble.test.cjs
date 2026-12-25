require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const React = require('react');
const { installReactNativeStub, createReactNativeStub } = require('./helpers/react-native-stub.cjs');

const restoreReactNative = installReactNativeStub();
let chatBubble;
try {
  chatBubble = require('../client/chat-bubble.tsx');
} finally {
  restoreReactNative();
}

const {
  CHAT_BUBBLE_RENDERER_KIND,
  CHAT_BUBBLE_RENDERER_VERSION,
  chatBubbleSchema,
  contributeChatBubbles,
  parseAudioDataUrl,
  createPlayAudioBinder,
} = chatBubble;
const {
  applyTimelineStyle,
  sameTimelineStyle,
  isTimelineStyleBootstrapped,
} = require('../client/timeline-style.ts');
const { TIMELINE_STYLE_DEFAULTS } = require('../shared/settings.ts');
const { hasUiFence, segmentBubbleMessage } = require('../client/chat-bubble-segments.ts');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeClient(overrides) {
  const active = new Map();
  const renderers = [];
  return {
    active,
    renderers,
    client: {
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
      ...overrides,
    },
  };
}

test('chat bubbles wait for style bootstrap (L3), then follow chatBubbles toggle independently of master switch', async () => {
  let resolveRpc;
  const rpcPromise = new Promise((resolve) => {
    resolveRpc = resolve;
  });
  const { active, renderers, client } = makeClient({
    rpc: () => rpcPromise,
  });
  const cleanup = contributeChatBubbles(client);

  try {
    assert.equal(isTimelineStyleBootstrapped(), false);
    assert.equal(renderers.length, 1);
    assert.equal(renderers[0].kind, CHAT_BUBBLE_RENDERER_KIND);
    assert.equal(renderers[0].version, CHAT_BUBBLE_RENDERER_VERSION);

    // Before settings read settles: transformers must NOT be mounted.
    assert.equal(active.size, 0, 'no transformers before bootstrap');
    assert.equal(TIMELINE_STYLE_DEFAULTS.chatBubbles, false, 'chatBubbles defaults off');
    assert.equal(sameTimelineStyle(TIMELINE_STYLE_DEFAULTS, { ...TIMELINE_STYLE_DEFAULTS }), true);
    assert.equal(
      sameTimelineStyle(TIMELINE_STYLE_DEFAULTS, { ...TIMELINE_STYLE_DEFAULTS, chatBubbles: true }),
      false,
    );

    // Empty stored values -> schema defaults -> chatBubbles:false -> still unmounted.
    resolveRpc({ status: 'ready', values: {}, revision: 'r1' });
    await flush();
    await flush();
    assert.equal(isTimelineStyleBootstrapped(), true);
    assert.equal(active.size, 0, 'chatBubbles defaults to false');

    // Explicit enable mounts both transformers.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, chatBubbles: true });
    assert.equal(active.has('dsh-chat-bubble-assistant'), true);
    assert.equal(active.has('dsh-chat-bubble-user'), true);

    const assistantTransform = active.get('dsh-chat-bubble-assistant');
    const userTransform = active.get('dsh-chat-bubble-user');
    const assistant = { type: 'assistant_message', text: 'Hello **world**', messageId: 'm1' };
    const complete = assistantTransform({ item: assistant, phase: 'complete' });
    assert.equal(complete.items.length, 1);
    assert.equal(complete.items[0].type, 'plugin');
    assert.equal(complete.items[0].kind, CHAT_BUBBLE_RENDERER_KIND);
    assert.deepEqual(complete.items[0].data, {
      role: 'assistant',
      text: 'Hello **world**',
      messageId: 'm1',
    });
    assert.equal('phase' in complete.items[0].data, false, 'phase is not part of the renderer data');
    assert.equal('attachments' in complete.items[0].data, false, 'attachments are gone');
    assert.equal(chatBubbleSchema.safeParse(complete.items[0].data).success, true);

    // Assistant messages containing a ui/app fence are claimed by the bubble
    // transformer and rendered inline via GenuiBubbleBlock.
    for (const text of ['前言\n```ui\nCard("A")\n```\n后记', '前言\n```app\n<html></html>\n```\n后记']) {
      const fenced = assistantTransform({ item: { type: 'assistant_message', text, messageId: 'm-ui' }, phase: 'complete' });
      assert.equal(fenced.items.length, 1);
      assert.equal(fenced.items[0].type, 'plugin');
      assert.equal(fenced.items[0].kind, CHAT_BUBBLE_RENDERER_KIND);
      assert.deepEqual(fenced.items[0].data, { role: 'assistant', text, messageId: 'm-ui' });
    }
    // A ```ui line nested inside a 4-backtick fence is not a top-level ui fence: claimed as plain bubble.
    const fourBacktickText = ['````', '```ui', 'Card("A")', '```', '````'].join('\n');
    const fourBacktickBubble = assistantTransform({ item: { type: 'assistant_message', text: fourBacktickText }, phase: 'complete' });
    assert.equal(fourBacktickBubble.items[0].kind, CHAT_BUBBLE_RENDERER_KIND);
    assert.equal(hasUiFence(fourBacktickBubble.items[0].data.text), false);
    // ```uix, ```ts, and plain text are still claimed by the bubble transformer.
    assert.ok(assistantTransform({ item: { type: 'assistant_message', text: '```uix\nnope\n```' }, phase: 'complete' }));
    assert.ok(assistantTransform({ item: { type: 'assistant_message', text: '```ts\nconst x = 1;\n```' }, phase: 'complete' }));
    // User transformer does not yield on fences (genui does not handle user_message).
    const userFenced = userTransform({ item: { type: 'user_message', text: '看这个\n```ui\nCard("A")\n```' }, phase: 'complete' });
    assert.equal(userFenced.items[0].data.role, 'user');

    // Empty/whitespace snapshots stay native; each transformer only claims its own item type.
    assert.equal(assistantTransform({ item: { ...assistant, text: '   ' }, phase: 'streaming' }), undefined);
    assert.equal(assistantTransform({ item: { type: 'user_message', text: 'hi' }, phase: 'complete' }), undefined);
    assert.equal(userTransform({ item: assistant, phase: 'complete' }), undefined);

    // User prompts become right-aligned role=user bubbles; images are ignored and
    // clientMessageId is passed through defensively.
    const userBubble = userTransform({
      item: {
        type: 'user_message',
        text: '查一下天气',
        images: [{ fileName: 'photo.jpg' }],
        clientMessageId: 'cm-1',
      },
      phase: 'complete',
    });
    assert.deepEqual(userBubble.items[0].data, {
      role: 'user',
      text: '查一下天气',
      clientMessageId: 'cm-1',
    });
    assert.equal('images' in userBubble.items[0].data, false);

    const emptyClientId = userTransform({
      item: { type: 'user_message', text: 'x', clientMessageId: '' },
      phase: 'complete',
    });
    assert.equal('clientMessageId' in emptyClientId.items[0].data, false);
    const numericClientId = userTransform({
      item: { type: 'user_message', text: 'x', clientMessageId: 42 },
      phase: 'complete',
    });
    assert.equal('clientMessageId' in numericClientId.items[0].data, false);

    // Schema matches the converged contract.
    assert.equal(chatBubbleSchema.shape.phase, undefined);
    assert.equal(chatBubbleSchema.shape.attachments, undefined);
    assert.ok(chatBubbleSchema.shape.clientMessageId);
    assert.equal(
      chatBubbleSchema.safeParse({ role: 'assistant', text: 'hi', messageId: 'm', clientMessageId: 'cm' }).success,
      true,
    );
    assert.equal(chatBubbleSchema.safeParse({ role: 'assistant' }).success, false, 'text is required');
    assert.deepEqual(
      chatBubbleSchema.parse({ role: 'assistant', text: 'hi', phase: 'complete', attachments: ['a'] }),
      { role: 'assistant', text: 'hi' },
      'legacy phase/attachments keys are stripped',
    );

    // Streaming snapshots update the bubble text.
    const streaming = assistantTransform({ item: { ...assistant, text: 'Hel' }, phase: 'streaming' });
    assert.deepEqual(streaming.items[0].data, { role: 'assistant', text: 'Hel', messageId: 'm1' });

    // Turning chatBubbles off detaches both transformers and stops claiming rows.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, chatBubbles: false });
    assert.equal(active.has('dsh-chat-bubble-assistant'), false);
    assert.equal(active.has('dsh-chat-bubble-user'), false);

    // Turning it back on re-attaches immediately.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, chatBubbles: true });
    assert.equal(active.has('dsh-chat-bubble-assistant'), true);
    assert.equal(active.has('dsh-chat-bubble-user'), true);

    // Independent of the timeline optimization master switch.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, chatBubbles: true });
    assert.equal(active.has('dsh-chat-bubble-assistant'), true);
    assert.equal(active.has('dsh-chat-bubble-user'), true);
    assert.equal(
      active.get('dsh-chat-bubble-user')({ item: { type: 'user_message', text: '你好' }, phase: 'complete' }).items[0].data.role,
      'user',
    );
  } finally {
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
    cleanup();
    assert.equal(active.size, 0);
  }
});

test('parseAudioDataUrl and the play-audio binder keep per-contribution tokens', () => {
  assert.deepEqual(parseAudioDataUrl('data:audio/mpeg;base64,AAAA'), { base64: 'AAAA', mimeType: 'audio/mpeg' });
  assert.deepEqual(parseAudioDataUrl('data:audio/wav;base64,BBB'), { base64: 'BBB', mimeType: 'audio/wav' });
  // Unrecognized header shape falls back to the default mime type.
  assert.deepEqual(parseAudioDataUrl('nonsense,CCC'), { base64: 'CCC', mimeType: 'audio/wav' });
  assert.equal(parseAudioDataUrl('data:audio/wav;base64'), null, 'no comma separator -> null');
  assert.equal(parseAudioDataUrl(''), null);

  const binder = createPlayAudioBinder();
  const fn1 = async () => {};
  const fn2 = async () => {};
  assert.equal(binder.get(), null);
  const release1 = binder.acquire(fn1);
  assert.equal(binder.get(), fn1);
  const release2 = binder.acquire(fn2);
  assert.equal(binder.get(), fn2, 'latest acquire wins');
  release1();
  assert.equal(binder.get(), fn2, 'releasing an old token must not clear the new one');
  release1();
  assert.equal(binder.get(), fn2, 'double release is harmless');
  release2();
  assert.equal(binder.get(), null);
  const release3 = binder.acquire(fn1);
  const release4 = binder.acquire(fn2);
  release4();
  assert.equal(binder.get(), fn1, 'falls back to the most recent still-live token');
  release3();
  assert.equal(binder.get(), null);
});

test('segmentBubbleMessage splits prose and ui/app fences for inline genui rendering', () => {
  const plain = '普通回复没有块';
  assert.equal(hasUiFence(plain), false);
  assert.deepEqual(segmentBubbleMessage(plain), [{ kind: 'text', text: plain }]);

  const mixed = [
    '先看总结：',
    '',
    '```ui',
    'Card("标题", [Metric("MRR", "42")])',
    '```',
    '',
    '上面是卡片。',
    '```ts',
    'const notUi = 1;',
    '```',
    '```app',
    '<html><body>hi</body></html>',
    '```',
    '末尾说明',
  ].join('\n');
  assert.equal(hasUiFence(mixed), true);
  const segs = segmentBubbleMessage(mixed);
  assert.deepEqual(segs.map((s) => s.kind), ['text', 'block', 'text', 'block', 'text']);
  assert.equal(segs[1].language, 'ui');
  assert.equal(segs[1].complete, true);
  assert.equal(segs[1].fenceIndex, 0);
  assert.equal(segs[1].code, 'Card("标题", [Metric("MRR", "42")])');
  assert.equal(segs[3].language, 'app');
  assert.equal(segs[3].fenceIndex, 1);
  assert.equal(segs[4].text, '末尾说明');

  // Streaming with an unclosed trailing ui fence still emits a block segment with complete=false.
  const partial = '开头\n\n```ui\nCard("A"';
  const psegs = segmentBubbleMessage(partial);
  assert.deepEqual(psegs, [
    { kind: 'text', text: '开头' },
    { kind: 'block', language: 'ui', code: 'Card("A"', complete: false, fenceIndex: 0 },
  ]);
});

test('hasUiFence / segmentBubbleMessage only recognize top-level ui/app fences (L2)', () => {
  // A ```ui line inside a longer (4-backtick) fence body is not a ui fence.
  const fourBacktick = ['````', '```ui', 'Card("A")', '```', '````'].join('\n');
  assert.equal(hasUiFence(fourBacktick), false);
  assert.deepEqual(segmentBubbleMessage(fourBacktick), [{ kind: 'text', text: fourBacktick }]);

  // A ```ui line inside another language's fence body is not a ui fence.
  const markdownFence = ['```markdown', '```ui', 'Card("A")', '```', 'after'].join('\n');
  assert.equal(hasUiFence(markdownFence), false);
  assert.deepEqual(segmentBubbleMessage(markdownFence), [{ kind: 'text', text: markdownFence }]);

  // Tilde fences and backtick fences never close each other.
  const tildeOuter = ['~~~~', '```ui', 'Card("A")', '```', '~~~~'].join('\n');
  assert.equal(hasUiFence(tildeOuter), false);
  assert.equal(hasUiFence('~~~ui\nCard("A")\n~~~'), true);
  assert.equal(hasUiFence('~~~~\n```ui\nCard("A")\n~~~~'), false);

  // A top-level ui fence still counts; a 4-backtick ui opener needs >= 4 to close.
  assert.equal(hasUiFence('```ui\nCard("A")\n```'), true);
  const unclosedByShorter = segmentBubbleMessage('````ui\nCard("A")\n```');
  assert.deepEqual(unclosedByShorter, [
    { kind: 'block', language: 'ui', code: 'Card("A")\n```', complete: false, fenceIndex: 0 },
  ]);
});

test('segmentBubbleMessage preserves prose indentation and only trims edge blank lines (L2)', () => {
  const text = [
    '',
    '   ',
    '    indented code',
    '  second line',
    '',
    '```ui',
    'Card("A")',
    '```',
    '  ',
    '   ',
    '',
    '  trailing prose',
    '',
  ].join('\n');
  const segs = segmentBubbleMessage(text);
  assert.deepEqual(segs, [
    { kind: 'text', text: '    indented code\n  second line' },
    { kind: 'block', language: 'ui', code: 'Card("A")', complete: true, fenceIndex: 0 },
    { kind: 'text', text: '  trailing prose' },
  ]);

  // An all-blank prose region produces no text segment.
  const blankAround = ['', '   ', '```ui', 'Card("B")', '```', '  ', ''].join('\n');
  assert.deepEqual(segmentBubbleMessage(blankAround), [
    { kind: 'block', language: 'ui', code: 'Card("B")', complete: true, fenceIndex: 0 },
  ]);
});

test('hasUiFence / segmentBubbleMessage are case-insensitive and CRLF-tolerant (genui parity)', () => {
  assert.equal(hasUiFence('```UI\nCard("A")\n```'), true);
  assert.equal(hasUiFence('```App\n<html></html>\n```'), true);
  assert.equal(hasUiFence('```Ui\nCard("A")\n```'), true);
  assert.equal(hasUiFence('```ui chart\nCard("A")\n```'), true);
  assert.equal(hasUiFence('```uix\nnope\n```'), false);
  assert.equal(hasUiFence('```application\nnope\n```'), false);
  assert.equal(hasUiFence('```ts\nconst x=1;\n```'), false);
  assert.equal(hasUiFence('no fences here'), false);

  const upper = segmentBubbleMessage('前文\n```UI\nCard("A")\n```\n后文');
  assert.deepEqual(upper.map((s) => s.kind), ['text', 'block', 'text']);
  assert.equal(upper[1].language, 'ui');
  assert.equal(upper[1].code, 'Card("A")');
  assert.equal(upper[1].complete, true);

  const crlf = ['总结：', '```ui', 'Card("A")', '```', '末尾'].join('\r\n');
  assert.equal(hasUiFence(crlf), true);
  const csegs = segmentBubbleMessage(crlf);
  assert.deepEqual(csegs.map((s) => s.kind), ['text', 'block', 'text']);
  assert.equal(csegs[1].language, 'ui');
  assert.equal(csegs[1].code, 'Card("A")', 'CRLF must not leak \\r into the code body');
  assert.equal(csegs[1].complete, true);
  assert.equal(csegs[0].text, '总结：');
  assert.equal(csegs[2].text, '末尾');

  const crlfPartial = ['开头', '```app', '<html>'].join('\r\n');
  const cpsegs = segmentBubbleMessage(crlfPartial);
  assert.deepEqual(cpsegs, [
    { kind: 'text', text: '开头' },
    { kind: 'block', language: 'app', code: '<html>', complete: false, fenceIndex: 0 },
  ]);
});

/* --------------- Regression: ref gating and resetKey hash ------------------ */

function depsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, i) => Object.is(item, b[i]));
}

function createHookHarness() {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooks = [];
  let hookIndex = 0;
  let pendingEffects = [];
  let rendering = false;
  let dirty = false;
  let currentFn = null;
  let currentProps = null;
  let lastOutput = null;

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
        return typeof off === 'function' ? off : undefined;
      }, [subscribe, getSnapshot]);
      return value;
    },
    useContext(ctx) { return ctx._currentValue ?? null; },
    useDebugValue() {},
  };

  function flush() {
    let guardCount = 0;
    do {
      dirty = false;
      const prev = internals.H;
      internals.H = dispatcher;
      hookIndex = 0;
      pendingEffects = [];
      rendering = true;
      try {
        lastOutput = currentFn(currentProps);
      } finally {
        rendering = false;
        internals.H = prev;
      }
      const effects = pendingEffects;
      pendingEffects = [];
      for (const run of effects) run();
      guardCount += 1;
      if (guardCount > 50) throw new Error('hook harness exceeded 50 renders');
    } while (dirty);
  }

  return {
    render(fn, props) {
      currentFn = fn;
      currentProps = props;
      flush();
      return lastOutput;
    },
    unmount() {
      for (const hook of hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup();
      }
    },
  };
}

/** Load a fresh chat-bubble.tsx with iOS platform + host UI stubs so ChatBubbleRowInner can render. */
function loadRenderableBubble() {
  const Module = require('node:module');
  const originalLoad = Module._load;
  const i18nPath = require.resolve('../client/i18n.ts');
  const bubblePath = require.resolve('../client/chat-bubble.tsx');
  const savedI18n = require.cache[i18nPath];
  const savedBubble = require.cache[bubblePath];
  const rnStub = createReactNativeStub({ Platform: { OS: 'ios', select: (o) => o.ios ?? o.default } });
  delete require.cache[i18nPath];
  delete require.cache[bubblePath];
  Module._load = function load(request) {
    if (request === 'react-native') return rnStub;
    if (request === '@getpaseo/plugin/client/ui') {
      return { Markdown: function Markdown(props) { return { type: 'Markdown', props }; } };
    }
    if (request === '@getpaseo/plugin/client/react-native') {
      return { copyText: async () => {}, Icon: function Icon() { return null; }, useToast: () => ({ show() {}, error() {} }) };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    return require('../client/chat-bubble.tsx');
  } finally {
    Module._load = originalLoad;
    if (savedI18n) require.cache[i18nPath] = savedI18n;
    else delete require.cache[i18nPath];
    if (savedBubble) require.cache[bubblePath] = savedBubble;
    else delete require.cache[bubblePath];
  }
}

function collectElementsByType(node, type, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElementsByType(child, type, out);
    return out;
  }
  if (node.type === type) out.push(node);
  if (node.props && node.props.children) collectElementsByType(node.props.children, type, out);
  return out;
}

test('transformed ui/app bubbles render GenuiBubbleBlock with captureHostBridge while plain text stays unbridged', async () => {
  const fresh = loadRenderableBubble();
  const { captureHostBridge, GenuiBubbleBlock } = require('../client/chat-bubble-genui.tsx');
  const renderers = [];
  const active = new Map();
  const cleanup = fresh.contributeChatBubbles({
    rpc: async () => ({ status: 'ready', values: { chatBubbles: true }, revision: 'r-bubble' }),
    addTimelineRenderer(renderer) { renderers.push(renderer); return () => {}; },
    addTimelineTransformer({ id, transform }) {
      active.set(id, transform);
      return () => { active.delete(id); };
    },
  });
  try {
    await flush();
    await flush();
    const assistantTransform = active.get('dsh-chat-bubble-assistant');
    assert.equal(typeof assistantTransform, 'function', 'chatBubbles:true mounts assistant transformer');

    const Guarded = renderers[0].Component;
    const harness = createHookHarness();
    const theme = { colors: new Proxy({}, { get: () => '#000' }) };
    const baseProps = {
      theme,
      layout: { compact: false, platform: 'ios' },
      host: { id: 'srv1', label: 'srv1' },
      agentId: 'agent-1',
      timestamp: new Date(0),
    };
    const renderItem = (transformed) => {
      const item = transformed.items[0];
      const innerFn = Guarded({ ...baseProps, item }).props.children.type;
      return harness.render(innerFn, { ...baseProps, item: { data: item.data } });
    };

    const plainItem = assistantTransform({ item: { type: 'assistant_message', text: '纯文本回复' }, phase: 'complete' });
    const plainTree = renderItem(plainItem);
    assert.equal(plainTree.props.ref, undefined, 'plain text bubble must not attach captureHostBridge');
    assert.equal(collectElementsByType(plainTree, GenuiBubbleBlock).length, 0, 'plain text bubble renders no GenuiBubbleBlock');

    const nonUiItem = assistantTransform({ item: { type: 'assistant_message', text: '```ts\nconst x = 1;\n```' }, phase: 'complete' });
    assert.equal(renderItem(nonUiItem).props.ref, undefined, 'non-ui code fence bubble must not attach captureHostBridge');

    const fourBacktickText = ['````', '```ui', 'Card("A")', '```', '````'].join('\n');
    const fourBacktickItem = assistantTransform({ item: { type: 'assistant_message', text: fourBacktickText }, phase: 'complete' });
    const fourBacktickTree = renderItem(fourBacktickItem);
    assert.equal(fourBacktickItem.items[0].kind, CHAT_BUBBLE_RENDERER_KIND);
    assert.equal(fourBacktickTree.props.ref, undefined, '4-backtick nested ui fence stays plain text without captureHostBridge');
    assert.equal(collectElementsByType(fourBacktickTree, GenuiBubbleBlock).length, 0);

    for (const lang of ['ui', 'app']) {
      const text = lang === 'ui' ? '前言\n```ui\nCard("A")\n```\n后记' : '前言\n```app\n<html></html>\n```\n后记';
      const transformed = assistantTransform({ item: { type: 'assistant_message', text, messageId: 'm-1' }, phase: 'complete' });
      assert.equal(transformed.items[0].kind, CHAT_BUBBLE_RENDERER_KIND);
      const tree = renderItem(transformed);
      assert.equal(tree.props.ref, captureHostBridge, `${lang} bubble attaches captureHostBridge`);
      const blocks = collectElementsByType(tree, GenuiBubbleBlock);
      assert.equal(blocks.length, 1, `${lang} bubble renders GenuiBubbleBlock inside the bubble`);
      assert.equal(blocks[0].props.segment.language, lang);
    }

    const userData = { role: 'user', text: '```ui\nCard("A")\n```' };
    const userInnerFn = Guarded({
      ...baseProps,
      item: { type: 'plugin', kind: CHAT_BUBBLE_RENDERER_KIND, version: 1, data: userData },
    }).props.children.type;
    const userTree = harness.render(userInnerFn, { ...baseProps, item: { data: userData } });
    assert.equal(userTree.props.ref, undefined, 'user bubble never renders genui blocks -> no ref');

    harness.unmount();
  } finally {
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
    cleanup();
  }
});

test('ChatBubbleRow resetKey changes on same-length text edits (fingerprint, not just length)', () => {
  const renderers = [];
  const cleanup = contributeChatBubbles({
    addTimelineRenderer(renderer) { renderers.push(renderer); return () => {}; },
    addTimelineTransformer() { return () => {}; },
  });
  try {
    const Guarded = renderers[0].Component;
    const theme = { colors: { statusDanger: '#f00' } };
    const makeProps = (text) => ({
      theme,
      layout: { compact: false, platform: 'web' },
      host: { id: 'srv1', label: 'srv1' },
      agentId: 'agent-1',
      timestamp: new Date(0),
      item: { type: 'plugin', kind: CHAT_BUBBLE_RENDERER_KIND, version: 1, data: { role: 'assistant', text, messageId: 'm-1' } },
    });
    const key1 = Guarded(makeProps('abcd')).props.resetKey;
    const key1Again = Guarded(makeProps('abcd')).props.resetKey;
    const key2 = Guarded(makeProps('abce')).props.resetKey;
    assert.equal(typeof key1, 'string');
    assert.equal(key1, key1Again, 'identical text produces stable resetKey');
    assert.notEqual(key1, key2, 'same-length text change produces a different resetKey');
    assert.equal(typeof Guarded(makeProps('longer text')).props.resetKey, 'string');
  } finally {
    cleanup();
  }
});
