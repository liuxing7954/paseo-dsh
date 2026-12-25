import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  TIMELINE_STYLE_DEFAULTS,
  timelineStyleSettings,
  type TimelineStyleValues,
} from "../shared/settings";
import { report } from "./guard";

/**
 * Shared live copy of the timeline presentation settings.
 *
 * The transformer registrations live outside React, so they subscribe here to
 * attach or detach immediately when the master switch or provider scope
 * changes. Every row also reads the same store so toggles apply in place
 * without waiting for a reload.
 */
let currentStyle: TimelineStyleValues = TIMELINE_STYLE_DEFAULTS;
let styleLocked = false;
let lastRevision: string | null = null;
const styleListeners = new Set<() => void>();

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function sameTimelineStyle(left: TimelineStyleValues, right: TimelineStyleValues): boolean {
  return left.enabled === right.enabled
    && left.subagentCards === right.subagentCards
    && left.chatBubbles === right.chatBubbles
    && left.providerMode === right.providerMode
    && sameStringList(left.enabledProviders, right.enabledProviders)
    && left.rowMarginY === right.rowMarginY
    && left.toolRowPaddingY === right.toolRowPaddingY
    && left.toolRowMinHeight === right.toolRowMinHeight
    && left.toolRowGap === right.toolRowGap
    && left.commandMaxHeightRatio === right.commandMaxHeightRatio
    && left.commandMinHeight === right.commandMinHeight;
}

function notifyTimelineStyle(): void {
  for (const listener of styleListeners) {
    try {
      listener();
    } catch (error) {
      report("timeline style listener", error);
    }
  }
}

export function getTimelineStyle(): TimelineStyleValues {
  return currentStyle;
}

export function subscribeTimelineStyle(listener: () => void): () => void {
  styleListeners.add(listener);
  return () => {
    styleListeners.delete(listener);
  };
}

/** Apply an explicit change saved from the settings screen and notify every listener. */
export function applyTimelineStyle(values: TimelineStyleValues, revision?: string): void {
  styleLocked = true;
  if (revision !== undefined) lastRevision = revision;
  if (sameTimelineStyle(currentStyle, values)) return;
  currentStyle = values;
  notifyTimelineStyle();
}

/**
 * Apply a value read asynchronously from storage. It never overwrites an
 * explicit change the user already saved in this session unless a newer
 * revision arrives from the host store.
 */
export function applyStoredTimelineStyle(values: TimelineStyleValues, revision?: string): void {
  if (revision !== undefined) {
    if (revision === lastRevision) return;
    lastRevision = revision;
  } else if (styleLocked) {
    return;
  }
  if (sameTimelineStyle(currentStyle, values)) return;
  currentStyle = values;
  notifyTimelineStyle();
}

/**
 * Read the persisted timeline style once when the plugin loads so the master
 * switch and provider scope are known before any timeline row mounts.
 */
export function bootstrapTimelineStyle(client: PluginClientContext): void {
  if (typeof client.rpc !== "function") return;
  void Promise.resolve()
    .then(() => client.rpc(settingsRpc(timelineStyleSettings.id).read, {}))
    .then((state) => {
      if (state.status !== "ready") return;
      const parsed = timelineStyleSettings.schema.safeParse(state.values);
      if (parsed.success) applyStoredTimelineStyle(parsed.data, state.revision);
    })
    .catch((error) => {
      report("timeline style settings", error);
    });
}
