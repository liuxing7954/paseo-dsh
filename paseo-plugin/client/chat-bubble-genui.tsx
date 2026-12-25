import {
  createElement,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { guard, withPluginBoundary } from "./guard";
import type { BubbleSegment } from "./chat-bubble-segments";

/**
 * Hosts a Generative UI (`genui`) block inside an assistant bubble by running
 * genui's own registered timeline renderer under genui's own
 * `PluginInstallationProvider`.
 *
 * Paseo's public client SDK does not export a cross-plugin renderer host, and
 * genui's renderer needs `useRpc` / `usePaseo` / `QueryClientProvider` bound to
 * genui's installation rather than ours. We therefore have to recover two host
 * internals at runtime:
 *
 *   1. the `PluginInstallationProvider` component, and
 *   2. a `getSnapshot()` that returns the live plugin-installation list.
 *
 * Discovery is 100% dynamic with ZERO hardcoded Metro module IDs, so it survives
 * Paseo upgrades (module numbers drift between releases) and works identically on
 * Web/Electron and React Native (mobile Hermes, where `__r` ids differ or vanish):
 * from a mounted `<View>` we grab its React Fiber and walk `.return` upward.
 * `PluginInstallationProvider` shows up as an ancestor function component whose
 * `memoizedProps.plugin` looks like an installation; the registry's `getSnapshot`
 * shows up on the ancestor that called `useSyncExternalStore(pluginRegistry
 * .subscribe, pluginRegistry.getSnapshot)` — React 19 parks those store instances
 * on `fiber.updateQueue.stores`, with the hook linked list as a fallback. The
 * Fiber handle itself is read from `__reactFiber$` (Web) or the RN internal
 * instance handle (native), never from a numeric module id.
 *
 * Because the walk re-runs on every bubble mount and a bounded light poll covers
 * the "genui still loading" window, we never depend on `globalThis.__r`. Whenever
 * either piece is unavailable (genui not installed / disabled / still loading, a
 * future Paseo build, schema rejection) the block degrades to readable
 * Markdown/code inside the bubble via `FallbackCode`, backed by `withPluginBoundary`
 * so the bubble itself never breaks.
 */

interface RendererEntry {
  kind: string;
  version: number;
  schema?: { safeParse(value: unknown): { success: boolean; data?: unknown } };
  Component: ComponentType<Record<string, unknown>>;
}

interface RegistryPluginLike {
  id: string;
  serverId: string;
  invoke?: unknown;
  subscribe?: unknown;
  timelineRenderers?: ReadonlyArray<RendererEntry>;
  [key: string]: unknown;
}

type InstallationProvider = ComponentType<{
  plugin: unknown;
  children?: ReactNode;
  state?: unknown;
}>;

type HostInfo = { id: string; label: string };

type SnapshotGetter = () => readonly RegistryPluginLike[];

type BridgeSubscribe = (listener: () => void) => () => void;

/** Minimal shape of a React Fiber we traverse (all fields optional/unknown). */
interface FiberLike {
  type?: unknown;
  return?: unknown;
  memoizedProps?: unknown;
  memoizedState?: unknown;
  updateQueue?: unknown;
  [key: string]: unknown;
}

/** Minimal shape of a React hook node in the `memoizedState` linked list. */
interface HookLike {
  memoizedState?: unknown;
  queue?: unknown;
  next?: unknown;
}

const GENUI_PLUGIN_ID = "genui";
const GENUI_BLOCK_KIND = "genui-block";
const GENUI_BLOCK_VERSION = 1;

/** Bound the upward walk (cycle guard + cheap) — the provider/store are close. */
const MAX_FIBER_DEPTH = 64;
/** Bound the per-fiber hook-chain / stores scan. */
const MAX_HOOK_SCAN = 64;

/** Backoff polling used only when we can read snapshots but genui is absent. */
const GENUI_POLL_DEFAULT_BASE_MS = 500;
const GENUI_POLL_DEFAULT_MAX_MS = 8000;
/** Stop polling after this many attempts per active lease session (genui may be uninstalled). */
export const MAX_POLL_ATTEMPTS = 15;

/* -------------------------------------------------------------------------- */
/* Shape checks                                                               */
/* -------------------------------------------------------------------------- */

/** True when `value` looks like a live Paseo plugin installation. */
export function isPluginInstallationLike(value: unknown): value is RegistryPluginLike {
  if (value == null || typeof value !== "object") return false;
  const x = value as Record<string, unknown>;
  return (
    typeof x.id === "string" &&
    typeof x.serverId === "string" &&
    typeof x.invoke === "function" &&
    typeof x.subscribe === "function" &&
    Array.isArray(x.timelineRenderers)
  );
}

/**
 * Pull the React Fiber off a mounted host node.
 * - React Native (Fabric / Paper): the instance carries an internal handle that
 *   IS the fiber.
 * - Web / Electron (React DOM 19): an own property keyed `__reactFiber$<rand>`.
 *   It can be non-enumerable, so we scan own property NAMES, not `Object.keys`.
 */
export function extractFiber(node: unknown): FiberLike | null {
  if (node == null) return null;
  if (typeof node !== "object" && typeof node !== "function") return null;
  const obj = node as Record<string, unknown>;

  const rnKeys = [
    "__internalInstanceHandle",
    "_internalInstanceHandle",
    "_internalFiberInstanceHandleDEV",
  ];
  for (const key of rnKeys) {
    const handle = obj[key];
    if (handle != null && (typeof handle === "object" || typeof handle === "function")) {
      return handle as FiberLike;
    }
  }

  try {
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (key.indexOf("__reactFiber$") === 0) {
        const fiber = obj[key];
        if (fiber != null && typeof fiber === "object") return fiber as FiberLike;
      }
    }
  } catch {
    // Exotic host objects can reject own-name enumeration; degrade to null.
  }
  return null;
}

interface SnapshotCarrier {
  getSnapshot: SnapshotGetter;
  subscribe: BridgeSubscribe | null;
}

/**
 * Read a `getSnapshot` and optional `subscribe` off the same store instance /
 * hook state carrier, if present.
 */
function readSnapshotCarrier(state: unknown): SnapshotCarrier | null {
  if (state == null) return null;
  const toCarrier = (candidate: { getSnapshot?: unknown; subscribe?: unknown }): SnapshotCarrier | null => {
    if (typeof candidate.getSnapshot !== "function") return null;
    return {
      getSnapshot: candidate.getSnapshot as SnapshotGetter,
      subscribe: typeof candidate.subscribe === "function"
        ? (candidate.subscribe as BridgeSubscribe)
        : null,
    };
  };
  // Shape A: the object itself is `{ getSnapshot, subscribe?, value }`.
  const direct = toCarrier(state as { getSnapshot?: unknown; subscribe?: unknown });
  if (direct != null) return direct;
  // Shape B: an array like `[inst]` whose entry carries `getSnapshot`.
  if (Array.isArray(state)) {
    for (const entry of state) {
      if (entry == null) continue;
      const carrier = toCarrier(entry as { getSnapshot?: unknown; subscribe?: unknown });
      if (carrier != null) return carrier;
    }
  }
  return null;
}

/** Call a candidate `getSnapshot` once and confirm it yields installations. */
function isValidSnapshotGetter(fn: SnapshotGetter): boolean {
  try {
    const value = fn();
    return Array.isArray(value) && value.some(isPluginInstallationLike);
  } catch {
    return false;
  }
}

/**
 * Find the plugin-registry `getSnapshot` reachable from one fiber:
 *  1. React 19 `useSyncExternalStore` store instances on `updateQueue.stores`.
 *  2. the hook linked list (`memoizedState` -> `next`), checking both
 *     `hook.memoizedState` and `hook.queue` for a `getSnapshot`.
 * Only a `getSnapshot` that actually returns an installation list is accepted.
 */
function findSnapshotCarrierOnFiber(fiber: FiberLike): SnapshotCarrier | null {
  const queue = fiber.updateQueue as { stores?: unknown } | null | undefined;
  const stores = queue?.stores;
  if (Array.isArray(stores)) {
    for (const store of stores) {
      const carrier = readSnapshotCarrier(store);
      if (carrier != null && isValidSnapshotGetter(carrier.getSnapshot)) return carrier;
    }
  }

  let hook = fiber.memoizedState as HookLike | null | undefined;
  let scanned = 0;
  while (hook != null && typeof hook === "object" && scanned < MAX_HOOK_SCAN) {
    const fromState = readSnapshotCarrier(hook.memoizedState);
    if (fromState != null && isValidSnapshotGetter(fromState.getSnapshot)) return fromState;
    const fromQueue = readSnapshotCarrier(hook.queue);
    if (fromQueue != null && isValidSnapshotGetter(fromQueue.getSnapshot)) return fromQueue;
    hook = hook.next as HookLike | null | undefined;
    scanned += 1;
  }
  return null;
}

export function findSnapshotOnFiber(fiber: FiberLike): SnapshotGetter | null {
  return findSnapshotCarrierOnFiber(fiber)?.getSnapshot ?? null;
}

export interface FiberBridgeFindings {
  provider: InstallationProvider | null;
  getSnapshot: SnapshotGetter | null;
  subscribe: BridgeSubscribe | null;
}

/**
 * Walk upward from `startFiber` collecting the outermost `PluginInstallationProvider`
 * component and the registry `getSnapshot`. The host nests three function components
 * (`o` -> `l` -> `PluginInstallationProvider`) with the same `plugin` prop separated
 * by Context providers, so keep overwriting `provider` for every ancestor that shares
 * the first seen `anchorPlugin` across the full depth-bounded walk.
 */
export function walkFiberForBridge(startFiber: FiberLike | null): FiberBridgeFindings {
  let provider: InstallationProvider | null = null;
  let anchorPlugin: unknown = null;
  let getSnapshot: SnapshotGetter | null = null;
  let subscribe: BridgeSubscribe | null = null;
  let node = startFiber;
  let depth = 0;
  while (node != null && depth < MAX_FIBER_DEPTH) {
    if (typeof node.type === "function") {
      const props = node.memoizedProps as { plugin?: unknown } | null | undefined;
      const plugin = props?.plugin;
      if (isPluginInstallationLike(plugin)) {
        if (anchorPlugin == null) {
          anchorPlugin = plugin;
          provider = node.type as InstallationProvider;
        } else if (plugin === anchorPlugin) {
          provider = node.type as InstallationProvider;
        }
      }
    }
    if (getSnapshot == null || subscribe == null) {
      const carrier = findSnapshotCarrierOnFiber(node);
      if (carrier != null) {
        if (getSnapshot == null) {
          getSnapshot = carrier.getSnapshot;
          if (subscribe == null && carrier.subscribe != null) subscribe = carrier.subscribe;
        } else if (
          subscribe == null
          && carrier.getSnapshot === getSnapshot
          && carrier.subscribe != null
        ) {
          subscribe = carrier.subscribe;
        }
      }
    }
    node = (node.return ?? null) as FiberLike | null;
    depth += 1;
  }
  return { provider, getSnapshot, subscribe };
}

/* -------------------------------------------------------------------------- */
/* Module-level bridge cache + subscriber (factory closure, no ES6 class)      */
/* -------------------------------------------------------------------------- */

interface BridgeCache {
  provider: InstallationProvider | null;
  getSnapshot: SnapshotGetter | null;
  subscribe: BridgeSubscribe | null;
}

function createBridgeStore() {
  let provider: InstallationProvider | null = null;
  let getSnapshot: SnapshotGetter | null = null;
  let subscribeFn: BridgeSubscribe | null = null;
  let version = 0;
  const listeners = new Set<() => void>();

  function emit(): void {
    version += 1;
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // A dead listener must not block the rest.
      }
    }
  }
  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  function getVersion(): number {
    return version;
  }
  function read(): BridgeCache {
    return { provider, getSnapshot, subscribe: subscribeFn };
  }
  function update(next: Partial<BridgeCache>): void {
    let changed = false;
    if (next.provider != null && next.provider !== provider) {
      provider = next.provider;
      changed = true;
    }
    if (next.getSnapshot != null && next.getSnapshot !== getSnapshot) {
      getSnapshot = next.getSnapshot;
      changed = true;
    }
    if (next.subscribe != null && next.subscribe !== subscribeFn) {
      subscribeFn = next.subscribe;
      changed = true;
    }
    if (changed) emit();
  }
  function reset(): void {
    provider = null;
    getSnapshot = null;
    subscribeFn = null;
    emit();
  }
  /** Notify listeners even when no cached value changed (polling tick). */
  function notify(): void {
    emit();
  }
  return { subscribe, getVersion, read, update, reset, notify };
}

const bridgeStore = createBridgeStore();

/** Test/inspection helper: current cached bridge pieces. */
export function readBridgeCache(): BridgeCache {
  return bridgeStore.read();
}

/** Test helper: drop cached discoveries (keeps subscribers intact). */
export function resetBridgeCache(): void {
  bridgeStore.reset();
}

/** Test/inspection helper: subscribe to bridge-cache version changes. */
export function subscribeBridgeCache(listener: () => void): () => void {
  return bridgeStore.subscribe(listener);
}

/** Test/inspection helper: cache version (bumps only when a value changes). */
export function getBridgeCacheVersion(): number {
  return bridgeStore.getVersion();
}

/**
 * Ref callback for the outermost `<View>` of bubbles that render genui blocks.
 * Walking the mounted bubble catches the host `Provider` + registry snapshot
 * ahead of (or alongside) the first genui render.
 */
export function captureHostBridge(node: unknown): void {
  if (node == null) return; // unmount callback: nothing to capture.
  const cached = bridgeStore.read();
  // Short-circuit once all three pieces are known: skip Fiber extraction and
  // the upward walk entirely. A missing `subscribe` is backfilled on a later
  // capture rather than leaving the block on polling forever.
  if (cached.provider != null && cached.getSnapshot != null && cached.subscribe != null) return;
  const missingProviderOrSnapshot = cached.provider == null || cached.getSnapshot == null;
  guard(
    "genui captureHostBridge",
    () => {
      const findings = walkFiberForBridge(extractFiber(node));
      const update: Partial<BridgeCache> = {};
      if (missingProviderOrSnapshot) {
        if (findings.provider != null) update.provider = findings.provider;
        if (findings.getSnapshot != null) update.getSnapshot = findings.getSnapshot;
      }
      if (findings.subscribe != null) update.subscribe = findings.subscribe;
      // update() only bumps the version (and notifies subscribers) when a value
      // actually changed, so repeated captures are cheap and non-chatty.
      bridgeStore.update(update);
    },
    undefined,
  );
}

/* -------------------------------------------------------------------------- */
/* Shared singleton backoff poller (ref-counted across unresolved blocks)      */
/* -------------------------------------------------------------------------- */

let genuiPollBaseMs = GENUI_POLL_DEFAULT_BASE_MS;
let genuiPollMaxMs = GENUI_POLL_DEFAULT_MAX_MS;
let genuiPollRefs = 0;
let genuiPollDelayMs = GENUI_POLL_DEFAULT_BASE_MS;
let genuiPollTicks = 0;
let genuiPollTimer: ReturnType<typeof setTimeout> | null = null;

function initialPollDelay(): number {
  return Math.min(genuiPollBaseMs, genuiPollMaxMs);
}

function scheduleGenuiPoll(): void {
  if (genuiPollRefs <= 0 || genuiPollTicks >= MAX_POLL_ATTEMPTS) return;
  if (genuiPollTimer !== null) clearTimeout(genuiPollTimer);
  genuiPollTimer = setTimeout(() => {
    genuiPollTimer = null;
    if (genuiPollRefs <= 0 || genuiPollTicks >= MAX_POLL_ATTEMPTS) return;
    genuiPollTicks += 1;
    // Poke every block so they re-resolve getSnapshot() even though the cached
    // provider/getSnapshot values themselves did not change.
    bridgeStore.notify();
    genuiPollDelayMs = Math.min(genuiPollDelayMs * 2, genuiPollMaxMs);
    scheduleGenuiPoll();
  }, genuiPollDelayMs);
}

function acquireGenuiPoll(): () => void {
  genuiPollRefs += 1;
  if (genuiPollRefs === 1) {
    genuiPollTicks = 0;
    genuiPollDelayMs = initialPollDelay();
    scheduleGenuiPoll();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    genuiPollRefs = Math.max(0, genuiPollRefs - 1);
    if (genuiPollRefs === 0) {
      if (genuiPollTimer !== null) {
        clearTimeout(genuiPollTimer);
        genuiPollTimer = null;
      }
      genuiPollTicks = 0;
      genuiPollDelayMs = initialPollDelay();
    }
  };
}

/** Test hook: shorten poll timings (defaults stay 500ms base / 8000ms cap). */
export function configureGenuiPollForTests(options: { baseMs?: number; maxMs?: number }): void {
  if (typeof options.baseMs === "number") genuiPollBaseMs = options.baseMs;
  if (typeof options.maxMs === "number") genuiPollMaxMs = options.maxMs;
  if (genuiPollRefs === 0) {
    genuiPollTicks = 0;
    genuiPollDelayMs = initialPollDelay();
  } else if (genuiPollDelayMs > genuiPollMaxMs) {
    genuiPollDelayMs = genuiPollMaxMs;
  }
}

/** Test hook: current poller refcount, next delay, and tick count. */
export function getGenuiPollState(): { refs: number; delayMs: number; ticks: number } {
  return { refs: genuiPollRefs, delayMs: genuiPollDelayMs, ticks: genuiPollTicks };
}

/** Test hook: acquire one poller lease (returns its release). */
export function acquireGenuiPollForTests(): () => void {
  return acquireGenuiPoll();
}

/**
 * Pure decision used by the block: poll only when snapshots are readable, the
 * bridge is unresolved, and the host exposes no real subscribe.
 */
export function shouldPollGenuiBridge(cache: BridgeCache, found: boolean): boolean {
  return !found
    && cache.provider != null
    && cache.getSnapshot != null
    && typeof cache.subscribe !== "function";
}

/* -------------------------------------------------------------------------- */
/* Resolve + render a genui block                                             */
/* -------------------------------------------------------------------------- */

export interface GenuiBridgeTarget {
  installation: RegistryPluginLike;
  Provider: InstallationProvider;
  Renderer: ComponentType<Record<string, unknown>>;
  schema?: { safeParse(value: unknown): { success: boolean; data?: unknown } };
}

/**
 * Resolve the genui installation for `serverId` and its `genui-block` renderer,
 * pairing it with the discovered `Provider`. Returns null (=> FallbackCode) when
 * anything is missing, so a host without genui degrades gracefully.
 */
export function resolveGenuiBridge(
  provider: InstallationProvider | null,
  getSnapshot: SnapshotGetter | null,
  serverId: string,
): GenuiBridgeTarget | null {
  if (provider == null || getSnapshot == null) return null;

  let snapshot: readonly RegistryPluginLike[];
  try {
    snapshot = getSnapshot();
  } catch {
    return null;
  }
  if (!Array.isArray(snapshot)) return null;

  const installation = snapshot.find(
    (p) => p != null && p.id === GENUI_PLUGIN_ID && p.serverId === serverId,
  );
  if (installation == null) return null;
  const renderersRaw = installation.timelineRenderers;
  if (renderersRaw == null || !Array.isArray(renderersRaw)) return null;
  const renderers = renderersRaw as ReadonlyArray<RendererEntry>;

  const renderer = renderers.find(
    (r) => r != null && r.kind === GENUI_BLOCK_KIND && r.version === GENUI_BLOCK_VERSION,
  );
  if (renderer == null || typeof renderer.Component !== "function") return null;

  return {
    installation,
    Provider: provider,
    Renderer: renderer.Component,
    ...(renderer.schema != null ? { schema: renderer.schema } : {}),
  };
}

type BlockSegment = Extract<BubbleSegment, { kind: "block" }>;

interface Props {
  segment: BlockSegment;
  agentId: string;
  host: HostInfo;
  messageId?: string;
  theme: PluginTheme;
  layout: { compact: boolean; platform: "ios" | "android" | "web" };
  timestamp: Date;
  playAudio: ((dataUrl: string) => Promise<void>) | null;
}

/** The `data` payload handed to genui's renderer schema. */
export function buildGenuiData(segment: BlockSegment, messageId?: string): Record<string, unknown> {
  return {
    language: segment.language,
    code: segment.code,
    complete: segment.complete,
    fenceIndex: segment.fenceIndex,
    ...(messageId != null && messageId !== "" ? { messageId } : {}),
  };
}

/**
 * Run the renderer's schema (when present). Returns the parsed payload, the raw
 * data when there is no schema, or null when the schema rejects (=> FallbackCode).
 */
export function prepareGenuiPayload(
  bridge: GenuiBridgeTarget,
  data: Record<string, unknown>,
): Record<string, unknown> | null {
  if (bridge.schema != null) {
    const parsed = bridge.schema.safeParse(data);
    if (!parsed.success) return null;
    return (parsed.data ?? data) as Record<string, unknown>;
  }
  return data;
}

/**
 * Props for genui's timeline renderer, matching Paseo's `PluginTimelineItemView`
 * contract (`agentId`, `theme`, `host`, `layout`, `timestamp`, `item`,
 * `playAudio`). The full `host` ({ id, label }) is passed through verbatim.
 */
export function buildRendererProps(
  props: Props,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    agentId: props.agentId,
    theme: props.theme,
    host: props.host,
    layout: props.layout,
    timestamp: props.timestamp,
    playAudio: props.playAudio,
    item: {
      type: "plugin",
      kind: GENUI_BLOCK_KIND,
      version: GENUI_BLOCK_VERSION,
      data: payload,
    },
  };
}

function FallbackCode({ segment, theme }: { segment: BlockSegment; theme: PluginTheme }) {
  return (
    <View style={{ marginVertical: 4, width: "100%", alignSelf: "stretch", minWidth: 0 }}>
      <Markdown>{`\`\`\`${segment.language}\n${segment.code}\n\`\`\``}</Markdown>
      {!segment.complete ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>…</Text>
      ) : null}
    </View>
  );
}

function GenuiBlockInner(props: Props) {
  // Re-resolve whenever the bridge cache is populated (provider/snapshot found).
  useSyncExternalStore(bridgeStore.subscribe, bridgeStore.getVersion, bridgeStore.getVersion);
  const cache = bridgeStore.read();
  const bridge = resolveGenuiBridge(cache.provider, cache.getSnapshot, props.host.id);

  const [, forceRefresh] = useState(0);
  const found = bridge != null;
  const cacheSubscribe = cache.subscribe;

  // Real subscription when the host store exposes one: keep it for the whole
  // mounted lifetime (even once resolved) so disabling/uninstalling genui
  // re-resolves and falls back to FallbackCode instead of going stale.
  useEffect(() => {
    if (typeof cacheSubscribe !== "function") return undefined;
    let off: unknown;
    try {
      off = cacheSubscribe(() => forceRefresh((n) => n + 1));
    } catch {
      return undefined;
    }
    if (typeof off !== "function") return undefined;
    return () => {
      try {
        (off as () => void)();
      } catch {
        // A throwing unsubscribe must not crash the bubble.
      }
    };
  }, [cacheSubscribe]);

  // Shared singleton backoff poller when snapshots are readable but the host
  // exposes no subscribe and genui has not shown up yet.
  const shouldPoll = shouldPollGenuiBridge(cache, found);
  useEffect(() => {
    if (!shouldPoll) return undefined;
    return acquireGenuiPoll();
  }, [shouldPoll]);

  if (bridge == null) return <FallbackCode segment={props.segment} theme={props.theme} />;

  const data = buildGenuiData(props.segment, props.messageId);
  const payload = prepareGenuiPayload(bridge, data);
  if (payload == null) return <FallbackCode segment={props.segment} theme={props.theme} />;

  const rendererProps = buildRendererProps(props, payload);
  return createElement(
    bridge.Provider,
    { plugin: bridge.installation },
    createElement(bridge.Renderer, rendererProps),
  );
}

export const GenuiBubbleBlock = withPluginBoundary<Props>(
  "dsh-chat-bubble-genui-block",
  GenuiBlockInner,
  (props) => <FallbackCode segment={props.segment} theme={props.theme} />,
  {
    // A streaming block grows its code and eventually flips to complete; either
    // change retries a transient render error instead of pinning FallbackCode.
    resetKey: (props) => `${props.segment.fenceIndex}:${props.segment.complete ? 1 : 0}:${props.segment.code.length}`,
  },
);
