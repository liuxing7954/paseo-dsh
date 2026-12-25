import type {
  PluginAgentPanelProps,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import type { SubagentInfo, SubagentStatus } from "../shared/subagents-api";
import { report } from "./guard";
import { translateForLabel } from "./i18n";
import { messages } from "./messages";

export const SUBAGENT_PANEL_ID = "dsh-subagents";
export const SUBAGENT_PANEL_QUALIFIED_ID = "dsh-paseo/dsh-subagents";

export type SubagentPanelFilter = "all" | "running" | "failed";

export interface OpenSubagentPanelTarget {
  subagentId?: string;
  callId?: string;
}

export interface SubagentPanelRouteParams extends OpenSubagentPanelTarget {
  agentId?: string;
}

export type SubagentTheme = PluginAgentPanelProps<SubagentPanelRouteParams>["theme"];

export function statusColor(status: SubagentStatus, theme: SubagentTheme): string {
  switch (status) {
    case "completed":
      return theme.colors.statusSuccess;
    case "failed":
      return theme.colors.statusDanger;
    case "canceled":
      return theme.colors.statusWarning;
    default:
      return theme.colors.accent;
  }
}

export function statusLabelKey(status: SubagentStatus) {
  switch (status) {
    case "completed":
      return "timeline.subagentCard.statusCompleted" as const;
    case "failed":
      return "timeline.subagentCard.statusFailed" as const;
    case "canceled":
      return "timeline.subagentCard.statusCanceled" as const;
    default:
      return "timeline.subagentCard.statusRunning" as const;
  }
}

/** Format reasoning effort level into a localized label. */
export function formatEffortLabel(
  effort: string | null | undefined,
  t: (key: string) => string,
): string {
  const normalized = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  switch (normalized) {
    case "":
      return t("timeline.subagentPanel.effortDefault");
    case "off":
      return t("timeline.subagentPanel.effortOff");
    case "low":
      return t("timeline.subagentPanel.effortLow");
    case "medium":
      return t("timeline.subagentPanel.effortMedium");
    case "high":
      return t("timeline.subagentPanel.effortHigh");
    case "max":
      return t("timeline.subagentPanel.effortMax");
    case "xhigh":
      return t("timeline.subagentPanel.effortXhigh");
    default:
      return (effort as string).trim();
  }
}

export function formatModelLabel(
  model: string | null | undefined,
  t: (key: string) => string,
): string {
  const trimmed = typeof model === "string" ? model.trim() : "";
  return trimmed !== "" ? trimmed : t("timeline.subagentPanel.modelDefault");
}

/** Parse an ISO timestamp safely; returns `0` when missing or invalid. */
export function parseTimestampMs(iso: string | null | undefined): number {
  if (typeof iso !== "string" || iso === "") return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function activityTimestamp(info: SubagentInfo): number {
  return Math.max(parseTimestampMs(info.updatedAt), parseTimestampMs(info.createdAt));
}

/**
 * Filter, search, and sort sub-agents for the aggregate panel.
 * Running sub-agents always sort first, followed by most recently active.
 */
export function filterAndSortSubagents(
  list: readonly SubagentInfo[],
  filter: SubagentPanelFilter,
  search: string,
): SubagentInfo[] {
  const query = search.trim().toLowerCase();
  const filtered = list.filter((info) => {
    if (filter === "running" && info.status !== "running") return false;
    if (filter === "failed" && info.status !== "failed") return false;
    if (query === "") return true;
    const fields = [
      info.title,
      info.description ?? "",
      info.model ?? "",
      info.activity ?? "",
      info.lastOutput ?? "",
      info.subagentId,
      info.toolCallId ?? "",
    ];
    return fields.some((value) => value.toLowerCase().includes(query));
  });

  return filtered.sort((left, right) => {
    const leftRunning = left.status === "running" ? 1 : 0;
    const rightRunning = right.status === "running" ? 1 : 0;
    if (leftRunning !== rightRunning) return rightRunning - leftRunning;

    const activityDiff = activityTimestamp(right) - activityTimestamp(left);
    if (activityDiff !== 0) return activityDiff;

    const createdDiff = parseTimestampMs(right.createdAt) - parseTimestampMs(left.createdAt);
    if (createdDiff !== 0) return createdDiff;

    return left.subagentId.localeCompare(right.subagentId);
  });
}

/**
 * Resolve which sub-agent should be selected from incoming panel params or
 * current local selection. Prefers `subagentId`, then `callId` matched against
 * `toolCallId`, then `selectedId` if still present in `list`.
 */
export function resolvePanelSelection(
  list: readonly SubagentInfo[],
  params: OpenSubagentPanelTarget,
  selectedId: string | null,
): string | null {
  if (typeof params.subagentId === "string" && params.subagentId !== "") {
    const byId = list.find((item) => item.subagentId === params.subagentId);
    if (byId !== undefined) return byId.subagentId;
  }
  if (typeof params.callId === "string" && params.callId !== "") {
    const byCall = list.find((item) => item.toolCallId !== null && item.toolCallId === params.callId);
    if (byCall !== undefined) return byCall.subagentId;
  }
  if (selectedId !== null && selectedId !== "") {
    const current = list.find((item) => item.subagentId === selectedId);
    if (current !== undefined) return current.subagentId;
  }
  return null;
}

export function buildPanelParams(
  parentAgentId: string,
  target: OpenSubagentPanelTarget,
): Record<string, string> {
  const params: Record<string, string> = { agentId: parentAgentId };
  if (typeof target.subagentId === "string" && target.subagentId !== "") {
    params.subagentId = target.subagentId;
  }
  if (typeof target.callId === "string" && target.callId !== "") {
    params.callId = target.callId;
  }
  return params;
}

/**
 * Open the aggregate sub-agent panel with the required `agentId` param.
 * Uses the qualified plugin panel id first (`dsh-paseo/dsh-subagents`) and
 * falls back from `beside` to `focused` placement, then bare id.
 */
export function openPanelWithFallback(
  layout: Pick<PluginWorkspaceLayout, "open">,
  parentAgentId: string,
  target: OpenSubagentPanelTarget,
): boolean {
  const trimmedParent = typeof parentAgentId === "string" ? parentAgentId.trim() : "";
  if (trimmedParent === "") return false;
  const params = buildPanelParams(trimmedParent, target);
  const attempts: ReadonlyArray<{ panelId: string; placement: { type: "beside" } | { type: "focused" } }> = [
    { panelId: SUBAGENT_PANEL_QUALIFIED_ID, placement: { type: "beside" } },
    { panelId: SUBAGENT_PANEL_QUALIFIED_ID, placement: { type: "focused" } },
    { panelId: SUBAGENT_PANEL_ID, placement: { type: "beside" } },
    { panelId: SUBAGENT_PANEL_ID, placement: { type: "focused" } },
  ];
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      layout.open(
        { panelId: attempt.panelId, params },
        { placement: attempt.placement, intent: "reveal" },
      );
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  report("open subagent panel", lastError);
  return false;
}

/** Open Paseo's native single sub-agent session sheet only on explicit user action. */
export function openNativeSubagentPanel(
  layout: Pick<PluginWorkspaceLayout, "open">,
  info: Pick<SubagentInfo, "parentAgentId" | "subagentId">,
): boolean {
  const params = {
    parentAgentId: info.parentAgentId,
    subagentId: info.subagentId,
  };
  try {
    layout.open(
      { panelId: "paseo/subagent", params },
      { placement: { type: "beside" }, intent: "reveal" },
    );
    return true;
  } catch {
    try {
      layout.open(
        { panelId: "paseo/subagent", params },
        { placement: { type: "focused" }, intent: "reveal" },
      );
      return true;
    } catch (error) {
      report("open native subagent panel", error);
      return false;
    }
  }
}

export function panelTitleLabel() {
  if (Platform.OS === "web") return messages.message("timeline.subagentPanel.title");
  return translateForLabel("timeline.subagentPanel.title");
}
