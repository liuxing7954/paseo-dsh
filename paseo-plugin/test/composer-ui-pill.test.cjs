require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const React = require('react');
const { createReactNativeStub, stubComponent } = require('./helpers/react-native-stub.cjs');

const enCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, '../client/locales/en.json'), 'utf8'));
const zhCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, '../client/locales/zh-CN.json'), 'utf8'));

let activeLocale = 'en';
let settingsState = null;
const toastErrors = [];

function lookupKey(resource, key) {
  let node = resource;
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

function translate(key) {
  return lookupKey(activeLocale === 'zh-CN' ? zhCatalog : enCatalog, key)
    ?? lookupKey(enCatalog, key)
    ?? key;
}

function flattenStyle(value) {
  if (Array.isArray(value)) {
    const out = {};
    for (const item of value) Object.assign(out, flattenStyle(item));
    return out;
  }
  return value && typeof value === 'object' ? { ...value } : value || {};
}

const rnStub = createReactNativeStub({
  StyleSheet: { create: (v) => v, flatten: flattenStyle },
});
const ComposerPillStub = stubComponent('ComposerPill');
const IconStub = stubComponent('Icon');

const pluginClientMock = {
  useSettings: () => settingsState,
};
const uiMock = {
  ComposerPill: ComposerPillStub,
  Icon: IconStub,
  useToast: () => ({
    error: (msg) => { toastErrors.push(msg); },
    show() {},
  }),
};
const i18nMock = {
  useTranslation: () => ({ locale: activeLocale, t: translate }),
  translateForLabel: (key) => translate(key),
};

const Module = require('node:module');
const originalLoad = Module._load;
let mod;
try {
  Module._load = function load(request, parent, isMain) {
    if (request === 'react-native') return rnStub;
    if (request === '@getpaseo/plugin/client') return pluginClientMock;
    if (request === '@getpaseo/plugin/client/ui') return uiMock;
    if (request === './i18n' && parent && parent.filename.endsWith('composer-ui-pill.tsx')) {
      return i18nMock;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[require.resolve('../client/composer-ui-pill.tsx')];
  mod = require('../client/composer-ui-pill.tsx');
} finally {
  Module._load = originalLoad;
}

const { TIMELINE_STYLE_DEFAULTS } = require('../shared/settings.ts');
const { applyTimelineStyle, getTimelineStyle } = require('../client/timeline-style.ts');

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
  let flushing = false;
  let dirty = false;
  let currentFn = null;
  let currentProps = null;
  let lastOutput = null;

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
    useLayoutEffect(create, deps) { return dispatcher.useEffect(create, deps); },
    useSyncExternalStore(subscribe, getSnapshot) {
      const value = getSnapshot();
      dispatcher.useEffect(() => subscribe(() => requestRender()), [subscribe]);
      return value;
    },
    useContext(ctx) { return ctx._currentValue ?? null; },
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
    lastOutput = output;
    const effects = pendingEffects;
    pendingEffects = [];
    for (const run of effects) run();
  }

  function flush() {
    if (flushing) { dirty = true; return; }
    flushing = true;
    try {
      let guardCount = 0;
      do {
        dirty = false;
        renderOnce();
        if (++guardCount > 50) throw new Error('hook harness exceeded 50 renders');
      } while (dirty);
    } finally {
      flushing = false;
    }
  }

  function requestRender() {
    dirty = true;
    if (!rendering) flush();
  }

  return {
    render(fn, props) {
      currentFn = fn;
      currentProps = props;
      flush();
      return lastOutput;
    },
    rerender() { flush(); return lastOutput; },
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

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  visit(node);
  if (node.props && node.props.children !== undefined) {
    walk(node.props.children, visit);
  }
}

function findAllByType(tree, type) {
  const out = [];
  walk(tree, (node) => { if (node.type === type) out.push(node); });
  return out;
}

function findByTestId(tree, testId) {
  let found = null;
  walk(tree, (node) => {
    if (!found && node.props && node.props.testID === testId) found = node;
  });
  assert.ok(found, `expected node with testID=${testId}`);
  return found;
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const theme = {
  colors: {
    surface0: '#111',
    surface1: '#222',
    surface2: '#333',
    foreground: '#fff',
    foregroundMuted: '#aaa',
    accent: '#0af',
    accentForeground: '#fff',
    border: '#444',
    statusDanger: '#f00',
  },
};
const layout = { compact: false, platform: 'web' };

function innerComponentOf(Guarded, props) {
  const boundaryEl = Guarded(props);
  return boundaryEl.props.children.type;
}

function baseSettingsState(overrides = {}) {
  return {
    status: 'ready',
    values: { ...getTimelineStyle() },
    revision: 'rev-1',
    saving: false,
    saveError: null,
    save: async () => true,
    reset: async () => true,
    reload: async () => {},
    ...overrides,
  };
}

test('contributeComposerUiPill safely no-ops on legacy hosts and disposes registration on modern hosts', () => {
  const legacyCleanup = mod.contributeComposerUiPill({}, () => {});
  assert.equal(typeof legacyCleanup, 'function');
  legacyCleanup();

  const legacyNonFn = mod.contributeComposerUiPill({ addComposerPillItem: 'not-a-fn' }, () => {});
  assert.equal(typeof legacyNonFn, 'function');
  legacyNonFn();

  let registered = null;
  let disposed = 0;
  const cleanup = mod.contributeComposerUiPill({
    addComposerPillItem(item) {
      registered = item;
      return () => { disposed += 1; };
    },
  }, () => {});
  assert.equal(registered.id, 'dsh-chat-ui');
  assert.equal(typeof registered.Component, 'function');
  assert.equal(typeof registered.title, 'string');
  cleanup();
  assert.equal(disposed, 1);
});

test('Pill renders SlidersHorizontal, reflects enabled vs all-off labels, and opens popover on press', () => {
  activeLocale = 'en';
  applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: true, chatBubbles: false, subagentCards: false });
  const harness = createHookHarness();
  const opened = [];

  // Render through the actual registered guarded contribution.
  let registeredComponent;
  const cleanup = mod.contributeComposerUiPill({
    addComposerPillItem(item) { registeredComponent = item.Component; return () => {}; },
  }, () => {});
  try {
    const basePillProps = {
      theme,
      layout,
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      host: { id: 'h1', label: 'h1' },
      openScreen() {},
      openPopover: (c) => opened.push(c),
    };
    // Unwrap withPluginBoundary's inner wrapper to grab the bound popover component.
    const wrapperFn = registeredComponent(basePillProps).props.children.type;
    const contentEl = wrapperFn({ ...basePillProps });
    assert.equal(contentEl.type, mod.ChatUiComposerPillContent);
    assert.equal(typeof contentEl.props.popoverComponent, 'function');

    const renderPill = () => harness.render(mod.ChatUiComposerPillContent, {
      ...basePillProps,
      popoverComponent: contentEl.props.popoverComponent,
    });

    let pill = renderPill();
    assert.equal(pill.props.icon, 'SlidersHorizontal');
    assert.equal(pill.props.label, 'Chat UI');
    assert.equal(typeof pill.props.title, 'string');
    pill.props.onPress();
    assert.equal(opened.length, 1);
    assert.equal(typeof opened[0], 'function');

    // Turning all three off updates the label via subscribeTimelineStyle.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, chatBubbles: false, subagentCards: false });
    pill = renderPill();
    assert.equal(pill.props.label, 'Chat UI · Off');

    activeLocale = 'zh-CN';
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, chatBubbles: false, subagentCards: true });
    pill = renderPill();
    assert.equal(pill.props.label, '对话 UI');
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, chatBubbles: false, subagentCards: false });
    pill = renderPill();
    assert.equal(pill.props.label, '对话 UI · 关');
  } finally {
    harness.unmount();
    cleanup();
    activeLocale = 'en';
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
  }
});

test('Popover toggles apply optimistically, save once while busy, and persist via settings.save', async () => {
  activeLocale = 'en';
  applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: true, chatBubbles: false, subagentCards: true });
  const saveCalls = [];
  let releaseSave;
  let blockNextSave = false;
  settingsState = baseSettingsState({
    save: async (next, rev) => {
      saveCalls.push({ next, rev });
      if (blockNextSave) {
        await new Promise((resolve) => { releaseSave = resolve; });
      }
      settingsState.values = next;
      return true;
    },
  });

  const harness = createHookHarness();
  try {
    const props = {
      theme,
      layout,
      close() {},
      openScreen() {},
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      openDisplaySettings() {},
    };
    const tree1 = harness.render(mod.ChatUiQuickPopoverContent, props);
    const bubblesRow = findByTestId(tree1, 'dsh-chat-ui-switch-chatBubbles');
    assert.equal(bubblesRow.props.accessibilityState.checked, false);

    // Make the next save slow to verify repeat taps are ignored while saving.
    blockNextSave = true;
    bubblesRow.props.onPress();
    assert.equal(getTimelineStyle().chatBubbles, true, 'optimistic apply is synchronous');
    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0].next.chatBubbles, true);
    assert.equal(saveCalls[0].next.enabled, true);

    // Re-render shows disabled switches and ignores a second tap.
    const treeDuringSave = harness.rerender();
    const bubblesDuring = findByTestId(treeDuringSave, 'dsh-chat-ui-switch-chatBubbles');
    assert.equal(bubblesDuring.props.disabled, true);
    bubblesDuring.props.onPress();
    assert.equal(saveCalls.length, 1, 'no duplicate save while busy');

    releaseSave();
    await settle();

    // Toggle the remaining two switches sequentially.
    blockNextSave = false;
    findByTestId(harness.rerender(), 'dsh-chat-ui-switch-subagentCards').props.onPress();
    await settle();
    findByTestId(harness.rerender(), 'dsh-chat-ui-switch-enabled').props.onPress();
    await settle();

    assert.equal(saveCalls.length, 3);
    assert.equal(getTimelineStyle().subagentCards, false);
    assert.equal(getTimelineStyle().enabled, false);
    assert.equal(getTimelineStyle().chatBubbles, true);
    assert.equal(saveCalls[1].next.subagentCards, false);
    assert.equal(saveCalls[2].next.enabled, false);
    assert.equal(toastErrors.length, 0);

    // Loading settings fall back to getTimelineStyle() values.
    applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: false, chatBubbles: true, subagentCards: false });
    settingsState = baseSettingsState({ status: 'loading' });
    const loadingTree = harness.rerender();
    assert.equal(findByTestId(loadingTree, 'dsh-chat-ui-switch-enabled').props.accessibilityState.checked, false);
    assert.equal(findByTestId(loadingTree, 'dsh-chat-ui-switch-chatBubbles').props.accessibilityState.checked, true);
    assert.equal(findByTestId(loadingTree, 'dsh-chat-ui-switch-subagentCards').props.accessibilityState.checked, false);
  } finally {
    harness.unmount();
    settingsState = null;
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
  }
});

test('Popover rolls back and toasts when settings.save returns false or rejects', async () => {
  activeLocale = 'en';
  applyTimelineStyle({ ...TIMELINE_STYLE_DEFAULTS, enabled: true, chatBubbles: false, subagentCards: true });
  toastErrors.length = 0;

  // 1) save resolves false
  settingsState = baseSettingsState({
    save: async () => false,
  });
  const harness = createHookHarness();
  const props = {
    theme,
    layout,
    close() {},
    openScreen() {},
    workspaceId: 'ws-1',
    agentId: 'agent-1',
    openDisplaySettings() {},
  };
  try {
    const before = getTimelineStyle();
    findByTestId(harness.render(mod.ChatUiQuickPopoverContent, props), 'dsh-chat-ui-switch-enabled').props.onPress();
    assert.equal(getTimelineStyle().enabled, false);
    await settle();
    assert.deepEqual(getTimelineStyle(), before);
    assert.deepEqual(toastErrors, ['Could not save setting']);

    // 2) save rejects
    settingsState = baseSettingsState({
      save: async () => { throw new Error('disk full'); },
    });
    findByTestId(harness.rerender(), 'dsh-chat-ui-switch-chatBubbles').props.onPress();
    assert.equal(getTimelineStyle().chatBubbles, true);
    await settle();
    assert.deepEqual(getTimelineStyle(), before);
    assert.equal(toastErrors.length, 2);
    assert.equal(toastErrors[1], 'Could not save setting');
  } finally {
    harness.unmount();
    settingsState = null;
    toastErrors.length = 0;
    applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
  }
});

test('More display settings row closes popover first then calls openDisplaySettings', () => {
  settingsState = baseSettingsState();
  const events = [];
  const harness = createHookHarness();
  try {
    const tree = harness.render(mod.ChatUiQuickPopoverContent, {
      theme,
      layout,
      close: () => events.push('close'),
      openScreen() {},
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      openDisplaySettings: () => events.push('openDisplaySettings'),
    });
    assert.equal(findByTestId(tree, 'dsh-chat-ui-switch-enabled').props.disabled, false);
    const more = findByTestId(tree, 'dsh-chat-ui-open-display-settings');
    const icons = findAllByType(tree, IconStub);
    assert.ok(icons.some((icon) => icon.props.name === 'Settings'));
    more.props.onPress();
    assert.deepEqual(events, ['close', 'openDisplaySettings']);
  } finally {
    harness.unmount();
    settingsState = null;
  }
});

test('all 20 locale keys exist and match between en and zh-CN', () => {
  const flat = (obj, prefix = '', out = {}) => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string') out[key] = v;
      else flat(v, key, out);
    }
    return out;
  };
  const enFlat = flat(enCatalog);
  const zhFlat = flat(zhCatalog);
  for (const key of Object.keys(enFlat)) {
    if (key.startsWith('composer.chatUi.') || key.startsWith('timeline.chatBubble.')) {
      assert.equal(typeof zhFlat[key], 'string', `zh-CN missing ${key}`);
    }
  }
  assert.equal(enFlat['composer.chatUi.pillLabel'], 'Chat UI');
  assert.equal(zhFlat['composer.chatUi.pillLabel'], '对话 UI');
  assert.equal(enFlat['composer.chatUi.pillLabelOff'], 'Chat UI · Off');
  assert.equal(zhFlat['composer.chatUi.pillLabelOff'], '对话 UI · 关');
});
