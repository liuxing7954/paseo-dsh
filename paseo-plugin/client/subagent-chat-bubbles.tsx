import { Markdown } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";
import type { SubagentChatTurn, SubagentStatus } from "../shared/subagents-api";
import { useTranslation } from "./i18n";
import type { SubagentTheme } from "./subagent-presentation";

/** Shared pure chat bubble stream rendered by both the panel and card drawer. */
export function SubagentChatBubbles({
  turns,
  theme,
  status,
  compact,
}: {
  turns: readonly SubagentChatTurn[];
  theme: SubagentTheme;
  status?: SubagentStatus;
  compact?: boolean;
}) {
  const { t } = useTranslation();

  if (turns.length === 0) {
    if (status === "running") {
      return (
        <View style={chatStyles.chatList}>
          <View
            style={[
              chatStyles.assistantBubbleWrap,
              { maxWidth: compact ? "94%" : "85%" },
            ]}
          >
            <View
              style={[
                chatStyles.assistantBubble,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[chatStyles.chatEmptyText, { color: theme.colors.foregroundMuted }]}>
                {t("timeline.subagentPanel.starting")}
              </Text>
            </View>
          </View>
        </View>
      );
    }
    return (
      <Text style={[chatStyles.chatEmptyText, { color: theme.colors.foregroundMuted }]}>
        {t("timeline.subagentPanel.emptyChat")}
      </Text>
    );
  }

  const canUseMarkdown = typeof Markdown === "function";

  return (
    <View style={chatStyles.chatList}>
      {turns.map((turn, index) => {
        const key = `${turn.id}:${index}`;
        if (turn.role === "user") {
          return (
            <View
              key={key}
              style={[
                chatStyles.userBubbleWrap,
                { maxWidth: compact ? "88%" : "78%" },
              ]}
            >
              <Text style={[chatStyles.bubbleRoleLabel, { color: theme.colors.foregroundMuted }]}>
                {t("timeline.subagentPanel.roleUser")}
              </Text>
              <View
                style={[
                  chatStyles.userBubble,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  selectable
                  style={[chatStyles.userBubbleText, { color: theme.colors.foreground }]}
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
              chatStyles.assistantBubbleWrap,
              { maxWidth: compact ? "94%" : "85%" },
            ]}
          >
            <Text style={[chatStyles.bubbleRoleLabel, { color: theme.colors.foregroundMuted }]}>
              {t("timeline.subagentPanel.roleAssistant")}
            </Text>
            <View
              style={[
                chatStyles.assistantBubble,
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
                  style={[chatStyles.assistantBubbleText, { color: theme.colors.foreground }]}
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

const chatStyles = StyleSheet.create({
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
});
