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

/** Bounded light polling used only when we can read snapshots but genui is absent. */
const GENUI_POLL_INTERVAL_MS = 500;
const GENUI_POLL_MAX_TRIES = 10;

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

/** Read a `getSnapshot` function off a store instance / hook state, if present. */
function readGetSnapshot(state: unknown): SnapshotGetter | null {
  if (state == null) return null;
  // Shape A: the object itself is `{ getSnapshot, value }`.
  const direct = (state as { getSnapshot?: unknown }).getSnapshot;
  if (typeof direct === "function") return direct as SnapshotGetter;
  // Shape B: an array like `[inst]` whose entry carries `getSnapshot`.
  if (Array.isArray(state)) {
    for (const entry of state) {
      const gs = entry != null ? (entry as { getSnapshot?: unknown }).getSnapshot : undefined;
      if (typeof gs === "function") return gs as SnapshotGetter;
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
export function findSnapshotOnFiber(fiber: FiberLike): SnapshotGetter | null {
  const queue = fiber.updateQueue as { stores?: unknown } | null | undefined;
  const stores = queue?.stores;
  if (Array.isArray(stores)) {
    for (const store of stores) {
      const gs = readGetSnapshot(store);
      if (gs != null && isValidSnapshotGetter(gs)) return gs;
    }
  }

  let hook = fiber.memoizedState as HookLike | null | undefined;
  let scanned = 0;
  while (hook != null && typeof hook === "object" && scanned < MAX_HOOK_SCAN) {
    const fromState = readGetSnapshot(hook.memoizedState);
    if (fromState != null && isValidSnapshotGetter(fromState)) return fromState;
    const fromQueue = readGetSnapshot(hook.queue);
    if (fromQueue != null && isValidSnapshotGetter(fromQueue)) return fromQueue;
    hook = hook.next as HookLike | null | undefined;
    scanned += 1;
  }
  return null;
}

export interface FiberBridgeFindings {
  provider: InstallationProvider | null;
  getSnapshot: SnapshotGetter | null;
}

/**
 * Walk upward from `startFiber` collecting the `PluginInstallationProvider`
 * component (any ancestor function component rendered with an installation-like
 * `plugin` prop) and the registry `getSnapshot`. Stops early once both are found.
 */
export function walkFiberForBridge(startFiber: FiberLike | null): FiberBridgeFindings {
  let provider: InstallationProvider | null = null;
  let getSnapshot: SnapshotGetter | null = null;
  let node = startFiber;
  let depth = 0;
  while (node != null && depth < MAX_FIBER_DEPTH && (provider == null || getSnapshot == null)) {
    if (provider == null && typeof node.type === "function") {
      const props = node.memoizedProps as { plugin?: unknown } | null | undefined;
      if (props != null && isPluginInstallationLike(props.plugin)) {
        provider = node.type as InstallationProvider;
      }
    }
    if (getSnapshot == null) {
      const found = findSnapshotOnFiber(node);
      if (found != null) getSnapshot = found;
    }
    node = (node.return ?? null) as FiberLike | null;
    depth += 1;
  }
  return { provider, getSnapshot };
}

/* -------------------------------------------------------------------------- */
/* Module-level bridge cache + subscriber (factory closure, no ES6 class)      */
/* -------------------------------------------------------------------------- */

interface BridgeCache {
  provider: InstallationProvider | null;
  getSnapshot: SnapshotGetter | null;
}

function createBridgeStore() {
  let provider: InstallationProvider | null = null;
  let getSnapshot: SnapshotGetter | null = null;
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
    return { provider, getSnapshot };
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
    if (changed) emit();
  }
  function reset(): void {
    provider = null;
    getSnapshot = null;
    version += 1;
  }
  return { subscribe, getVersion, read, update, reset };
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
 * Ref callback for the bubble's outermost `<View>`. Fires for EVERY bubble (even
 * plain-text ones), so the provider + snapshot are cached before a `ui`/`app`
 * block ever renders — the first genui frame then draws immediately.
 */
export function captureHostBridge(node: unknown): void {
  if (node == null) return; // unmount callback: nothing to capture.
  guard(
    "genui captureHostBridge",
    () => {
      const findings = walkFiberForBridge(extractFiber(node));
      const update: Partial<BridgeCache> = {};
      if (findings.provider != null) update.provider = findings.provider;
      if (findings.getSnapshot != null) update.getSnapshot = findings.getSnapshot;
      // update() only bumps the version (and notifies subscribers) when a value
      // actually changed, so repeated captures are cheap and non-chatty.
      bridgeStore.update(update);
    },
    undefined,
  );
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

  // Bounded light polling when we can read snapshots but genui has not shown up
  // yet (e.g. still loading at startup). Each tick re-reads getSnapshot(); stops
  // as soon as it is found or after GENUI_POLL_MAX_TRIES, and clears on unmount.
  const found = bridge != null;
  const shouldPoll = !found && cache.provider != null && cache.getSnapshot != null;
  useEffect(() => {
    if (!shouldPoll) return undefined;
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      forceRefresh((n) => n + 1);
      if (tries >= GENUI_POLL_MAX_TRIES) clearInterval(timer);
    }, GENUI_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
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
);
