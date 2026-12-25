import {
  createElement,
  useCallback,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { withPluginBoundary } from "./guard";
import type { BubbleSegment } from "./chat-bubble-segments";

/**
 * Hosts a Generative UI (`genui`) block inside an assistant bubble by running
 * genui's own registered timeline renderer under genui's own
 * `PluginInstallationProvider`.
 *
 * Paseo's public client SDK does not export a cross-plugin renderer host, and
 * genui's renderer needs `useRpc` / `usePaseo` / `QueryClientProvider` bound to
 * genui's installation rather than ours. On Paseo's desktop client the Metro
 * runtime exposes `__r`, so we resolve `pluginRegistry` and
 * `PluginInstallationProvider` from it behind runtime shape checks. Wherever
 * either is unavailable (mobile Hermes, a future Paseo build, or genui not
 * installed / still loading) the block degrades to readable Markdown/code
 * inside the bubble instead of breaking or showing a raw fence unparsed.
 */

interface RegistryPluginLike {
  id: string;
  serverId: string;
  timelineRenderers?: ReadonlyArray<{
    kind: string;
    version: number;
    schema?: { safeParse(value: unknown): { success: boolean; data?: unknown } };
    Component: ComponentType<Record<string, unknown>>;
  }>;
  timelineTransformers?: unknown;
  [key: string]: unknown;
}

interface RegistryLike {
  getSnapshot(): readonly RegistryPluginLike[];
  subscribe(listener: () => void): () => void;
}

type InstallationProvider = ComponentType<{ plugin: unknown; children: ReactNode }>;

const GENUI_PLUGIN_ID = "genui";
const GENUI_BLOCK_KIND = "genui-block";
const GENUI_BLOCK_VERSION = 1;

function metroRequire(moduleId: number): unknown {
  try {
    const req = (globalThis as { __r?: (id: number) => unknown }).__r;
    return typeof req === "function" ? req(moduleId) : null;
  } catch {
    return null;
  }
}

let cachedRegistry: RegistryLike | null | undefined;
let cachedProvider: InstallationProvider | null | undefined;

function resolveRegistry(): RegistryLike | null {
  if (cachedRegistry !== undefined) return cachedRegistry;
  const mod = metroRequire(737) as { pluginRegistry?: unknown } | null;
  const reg = mod?.pluginRegistry as RegistryLike | undefined;
  if (reg && typeof reg.getSnapshot === "function" && typeof reg.subscribe === "function") {
    cachedRegistry = reg;
    return reg;
  }
  // Not cached as missing when module not loaded yet: retry next lookup.
  return null;
}

function resolveInstallationProvider(): InstallationProvider | null {
  if (cachedProvider !== undefined) return cachedProvider;
  const mod = metroRequire(2141) as { PluginInstallationProvider?: unknown } | null;
  if (mod && typeof mod.PluginInstallationProvider === "function") {
    cachedProvider = mod.PluginInstallationProvider as InstallationProvider;
    return cachedProvider;
  }
  return null;
}

export interface GenuiBridgeTarget {
  installation: RegistryPluginLike;
  Provider: InstallationProvider;
  Renderer: ComponentType<Record<string, unknown>>;
  schema?: { safeParse(value: unknown): { success: boolean; data?: unknown } };
}

export function findGenuiBridge(serverId: string): GenuiBridgeTarget | null {
  const registry = resolveRegistry();
  const Provider = resolveInstallationProvider();
  if (!registry || !Provider) return null;
  let snapshot: readonly RegistryPluginLike[];
  try {
    snapshot = registry.getSnapshot();
  } catch {
    return null;
  }
  const installation = snapshot.find((p) => p.id === GENUI_PLUGIN_ID && p.serverId === serverId);
  if (!installation || !Array.isArray(installation.timelineRenderers)) return null;
  const renderer = installation.timelineRenderers.find(
    (r) => r.kind === GENUI_BLOCK_KIND && r.version === GENUI_BLOCK_VERSION,
  );
  if (!renderer || typeof renderer.Component !== "function") return null;
  return {
    installation,
    Provider,
    Renderer: renderer.Component,
    ...(renderer.schema ? { schema: renderer.schema } : {}),
  };
}

export function useGenuiBridge(serverId: string): GenuiBridgeTarget | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      const registry = resolveRegistry();
      return registry ? registry.subscribe(listener) : () => {};
    },
    [],
  );
  // Re-read on registry publish and on re-render; cheap array find.
  useSyncExternalStore(subscribe, () => resolveRegistry()?.getSnapshot());
  return findGenuiBridge(serverId);
}

interface Props {
  segment: Extract<BubbleSegment, { kind: "block" }>;
  agentId: string;
  serverId: string;
  messageId?: string;
  theme: PluginTheme;
  layout: { compact: boolean; platform: "ios" | "android" | "web" };
  timestamp: Date;
  playAudio: ((dataUrl: string) => Promise<void>) | null;
}

function FallbackCode({ segment, theme }: { segment: Props["segment"]; theme: PluginTheme }) {
  return (
    <View style={{ marginVertical: 4 }}>
      <Markdown>{`\`\`\`${segment.language}\n${segment.code}\n\`\`\``}</Markdown>
      {!segment.complete ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>…</Text>
      ) : null}
    </View>
  );
}

function GenuiBlockInner(props: Props) {
  const bridge = useGenuiBridge(props.serverId);
  if (!bridge) return <FallbackCode segment={props.segment} theme={props.theme} />;

  const data = {
    language: props.segment.language,
    code: props.segment.code,
    complete: props.segment.complete,
    fenceIndex: props.segment.fenceIndex,
    ...(props.messageId ? { messageId: props.messageId } : {}),
  };
  if (bridge.schema) {
    const parsed = bridge.schema.safeParse(data);
    if (!parsed.success) return <FallbackCode segment={props.segment} theme={props.theme} />;
    return (
      <bridge.Provider plugin={bridge.installation}>
        {createElement(bridge.Renderer, {
          agentId: props.agentId,
          theme: props.theme,
          host: { id: props.serverId, label: props.serverId },
          layout: props.layout,
          timestamp: props.timestamp,
          playAudio: props.playAudio,
          item: { type: "plugin", kind: GENUI_BLOCK_KIND, version: GENUI_BLOCK_VERSION, data: parsed.data },
        })}
      </bridge.Provider>
    );
  }

  return (
    <bridge.Provider plugin={bridge.installation}>
      {createElement(bridge.Renderer, {
        agentId: props.agentId,
        theme: props.theme,
        host: { id: props.serverId, label: props.serverId },
        layout: props.layout,
        timestamp: props.timestamp,
        playAudio: props.playAudio,
        item: { type: "plugin", kind: GENUI_BLOCK_KIND, version: GENUI_BLOCK_VERSION, data },
      })}
    </bridge.Provider>
  );
}

export const GenuiBubbleBlock = withPluginBoundary<Props>(
  "dsh-chat-bubble-genui-block",
  GenuiBlockInner,
  (props) => <FallbackCode segment={props.segment} theme={props.theme} />,
);
