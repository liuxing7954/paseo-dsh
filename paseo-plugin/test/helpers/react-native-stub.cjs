'use strict';
/**
 * Shared react-native stub for client unit tests (review item M19).
 *
 * Client modules (`client/*.tsx`) import `react-native`, which is not installed
 * in this repository (it lives in the Paseo app). Tests that require those
 * modules under plain Node patch `Module._load` with this superset stub, which
 * covers every react-native export the plugin's client code touches at import
 * or render time. `react` itself IS installed and stays real.
 *
 * Usage:
 *   const { installReactNativeStub } = require('./helpers/react-native-stub.cjs');
 *   const restore = installReactNativeStub();
 *   try { mod = require('../client/chat-bubble.tsx'); } finally { restore(); }
 *
 * Or build a custom variant:
 *   const { createReactNativeStub } = require('./helpers/react-native-stub.cjs');
 *   const stub = createReactNativeStub({ Platform: { OS: 'ios', select: (o) => o.ios ?? o.default } });
 */

function stubComponent(name) {
  function Stub() {
    return null;
  }
  Stub.displayName = name;
  return Stub;
}

/** Superset stub; pass `overrides` to replace or add properties. */
function createReactNativeStub(overrides) {
  const stub = {
    ActivityIndicator: stubComponent('ActivityIndicator'),
    Animated: {
      View: stubComponent('Animated.View'),
      Text: stubComponent('Animated.Text'),
      Value: function AnimatedValue() {},
    },
    Easing: {
      inOut: (value) => value,
      ease: {},
      easeInOut: (value) => value,
      linear: (value) => value,
    },
    Image: stubComponent('Image'),
    Modal: stubComponent('Modal'),
    Platform: {
      OS: 'web',
      select: (options) => (options === undefined || options === null ? undefined : options.web ?? options.default),
    },
    Pressable: stubComponent('Pressable'),
    ScrollView: stubComponent('ScrollView'),
    StyleSheet: { create: (value) => value, flatten: (value) => value },
    Switch: stubComponent('Switch'),
    Text: stubComponent('Text'),
    TextInput: stubComponent('TextInput'),
    useWindowDimensions: () => ({ width: 800, height: 600, scale: 1, fontScale: 1 }),
    View: stubComponent('View'),
  };
  return overrides === undefined ? stub : Object.assign(stub, overrides);
}

/**
 * Patch `Module._load` so `require('react-native')` resolves to the stub.
 * Returns a restore function; call it (e.g. in `finally`) once the modules
 * under test are loaded.
 */
function installReactNativeStub(overrides) {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function load(request) {
    if (request === 'react-native') return createReactNativeStub(overrides);
    return originalLoad.apply(this, arguments);
  };
  return function restore() {
    Module._load = originalLoad;
  };
}

module.exports = { createReactNativeStub, installReactNativeStub, stubComponent };
