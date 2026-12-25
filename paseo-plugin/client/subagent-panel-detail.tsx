import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo } from "react";
import {
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { SubagentInfo } from "../shared/subagents-api";
import { NativeSessionButton } from "./subagent-buttons";
import { resolveChatTurns } from "./subagent-card-store";
import { SubagentChatBubbles } from "./subagent-chat-bubbles";
import { useTranslation } from "./i18n";
import {
  formatEffortLabel,
  formatModelLabel,
  statusColor,
  statusLabelKey,
  type SubagentTheme,
} from "./subagent-presentation";

export const SubagentDetail = memo(function SubagentDetail({
  info,
  workspaceId,
  theme,
  compact,
}: {
  info: SubagentInfo;
  workspaceId: string;
  theme: SubagentTheme;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const title = info.title !== "" ? info.title : info.subagentId;
  const tint = statusColor(info.status, theme);
  const modelLabel = formatModelLabel(info.model, t);
  const effortLabel = formatEffortLabel(info.reasoningEffort, t);
  const turns = useMemo(() => resolveChatTurns(info), [info]);

  return (
    <View style={[detailStyles.detailPane, { backgroundColor: theme.colors.surface0 }]}>
      <View style={[detailStyles.detailHeader, { borderBottomColor: theme.colors.border }]}>
        <View style={detailStyles.detailHeaderMain}>
          <View style={detailStyles.detailTitleRow}>
            <Text style={[detailStyles.detailTitle, { color: theme.colors.foreground }]}>
              {title}
            </Text>
            <View
              style={[
                detailStyles.statusBadge,
                {
                  borderColor: tint,
                  backgroundColor: theme.colors.surface2,
                },
              ]}
            >
              <Text style={[detailStyles.statusBadgeText, { color: tint }]}>
                {t(statusLabelKey(info.status))}
              </Text>
            </View>
          </View>
          <View style={detailStyles.modelMetaRow}>
            <Icon name="Cpu" size={12} color={theme.colors.foregroundMuted} />
            <Text
              numberOfLines={2}
              style={[detailStyles.modelMetaText, { color: theme.colors.foregroundMuted }]}
            >
              {`${modelLabel} · ${effortLabel}`}
            </Text>
          </View>
        </View>
        {workspaceId !== "" ? (
          <View style={detailStyles.detailActions}>
            <NativeSessionButton
              workspaceId={workspaceId}
              info={info}
              label={t("timeline.subagentPanel.nativeSession")}
              theme={theme}
            />
          </View>
        ) : null}
      </View>

      <ScrollView style={detailStyles.flex1} contentContainerStyle={detailStyles.detailScrollContent}>
        <SubagentChatBubbles
          turns={turns}
          status={info.status}
          theme={theme}
          compact={compact}
        />
      </ScrollView>
    </View>
  );
});

const detailStyles = StyleSheet.create({
  flex1: {
    flex: 1,
    minHeight: 0,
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
  detailActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  detailScrollContent: {
    padding: 16,
    gap: 12,
  },
});
