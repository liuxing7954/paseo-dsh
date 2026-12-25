import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useAgent, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { z } from "zod";
import type {
  SubagentChatTurn,
  SubagentInfo,
  SubagentStatus,
} from "../shared/subagents-api";
import { FailedRow, report, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import { messages } from "./messages";
import {
  formatSubagentDuration,
  resolveChatTurns,
  subagentStore,
} from "./subagent-card-store";

export const SUBAGENT_PANEL_ID = "dsh-subagents";
export const SUBAGENT_PANEL_QUALIFIED_ID = "dsh-paseo/dsh-subagents";

export const subagentPanelParamsSchema = z.object({
  subagentId: z.string().optional(),
  callId: z.string().optional(),
});

export type SubagentPanelParams = z.infer<typeof subagentPanelParamsSchema>;
export type SubagentPanelFilter = "all" | "running" | "failed";

export interface OpenSubagentPanelTarget {
  subagentId?: string;
  callId?: string;
}

type Theme = PluginAgentPanelProps<SubagentPanelParams>["theme"];

function statusColor(status: SubagentStatus, theme: Theme): string {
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

function statusLabelKey(status: SubagentStatus) {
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

function formatModelLabel(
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

/** Pick a Lucide icon name from a tool entry text prefix. */
export function toolEntryIconName(text: string): "SquareTerminal" | "FileText" | "Search" | "Wrench" {
  const normalized = text.trim().toLowerCase();
  if (/^(?:bash|shell|cmd|command|exec|terminal)\b/.test(normalized)) return "SquareTerminal";
  if (/^(?:read|edit|write|file|patch|apply|create|delete)\b/.test(normalized)) return "FileText";
  if (/^(?:search|grep|find|glob|web|fetch)\b/.test(normalized)) return "Search";
  return "Wrench";
}

function buildPanelParams(parentAgentId: string, target: OpenSubagentPanelTarget): Record<string, string> {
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

function panelTitleLabel() {
  if (Platform.OS === "web") return messages.message("timeline.subagentPanel.title");
  return translateForLabel("timeline.subagentPanel.title");
}

function FilterChip({
  theme,
  label,
  active,
  onPress,
}: {
  theme: Theme;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }: { pressed: boolean }) => [
        styles.chip,
        {
          borderColor: active ? theme.colors.accent : theme.colors.border,
          backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
          opacity: pressed ? 0.8 : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.chipText,
          { color: active ? theme.colors.accentForeground : theme.colors.foreground },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

interface NativeSessionButtonProps {
  workspaceId: string;
  info: SubagentInfo;
  label: string;
  theme: Theme;
}

function NativeSessionButtonInner({ workspaceId, info, label, theme }: NativeSessionButtonProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const handlePress = useCallback(() => {
    openNativeSubagentPanel(layout, info);
  }, [layout, info]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={handlePress}
      style={({ pressed }: { pressed: boolean }) => [
        styles.actionButton,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      <Text style={[styles.actionButtonText, { color: theme.colors.accent }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const NativeSessionButton = withPluginBoundary<NativeSessionButtonProps>(
  "subagent-panel-open-native",
  NativeSessionButtonInner,
  () => null,
);

/** Shared pure chat bubble stream rendered by both the panel and card drawer. */
export function SubagentChatBubbles({
  turns,
  theme,
  status,
  compact,
}: {
  turns: readonly SubagentChatTurn[];
  theme: Theme;
  status?: SubagentStatus;
  compact?: boolean;
}) {
  const { t } = useTranslation();

  if (turns.length === 0) {
    if (status === "running") {
      return (
        <View style={styles.chatList}>
          <View
            style={[
              styles.assistantBubbleWrap,
              { maxWidth: compact ? "94%" : "85%" },
            ]}
          >
            <View
              style={[
                styles.assistantBubble,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.chatEmptyText, { color: theme.colors.foregroundMuted }]}>
                {t("timeline.subagentPanel.starting")}
              </Text>
            </View>
          </View>
        </View>
      );
    }
    return (
      <Text style={[styles.chatEmptyText, { color: theme.colors.foregroundMuted }]}>
        {t("timeline.subagentPanel.emptyChat")}
      </Text>
    );
  }

  const canUseMarkdown = typeof Markdown === "function";

  return (
    <View style={styles.chatList}>
      {turns.map((turn, index) => {
        const key = `${turn.id}:${index}`;
        if (turn.role === "user") {
          return (
            <View
              key={key}
              style={[
                styles.userBubbleWrap,
                { maxWidth: compact ? "88%" : "78%" },
              ]}
            >
              <Text style={[styles.bubbleRoleLabel, { color: theme.colors.foregroundMuted }]}>
                {t("timeline.subagentPanel.roleUser")}
              </Text>
              <View
                style={[
                  styles.userBubble,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  selectable
                  style={[styles.userBubbleText, { color: theme.colors.foreground }]}
                >
                  {turn.text}
                </Text>
              </View>
            </View>
          );
        }

        return (
          <View
            key={key}
            style={[
              styles.assistantBubbleWrap,
              { maxWidth: compact ? "94%" : "85%" },
            ]}
          >
            <Text style={[styles.bubbleRoleLabel, { color: theme.colors.foregroundMuted }]}>
              {t("timeline.subagentPanel.roleAssistant")}
            </Text>
            <View
              style={[
                styles.assistantBubble,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              {canUseMarkdown ? (
                <Markdown>{turn.text}</Markdown>
              ) : (
                <Text
                  selectable
                  style={[styles.assistantBubbleText, { color: theme.colors.foreground }]}
                >
                  {turn.text}
                </Text>
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function SubagentDetail({
  info,
  workspaceId,
  theme,
  compact,
}: {
  info: SubagentInfo;
  workspaceId: string;
  theme: Theme;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const title = info.title !== "" ? info.title : info.subagentId;
  const tint = statusColor(info.status, theme);
  const modelLabel = formatModelLabel(info.model, t);
  const effortLabel = formatEffortLabel(info.reasoningEffort, t);
  const turns = useMemo(() => resolveChatTurns(info), [info]);

  return (
    <View style={[styles.detailPane, { backgroundColor: theme.colors.surface0 }]}>
      <View style={[styles.detailHeader, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.detailHeaderMain}>
          <View style={styles.detailTitleRow}>
            <Text style={[styles.detailTitle, { color: theme.colors.foreground }]}>
              {title}
            </Text>
            <View
              style={[
                styles.statusBadge,
                {
                  borderColor: tint,
                  backgroundColor: theme.colors.surface2,
                },
              ]}
            >
              <Text style={[styles.statusBadgeText, { color: tint }]}>
                {t(statusLabelKey(info.status))}
              </Text>
            </View>
          </View>
          <View style={styles.modelMetaRow}>
            <Icon name="Cpu" size={12} color={theme.colors.foregroundMuted} />
            <Text
              numberOfLines={2}
              style={[styles.modelMetaText, { color: theme.colors.foregroundMuted }]}
            >
              {`${modelLabel} · ${effortLabel}`}
            </Text>
          </View>
        </View>
        {workspaceId !== "" ? (
          <View style={styles.detailActions}>
            <NativeSessionButton
              workspaceId={workspaceId}
              info={info}
              label={t("timeline.subagentPanel.nativeSession")}
              theme={theme}
            />
          </View>
        ) : null}
      </View>

      <ScrollView style={styles.flex1} contentContainerStyle={styles.detailScrollContent}>
        <SubagentChatBubbles
          turns={turns}
          status={info.status}
          theme={theme}
          compact={compact}
        />
      </ScrollView>
    </View>
  );
}

function SubagentListRow({
  info,
  active,
  theme,
  onSelect,
}: {
  info: SubagentInfo;
  active: boolean;
  theme: Theme;
  onSelect: (subagentId: string) => void;
}) {
  const { t } = useTranslation();
  const tint = statusColor(info.status, theme);
  const title = info.title !== "" ? info.title : info.subagentId;
  const duration = formatSubagentDuration(info.createdAt, info.updatedAt, info.status);
  const modelLabel = formatModelLabel(info.model, t);
  const effortLabel = formatEffortLabel(info.reasoningEffort, t);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${title} · ${t(statusLabelKey(info.status))}`}
      onPress={() => onSelect(info.subagentId)}
      style={({ pressed }: { pressed: boolean }) => [
        styles.listRow,
        {
          backgroundColor: active
            ? theme.colors.surface2
            : pressed
              ? theme.colors.surface1
              : "transparent",
          borderColor: active ? theme.colors.border : "transparent",
        },
      ]}
    >
      <View style={[styles.statusDot, { backgroundColor: tint }]} />
      <View style={styles.listRowBody}>
        <View style={styles.listRowHeader}>
          <Text
            numberOfLines={1}
            style={[styles.listRowTitle, { color: theme.colors.foreground }]}
          >
            {title}
          </Text>
          <Text style={[styles.listRowStatus, { color: tint }]}>
            {t(statusLabelKey(info.status))}
          </Text>
        </View>
        <View style={styles.modelMetaRow}>
          <Icon name="Cpu" size={12} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={2}
            style={[styles.modelMetaText, { color: theme.colors.foregroundMuted }]}
          >
            {`${modelLabel} · ${effortLabel}`}
          </Text>
        </View>
        {duration !== null ? (
          <Text
            numberOfLines={1}
            style={[styles.listRowMeta, { color: theme.colors.foregroundMuted }]}
          >
            {duration}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function SubagentsPanelInner({
  theme,
  layout,
  params,
  revision,
}: PluginAgentPanelProps<SubagentPanelParams>) {
  const { t } = useTranslation();
  const parentAgentId = params.agentId;
  const agentWorkspaceId = useAgent(parentAgentId, (agent) => agent.workspaceId);
  const workspaceId = agentWorkspaceId !== null && agentWorkspaceId !== ""
    ? agentWorkspaceId
    : parentAgentId;

  const storeVersion = useSyncExternalStore(
    subagentStore.subscribe,
    subagentStore.getVersion,
    subagentStore.getVersion,
  );

  const rawList = useMemo(
    () => subagentStore.listByParent(parentAgentId),
    [parentAgentId, storeVersion],
  );
  const sortedAll = useMemo(
    () => filterAndSortSubagents(rawList, "all", ""),
    [rawList],
  );

  const [filter, setFilter] = useState<SubagentPanelFilter>("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const pendingTargetRef = useRef<OpenSubagentPanelTarget | null>(null);
  const lastSignalRef = useRef<string | null>(null);
  const targetSignal = `${parentAgentId}|${revision}|${params.subagentId ?? ""}|${params.callId ?? ""}`;

  useEffect(() => {
    if (lastSignalRef.current === targetSignal) return;
    lastSignalRef.current = targetSignal;
    const hasTarget = Boolean(params.subagentId || params.callId);
    if (!hasTarget) {
      pendingTargetRef.current = null;
      if (layout.compact) setSelectedId(null);
      return;
    }
    const matched = resolvePanelSelection(sortedAll, params, null);
    if (matched !== null) {
      pendingTargetRef.current = null;
      setSelectedId(matched);
      setFilter("all");
    } else {
      pendingTargetRef.current = {
        subagentId: params.subagentId,
        callId: params.callId,
      };
    }
  }, [targetSignal, params, sortedAll, layout.compact]);

  useEffect(() => {
    const pending = pendingTargetRef.current;
    if (pending === null) return;
    const matched = resolvePanelSelection(sortedAll, pending, null);
    if (matched !== null) {
      pendingTargetRef.current = null;
      setSelectedId(matched);
      setFilter("all");
    }
  }, [sortedAll]);

  const filtered = useMemo(
    () => filterAndSortSubagents(rawList, filter, search),
    [rawList, filter, search],
  );

  const runningCount = useMemo(
    () => rawList.filter((item) => item.status === "running").length,
    [rawList],
  );
  const failedCount = useMemo(
    () => rawList.filter((item) => item.status === "failed").length,
    [rawList],
  );

  const selected = useMemo(() => {
    if (selectedId !== null) {
      const exact = filtered.find((item) => item.subagentId === selectedId)
        ?? sortedAll.find((item) => item.subagentId === selectedId);
      if (exact !== undefined) return exact;
    }
    if (layout.compact) return undefined;
    return filtered[0] ?? sortedAll[0];
  }, [selectedId, filtered, sortedAll, layout.compact]);

  const handleSelect = useCallback((subagentId: string) => {
    pendingTargetRef.current = null;
    setSelectedId(subagentId);
  }, []);

  const handleBack = useCallback(() => {
    pendingTargetRef.current = null;
    setSelectedId(null);
  }, []);

  if (sortedAll.length === 0) {
    return (
      <View style={[styles.emptyState, { backgroundColor: theme.colors.surface0 }]}>
        <Icon name="Bot" size={22} color={theme.colors.foregroundMuted} />
        <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
          {t("timeline.subagentPanel.emptySession")}
        </Text>
      </View>
    );
  }

  const summaryText = runningCount > 0
    ? t("timeline.subagentPanel.summary", { total: sortedAll.length, running: runningCount })
    : t("timeline.subagentPanel.summaryIdle", { total: sortedAll.length });

  const header = (
    <View style={[styles.listHeader, { borderBottomColor: theme.colors.border }]}>
      <View style={styles.listHeaderTitleRow}>
        <Icon name="Bot" size={16} color={runningCount > 0 ? theme.colors.accent : theme.colors.foregroundMuted} />
        <Text style={[styles.listHeaderTitle, { color: theme.colors.foreground }]}>
          {t("timeline.subagentPanel.title")}
        </Text>
      </View>
      <Text style={[styles.listSummary, { color: theme.colors.foregroundMuted }]}>
        {summaryText}
      </Text>
      {sortedAll.length > 1 ? (
        <>
          <View style={styles.chipRow}>
            <FilterChip
              theme={theme}
              label={t("timeline.subagentPanel.filterAll")}
              active={filter === "all"}
              onPress={() => setFilter("all")}
            />
            {runningCount > 0 || filter === "running" ? (
              <FilterChip
                theme={theme}
                label={t("timeline.subagentPanel.filterRunning", { count: runningCount })}
                active={filter === "running"}
                onPress={() => setFilter("running")}
              />
            ) : null}
            {failedCount > 0 || filter === "failed" ? (
              <FilterChip
                theme={theme}
                label={t("timeline.subagentPanel.filterFailed", { count: failedCount })}
                active={filter === "failed"}
                onPress={() => setFilter("failed")}
              />
            ) : null}
          </View>
          <TextInput
            accessibilityLabel={t("timeline.subagentPanel.searchPlaceholder")}
            value={search}
            onChangeText={setSearch}
            placeholder={t("timeline.subagentPanel.searchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.searchInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </>
      ) : null}
    </View>
  );

  const listBody = (
    <ScrollView style={styles.flex1} contentContainerStyle={styles.listScrollContent}>
      {filtered.length === 0 ? (
        <View style={styles.noMatches}>
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("timeline.subagentPanel.noMatches")}
          </Text>
        </View>
      ) : (
        filtered.map((info) => (
          <SubagentListRow
            key={info.subagentId}
            info={info}
            active={!layout.compact && selected?.subagentId === info.subagentId}
            theme={theme}
            onSelect={handleSelect}
          />
        ))
      )}
    </ScrollView>
  );

  if (layout.compact) {
    if (selected !== undefined) {
      return (
        <View style={[styles.flex1, { backgroundColor: theme.colors.surface0 }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("timeline.subagentPanel.back")}
            onPress={handleBack}
            style={[styles.backBar, { borderBottomColor: theme.colors.border }]}
          >
            <Icon name="ChevronLeft" size={16} color={theme.colors.accent} />
            <Text style={[styles.backText, { color: theme.colors.accent }]}>
              {t("timeline.subagentPanel.back")}
            </Text>
          </Pressable>
          <SubagentDetail
            key={selected.subagentId}
            info={selected}
            workspaceId={workspaceId}
            theme={theme}
            compact
          />
        </View>
      );
    }

    return (
      <View style={[styles.flex1, { backgroundColor: theme.colors.surface0 }]}>
        {header}
        {listBody}
      </View>
    );
  }

  return (
    <View style={[styles.splitContainer, { backgroundColor: theme.colors.surface0 }]}>
      <View style={[styles.sidebar, { borderRightColor: theme.colors.border }]}>
        {header}
        {listBody}
      </View>
      <View style={styles.detailContainer}>
        {selected !== undefined ? (
          <SubagentDetail
            key={selected.subagentId}
            info={selected}
            workspaceId={workspaceId}
            theme={theme}
          />
        ) : (
          <View style={[styles.emptyState, { backgroundColor: theme.colors.surface0 }]}>
            <Icon name="MousePointerClick" size={22} color={theme.colors.foregroundMuted} />
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("timeline.subagentPanel.pick")}
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

const SubagentsPanel = withPluginBoundary<PluginAgentPanelProps<SubagentPanelParams>>(
  "dsh-subagents-panel",
  SubagentsPanelInner,
  (props) => (
    <FailedRow
      theme={props.theme}
      message={translateForLabel("timeline.subagentPanel.renderFailed")}
    />
  ),
);

export function contributeSubagentPanel(client: PluginClientContext): () => void {
  if (typeof client.addAgentPanel !== "function") {
    return () => {};
  }
  return client.addAgentPanel({
    id: SUBAGENT_PANEL_ID,
    title: panelTitleLabel(),
    icon: "Bot",
    params: subagentPanelParamsSchema,
    identity: (params) => params.agentId ?? "",
    Component: SubagentsPanel,
  });
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
    minHeight: 0,
  },
  splitContainer: {
    flex: 1,
    flexDirection: "row",
  },
  sidebar: {
    width: 280,
    borderRightWidth: 1,
    minHeight: 0,
  },
  detailContainer: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  listHeader: {
    padding: 12,
    gap: 8,
    borderBottomWidth: 1,
  },
  listHeaderTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  listHeaderTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  listSummary: {
    fontSize: 12,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  searchInput: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 12,
  },
  listScrollContent: {
    padding: 8,
    gap: 4,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: 5,
  },
  listRowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  listRowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  listRowTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
    minWidth: 0,
  },
  listRowStatus: {
    fontSize: 11,
    fontWeight: "600",
  },
  modelMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
  },
  modelMetaText: {
    fontSize: 12,
    flexShrink: 1,
    minWidth: 0,
  },
  listRowMeta: {
    fontSize: 11,
  },
  backBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  backText: {
    fontSize: 13,
    fontWeight: "600",
  },
  detailPane: {
    flex: 1,
    minHeight: 0,
  },
  detailHeader: {
    padding: 12,
    gap: 8,
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexWrap: "wrap",
    borderBottomWidth: 1,
  },
  detailHeaderMain: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  detailTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  detailTitle: {
    fontSize: 15,
    fontWeight: "600",
    flexShrink: 1,
    minWidth: 0,
  },
  statusBadge: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  detailActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  actionButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  actionButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  detailScrollContent: {
    padding: 16,
    gap: 12,
  },
  chatList: {
    gap: 12,
  },
  userBubbleWrap: {
    alignSelf: "flex-end",
    alignItems: "flex-end",
    gap: 3,
  },
  assistantBubbleWrap: {
    alignSelf: "flex-start",
    alignItems: "flex-start",
    gap: 3,
  },
  bubbleRoleLabel: {
    fontSize: 10,
    fontWeight: "600",
  },
  userBubble: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  userBubbleText: {
    fontSize: 13,
    lineHeight: 19,
  },
  assistantBubble: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  assistantBubbleText: {
    fontSize: 13,
    lineHeight: 20,
  },
  chatEmptyText: {
    fontSize: 13,
    lineHeight: 19,
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    padding: 20,
  },
  emptyText: {
    fontSize: 13,
    textAlign: "center",
  },
  noMatches: {
    padding: 16,
    alignItems: "center",
  },
});
