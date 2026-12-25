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
    assert.deepEqual(complete.items[0].data, { role: 'assistant', text: 'Hello **world**', phase: 'complete' });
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
    assert.deepEqual(streaming.items[0].data, { role: 'assistant', text: 'Hel', phase: 'streaming' });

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
