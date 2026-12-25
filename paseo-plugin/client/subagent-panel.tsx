import type {
  PluginAgentPanelProps,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { z } from "zod";
import { FailedRow, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import { subagentStore } from "./subagent-card-store";
import { SubagentDetail } from "./subagent-panel-detail";
import { SubagentListBody, SubagentListHeader } from "./subagent-panel-list";
import {
  SUBAGENT_PANEL_ID,
  SUBAGENT_PANEL_QUALIFIED_ID,
  filterAndSortSubagents,
  openNativeSubagentPanel,
  openPanelWithFallback,
  panelTitleLabel,
  resolvePanelSelection,
  type OpenSubagentPanelTarget,
  type SubagentPanelFilter,
  type SubagentTheme,
} from "./subagent-presentation";

export {
  SUBAGENT_PANEL_ID,
  SUBAGENT_PANEL_QUALIFIED_ID,
  filterAndSortSubagents,
  formatEffortLabel,
  openNativeSubagentPanel,
  openPanelWithFallback,
  parseTimestampMs,
  resolvePanelSelection,
} from "./subagent-presentation";
export type { OpenSubagentPanelTarget, SubagentPanelFilter } from "./subagent-presentation";
export { SubagentChatBubbles } from "./subagent-chat-bubbles";

export const subagentPanelParamsSchema = z.object({
  subagentId: z.string().optional(),
  callId: z.string().optional(),
});

export type SubagentPanelParams = z.infer<typeof subagentPanelParamsSchema>;

type Theme = SubagentTheme;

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

  const subscribeStore = useCallback(
    (listener: () => void) => subagentStore.subscribeParent(parentAgentId, listener),
    [parentAgentId],
  );
  const getStoreSnapshot = useCallback(
    () => subagentStore.getParentVersion(parentAgentId),
    [parentAgentId],
  );
  const parentVersion = useSyncExternalStore(
    subscribeStore,
    getStoreSnapshot,
    getStoreSnapshot,
  );

  const rawList = useMemo(
    () => subagentStore.listByParent(parentAgentId),
    [parentAgentId, parentVersion],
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

  const header = (
    <SubagentListHeader
      theme={theme}
      total={sortedAll.length}
      runningCount={runningCount}
      failedCount={failedCount}
      filter={filter}
      onFilterChange={setFilter}
      search={search}
      onSearchChange={setSearch}
    />
  );

  const listBody = (
    <SubagentListBody
      theme={theme}
      items={filtered}
      selectedId={layout.compact ? null : selected?.subagentId ?? null}
      onSelect={handleSelect}
    />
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
});
