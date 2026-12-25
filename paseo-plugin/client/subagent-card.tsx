import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import {
  useAgent,
  useRpc,
  useSubscription,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  SUBAGENT_CARD_TIMELINE_KIND,
  SUBAGENT_CARD_TIMELINE_VERSION,
  subagentCardDataSchema,
  subagentCardsSnapshotRpc,
  subagentCardsSubscription,
  type SubagentCardData,
  type SubagentChatTurn,
  type SubagentInfo,
  type SubagentStatus,
} from "../shared/subagents-api";
import { FailedRow, guard, report, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import {
  buildSubagentCardData,
  formatSubagentDuration,
  isDshSubagentItem,
  resolveChatTurns,
  subagentStore,
} from "./subagent-card-store";
import {
  SubagentChatBubbles,
  contributeSubagentPanel,
  openNativeSubagentPanel,
  openPanelWithFallback,
} from "./subagent-panel";
import {
  bootstrapTimelineStyle,
  getTimelineStyle,
  subscribeTimelineStyle,
} from "./timeline-style";

type Theme = PluginTimelineItemProps<SubagentCardData>["theme"];
type LockedRef = { subagentId: string; parentAgentId: string };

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

function useSubagentInfo(callId: string, locked: LockedRef | null): SubagentInfo | undefined {
  const getSnapshot = useCallback((): SubagentInfo | undefined => {
    if (locked !== null) {
      return subagentStore.getBySubagentId(locked.subagentId, locked.parentAgentId)
        ?? subagentStore.getByCallId(callId);
    }
    return subagentStore.getByCallId(callId);
  }, [callId, locked]);

  return useSyncExternalStore(subagentStore.subscribe, getSnapshot, getSnapshot);
}

/**
 * Fallback subscription bridge for older hosts that do not expose
 * `client.subscribe`. Wrapped in a boundary so hosts without RPC hooks keep
 * rendering the card with its fallback metadata.
 */
function SubagentSyncBridgeInner() {
  const fetchSnapshot = useRpc(subagentCardsSnapshotRpc);
  const receivedLiveRef = useRef(false);

  const onEvent = useCallback((event: { type: "snapshot"; items: SubagentInfo[] } | { type: "upsert"; item: SubagentInfo }) => {
    receivedLiveRef.current = true;
    if (event.type === "snapshot") {
      subagentStore.applySnapshot(event.items);
    } else if (event.type === "upsert") {
      subagentStore.applyUpsert(event.item);
    }
  }, []);

  useSubscription(subagentCardsSubscription, {}, onEvent);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => fetchSnapshot({}))
      .then((result) => {
        if (!active || receivedLiveRef.current) return;
        if (result !== undefined && Array.isArray(result.items)) {
          subagentStore.applySnapshot(result.items);
        }
      })
      .catch((error) => {
        report("subagent cards bridge snapshot", error);
      });
    return () => {
      active = false;
    };
  }, [fetchSnapshot]);

  return null;
}

const SubagentSyncBridge = withPluginBoundary(
  "subagent-sync-bridge",
  SubagentSyncBridgeInner,
  () => null,
);

interface OpenNativeButtonProps {
  workspaceId: string;
  info: SubagentInfo;
  label: string;
  theme: Theme;
  variant: "link" | "primary";
}

interface OpenPanelButtonProps {
  workspaceId: string;
  parentAgentId: string;
  subagentId?: string;
  callId: string;
  label: string;
  theme: Theme;
  onFallback: () => void;
}

function OpenPanelButtonInner({
  workspaceId,
  parentAgentId,
  subagentId,
  callId,
  label,
  theme,
  onFallback,
}: OpenPanelButtonProps) {
  const layout = useWorkspaceLayout(workspaceId);

  const handlePress = useCallback((event: { stopPropagation?: () => void } | undefined) => {
    event?.stopPropagation?.();
    const opened = openPanelWithFallback(layout, parentAgentId, { subagentId, callId });
    if (!opened) onFallback();
  }, [callId, layout, onFallback, parentAgentId, subagentId]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={handlePress}
      style={({ pressed }: { pressed: boolean }) => [
        cardStyles.linkButton,
        pressed ? { opacity: 0.7 } : null,
      ]}
    >
      <Text style={[cardStyles.openLinkText, { color: theme.colors.accent }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const OpenPanelButton = withPluginBoundary<OpenPanelButtonProps>(
  "subagent-open-panel",
  OpenPanelButtonInner,
  (props) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      hitSlop={6}
      onPress={props.onFallback}
      style={({ pressed }: { pressed: boolean }) => [
        cardStyles.linkButton,
        pressed ? { opacity: 0.7 } : null,
      ]}
    >
      <Text style={[cardStyles.openLinkText, { color: props.theme.colors.accent }]}>
        {props.label}
      </Text>
    </Pressable>
  ),
);

interface CardHeaderPressableProps {
  workspaceId: string;
  parentAgentId: string;
  subagentId?: string;
  callId: string;
  accessibilityLabel: string;
  onFallback: () => void;
  children: ReactNode;
}

function CardHeaderPressableInner({
  workspaceId,
  parentAgentId,
  subagentId,
  callId,
  accessibilityLabel,
  onFallback,
  children,
}: CardHeaderPressableProps) {
  const layout = useWorkspaceLayout(workspaceId);

  const handlePress = useCallback(() => {
    const opened = openPanelWithFallback(layout, parentAgentId, { subagentId, callId });
    if (!opened) onFallback();
  }, [callId, layout, onFallback, parentAgentId, subagentId]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={handlePress}
      style={({ pressed }: { pressed: boolean }) => [
        cardStyles.mainPressable,
        pressed ? { opacity: 0.85 } : null,
      ]}
    >
      {children}
    </Pressable>
  );
}

const CardHeaderPressable = withPluginBoundary<CardHeaderPressableProps>(
  "subagent-card-header-pressable",
  CardHeaderPressableInner,
  (props) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onFallback}
      style={({ pressed }: { pressed: boolean }) => [
        cardStyles.mainPressable,
        pressed ? { opacity: 0.85 } : null,
      ]}
    >
      {props.children}
    </Pressable>
  ),
);

function OpenNativeButtonInner({ workspaceId, info, label, theme, variant }: OpenNativeButtonProps) {
  const layout = useWorkspaceLayout(workspaceId);

  const handlePress = useCallback((event: { stopPropagation?: () => void } | undefined) => {
    event?.stopPropagation?.();
    openNativeSubagentPanel(layout, info);
  }, [info, layout]);

  if (variant === "primary") {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={handlePress}
        style={({ pressed }: { pressed: boolean }) => [
          cardStyles.primaryButton,
          { backgroundColor: theme.colors.accent, opacity: pressed ? 0.85 : 1 },
        ]}
      >
        <Text style={[cardStyles.primaryButtonText, { color: theme.colors.accentForeground }]}>
          {label}
        </Text>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={handlePress}
      style={({ pressed }: { pressed: boolean }) => [
        cardStyles.linkButton,
        pressed ? { opacity: 0.7 } : null,
      ]}
    >
      <Text style={[cardStyles.openLinkText, { color: theme.colors.accent }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const OpenNativeButton = withPluginBoundary<OpenNativeButtonProps>(
  "subagent-open-native",
  OpenNativeButtonInner,
  () => null,
);

function SubagentCardRow({ item, theme, agentId }: PluginTimelineItemProps<SubagentCardData>) {
  const { t } = useTranslation();
  const cardData = item.data;
  const [expanded, setExpanded] = useState(false);

  const lockedRef = useRef<LockedRef | null>(null);
  const lastCallIdRef = useRef(cardData.callId);
  if (lastCallIdRef.current !== cardData.callId) {
    lastCallIdRef.current = cardData.callId;
    lockedRef.current = null;
  }

  const info = useSubagentInfo(cardData.callId, lockedRef.current);
  if (
    lockedRef.current === null
    && info !== undefined
    && info.toolCallId !== null
    && info.toolCallId === cardData.callId
  ) {
    lockedRef.current = {
      subagentId: info.subagentId,
      parentAgentId: info.parentAgentId,
    };
  }

  const agentWorkspaceId = useAgent(agentId, (agent) => agent.workspaceId);
  const workspaceId = agentWorkspaceId !== null && agentWorkspaceId !== ""
    ? agentWorkspaceId
    : agentId;

  const status: SubagentStatus = info?.status ?? cardData.fallbackStatus;
  const tint = statusColor(status, theme);
  const title = (info?.title !== undefined && info.title !== "" ? info.title : cardData.fallbackTitle);
  const descriptionRaw = info?.description ?? cardData.fallbackTask;
  const showDescription = descriptionRaw !== "" && descriptionRaw.trim() !== title.trim();

  const activityText = info?.activity !== undefined && info.activity !== null && info.activity !== ""
    ? info.activity
    : status === "running"
      ? (info === undefined ? t("timeline.subagentCard.starting") : t("timeline.subagentCard.working"))
      : null;

  const duration = info !== undefined
    ? formatSubagentDuration(info.createdAt, info.updatedAt, status)
    : null;
  const metaParts: string[] = [];
  if (info !== undefined) {
    metaParts.push(t("timeline.subagentCard.tools", { count: info.toolCount }));
    if (duration !== null) metaParts.push(duration);
  }
  const metaLabel = metaParts.join(" · ");

  const toggleExpanded = useCallback(() => {
    setExpanded((value) => !value);
  }, []);

  const panelParentAgentId = (info?.parentAgentId !== undefined && info.parentAgentId !== "")
    ? info.parentAgentId
    : agentId;
  const canOpenNative = info !== undefined && workspaceId !== "";
  const canOpenPanel = workspaceId !== ""
    && panelParentAgentId !== ""
    && ((info?.subagentId !== undefined && info.subagentId !== "") || cardData.callId !== "");
  const needsBridge = !subagentStore.hasClientSubscription();

  const resolvedTurns = info !== undefined ? resolveChatTurns(info) : [];
  let drawerTurns: SubagentChatTurn[];
  if (resolvedTurns.length > 0) {
    drawerTurns = resolvedTurns;
  } else {
    drawerTurns = [];
    const fallbackPrompt = cardData.prompt ?? cardData.fallbackTask;
    if (fallbackPrompt.trim() !== "") {
      drawerTurns.push({ id: "fallback-user", role: "user", text: fallbackPrompt });
    }
    const fallbackOutput = cardData.output ?? info?.lastOutput ?? undefined;
    if (fallbackOutput !== undefined && fallbackOutput.trim() !== "") {
      drawerTurns.push({ id: "fallback-assistant", role: "assistant", text: fallbackOutput });
    }
  }

  const headerContent = (
    <>
      <View
        style={[
          cardStyles.avatar,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: tint,
          },
        ]}
      >
        <Icon name="Bot" size={17} color={tint} />
      </View>
      <View style={cardStyles.body}>
        <View style={cardStyles.headerRow}>
          <Text
            numberOfLines={1}
            style={[cardStyles.title, { color: theme.colors.foreground }]}
          >
            {title}
          </Text>
          <View
            style={[
              cardStyles.statusBadge,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: tint,
              },
            ]}
          >
            <Text style={[cardStyles.statusBadgeText, { color: tint }]}>
              {t(statusLabelKey(status))}
            </Text>
          </View>
          <Icon
            name="ChevronRight"
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </View>

        {showDescription ? (
          <Text
            numberOfLines={2}
            style={[cardStyles.description, { color: theme.colors.foregroundMuted }]}
          >
            {descriptionRaw}
          </Text>
        ) : null}

        {activityText !== null ? (
          <Text
            numberOfLines={1}
            style={[cardStyles.activity, { color: theme.colors.foregroundMuted }]}
          >
            {activityText}
          </Text>
        ) : null}
      </View>
    </>
  );

  return (
    <View
      style={[
        cardStyles.card,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      {needsBridge ? <SubagentSyncBridge /> : null}
      <View style={cardStyles.topRow}>
        {canOpenPanel ? (
          <CardHeaderPressable
            workspaceId={workspaceId}
            parentAgentId={panelParentAgentId}
            subagentId={info?.subagentId}
            callId={cardData.callId}
            accessibilityLabel={title}
            onFallback={toggleExpanded}
          >
            {headerContent}
          </CardHeaderPressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={title}
            onPress={toggleExpanded}
            style={({ pressed }: { pressed: boolean }) => [
              cardStyles.mainPressable,
              pressed ? { opacity: 0.85 } : null,
            ]}
          >
            {headerContent}
          </Pressable>
        )}
      </View>

      <View style={cardStyles.footerRow}>
        <Text
          numberOfLines={1}
          style={[cardStyles.metaText, { color: theme.colors.foregroundMuted }]}
        >
          {metaLabel}
        </Text>
        <View style={cardStyles.footerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? t("timeline.subagentCard.collapse") : t("timeline.subagentCard.expand")}
            hitSlop={6}
            onPress={toggleExpanded}
            style={({ pressed }: { pressed: boolean }) => [
              cardStyles.linkButton,
              pressed ? { opacity: 0.7 } : null,
            ]}
          >
            <Text style={[cardStyles.toggleText, { color: theme.colors.foregroundMuted }]}>
              {expanded ? t("timeline.subagentCard.collapse") : t("timeline.subagentCard.expand")}
            </Text>
          </Pressable>
          {canOpenPanel ? (
            <OpenPanelButton
              workspaceId={workspaceId}
              parentAgentId={panelParentAgentId}
              subagentId={info?.subagentId}
              callId={cardData.callId}
              label={t("timeline.subagentCard.open")}
              theme={theme}
              onFallback={toggleExpanded}
            />
          ) : null}
        </View>
      </View>

      {expanded ? (
        <View style={[cardStyles.drawer, { borderTopColor: theme.colors.border }]}>
          <ScrollView style={cardStyles.drawerScroll} nestedScrollEnabled>
            <SubagentChatBubbles
              turns={drawerTurns}
              status={status}
              theme={theme}
              compact
            />
          </ScrollView>

          {canOpenNative ? (
            <View style={cardStyles.drawerFooter}>
              <OpenNativeButton
                workspaceId={workspaceId}
                info={info}
                label={t("timeline.subagentCard.openInSession")}
                theme={theme}
                variant="primary"
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function registerSubagentCardTransformer(client: PluginClientContext): () => void {
  return client.addTimelineTransformer({
    id: "dsh-subagent-card",
    query: { itemType: "tool_call" },
    transform({ item }) {
      return guard("timeline transformer dsh-subagent-card", () => {
        if (getTimelineStyle().subagentCards === false) return undefined;
        if (!isDshSubagentItem(item)) return undefined;
        const data = buildSubagentCardData(item);
        if (data === null) return undefined;
        return {
          items: [{
            type: "plugin" as const,
            kind: SUBAGENT_CARD_TIMELINE_KIND,
            version: SUBAGENT_CARD_TIMELINE_VERSION,
            data,
          }],
        };
      }, undefined);
    },
  });
}

export function contributeSubagentCards(client: PluginClientContext): () => void {
  const unbindClient = subagentStore.bindClient(client);
  const panelCleanup = guard("subagent panel", () => contributeSubagentPanel(client), () => {});

  const rendererCleanup = client.addTimelineRenderer({
    kind: SUBAGENT_CARD_TIMELINE_KIND,
    version: SUBAGENT_CARD_TIMELINE_VERSION,
    schema: subagentCardDataSchema,
    Component: withPluginBoundary<PluginTimelineItemProps<SubagentCardData>>(
      "dsh-subagent-card",
      SubagentCardRow,
      (props) => (
        <FailedRow
          theme={props.theme}
          message={translateForLabel("timeline.subagentCard.renderFailed")}
        />
      ),
    ),
  });

  let transformerCleanup: (() => void) | null = null;
  const syncTransformer = () => {
    const active = getTimelineStyle().subagentCards !== false;
    if (active && transformerCleanup === null) {
      transformerCleanup = registerSubagentCardTransformer(client);
    } else if (!active && transformerCleanup !== null) {
      const dispose = transformerCleanup;
      transformerCleanup = null;
      dispose();
    }
  };

  syncTransformer();
  const unsubscribeStyle = subscribeTimelineStyle(syncTransformer);
  bootstrapTimelineStyle(client);

  return () => {
    unsubscribeStyle();
    if (transformerCleanup !== null) {
      transformerCleanup();
      transformerCleanup = null;
    }
    rendererCleanup();
    panelCleanup();
    unbindClient();
  };
}

const cardStyles = StyleSheet.create({
  card: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  mainPressable: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  title: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
    minWidth: 0,
  },
  statusBadge: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  statusBadgeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  description: {
    fontSize: 12,
    lineHeight: 17,
  },
  activity: {
    fontSize: 12,
    lineHeight: 16,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingLeft: 42,
  },
  metaText: {
    fontSize: 12,
    flexShrink: 1,
    minWidth: 0,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  linkButton: {
    paddingVertical: 2,
  },
  toggleText: {
    fontSize: 12,
    fontWeight: "500",
  },
  openLinkText: {
    fontSize: 12,
    fontWeight: "600",
  },
  drawer: {
    borderTopWidth: 1,
    marginTop: 4,
    paddingTop: 8,
    gap: 8,
  },
  drawerScroll: {
    maxHeight: 300,
  },
  drawerFooter: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingTop: 4,
  },
  primaryButton: {
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: Platform.OS === "web" ? 6 : 8,
  },
  primaryButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
});

export { isDshSubagentItem, subagentStore };
