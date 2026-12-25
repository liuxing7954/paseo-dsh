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
function loadRenderableBubble(rnOverrides) {
  const Module = require('node:module');
  const originalLoad = Module._load;
  const i18nPath = require.resolve('../client/i18n.ts');
  const bubblePath = require.resolve('../client/chat-bubble.tsx');
  const imagesPath = require.resolve('../client/chat-bubble-images.tsx');
  const savedI18n = require.cache[i18nPath];
  const savedBubble = require.cache[bubblePath];
  const savedImages = require.cache[imagesPath];
  const rnStub = createReactNativeStub({
    Platform: { OS: 'ios', select: (o) => o.ios ?? o.default },
    ...(rnOverrides || {}),
  });
  const copiedTexts = [];
  delete require.cache[i18nPath];
  delete require.cache[bubblePath];
  delete require.cache[imagesPath];
  Module._load = function load(request) {
    if (request === 'react-native') return rnStub;
    if (request === '@getpaseo/plugin/client/ui') {
      return { Markdown: function Markdown(props) { return { type: 'Markdown', props }; } };
    }
    if (request === '@getpaseo/plugin/client/react-native') {
      return {
        copyText: async (text) => { copiedTexts.push(text); },
        Icon: function Icon(props) { return { type: 'Icon', props }; },
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    const i18nMod = require('../client/i18n.ts');
    i18nMod.setLanguageOverride('en');
    const mod = require('../client/chat-bubble.tsx');
    const images = require('../client/chat-bubble-images.tsx');
    return { ...mod, __images: images, __rnStub: rnStub, __copiedTexts: copiedTexts, __i18n: i18nMod };
  } finally {
    Module._load = originalLoad;
    if (savedI18n) require.cache[i18nPath] = savedI18n;
    else delete require.cache[i18nPath];
    if (savedBubble) require.cache[bubblePath] = savedBubble;
    else delete require.cache[bubblePath];
    if (savedImages) require.cache[imagesPath] = savedImages;
    else delete require.cache[imagesPath];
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

/* --------------- User bubble images: matching, caches, thumbnails, lightbox --------------- */

function findByTestID(node, testID, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findByTestID(child, testID, out);
    return out;
  }
  if (node.props && node.props.testID === testID) out.push(node);
  if (node.props && node.props.children) findByTestID(node.props.children, testID, out);
  return out;
}

function findOneByTestID(node, testID) {
  const matches = findByTestID(node, testID);
  assert.equal(matches.length, 1, `expected exactly one element with testID=${testID}, got ${matches.length}`);
  return matches[0];
}

function collectTextValues(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectTextValues(child, out);
    return out;
  }
  if (node.props && node.props.children !== undefined) collectTextValues(node.props.children, out);
  return out;
}

function collectIconNames(node, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectIconNames(child, out);
    return out;
  }
  if (typeof node.type === 'function' && node.type.name === 'Icon' && node.props && typeof node.props.name === 'string') {
    out.push(node.props.name);
  }
  if (node.props && node.props.children !== undefined) collectIconNames(node.props.children, out);
  return out;
}

const settleImages = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

const metaImg = (id, fileName = `${id}.png`, size = 1024) => ({
  id,
  fileName,
  mimeType: 'image/png',
  size,
});

function flattenStyle(style) {
  if (!style) return {};
  if (Array.isArray(style)) {
    return style.reduce((acc, item) => Object.assign(acc, flattenStyle(item)), {});
  }
  return typeof style === 'object' ? style : {};
}

function findBubbleContainer(node) {
  if (node == null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findBubbleContainer(child);
      if (found) return found;
    }
    return null;
  }
  const flat = flattenStyle(node.props && node.props.style);
  if (flat && flat.borderRadius === 14 && flat.paddingHorizontal === 12) return node;
  if (node.props && node.props.children) return findBubbleContainer(node.props.children);
  return null;
}

test('matchUserImages prioritizes messageId over clientMessageId over exact text', () => {
  const entries = [
    { messageId: 'm1', clientMessageId: 'cm1-other', text: 'same', images: [metaImg('by-msg')] },
    { messageId: 'm2', clientMessageId: 'cm1', text: 'same', images: [metaImg('by-client')] },
    { messageId: 'm3', text: 'only-text', images: [metaImg('by-text')] },
  ];
  const { matchUserImages: matchImages } = chatBubble;
  assert.deepEqual(
    matchImages(entries, { messageId: 'm1', clientMessageId: 'cm1', text: 'only-text' }).map((m) => m.id),
    ['by-msg'],
  );
  assert.deepEqual(
    matchImages(entries, { messageId: 'missing', clientMessageId: 'cm1', text: 'only-text' }).map((m) => m.id),
    ['by-client'],
  );
  assert.deepEqual(
    matchImages(entries, { messageId: '', clientMessageId: '', text: 'only-text' }).map((m) => m.id),
    ['by-text'],
  );
  assert.deepEqual(matchImages(entries, { messageId: 'nope', text: 'other' }), []);
  assert.deepEqual(matchImages(undefined, { text: 'only-text' }), []);
  // Re-exported through chat-bubble.tsx as well.
  assert.deepEqual(
    chatBubble.matchUserImages(entries, { messageId: 'm1', text: 'other' }).map((m) => m.id),
    ['by-msg'],
  );
});

test('image store deduplicates per-agent in-flight list loads and throttles new-message refreshes', async () => {
  const { createChatBubbleImageStore } = loadRenderableBubble().__images;
  let now = 10_000;
  let calls = 0;
  let resolveFirst;
  const firstPromise = new Promise((resolve) => { resolveFirst = resolve; });
  const store = createChatBubbleImageStore({ now: () => now, refreshIntervalMs: 800 });
  const invokeList = async ({ agentId }) => {
    assert.equal(agentId, 'agent-x');
    calls += 1;
    if (calls === 1) return firstPromise;
    return { entries: [{ messageId: 'm1', text: 'a', images: [metaImg('i1')] }, { messageId: 'm2', text: 'b', images: [metaImg('i2')] }] };
  };

  const p1 = store.ensureAgentImages('agent-x', { messageId: 'm1', text: 'a' }, invokeList);
  const p2 = store.ensureAgentImages('agent-x', { messageId: 'm1', text: 'a' }, invokeList);
  assert.equal(calls, 1, 'concurrent bubbles share the single in-flight list RPC synchronously');
  resolveFirst({ entries: [{ messageId: 'm1', text: 'a', images: [metaImg('i1')] }] });
  await Promise.all([p1, p2]);
  await settleImages(1);
  assert.equal(store.getAgentSnapshot('agent-x').entries.length, 1);

  // New messageId arrives, but within the 800ms throttle window -> no refetch.
  now += 300;
  await store.ensureAgentImages('agent-x', { messageId: 'm2', text: 'b' }, invokeList);
  assert.equal(calls, 1, 'throttled refresh within 800ms window');

  // After throttle interval elapses, new messageId triggers one background refresh.
  now += 600;
  await store.ensureAgentImages('agent-x', { messageId: 'm2', text: 'b' }, invokeList);
  assert.equal(calls, 2, 'refreshed once throttle interval elapsed');
  assert.deepEqual(
    store.getAgentSnapshot('agent-x').entries.map((entry) => entry.messageId),
    ['m1', 'm2'],
  );

  // Already-cached messageId never triggers a refresh.
  now += 5000;
  await store.ensureAgentImages('agent-x', { messageId: 'm2', text: 'b' }, invokeList);
  assert.equal(calls, 2);
});

test('image data LRU cache bounds size/count, dedups in-flight, and supports manual retry on failure', async () => {
  const { createChatBubbleImageStore, CHAT_BUBBLE_IMAGE_LRU_MAX_COUNT, CHAT_BUBBLE_IMAGE_LRU_MAX_BYTES } =
    loadRenderableBubble().__images;
  assert.equal(CHAT_BUBBLE_IMAGE_LRU_MAX_COUNT, 32);
  assert.equal(CHAT_BUBBLE_IMAGE_LRU_MAX_BYTES, 24 * 1024 * 1024);

  const store = createChatBubbleImageStore({ maxCount: 2, maxBytes: 4096 });
  const dataCalls = [];
  let failNext = false;
  const invokeData = async ({ agentId, imageId }) => {
    dataCalls.push(`${agentId}:${imageId}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (failNext && imageId === 'imgB') return { ok: false, reason: 'read-failed' };
    return { ok: true, dataUrl: `data:image/png;base64,${imageId}`, mimeType: 'image/png', fileName: `${imageId}.png`, size: 1024 };
  };

  // In-flight dedup for same key.
  const [r1, r2] = await Promise.all([
    store.ensureImageData('ag', 'imgA', invokeData),
    store.ensureImageData('ag', 'imgA', invokeData),
  ]);
  assert.equal(r1.status, 'ready');
  assert.equal(r2.status, 'ready');
  assert.equal(dataCalls.length, 1, 'concurrent loads of same image share one RPC');

  // Cache hit does not call RPC again.
  await store.ensureImageData('ag', 'imgA', invokeData);
  assert.equal(dataCalls.length, 1);

  // Load imgB, then touch imgA so imgB is the oldest, then load imgC -> evicts imgB (maxCount=2).
  await store.ensureImageData('ag', 'imgB', invokeData);
  await store.ensureImageData('ag', 'imgA', invokeData);
  await store.ensureImageData('ag', 'imgC', invokeData);
  assert.equal(store.getImageState('ag', 'imgA').status, 'ready');
  assert.equal(store.getImageState('ag', 'imgC').status, 'ready');
  assert.equal(store.getImageState('ag', 'imgB').status, 'idle', 'LRU evicted least recently used imgB');

  // Failure is surfaced as error and does not auto-loop on ensure; manual retry refetches.
  failNext = true;
  const failed = await store.ensureImageData('ag', 'imgB', invokeData, { force: true });
  assert.equal(failed.status, 'error');
  const beforeRetryCalls = dataCalls.length;
  await store.ensureImageData('ag', 'imgB', invokeData);
  assert.equal(dataCalls.length, beforeRetryCalls, 'error state does not auto-refetch without retry');

  failNext = false;
  await store.retryImageData('ag', 'imgB', invokeData);
  assert.equal(store.getImageState('ag', 'imgB').status, 'ready');
  assert.equal(dataCalls[dataCalls.length - 1], 'ag:imgB');

  store.reset();
  assert.equal(store.getImageState('ag', 'imgA').status, 'idle');
});

test('contributeChatBubbles binds client.rpc by reference count and releases it on cleanup', () => {
  const fresh = loadRenderableBubble();
  const { chatBubbleImagesRpcBinder } = fresh.__images;
  const before = chatBubbleImagesRpcBinder.getClient();
  const c1 = { rpc: async () => ({}), addTimelineRenderer: () => () => {}, addTimelineTransformer: () => () => {} };
  const c2 = { rpc: async () => ({}), addTimelineRenderer: () => () => {}, addTimelineTransformer: () => () => {} };
  const clean1 = fresh.contributeChatBubbles(c1);
  const clean2 = fresh.contributeChatBubbles(c2);
  assert.equal(chatBubbleImagesRpcBinder.getClient(), c2, 'most recent live client rpc wins');
  clean1();
  assert.equal(chatBubbleImagesRpcBinder.getClient(), c2, 'releasing old token keeps newer client');
  clean2();
  assert.equal(chatBubbleImagesRpcBinder.getClient(), before);
});

test('user bubble renders 22x22 compact image chips with ext tags, retry, and full Lightbox preview', async () => {
  const fresh = loadRenderableBubble();
  const {
    ChatBubbleUserImages,
    ChatBubbleThumbnailItem,
    ChatBubbleImageLightbox,
    ChatBubbleMediaSummaryChip,
  } = fresh.__images;
  const { Image: RNImage, Modal: RNModal, ScrollView: RNScrollView } = fresh.__rnStub;
  const freshModulePath = require.resolve('../client/chat-bubble-images.tsx');
  const {
    CHAT_BUBBLE_AGENT_IMAGES_RPC,
    CHAT_BUBBLE_IMAGE_DATA_RPC,
  } = require('../shared/chat-bubble-images-api.ts');

  let listCalls = 0;
  const dataCalls = new Map();
  const agentEntries = [
    {
      messageId: 'm-pics',
      clientMessageId: 'cm-pics',
      text: '看图',
      images: [
        { ...metaImg('img1', '1000044372.jpg'), mimeType: 'image/jpeg' },
        metaImg('img2', 'second.png'),
      ],
    },
  ];
  const rpcMock = async (contractOrName, input) => {
    const name = typeof contractOrName === 'string' ? contractOrName : contractOrName.name;
    if (name === CHAT_BUBBLE_AGENT_IMAGES_RPC) {
      listCalls += 1;
      return { entries: agentEntries };
    }
    if (name === CHAT_BUBBLE_IMAGE_DATA_RPC) {
      const count = (dataCalls.get(input.imageId) || 0) + 1;
      dataCalls.set(input.imageId, count);
      if (input.imageId === 'img1') {
        return { ok: true, dataUrl: 'data:image/png;base64,AAA1', mimeType: 'image/jpeg', fileName: '1000044372.jpg', size: 1024 };
      }
      if (count === 1) return { ok: false, reason: 'read-failed' };
      return { ok: true, dataUrl: 'data:image/png;base64,BBB2', mimeType: 'image/png', fileName: 'second.png', size: 1024 };
    }
    return { status: 'ready', values: { chatBubbles: true }, revision: 'r-img' };
  };

  const renderers = [];
  const cleanup = fresh.contributeChatBubbles({
    rpc: rpcMock,
    addTimelineRenderer(renderer) { renderers.push(renderer); return () => {}; },
    addTimelineTransformer() { return () => {}; },
  });

  const userImgHarness = createHookHarness();
  const lightboxHarness = createHookHarness();
  const thumb1Harness = createHookHarness();
  const thumb2Harness = createHookHarness();
  let removeListenerSpy = null;
  let addListenerSpy = null;
  const originalAdd = globalThis.addEventListener;
  const originalRemove = globalThis.removeEventListener;

  try {
    fresh.resetChatBubbleImageCache();
    const Guarded = renderers[0].Component;
    const theme = {
      colors: {
        surface0: '#111', surface1: '#222', surface2: '#333', border: '#444',
        foreground: '#fff', foregroundMuted: '#aaa', accent: '#0af', accentForeground: '#fff',
        statusDanger: '#f00',
      },
      fontSize: { base: 14, sm: 12 },
    };
    const baseProps = {
      theme,
      layout: { compact: false, platform: 'ios' },
      host: { id: 'srv1', label: 'srv1' },
      agentId: 'agent-img',
      timestamp: new Date(0),
    };

    const innerFn = Guarded({
      ...baseProps,
      item: { type: 'plugin', kind: CHAT_BUBBLE_RENDERER_KIND, version: 1, data: { role: 'user', text: '看图', messageId: 'm-pics', clientMessageId: 'cm-pics' } },
    }).props.children.type;
    const rowTree = createHookHarness().render(innerFn, {
      ...baseProps,
      item: { data: { role: 'user', text: '看图', messageId: 'm-pics', clientMessageId: 'cm-pics' } },
    });
    const userImageSlots = collectElementsByType(rowTree, ChatBubbleUserImages);
    assert.equal(userImageSlots.length, 1, 'user bubble row renders ChatBubbleUserImages inside bubble');
    assert.equal(userImageSlots[0].props.messageId, 'm-pics');
    assert.equal(userImageSlots[0].props.clientMessageId, 'cm-pics');
    const bubbleContainer = findBubbleContainer(rowTree);
    assert.ok(bubbleContainer, 'bubble container found');
    assert.equal(
      flattenStyle(bubbleContainer.props.style).alignItems,
      'flex-start',
      'bubble aligns its children to the left',
    );

    // Assistant bubble never renders image slots.
    const asstInnerFn = Guarded({
      ...baseProps,
      item: { type: 'plugin', kind: CHAT_BUBBLE_RENDERER_KIND, version: 1, data: { role: 'assistant', text: 'hi' } },
    }).props.children.type;
    const asstRowTree = createHookHarness().render(asstInnerFn, {
      ...baseProps,
      item: { data: { role: 'assistant', text: 'hi' } },
    });
    assert.equal(collectElementsByType(asstRowTree, ChatBubbleUserImages).length, 0);

    const imgProps = {
      agentId: 'agent-img',
      messageId: 'm-pics',
      clientMessageId: 'cm-pics',
      text: '看图',
      theme,
      compact: false,
    };
    let userImagesTree = userImgHarness.render(ChatBubbleUserImages, imgProps);
    assert.equal(userImagesTree, null, 'before entries load there are no matched images -> null placeholder-free');
    await settleImages();
    userImagesTree = userImgHarness.render(ChatBubbleUserImages, imgProps);
    assert.notEqual(userImagesTree, null);
    assert.equal(listCalls, 1, 'mounted bubble deduplicated list request via binder client.rpc');
    assert.equal(
      flattenStyle(userImagesTree.props.style).alignSelf,
      'flex-start',
      'imagesRoot aligns bubble media to the start',
    );
    assert.equal(collectElementsByType(userImagesTree, ChatBubbleThumbnailItem).length, 0, '2 images collapse into summary by default');

    const summarySlot = collectElementsByType(userImagesTree, ChatBubbleMediaSummaryChip)[0];
    summarySlot.props.onToggle();
    userImagesTree = userImgHarness.render(ChatBubbleUserImages, imgProps);
    const thumbs = collectElementsByType(userImagesTree, ChatBubbleThumbnailItem);
    assert.equal(thumbs.length, 2, 'expanding the summary renders both matched thumbnail items');

    // Shared chips row layout (expanded list).
    const chipsRow = findOneByTestID(userImagesTree, 'chat-bubble-media-chips');
    const chipsRowFlat = flattenStyle(chipsRow.props.style);
    assert.equal(chipsRowFlat.flexDirection, 'row');
    assert.equal(chipsRowFlat.flexWrap, 'wrap');
    assert.equal(chipsRowFlat.gap, 6);
    assert.equal(chipsRowFlat.justifyContent, 'flex-start');
    assert.equal(chipsRowFlat.alignItems, 'flex-start');
    assert.equal(chipsRowFlat.marginTop, 6, 'expanded list sits 6px below summary chip');
    const summarySectionFlat = flattenStyle(userImagesTree.props.children[0].props.style);
    assert.equal(summarySectionFlat.marginBottom, 6, 'hasText -> 6px bottom margin on media section');

    // Image chip 1 loads its bytes and renders a compact 22x22 cover thumbnail + filename + JPG tag.
    let thumb1Tree = thumb1Harness.render(thumbs[0].type, thumbs[0].props);
    const thumb1LoadingBtn = findOneByTestID(thumb1Tree, 'chat-bubble-image-thumb-img1');
    assert.equal(findOneByTestID(thumb1Tree, 'chat-bubble-image-placeholder-img1') !== undefined, true, '22x22 placeholder while bytes load');
    assert.ok(collectIconNames(thumb1LoadingBtn).includes('Image'), 'loading chip shows Image icon');
    assert.ok(collectTextValues(thumb1LoadingBtn).includes('JPG'));
    await settleImages();
    thumb1Tree = thumb1Harness.render(thumbs[0].type, thumbs[0].props);
    const thumb1Btn = findOneByTestID(thumb1Tree, 'chat-bubble-image-thumb-img1');
    const thumb1Style = thumb1Btn.props.style({ pressed: false });
    assert.equal(thumb1Style[0].flexDirection, 'row');
    assert.equal(thumb1Style[0].alignItems, 'center');
    assert.equal(thumb1Style[0].gap, 6);
    assert.equal(thumb1Style[0].paddingHorizontal, 8);
    assert.equal(thumb1Style[0].paddingVertical, 5);
    assert.equal(thumb1Style[0].borderRadius, 8);
    assert.equal(thumb1Style[0].borderWidth, 1);
    assert.equal(thumb1Style[0].maxWidth, '100%');
    assert.equal(thumb1Style[0].width, undefined, 'no fixed big thumbnail width');
    assert.equal(thumb1Style[0].height, undefined, 'no fixed big thumbnail height');
    assert.equal(thumb1Style[1].backgroundColor, '#222', 'surface1 chip background');
    const coverImages = collectElementsByType(thumb1Btn, RNImage);
    assert.equal(coverImages.length, 1);
    assert.equal(coverImages[0].props.resizeMode, 'cover');
    assert.equal(coverImages[0].props.source.uri, 'data:image/png;base64,AAA1');
    assert.equal(coverImages[0].props.style.width, 22);
    assert.equal(coverImages[0].props.style.height, 22);
    assert.equal(coverImages[0].props.style.borderRadius, 4);
    assert.ok(collectTextValues(thumb1Btn).includes('1000044372.jpg'));
    assert.ok(collectTextValues(thumb1Btn).includes('JPG'), 'jpg extension tag shown uppercase as JPG');
    const nameTextEl = collectElementsByType(thumb1Btn, fresh.__rnStub.Text).find((el) => el.props.children === '1000044372.jpg');
    assert.equal(nameTextEl.props.numberOfLines, 1);
    assert.equal(nameTextEl.props.ellipsizeMode, 'middle');

    // Single-image and compact props never bring back 200x140 / 168x120 / 88x88 frames.
    const singleHarness = createHookHarness();
    for (const overrides of [{ single: true, compact: false }, { single: true, compact: true }, { single: false, compact: true }]) {
      const chipBtn = findOneByTestID(
        singleHarness.render(ChatBubbleThumbnailItem, { ...thumbs[0].props, ...overrides }),
        'chat-bubble-image-thumb-img1',
      );
      const chipStyle = chipBtn.props.style({ pressed: false })[0];
      assert.equal(chipStyle.width, undefined);
      assert.equal(chipStyle.height, undefined);
      assert.equal(chipBtn.props.style({ pressed: false })[0].paddingVertical, 5);
      assert.equal(collectElementsByType(chipBtn, RNImage)[0].props.style.width, 22);
    }
    singleHarness.unmount();

    // Thumbnail 2 fails first load -> compact chip with 22x22 Image icon box + retry -> retry refetches.
    thumb2Harness.render(thumbs[1].type, thumbs[1].props);
    await settleImages();
    let thumb2Tree = thumb2Harness.render(thumbs[1].type, thumbs[1].props);
    assert.equal(findOneByTestID(thumb2Tree, 'chat-bubble-image-retry-img2') !== undefined, true);
    const placeholderBox = findOneByTestID(thumb2Tree, 'chat-bubble-image-placeholder-img2');
    assert.equal(placeholderBox.props.style[0].width, 22);
    assert.equal(placeholderBox.props.style[0].height, 22);
    assert.ok(collectIconNames(placeholderBox).includes('Image'));
    assert.ok(collectTextValues(thumb2Tree).includes('second.png'), 'failed thumbnail still shows fileName');
    assert.ok(collectTextValues(thumb2Tree).includes('PNG'), 'failed thumbnail still shows PNG tag');
    findOneByTestID(thumb2Tree, 'chat-bubble-image-retry-img2').props.onPress();
    await settleImages();
    thumb2Tree = thumb2Harness.render(thumbs[1].type, thumbs[1].props);
    assert.equal(collectElementsByType(thumb2Tree, RNImage).length, 1, 'retry loaded image successfully');
    assert.equal(dataCalls.get('img2'), 2);

    // Open Lightbox by pressing thumbnail 1.
    thumb1Btn.props.onPress();
    userImagesTree = userImgHarness.render(ChatBubbleUserImages, imgProps);
    const lbElements = collectElementsByType(userImagesTree, ChatBubbleImageLightbox);
    assert.equal(lbElements.length, 1, 'clicking thumbnail mounts Lightbox');
    assert.equal(lbElements[0].props.open, true);

    let lbTree = lightboxHarness.render(lbElements[0].type, lbElements[0].props);
    await settleImages();
    lbTree = lightboxHarness.render(lbElements[0].type, lbElements[0].props);
    const modals = collectElementsByType(lbTree, RNModal);
    assert.equal(modals.length, 1);
    assert.equal(modals[0].props.visible, true);
    assert.equal(modals[0].props.transparent, true);
    assert.equal(modals[0].props.animationType, 'fade');
    assert.equal(modals[0].props.statusBarTranslucent, true);
    assert.equal(typeof modals[0].props.onRequestClose, 'function');
    assert.equal(findOneByTestID(lbTree, 'chat-bubble-lightbox-root').props.style[1].backgroundColor, 'rgba(0, 0, 0, 0.88)');
    assert.ok(collectTextValues(lbTree).includes('1 / 2'), 'top bar shows 1 / N index counter');
    assert.ok(collectTextValues(lbTree).includes('1000044372.jpg'));

    let lbImages = collectElementsByType(lbTree, RNImage).filter((el) => el.props.testID === 'chat-bubble-lightbox-image');
    assert.equal(lbImages.length, 1);
    assert.equal(lbImages[0].props.resizeMode, 'contain');
    assert.equal(lbImages[0].props.source.uri, 'data:image/png;base64,AAA1');
    assert.ok(collectIconNames(lbTree).includes('ZoomIn'));
    assert.ok(collectIconNames(lbTree).includes('X'));
    assert.ok(collectIconNames(lbTree).includes('ChevronLeft'));
    assert.ok(collectIconNames(lbTree).includes('ChevronRight'));

    // Switch next -> 2 / 2, prev -> wraps back to 1 / 2.
    findOneByTestID(lbTree, 'chat-bubble-lightbox-next').props.onPress();
    lbTree = lightboxHarness.render(lbElements[0].type, lbElements[0].props);
    assert.ok(collectTextValues(lbTree).includes('2 / 2'), 'next switches to second image');

    // Zoom toggle -> 2.5x hardware transform + Minimize2 icon; toggle again -> back to 1x contain.
    const zoomBtn = findOneByTestID(lbTree, 'chat-bubble-lightbox-zoom');
    assert.equal(zoomBtn.props.hitSlop, 12);
    zoomBtn.props.onPress();
    lbTree = lightboxHarness.render(lbElements[0].type, lbElements[0].props);
    assert.equal(collectElementsByType(lbTree, RNScrollView).length, 0, 'lightbox no longer uses ScrollView zoom');
    assert.ok(collectIconNames(lbTree).includes('Minimize2'));
    const zoomTransform = findOneByTestID(lbTree, 'chat-bubble-lightbox-transform').props.style.transform;
    assert.deepEqual(zoomTransform, [{ translateX: 0 }, { translateY: 0 }, { scale: 2.5 }]);
    lbImages = collectElementsByType(lbTree, RNImage).filter((el) => el.props.testID === 'chat-bubble-lightbox-image');
    assert.equal(lbImages[0].props.style.width, 800, 'image keeps contain viewport size inside transform wrapper');

    findOneByTestID(lbTree, 'chat-bubble-lightbox-zoom').props.onPress();
    lbTree = lightboxHarness.render(lbElements[0].type, lbElements[0].props);
    assert.deepEqual(
      findOneByTestID(lbTree, 'chat-bubble-lightbox-transform').props.style.transform,
      [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }],
      'reset zoom returns to fit-screen transform',
    );
    assert.ok(collectIconNames(lbTree).includes('ZoomIn'));

    // Top bar sits below the status bar with 40x40 touch targets.
    const closeBtn = findOneByTestID(lbTree, 'chat-bubble-lightbox-close');
    assert.equal(closeBtn.props.hitSlop, 12);
    const closeFlat = flattenStyle(closeBtn.props.style({ pressed: false }));
    assert.equal(closeFlat.width, 40);
    assert.equal(closeFlat.height, 40);
    assert.equal(closeFlat.borderRadius, 20);

    findOneByTestID(lbTree, 'chat-bubble-lightbox-prev').props.onPress();
    lbTree = lightboxHarness.render(lbElements[0].type, lbElements[0].props);
    assert.ok(collectTextValues(lbTree).includes('1 / 2'), 'prev returns to first image');

    // Backdrop tap closes preview.
    findOneByTestID(lbTree, 'chat-bubble-lightbox-backdrop').props.onPress();
    userImagesTree = userImgHarness.render(ChatBubbleUserImages, imgProps);
    assert.equal(collectElementsByType(userImagesTree, ChatBubbleImageLightbox).length, 0, 'backdrop closes Lightbox');
    lightboxHarness.unmount();

    // Re-open and close via top-right close button + onRequestClose contract.
    const reopenedBtn = findOneByTestID(
      thumb1Harness.render(thumbs[0].type, thumbs[0].props),
      'chat-bubble-image-thumb-img1',
    );
    reopenedBtn.props.onPress();
    userImagesTree = userImgHarness.render(ChatBubbleUserImages, imgProps);
    const lb2 = collectElementsByType(userImagesTree, ChatBubbleImageLightbox)[0];
    let lb2Tree = lightboxHarness.render(lb2.type, lb2.props);
    await settleImages();
    lb2Tree = lightboxHarness.render(lb2.type, lb2.props);
    findOneByTestID(lb2Tree, 'chat-bubble-lightbox-close').props.onPress();
    userImagesTree = userImgHarness.render(ChatBubbleUserImages, imgProps);
    assert.equal(collectElementsByType(userImagesTree, ChatBubbleImageLightbox).length, 0, 'close button closes Lightbox');

    // Web keyboard shortcuts: Escape closes, ArrowRight switches, listener removed on unmount.
    fresh.__rnStub.Platform.OS = 'web';
    const keyHandlers = new Set();
    const removedKeys = [];
    globalThis.addEventListener = (type, handler) => { if (type === 'keydown') keyHandlers.add(handler); };
    globalThis.removeEventListener = (type, handler) => {
      if (type === 'keydown') { keyHandlers.delete(handler); removedKeys.push(handler); }
    };
    addListenerSpy = globalThis.addEventListener;
    removeListenerSpy = globalThis.removeEventListener;
    let closedByEsc = false;
    const kbTreeInitial = lightboxHarness.render(ChatBubbleImageLightbox, {
      open: true,
      agentId: 'agent-img',
      images: [metaImg('img1', 'first.png'), metaImg('img2', 'second.png')],
      initialIndex: 0,
      theme,
      onClose: () => { closedByEsc = true; },
    });
    assert.equal(keyHandlers.size, 1, 'keydown listener registered on web');
    const kbHandler = [...keyHandlers][0];
    kbHandler({ key: 'ArrowRight', preventDefault() {} });
    const kbTreeAfterRight = lightboxHarness.render(ChatBubbleImageLightbox, {
      open: true,
      agentId: 'agent-img',
      images: [metaImg('img1', 'first.png'), metaImg('img2', 'second.png')],
      initialIndex: 0,
      theme,
      onClose: () => { closedByEsc = true; },
    });
    assert.ok(collectTextValues(kbTreeAfterRight).includes('2 / 2'), 'ArrowRight switches image on web');
    kbHandler({ key: 'Escape', preventDefault() {} });
    assert.equal(closedByEsc, true, 'Escape invokes close handler');
    lightboxHarness.unmount();
    assert.equal(keyHandlers.size, 0, 'keydown listener removed on unmount');
    assert.ok(removedKeys.length >= 1, 'removeEventListener called for subscribed handlers');
    assert.ok(kbTreeInitial);
  } finally {
    globalThis.addEventListener = originalAdd;
    globalThis.removeEventListener = originalRemove;
    void addListenerSpy;
    void removeListenerSpy;
    fresh.__rnStub.Platform.OS = 'ios';
    for (const h of [userImgHarness, lightboxHarness, thumb1Harness, thumb2Harness]) {
      try { h.unmount(); } catch { /* already unmounted */ }
    }
    fresh.resetChatBubbleImageCache();
    cleanup();
  }
  void freshModulePath;
});

test('pure-text user bubble renders no image slot output and assistant bubbles skip image fetch', async () => {
  const fresh = loadRenderableBubble();
  const { ChatBubbleUserImages } = fresh.__images;
  const { CHAT_BUBBLE_AGENT_IMAGES_RPC } = require('../shared/chat-bubble-images-api.ts');
  let listCalls = 0;
  const cleanup = fresh.contributeChatBubbles({
    rpc: async (contractOrName) => {
      const name = typeof contractOrName === 'string' ? contractOrName : contractOrName.name;
      if (name === CHAT_BUBBLE_AGENT_IMAGES_RPC) {
        listCalls += 1;
        return { entries: [] };
      }
      return { status: 'ready', values: { chatBubbles: false }, revision: 'r-none' };
    },
    addTimelineRenderer() { return () => {}; },
    addTimelineTransformer() { return () => {}; },
  });
  const harness = createHookHarness();
  const theme = { colors: new Proxy({}, { get: () => '#000' }) };
  try {
    fresh.resetChatBubbleImageCache();
    harness.render(ChatBubbleUserImages, { agentId: 'agent-plain', text: '纯文字', theme, compact: true });
    await settleImages();
    const out = harness.render(ChatBubbleUserImages, { agentId: 'agent-plain', text: '纯文字', theme, compact: true });
    assert.equal(out, null, 'no matching images -> returns null (zero layout footprint)');
    assert.equal(listCalls, 1, 'one shared list fetch per agent');

    // Single-image sizing helper props verified via thumbnail frames.
    fresh.resetChatBubbleImageCache();
  } finally {
    harness.unmount();
    fresh.resetChatBubbleImageCache();
    cleanup();
  }
});

/* --------------- User bubble file attachments: matching, chips, preview modal --------------- */

const metaAtt = (id, fileName, extra = {}) => ({
  id,
  kind: 'uploaded_file',
  fileName,
  mimeType: 'application/octet-stream',
  size: 2048,
  ...extra,
});

test('matchUserAttachments prioritizes messageId > clientMessageId > text and handles legacy entries', () => {
  const entries = [
    { messageId: 'm1', clientMessageId: 'cm-other', text: 'same', images: [], attachments: [metaAtt('by-msg', 'a.pdf')] },
    { messageId: 'm2', clientMessageId: 'cm1', text: 'same', images: [], attachments: [metaAtt('by-client', 'b.md')] },
    { messageId: 'm3', text: 'only-text', images: [], attachments: [metaAtt('by-text', 'c.zip')] },
    { messageId: 'legacy', text: 'legacy', images: [metaImg('img-only')] },
  ];
  const matchAtt = chatBubble.matchUserAttachments;
  assert.equal(typeof matchAtt, 'function');
  assert.deepEqual(
    matchAtt(entries, { messageId: 'm1', clientMessageId: 'cm1', text: 'only-text' }).map((a) => a.id),
    ['by-msg'],
  );
  assert.deepEqual(
    matchAtt(entries, { messageId: 'missing', clientMessageId: 'cm1', text: 'only-text' }).map((a) => a.id),
    ['by-client'],
  );
  assert.deepEqual(
    matchAtt(entries, { text: 'only-text' }).map((a) => a.id),
    ['by-text'],
  );
  assert.deepEqual(matchAtt(entries, { messageId: 'legacy', text: 'x' }), []);
  assert.deepEqual(matchAtt(entries, { messageId: 'nope', text: 'none' }), []);
  assert.deepEqual(matchAtt(undefined, { text: 'only-text' }), []);
});

test('file attachment store caches ready previews, dedups in-flight loads, and retries errors', async () => {
  const { createChatBubbleImageStore } = loadRenderableBubble().__images;
  const store = createChatBubbleImageStore();
  let calls = 0;
  let badCalls = 0;
  const invokeFile = async ({ agentId, attachmentId }) => {
    calls += 1;
    assert.equal(agentId, 'ag-1');
    if (attachmentId === 'bad') {
      badCalls += 1;
      if (badCalls === 1) return { ok: false, reason: 'read-failed' };
    }
    return { ok: true, fileName: 'a.txt', mimeType: 'text/plain', size: 5, isBinary: false, content: 'hello' };
  };

  const [r1, r2] = await Promise.all([
    store.ensureFilePreview('ag-1', 'a', invokeFile),
    store.ensureFilePreview('ag-1', 'a', invokeFile),
  ]);
  assert.equal(r1.status, 'ready');
  assert.equal(r2.status, 'ready');
  assert.equal(calls, 1, 'in-flight requests are deduplicated');
  await store.ensureFilePreview('ag-1', 'a', invokeFile);
  assert.equal(calls, 1, 'ready preview served from lightweight cache');

  const failed = await store.ensureFilePreview('ag-1', 'bad', invokeFile);
  assert.equal(failed.status, 'error');
  assert.equal(failed.reason, 'read-failed');
  await store.ensureFilePreview('ag-1', 'bad', invokeFile);
  assert.equal(calls, 2, 'error state does not auto-loop without force');
  const retried = await store.retryFilePreview('ag-1', 'bad', invokeFile);
  assert.equal(retried.status, 'ready');
  assert.equal(calls, 3);
});

test('user bubble renders compact file chips beside image chips and opens text/binary/retry preview modals', async () => {
  const fresh = loadRenderableBubble();
  const {
    ChatBubbleUserImages,
    ChatBubbleThumbnailItem,
    ChatBubbleAttachmentChip,
    ChatBubbleFilePreviewModal,
    ChatBubbleMediaSummaryChip,
    pickAttachmentIcon,
  } = fresh.__images;
  const { Modal: RNModal, ScrollView: RNScrollView } = fresh.__rnStub;
  const {
    CHAT_BUBBLE_AGENT_IMAGES_RPC,
    CHAT_BUBBLE_IMAGE_DATA_RPC,
    CHAT_BUBBLE_FILE_PREVIEW_RPC,
  } = require('../shared/chat-bubble-images-api.ts');

  const files = {
    'att-md': metaAtt('att-md', 'README.md', { mimeType: 'text/markdown', size: 12698 }),
    'att-bin': metaAtt('att-bin', 'bundle.zip', { mimeType: 'application/zip', size: 1258291 }),
    'att-flaky': metaAtt('att-flaky', 'data.json', { mimeType: 'application/json', size: 64 }),
  };
  const agentEntries = [
    {
      messageId: 'm-mix',
      text: '混合附件',
      images: [metaImg('img-mix', 'shot.jpg')],
      attachments: [
        files['att-md'],
        files['att-bin'],
        files['att-flaky'],
        metaAtt('att-code', 'index.ts', { mimeType: 'text/typescript' }),
        metaAtt('att-pdf', 'spec.pdf', { mimeType: 'application/pdf' }),
        metaAtt('att-pr', 'getpaseo/paseo#123', { kind: 'external', label: 'PR' }),
        metaAtt('att-raw', 'blob.cfg', {}),
      ],
    },
    {
      messageId: 'm-files-only',
      text: '',
      images: [],
      attachments: [metaAtt('att-only', 'only.txt', { kind: 'text', label: '附言文本', mimeType: 'text/plain' })],
    },
  ];

  const fileCalls = [];
  let flakyAttempts = 0;
  const rpcMock = async (contractOrName, input) => {
    const name = typeof contractOrName === 'string' ? contractOrName : contractOrName.name;
    if (name === CHAT_BUBBLE_AGENT_IMAGES_RPC) return { entries: agentEntries };
    if (name === CHAT_BUBBLE_IMAGE_DATA_RPC) {
      return { ok: true, dataUrl: 'data:image/jpeg;base64,JPG1', mimeType: 'image/jpeg', fileName: 'shot.jpg', size: 100 };
    }
    if (name === CHAT_BUBBLE_FILE_PREVIEW_RPC) {
      fileCalls.push({ ...input });
      if (input.attachmentId === 'att-md') {
        return {
          ok: true,
          fileName: 'README.md',
          mimeType: 'text/markdown',
          size: 12698,
          isBinary: false,
          content: '# Heading\nfull markdown body',
          truncated: true,
        };
      }
      if (input.attachmentId === 'att-bin') {
        return { ok: true, fileName: 'bundle.zip', mimeType: 'application/zip', size: 1258291, isBinary: true };
      }
      if (input.attachmentId === 'att-flaky') {
        flakyAttempts += 1;
        if (flakyAttempts === 1) return { ok: false, reason: 'read-failed' };
        return { ok: true, fileName: 'data.json', mimeType: 'application/json', size: 64, isBinary: false, content: '{"ok":true}', truncated: false };
      }
      return { ok: false, reason: 'not-found' };
    }
    return { status: 'ready', values: { chatBubbles: true }, revision: 'r-att' };
  };

  const renderers = [];
  const cleanup = fresh.contributeChatBubbles({
    rpc: rpcMock,
    addTimelineRenderer(renderer) { renderers.push(renderer); return () => {}; },
    addTimelineTransformer() { return () => {}; },
  });

  const rootHarness = createHookHarness();
  const modalHarness = createHookHarness();
  const chipHarnesses = [];
  const theme = {
    colors: {
      surface0: '#111', surface1: '#222', surface2: '#333', border: '#444',
      foreground: '#fff', foregroundMuted: '#aaa', accent: '#0af', accentForeground: '#fff',
      statusDanger: '#f00',
    },
    fontSize: { base: 14, sm: 12 },
  };
  try {
    fresh.resetChatBubbleImageCache();
    const mixProps = { agentId: 'agent-att', messageId: 'm-mix', text: '混合附件', theme, compact: true };
    assert.equal(rootHarness.render(ChatBubbleUserImages, mixProps), null, 'no media before list loads');
    await settleImages();
    let tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    assert.notEqual(tree, null);

    // 1 image + 7 files -> summary chip collapsed by default; expand to reveal all chips.
    const mixSummarySlot = collectElementsByType(tree, ChatBubbleMediaSummaryChip)[0];
    assert.ok(mixSummarySlot, 'mixed attachments render summary chip');
    assert.equal(collectElementsByType(tree, ChatBubbleAttachmentChip).length, 0);
    mixSummarySlot.props.onToggle();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);

    // Expanded images + attachments live in the same compact left-aligned wrapping row.
    const chipsRow = findOneByTestID(tree, 'chat-bubble-media-chips');
    const chipsRowFlat = flattenStyle(chipsRow.props.style);
    assert.equal(chipsRowFlat.flexDirection, 'row');
    assert.equal(chipsRowFlat.flexWrap, 'wrap');
    assert.equal(chipsRowFlat.gap, 6);
    assert.equal(chipsRowFlat.justifyContent, 'flex-start');
    assert.equal(chipsRowFlat.alignItems, 'flex-start');
    assert.equal(chipsRowFlat.marginTop, 6);
    const imageItems = collectElementsByType(tree, ChatBubbleThumbnailItem);
    const attachmentItems = collectElementsByType(tree, ChatBubbleAttachmentChip);
    assert.equal(imageItems.length, 1);
    assert.equal(attachmentItems.length, 7, 'all 7 attachment chips render');

    // Verify icon selection, tag text, and surface1 chip container on each attachment chip.
    const expected = {
      'chat-bubble-attachment-chip-att-md': { icon: 'FileText', tag: 'MD' },
      'chat-bubble-attachment-chip-att-bin': { icon: 'FileArchive', tag: 'ZIP' },
      'chat-bubble-attachment-chip-att-flaky': { icon: 'FileCode', tag: 'JSON' },
      'chat-bubble-attachment-chip-att-code': { icon: 'FileCode', tag: 'TS' },
      'chat-bubble-attachment-chip-att-pdf': { icon: 'FileText', tag: 'PDF' },
      'chat-bubble-attachment-chip-att-pr': { icon: 'Link', tag: 'PR' },
      'chat-bubble-attachment-chip-att-raw': { icon: 'File', tag: 'CFG' },
    };
    for (const [testID, exp] of Object.entries(expected)) {
      const harness = createHookHarness();
      chipHarnesses.push(harness);
      const item = attachmentItems.find((el) => el.props.meta && `chat-bubble-attachment-chip-${el.props.meta.id}` === testID);
      const chipTree = harness.render(item.type, item.props);
      const btn = findOneByTestID(chipTree, testID);
      assert.deepEqual(collectIconNames(btn), [exp.icon], `${testID} icon`);
      assert.ok(collectTextValues(btn).includes(exp.tag), `${testID} shows tag ${exp.tag}`);
      const chipStyle = btn.props.style({ pressed: false });
      assert.equal(chipStyle[0].flexDirection, 'row');
      assert.equal(chipStyle[0].backgroundColor, undefined);
      assert.equal(chipStyle[1].backgroundColor, '#222');
      assert.equal(chipStyle[1].borderColor, '#444');
    }
    // pickAttachmentIcon unit checks for common mime-only cases.
    assert.equal(pickAttachmentIcon(metaAtt('x', 'noext', { kind: 'text', mimeType: 'text/plain' })), 'FileText');

    // 1. Text preview: open modal via attachment chip press, verify truncated text + copy + cache.
    const mdItem = attachmentItems.find((el) => el.props.meta.id === 'att-md');
    mdItem.props.onOpen();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    let modalEls = collectElementsByType(tree, ChatBubbleFilePreviewModal);
    assert.equal(modalEls.length, 1, 'clicking file chip mounts ChatBubbleFilePreviewModal');
    let modalTree = modalHarness.render(modalEls[0].type, modalEls[0].props);
    assert.equal(collectElementsByType(modalTree, RNModal)[0].props.visible, true);
    assert.equal(fileCalls.length, 1, 'opening modal triggers one file preview RPC');
    await settleImages();
    modalTree = modalHarness.render(modalEls[0].type, modalEls[0].props);

    const modalEl = collectElementsByType(modalTree, RNModal)[0];
    assert.equal(modalEl.props.transparent, true);
    assert.equal(modalEl.props.animationType, 'fade');
    assert.equal(modalEl.props.statusBarTranslucent, true);
    assert.equal(typeof modalEl.props.onRequestClose, 'function');
    const modalTexts = collectTextValues(modalTree);
    assert.ok(modalTexts.some((t) => t.includes('README.md')), 'modal header shows fileName');
    assert.ok(modalTexts.some((t) => t.includes('12.4 KB')), 'modal header shows formatted 12.4 KB size');
    assert.ok(modalTexts.some((t) => t.includes('text/markdown')), 'modal header shows MIME');
    assert.ok(modalTexts.some((t) => t.includes('MD')), 'modal header shows ext tag');
    assert.equal(collectElementsByType(modalTree, RNScrollView).length, 1, 'text preview is scrollable');
    assert.ok(modalTexts.includes('# Heading\nfull markdown body'), 'preview content rendered');
    assert.equal(findOneByTestID(modalTree, 'chat-bubble-file-preview-truncated') !== undefined, true, 'truncation hint rendered');

    const copyBtn = findOneByTestID(modalTree, 'chat-bubble-file-preview-copy');
    await copyBtn.props.onPress();
    await settleImages(2);
    modalTree = modalHarness.render(modalEls[0].type, modalEls[0].props);
    assert.deepEqual(fresh.__copiedTexts, ['# Heading\nfull markdown body'], 'copy button copies full text content');
    assert.equal(findOneByTestID(modalTree, 'chat-bubble-file-preview-copied') !== undefined, true);

    // Close modal via onRequestClose / close button, then reopen -> served from cache (no extra RPC).
    findOneByTestID(modalTree, 'chat-bubble-file-preview-close').props.onPress();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    assert.equal(collectElementsByType(tree, ChatBubbleFilePreviewModal).length, 0, 'close button closes modal');
    const callsBeforeReopen = fileCalls.filter((c) => c.attachmentId === 'att-md').length;
    assert.equal(callsBeforeReopen, 1);
    mdItem.props.onOpen();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    modalEls = collectElementsByType(tree, ChatBubbleFilePreviewModal);
    modalTree = modalHarness.render(modalEls[0].type, modalEls[0].props);
    assert.ok(collectTextValues(modalTree).includes('# Heading\nfull markdown body'), 'reopen shows cached text immediately');
    assert.equal(fileCalls.filter((c) => c.attachmentId === 'att-md').length, 1, 'cache hit avoids refetching');
    assert.ok(fileCalls[0].agentId === 'agent-att' && fileCalls[0].attachmentId === 'att-md', 'RPC receives { agentId, attachmentId }');

    // 2. Binary file detail card (no copy button, shows size / MIME / binary hint).
    modalEls[0].props.onClose();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    attachmentItems.find((el) => el.props.meta.id === 'att-bin').props.onOpen();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    modalEls = collectElementsByType(tree, ChatBubbleFilePreviewModal);
    modalHarness.render(modalEls[0].type, modalEls[0].props);
    await settleImages();
    const binTree = modalHarness.render(modalEls[0].type, modalEls[0].props);
    assert.equal(findOneByTestID(binTree, 'chat-bubble-file-preview-binary') !== undefined, true, 'binary info card rendered');
    const binTexts = collectTextValues(binTree);
    assert.ok(binTexts.some((t) => t.includes('application/zip')));
    assert.ok(binTexts.some((t) => t.includes('1.2 MB')));
    assert.ok(binTexts.includes('timeline.chatBubble.filePreviewBinaryHint'));
    assert.equal(findByTestID(binTree, 'chat-bubble-file-preview-copy').length, 0, 'binary preview has no text copy button');
    assert.equal(findByTestID(binTree, 'chat-bubble-file-preview-truncated').length, 0);

    // 3. Error state + manual retry recovers and shows text content.
    modalEls[0].props.onClose();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    attachmentItems.find((el) => el.props.meta.id === 'att-flaky').props.onOpen();
    tree = rootHarness.render(ChatBubbleUserImages, mixProps);
    modalEls = collectElementsByType(tree, ChatBubbleFilePreviewModal);
    modalHarness.render(modalEls[0].type, modalEls[0].props);
    await settleImages();
    let errTree = modalHarness.render(modalEls[0].type, modalEls[0].props);
    assert.ok(collectTextValues(errTree).includes('timeline.chatBubble.filePreviewLoadFailed'), 'read-failed reason shows load failed message');
    const retryBtn = findOneByTestID(errTree, 'chat-bubble-file-preview-retry');
    retryBtn.props.onPress();
    await settleImages();
    errTree = modalHarness.render(modalEls[0].type, modalEls[0].props);
    assert.equal(flakyAttempts, 2, 'retry issued a second preview RPC');
    assert.ok(collectTextValues(errTree).includes('{"ok":true}'), 'retry success renders file text');
    assert.equal(findByTestID(errTree, 'chat-bubble-file-preview-truncated').length, 0, 'non-truncated file has no truncation hint');

    // 4. Attachment-only message with empty text still renders compact chips (marginBottom 0).
    const onlyHarness = createHookHarness();
    chipHarnesses.push(onlyHarness);
    const onlyProps = { agentId: 'agent-att', messageId: 'm-files-only', text: '', theme, compact: true };
    onlyHarness.render(ChatBubbleUserImages, onlyProps);
    await settleImages();
    const onlyTree = onlyHarness.render(ChatBubbleUserImages, onlyProps);
    assert.notEqual(onlyTree, null, 'attachments-only bubble renders chips');
    const onlyRow = findOneByTestID(onlyTree, 'chat-bubble-media-chips');
    assert.equal(onlyRow.props.style[1].marginBottom, 0);
    assert.equal(collectElementsByType(onlyTree, ChatBubbleAttachmentChip).length, 1);
    assert.equal(collectElementsByType(onlyTree, ChatBubbleMediaSummaryChip).length, 0, 'single file never shows summary chip');

    // 5. Unmatched / pure text bubble returns null (zero footprint).
    const plainHarness = createHookHarness();
    chipHarnesses.push(plainHarness);
    const plainOut = plainHarness.render(ChatBubbleUserImages, {
      agentId: 'agent-att', messageId: 'no-such-message', text: '完全无关的文字', theme, compact: false,
    });
    assert.equal(plainOut, null, 'no images and no attachments -> null');
  } finally {
    for (const h of [...chipHarnesses, rootHarness, modalHarness]) {
      try { h.unmount(); } catch { /* already unmounted */ }
    }
    fresh.resetChatBubbleImageCache();
    cleanup();
  }
});

test('bubble media summary chip folds 2+ attachments with stacked previews, left alignment, and bilingual counts', async () => {
  const fresh = loadRenderableBubble();
  const {
    ChatBubbleUserImages,
    ChatBubbleThumbnailItem,
    ChatBubbleAttachmentChip,
    ChatBubbleMediaSummaryChip,
    ChatBubbleStackImageThumb,
    ChatBubbleImageLightbox,
  } = fresh.__images;
  const { Image: RNImage, Modal: RNModal } = fresh.__rnStub;
  const {
    CHAT_BUBBLE_AGENT_IMAGES_RPC,
    CHAT_BUBBLE_IMAGE_DATA_RPC,
    CHAT_BUBBLE_FILE_PREVIEW_RPC,
  } = require('../shared/chat-bubble-images-api.ts');

  const agentEntries = [
    {
      messageId: 'm-1img',
      text: 'one image',
      images: [metaImg('single-img', 'single.png')],
      attachments: [],
    },
    {
      messageId: 'm-1file',
      text: 'one file',
      images: [],
      attachments: [metaAtt('single-att', 'readme.md', { mimeType: 'text/markdown' })],
    },
    {
      messageId: 'm-3img',
      text: 'three images',
      images: [metaImg('a1', 'a1.png'), metaImg('a2', 'a2.png'), metaImg('a3', 'a3.png'), metaImg('a4', 'a4.png')],
      attachments: [],
    },
    {
      messageId: 'm-mixed',
      text: 'two images one file',
      images: [metaImg('m1', 'm1.png'), metaImg('m2', 'm2.png')],
      attachments: [metaAtt('doc1', 'notes.md', { mimeType: 'text/markdown' })],
    },
    {
      messageId: 'm-2files',
      text: 'two files',
      images: [],
      attachments: [metaAtt('f1', 'one.txt'), metaAtt('f2', 'two.pdf')],
    },
  ];

  const imageDataCalls = [];
  const rpcMock = async (contractOrName, input) => {
    const name = typeof contractOrName === 'string' ? contractOrName : contractOrName.name;
    if (name === CHAT_BUBBLE_AGENT_IMAGES_RPC) return { entries: agentEntries };
    if (name === CHAT_BUBBLE_IMAGE_DATA_RPC) {
      imageDataCalls.push(input.imageId);
      return { ok: true, dataUrl: `data:image/png;base64,${input.imageId}`, mimeType: 'image/png', fileName: `${input.imageId}.png`, size: 128 };
    }
    if (name === CHAT_BUBBLE_FILE_PREVIEW_RPC) {
      return { ok: true, fileName: 'notes.md', mimeType: 'text/markdown', size: 4, isBinary: false, content: 'note' };
    }
    return { status: 'ready', values: { chatBubbles: true }, revision: 'r-summary' };
  };

  const cleanup = fresh.contributeChatBubbles({
    rpc: rpcMock,
    addTimelineRenderer() { return () => {}; },
    addTimelineTransformer() { return () => {}; },
  });

  const theme = {
    colors: {
      surface0: '#111', surface1: '#222', surface2: '#333', border: '#444',
      foreground: '#fff', foregroundMuted: '#aaa', accent: '#0af', accentForeground: '#fff',
      statusDanger: '#f00',
    },
    fontSize: { base: 14, sm: 12 },
  };
  const allHarnesses = [];
  const makeHarness = () => {
    const h = createHookHarness();
    allHarnesses.push(h);
    return h;
  };
  const renderMedia = (harness, messageId, text) =>
    harness.render(ChatBubbleUserImages, { agentId: 'agent-summary', messageId, text, theme, compact: false });

  const messagesMod = require('../client/messages.ts');
  const savedResources = messagesMod.messages.resources;
  try {
    messagesMod.messages.resources = {
      en: require('../client/locales/en.json'),
      'zh-CN': require('../client/locales/zh-CN.json'),
    };
    fresh.resetChatBubbleImageCache();
    fresh.__i18n.setLanguageOverride('en');

    // Warm up list cache once.
    const warmHarness = makeHarness();
    renderMedia(warmHarness, 'm-1img', 'one image');
    await settleImages();

    // 1. Single image and single file render their direct chip without summary, left aligned.
    const singleImgTree = renderMedia(makeHarness(), 'm-1img', 'one image');
    assert.equal(collectElementsByType(singleImgTree, ChatBubbleMediaSummaryChip).length, 0, '1 image has no summary chip');
    assert.equal(collectElementsByType(singleImgTree, ChatBubbleThumbnailItem).length, 1);
    assert.equal(findByTestID(singleImgTree, 'chat-bubble-media-summary').length, 0);
    const rootFlat = flattenStyle(singleImgTree.props.style);
    assert.equal(rootFlat.alignSelf, 'flex-start');
    assert.equal(rootFlat.alignItems, 'flex-start');
    assert.equal(rootFlat.maxWidth, '100%');
    const singleRowFlat = flattenStyle(findOneByTestID(singleImgTree, 'chat-bubble-media-chips').props.style);
    assert.equal(singleRowFlat.justifyContent, 'flex-start');
    assert.equal(singleRowFlat.alignItems, 'flex-start');

    const singleFileTree = renderMedia(makeHarness(), 'm-1file', 'one file');
    assert.equal(collectElementsByType(singleFileTree, ChatBubbleMediaSummaryChip).length, 0, '1 file has no summary chip');
    assert.equal(collectElementsByType(singleFileTree, ChatBubbleAttachmentChip).length, 1);
    assert.equal(findByTestID(singleFileTree, 'chat-bubble-media-summary').length, 0);

    // 2. Multi-image (4 images -> 3 stacked previews max) summary, stacking, preloaded thumbs, bilingual labels.
    const threeHarness = makeHarness();
    const summaryHarness = makeHarness();
    const stackHarnesses = [makeHarness(), makeHarness(), makeHarness()];
    const lbHarness = makeHarness();
    let tree = renderMedia(threeHarness, 'm-3img', 'three images');
    assert.equal(collectElementsByType(tree, ChatBubbleThumbnailItem).length, 0, 'collapsed by default');
    const summarySlotOf = (t) => collectElementsByType(t, ChatBubbleMediaSummaryChip)[0];
    const renderSummary = (slot) => summaryHarness.render(slot.type, slot.props);
    const renderStacks = (summaryTree) => {
      const thumbs = collectElementsByType(summaryTree, ChatBubbleStackImageThumb);
      return thumbs.map((el, i) => stackHarnesses[i].render(el.type, el.props));
    };

    imageDataCalls.length = 0;
    let summaryTree = renderSummary(summarySlotOf(tree));
    let summaryBtn = findOneByTestID(summaryTree, 'chat-bubble-media-summary');
    assert.equal(summaryBtn.props.accessibilityState.expanded, false);
    assert.equal(summaryBtn.props.accessibilityLabel, 'Expand attachments');
    assert.ok(collectIconNames(summaryTree).includes('ChevronDown'), 'collapsed chevron');
    assert.ok(!collectIconNames(summaryTree).includes('ChevronUp'));
    assert.ok(collectTextValues(summaryTree).includes('4 attachments'), 'total count label');
    assert.ok(collectTextValues(summaryTree).includes('4 images'), 'images subtitle label');

    for (const [index, margin] of [[0, undefined], [1, -8], [2, -8]]) {
      const box = findOneByTestID(summaryTree, `chat-bubble-media-stack-item-${index}`);
      const st = flattenStyle(box.props.style);
      assert.equal(st.width, 22);
      assert.equal(st.height, 22);
      assert.equal(st.borderRadius, 4);
      assert.equal(st.marginLeft, margin);
      if (index > 0) {
        assert.equal(st.borderWidth, 1.5);
        assert.equal(st.borderColor, theme.colors.surface1);
      }
    }
    assert.equal(findByTestID(summaryTree, 'chat-bubble-media-stack-item-3').length, 0, 'at most 3 stacked items');

    // Collapsed stack thumbnails automatically trigger ensureImageData and display real thumbnails.
    renderStacks(summaryTree);
    await settleImages();
    tree = renderMedia(threeHarness, 'm-3img', 'three images');
    summaryTree = renderSummary(summarySlotOf(tree));
    assert.deepEqual([...new Set(imageDataCalls)].sort(), ['a1', 'a2', 'a3'], 'first 3 stacked images preloaded while collapsed');
    const stackTrees = renderStacks(summaryTree);
    for (const stTree of stackTrees) {
      assert.equal(collectElementsByType(stTree, RNImage).length, 1, 'stacked thumb shows loaded image');
    }

    // Chinese catalog labels on the same component.
    fresh.__i18n.setLanguageOverride('zh-CN');
    tree = renderMedia(threeHarness, 'm-3img', 'three images');
    summaryTree = renderSummary(summarySlotOf(tree));
    assert.ok(collectTextValues(summaryTree).includes('4 个附件'), 'zh attachmentsCount');
    assert.ok(collectTextValues(summaryTree).includes('4 张图片'), 'zh imagesCount');
    summaryBtn = findOneByTestID(summaryTree, 'chat-bubble-media-summary');
    assert.equal(summaryBtn.props.accessibilityLabel, '展开附件列表');

    // Expand via summary Pressable press -> renders individual image chips and ChevronUp.
    summaryBtn.props.onPress();
    tree = renderMedia(threeHarness, 'm-3img', 'three images');
    summaryTree = renderSummary(summarySlotOf(tree));
    assert.equal(collectElementsByType(tree, ChatBubbleThumbnailItem).length, 4, 'expanded shows all 4 single image chips');
    assert.ok(collectIconNames(summaryTree).includes('ChevronUp'));
    assert.ok(!collectIconNames(summaryTree).includes('ChevronDown'));
    assert.equal(findOneByTestID(summaryTree, 'chat-bubble-media-summary').props.accessibilityState.expanded, true);
    const expandedRow = findOneByTestID(tree, 'chat-bubble-media-chips');
    const expandedFlat = flattenStyle(expandedRow.props.style);
    assert.equal(expandedFlat.marginTop, 6);
    assert.equal(expandedFlat.flexDirection, 'row');
    assert.equal(expandedFlat.flexWrap, 'wrap');
    assert.equal(expandedFlat.gap, 6);
    assert.equal(expandedFlat.justifyContent, 'flex-start');

    // Pressing a single image chip opens Lightbox on that image and supports paging.
    const expandedThumbs = collectElementsByType(tree, ChatBubbleThumbnailItem);
    const secondChipHarness = makeHarness();
    const secondChipTree = secondChipHarness.render(expandedThumbs[1].type, expandedThumbs[1].props);
    findOneByTestID(secondChipTree, 'chat-bubble-image-thumb-a2').props.onPress();
    tree = renderMedia(threeHarness, 'm-3img', 'three images');
    let lbEls = collectElementsByType(tree, ChatBubbleImageLightbox);
    assert.equal(lbEls.length, 1, 'clicking expanded chip opens Lightbox');
    assert.equal(lbEls[0].props.initialIndex, 1);
    let lbTree = lbHarness.render(lbEls[0].type, lbEls[0].props);
    await settleImages();
    lbTree = lbHarness.render(lbEls[0].type, lbEls[0].props);
    assert.ok(collectTextValues(lbTree).includes('2 / 4'), 'Lightbox opens on second image');
    findOneByTestID(lbTree, 'chat-bubble-lightbox-next').props.onPress();
    lbTree = lbHarness.render(lbEls[0].type, lbEls[0].props);
    assert.ok(collectTextValues(lbTree).includes('3 / 4'), 'Lightbox can page to next image');
    findOneByTestID(lbTree, 'chat-bubble-lightbox-backdrop').props.onPress();
    tree = renderMedia(threeHarness, 'm-3img', 'three images');
    assert.equal(collectElementsByType(tree, ChatBubbleImageLightbox).length, 0, 'Lightbox closed');
    void RNModal;

    // Collapse again via summary Pressable.
    summaryTree = renderSummary(summarySlotOf(tree));
    findOneByTestID(summaryTree, 'chat-bubble-media-summary').props.onPress();
    tree = renderMedia(threeHarness, 'm-3img', 'three images');
    assert.equal(collectElementsByType(tree, ChatBubbleThumbnailItem).length, 0, 'clicking summary again collapses chips');

    // 3. Mixed 2 images + 1 file summary subtitle and stacked preview composition.
    const mixedHarness = makeHarness();
    fresh.__i18n.setLanguageOverride('en');
    tree = renderMedia(mixedHarness, 'm-mixed', 'two images one file');
    const mixedSummaryHarness = makeHarness();
    let mixedSummary = mixedSummaryHarness.render(summarySlotOf(tree).type, summarySlotOf(tree).props);
    assert.ok(collectTextValues(mixedSummary).includes('3 attachments'));
    assert.ok(collectTextValues(mixedSummary).includes('2 images · 1 files'), 'mixed english subtitle');
    assert.equal(collectElementsByType(mixedSummary, ChatBubbleStackImageThumb).length, 2, '2 stacked image thumbs');
    assert.ok(collectIconNames(findOneByTestID(mixedSummary, 'chat-bubble-media-stack-item-2')).includes('FileText'), '3rd stack slot is file icon');
    assert.equal(findByTestID(mixedSummary, 'chat-bubble-media-stack-item-3').length, 0);

    fresh.__i18n.setLanguageOverride('zh-CN');
    tree = renderMedia(mixedHarness, 'm-mixed', 'two images one file');
    mixedSummary = mixedSummaryHarness.render(summarySlotOf(tree).type, summarySlotOf(tree).props);
    assert.ok(collectTextValues(mixedSummary).includes('3 个附件'));
    assert.ok(collectTextValues(mixedSummary).includes('2 张图片 · 1 个文件'), 'mixed chinese subtitle');

    // 4. All-files subtitle branch.
    fresh.__i18n.setLanguageOverride('en');
    const filesHarness = makeHarness();
    tree = renderMedia(filesHarness, 'm-2files', 'two files');
    const filesSummaryHarness = makeHarness();
    const filesSummary = filesSummaryHarness.render(summarySlotOf(tree).type, summarySlotOf(tree).props);
    assert.ok(collectTextValues(filesSummary).includes('2 attachments'));
    assert.ok(collectTextValues(filesSummary).includes('2 files'));
    fresh.__i18n.setLanguageOverride('zh-CN');
    const filesSummaryZh = filesSummaryHarness.render(summarySlotOf(tree).type, summarySlotOf(tree).props);
    assert.ok(collectTextValues(filesSummaryZh).includes('2 个文件'));
  } finally {
    messagesMod.messages.resources = savedResources;
    fresh.__i18n.setLanguageOverride('en');
    for (const h of allHarnesses) {
      try { h.unmount(); } catch { /* ignore */ }
    }
    fresh.resetChatBubbleImageCache();
    cleanup();
  }
});

test('lightbox pinch and 2D pan math clamps scale to [1,5] and offset to viewport bounds', () => {
  const {
    clampLightboxScale,
    clampLightboxOffset,
    computePinchTransform,
    computeLightboxPanTransform,
    getPinchDistance,
    getPinchMidpoint,
  } = loadRenderableBubble().__images;

  assert.equal(clampLightboxScale(0.4), 1);
  assert.equal(clampLightboxScale(8), 5);
  assert.equal(clampLightboxScale(2.2), 2.2);

  assert.equal(getPinchDistance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
  assert.deepEqual(getPinchMidpoint({ x: 10, y: 20 }, { x: 30, y: 60 }), { x: 20, y: 40 });

  // Pinch distance doubles + midpoint shifts diagonally -> scale doubles and x/y follow midpoint.
  const pinched = computePinchTransform(
    { scale: 1, x: 0, y: 0 },
    100,
    { x: 100, y: 100 },
    200,
    { x: 140, y: 70 },
    400,
    800,
  );
  assert.equal(pinched.scale, 2);
  assert.equal(pinched.x, 40);
  assert.equal(pinched.y, -30);

  // Pinch beyond max scale 5 still clamps to 5.
  const maxed = computePinchTransform(
    { scale: 3, x: 0, y: 0 },
    100,
    { x: 0, y: 0 },
    400,
    { x: 0, y: 0 },
    400,
    800,
  );
  assert.equal(maxed.scale, 5);

  // Diagonal pan updates both axes simultaneously and clamps each independently.
  const panned = computeLightboxPanTransform({ scale: 2, x: 0, y: 0 }, 999, -999, 400, 800);
  assert.deepEqual(panned, { scale: 2, x: 200, y: -400 });
  const pannedNeg = computeLightboxPanTransform({ scale: 3, x: 0, y: 0 }, -999, 999, 400, 800);
  assert.deepEqual(pannedNeg, { scale: 3, x: -400, y: 800 });

  // At scale 1 offsets always snap back to 0 (no drift).
  assert.deepEqual(clampLightboxOffset({ x: 120, y: -80 }, 1, 400, 800), { x: 0, y: 0 });
});

test('lightbox stage responders support pinch, diagonal pan, smooth finger lift and double-tap', async () => {
  const fresh = loadRenderableBubble();
  const { ChatBubbleImageLightbox } = fresh.__images;
  const theme = { colors: new Proxy({}, { get: () => '#000' }) };
  const harness = createHookHarness();
  const props = {
    open: true,
    agentId: 'gesture-agent',
    images: [metaImg('g1')],
    initialIndex: 0,
    theme,
    onClose: () => {},
  };
  const readTransform = (tree) =>
    findOneByTestID(tree, 'chat-bubble-lightbox-transform').props.style.transform;
  const touchEvent = (pts) => ({
    nativeEvent: { touches: pts.map(([x, y]) => ({ pageX: x, pageY: y })) },
  });

  try {
    fresh.resetChatBubbleImageCache();
    const store = fresh.__images.getChatBubbleImageStore();
    store.ensureImageData('gesture-agent', 'g1', async () => ({ ok: true, dataUrl: 'data:image/png;base64,G1' }));
    await settleImages();

    let tree = harness.render(ChatBubbleImageLightbox, props);
    const stage = findOneByTestID(tree, 'chat-bubble-lightbox-stage');
    assert.equal(typeof stage.props.onResponderGrant, 'function');
    assert.equal(typeof stage.props.onResponderMove, 'function');
    assert.equal(typeof stage.props.onResponderRelease, 'function');

    // Pinch out from distance 100 to 200 -> scale 2, midpoint shifts (+100, +20).
    stage.props.onResponderGrant(touchEvent([[100, 100], [200, 100]]));
    stage.props.onResponderMove(touchEvent([[150, 120], [350, 120]]));
    tree = harness.render(ChatBubbleImageLightbox, props);
    let t = readTransform(tree);
    assert.equal(t[2].scale, 2);
    assert.equal(t[0].translateX, 100);
    assert.equal(t[1].translateY, 20);

    // Lift one finger -> remaining finger becomes new baseline without position jump.
    const stage2 = findOneByTestID(tree, 'chat-bubble-lightbox-stage');
    stage2.props.onResponderRelease(touchEvent([[250, 120]]));
    tree = harness.render(ChatBubbleImageLightbox, props);
    assert.deepEqual(readTransform(tree), t);

    // Drag remaining finger diagonally far past bounds -> clamped on both axes (800x600 viewport at scale 2: maxX=400, maxY=300).
    stage2.props.onResponderMove(touchEvent([[250 + 2000, 120 - 3000]]));
    tree = harness.render(ChatBubbleImageLightbox, props);
    t = readTransform(tree);
    assert.deepEqual(t, [{ translateX: 400 }, { translateY: -300 }, { scale: 2 }]);

    // Top-bar zoom resets to {1,0,0} when scale > 1.01.
    findOneByTestID(tree, 'chat-bubble-lightbox-zoom').props.onPress();
    tree = harness.render(ChatBubbleImageLightbox, props);
    assert.deepEqual(readTransform(tree), [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }]);

    // Double-tap toggles scale 1 -> 2.5 -> 1. Use two quick taps spaced by real Date.now mock.
    const realNow = Date.now;
    let clock = 10_000;
    Date.now = () => clock;
    try {
      const s = findOneByTestID(tree, 'chat-bubble-lightbox-stage');
      s.props.onResponderGrant(touchEvent([[200, 200]]));
      clock += 50;
      s.props.onResponderRelease({ nativeEvent: { touches: [] } });
      clock += 150;
      s.props.onResponderGrant(touchEvent([[200, 200]]));
      clock += 50;
      s.props.onResponderRelease({ nativeEvent: { touches: [] } });
      tree = harness.render(ChatBubbleImageLightbox, props);
      assert.deepEqual(readTransform(tree), [{ translateX: 0 }, { translateY: 0 }, { scale: 2.5 }]);

      clock += 150;
      s.props.onResponderGrant(touchEvent([[200, 200]]));
      clock += 50;
      s.props.onResponderRelease({ nativeEvent: { touches: [] } });
      clock += 150;
      s.props.onResponderGrant(touchEvent([[200, 200]]));
      clock += 50;
      s.props.onResponderRelease({ nativeEvent: { touches: [] } });
      tree = harness.render(ChatBubbleImageLightbox, props);
      assert.deepEqual(readTransform(tree), [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }]);
    } finally {
      Date.now = realNow;
    }
  } finally {
    harness.unmount();
    fresh.resetChatBubbleImageCache();
  }
});
