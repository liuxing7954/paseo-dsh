require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const Module = require('node:module');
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
    useWindowDimensions: () => ({ width: 800, height: 600 }),
    View: stub('View'),
  };
}

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'react-native') return stubReactNative();
  return originalLoad.apply(this, arguments);
};
let chatBubble;
try {
  chatBubble = require('../client/chat-bubble.tsx');
} finally {
  Module._load = originalLoad;
}

const {
  CHAT_BUBBLE_RENDERER_KIND,
  CHAT_BUBBLE_RENDERER_VERSION,
  chatBubbleSchema,
  contributeChatBubbles,
} = chatBubble;
const { applyTimelineStyle, sameTimelineStyle } = require('../client/timeline-style.ts');
const { TIMELINE_STYLE_DEFAULTS } = require('../shared/settings.ts');

test('dsh-chat-bubble renders assistant replies as bubbles and is gated only by chatBubbles (independent of master switch)', () => {
  const active = new Map();
  const renderers = [];
  const cleanup = contributeChatBubbles({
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
    assert.equal(renderers.length, 1);
    assert.equal(renderers[0].kind, CHAT_BUBBLE_RENDERER_KIND);
    assert.equal(renderers[0].version, CHAT_BUBBLE_RENDERER_VERSION);
    assert.equal(active.has('dsh-chat-bubble-assistant'), true);
    assert.equal(active.has('dsh-chat-bubble-user'), true);
    assert.equal(sameTimelineStyle(TIMELINE_STYLE_DEFAULTS, { ...TIMELINE_STYLE_DEFAULTS }), true);
    assert.equal(
      sameTimelineStyle(TIMELINE_STYLE_DEFAULTS, { ...TIMELINE_STYLE_DEFAULTS, chatBubbles: false }),
      false,
    );

    const assistantTransform = active.get('dsh-chat-bubble-assistant');
    const userTransform = active.get('dsh-chat-bubble-user');
    const assistant = { type: 'assistant_message', text: 'Hello **world**', messageId: 'm1' };
    const complete = assistantTransform({ item: assistant, phase: 'complete' });
    assert.equal(complete.items.length, 1);
    assert.equal(complete.items[0].type, 'plugin');
    assert.equal(complete.items[0].kind, CHAT_BUBBLE_RENDERER_KIND);
    assert.deepEqual(complete.items[0].data, { role: 'assistant', text: 'Hello **world**', messageId: 'm1', phase: 'complete' });
    assert.equal(chatBubbleSchema.safeParse(complete.items[0].data).success, true);

    // Empty/whitespace snapshots stay native; each transformer only claims its own item type.
    assert.equal(assistantTransform({ item: { ...assistant, text: '   ' }, phase: 'streaming' }), undefined);
    assert.equal(assistantTransform({ item: { type: 'user_message', text: 'hi' }, phase: 'complete' }), undefined);
    assert.equal(userTransform({ item: assistant, phase: 'complete' }), undefined);

    // User prompts render as right-aligned role=user bubbles; attachments keep their filenames.
    const userBubble = userTransform({
      item: { type: 'user_message', text: '查一下天气', images: [{ fileName: 'photo.jpg' }] },
      phase: 'complete',
    });
    assert.equal(userBubble.items[0].data.role, 'user');
    assert.equal(userBubble.items[0].data.text, '查一下天气');
    assert.deepEqual(userBubble.items[0].data.attachments, ['photo.jpg']);

    // Streaming snapshots update the bubble text and keep the phase.
    const streaming = assistantTransform({ item: { ...assistant, text: 'Hel' }, phase: 'streaming' });
    assert.deepEqual(streaming.items[0].data, { role: 'assistant', text: 'Hel', messageId: 'm1', phase: 'streaming' });

    // Turning chatBubbles off detaches both transformers and stops claiming rows.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, chatBubbles: false });
    assert.equal(active.has('dsh-chat-bubble-assistant'), false);
    assert.equal(active.has('dsh-chat-bubble-user'), false);

    // Turning it back on re-attaches immediately.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, chatBubbles: true });
    assert.equal(active.has('dsh-chat-bubble-assistant'), true);
    assert.equal(active.has('dsh-chat-bubble-user'), true);

    // Independent of the timeline optimization master switch: bubbles stay active when tool/reasoning
    // rows are left to Vividly (enabled=false), just like rich sub-agent cards.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, chatBubbles: true });
    assert.equal(active.has('dsh-chat-bubble-assistant'), true);
    assert.equal(active.has('dsh-chat-bubble-user'), true);
    assert.equal(active.get('dsh-chat-bubble-user')({ item: { type: 'user_message', text: '你好' }, phase: 'complete' }).items[0].data.role, 'user');
  } finally {
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
    cleanup();
    assert.equal(active.size, 0);
  }
});

const { hasUiFence, segmentBubbleMessage } = require('../client/chat-bubble-segments.ts');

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

test('hasUiFence / segmentBubbleMessage are case-insensitive and CRLF-tolerant (genui parity)', () => {
  // Upper-case / mixed-case fence info strings route to genui, matching the fact
  // that segmentBubbleMessage lower-cases the captured language (and genui does too).
  assert.equal(hasUiFence('```UI\nCard("A")\n```'), true);
  assert.equal(hasUiFence('```App\n<html></html>\n```'), true);
  assert.equal(hasUiFence('```Ui\nCard("A")\n```'), true);
  // A trailing title after the language is still a ui fence (genui captures the token).
  assert.equal(hasUiFence('```ui chart\nCard("A")\n```'), true);
  // A longer token that merely starts with ui/app is NOT a fence.
  assert.equal(hasUiFence('```uix\nnope\n```'), false);
  assert.equal(hasUiFence('```application\nnope\n```'), false);
  // Plain code fences and prose stay negative.
  assert.equal(hasUiFence('```ts\nconst x=1;\n```'), false);
  assert.equal(hasUiFence('no fences here'), false);

  const upper = segmentBubbleMessage('前文\n```UI\nCard("A")\n```\n后文');
  assert.deepEqual(upper.map((s) => s.kind), ['text', 'block', 'text']);
  assert.equal(upper[1].language, 'ui');
  assert.equal(upper[1].code, 'Card("A")');
  assert.equal(upper[1].complete, true);

  // CRLF: the block body and prose come out normalized (no stray \r), fence closes.
  const crlf = ['总结：', '```ui', 'Card("A")', '```', '末尾'].join('\r\n');
  assert.equal(hasUiFence(crlf), true);
  const csegs = segmentBubbleMessage(crlf);
  assert.deepEqual(csegs.map((s) => s.kind), ['text', 'block', 'text']);
  assert.equal(csegs[1].language, 'ui');
  assert.equal(csegs[1].code, 'Card("A")', 'CRLF must not leak \\r into the code body');
  assert.equal(csegs[1].complete, true);
  assert.equal(csegs[0].text, '总结：');
  assert.equal(csegs[2].text, '末尾');

  // CRLF + unclosed streaming fence still yields a partial block.
  const crlfPartial = ['开头', '```app', '<html>'].join('\r\n');
  const cpsegs = segmentBubbleMessage(crlfPartial);
  assert.deepEqual(cpsegs, [
    { kind: 'text', text: '开头' },
    { kind: 'block', language: 'app', code: '<html>', complete: false, fenceIndex: 0 },
  ]);
});
