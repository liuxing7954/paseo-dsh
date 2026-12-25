import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import {
  useAgent,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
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
import {
  CardHeaderPressable,
  OpenNativeButton,
  OpenPanelButton,
} from "./subagent-buttons";
import { SubagentChatBubbles } from "./subagent-chat-bubbles";
import { FailedRow, guard, report, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import {
  buildSubagentCardData,
  formatSubagentDuration,
  isDshSubagentItem,
  resolveChatTurns,
  subagentStore,
} from "./subagent-card-store";
import { contributeSubagentPanel } from "./subagent-panel";
import { statusColor, statusLabelKey } from "./subagent-presentation";
import {
  bootstrapTimelineStyle,
  getTimelineStyle,
  subscribeTimelineStyle,
} from "./timeline-style";

type Theme = PluginTimelineItemProps<SubagentCardData>["theme"];
export interface SubagentCardLock {
  callId: string;
  info: SubagentInfo;
}

/** A lock only applies to the callId it was captured for (guards effect lag). */
export function activeLockForCallId(
  locked: SubagentCardLock | null,
  callId: string,
): SubagentCardLock | null {
  return locked !== null && locked.callId === callId ? locked : null;
}

type SyncBridgeEvent =
  | { type: "snapshot"; items: SubagentInfo[] }
  | { type: "upsert"; item: SubagentInfo }
  | { type: "remove"; parentAgentId: string; subagentId: string };

function createSyncBridgeClaim() {
  let owner: object | null = null;
  const listeners = new Set<() => void>();
  function emit(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        report("subagent sync bridge claim", error);
      }
    }
  }
  return {
    tryClaim(): boolean {
      if (owner !== null) return false;
      owner = {};
      emit();
      return true;
    },
    release(): void {
      if (owner === null) return;
      owner = null;
      emit();
    },
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const syncBridgeClaim = createSyncBridgeClaim();

function useSubagentInfo(callId: string, locked: SubagentCardLock | null): SubagentInfo | undefined {
  const activeLock = activeLockForCallId(locked, callId);
  const getSnapshot = useCallback((): SubagentInfo | undefined => {
    if (activeLock !== null) {
      const pinned = activeLock.info;
      return subagentStore.getBySubagentId(pinned.subagentId, pinned.parentAgentId)
        ?? subagentStore.getByCallId(callId);
    }
    return subagentStore.getByCallId(callId);
  }, [callId, activeLock]);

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

  const onEvent = useCallback((event: SyncBridgeEvent) => {
    receivedLiveRef.current = true;
    if (event.type === "snapshot") {
      subagentStore.applySnapshot(event.items);
    } else if (event.type === "upsert") {
      subagentStore.applyUpsert(event.item);
    } else if (event.type === "remove") {
      subagentStore.applyRemove(event.parentAgentId, event.subagentId);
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

function BridgeGateInner() {
  const [isOwner, setIsOwner] = useState(false);

  useEffect(() => {
    let active = true;
    let claimed = false;
    const attemptClaim = () => {
      if (!active || claimed) return;
      if (syncBridgeClaim.tryClaim()) {
        claimed = true;
        setIsOwner(true);
      }
    };
    const unsubscribe = syncBridgeClaim.onChange(() => {
      if (!claimed) attemptClaim();
    });
    attemptClaim();
    return () => {
      active = false;
      unsubscribe();
      if (claimed) {
        claimed = false;
        syncBridgeClaim.release();
      }
    };
  }, []);

  return isOwner ? <SubagentSyncBridge /> : null;
}

const BridgeGate = withPluginBoundary(
  "subagent-sync-bridge-gate",
  BridgeGateInner,
  () => null,
);

function SubagentCardRow({ item, theme, agentId }: PluginTimelineItemProps<SubagentCardData>) {
  const { t } = useTranslation();
  const cardData = item.data;
  const [expanded, setExpanded] = useState(false);

  const [locked, setLocked] = useState<SubagentCardLock | null>(null);
  const activeLock = activeLockForCallId(locked, cardData.callId);
  const info = useSubagentInfo(cardData.callId, activeLock);

  useEffect(() => {
    if (activeLock !== null) return;
    if (
      info !== undefined
      && info.toolCallId !== null
      && info.toolCallId === cardData.callId
    ) {
      setLocked({
        callId: cardData.callId,
        info,
      });
    }
  }, [cardData.callId, info, activeLock]);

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
      {needsBridge ? <BridgeGate /> : null}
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
});
