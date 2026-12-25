import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useCallback, useSyncExternalStore } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { FailedRow, guard, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import {
  bootstrapTimelineStyle,
  getTimelineStyle,
  subscribeTimelineStyle,
} from "./timeline-style";

/**
 * Experimental main-chat bubble row: replaces Paseo's plain assistant text
 * with the same bordered bubble the sub-agent panel uses for its replies.
 * User messages stay with Paseo's native row (already a bubble, and keeps
 * message actions and attachments). Gated by its own `chatBubbles` toggle,
 * independent of the timeline optimization master switch (like sub-agent
 * cards) so it coexists with plugins such as Vividly that draw tool/reasoning
 * rows and fold steps. Turning `chatBubbles` off detaches the transformer so
 * Paseo re-projects native assistant text rows.
 */
export const CHAT_BUBBLE_RENDERER_KIND = "dsh-chat-bubble";
export const CHAT_BUBBLE_RENDERER_VERSION = 1;

export const chatBubbleSchema = z.object({
  text: z.string(),
  phase: z.string().optional(),
});
export type ChatBubbleData = z.infer<typeof chatBubbleSchema>;

function ChatBubbleRowInner({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<ChatBubbleData>) {
  const { t } = useTranslation();
  const spacing = useSyncExternalStore(
    subscribeTimelineStyle,
    getTimelineStyle,
    getTimelineStyle,
  );
  const toast = useToast();
  const data = item.data;
  const canUseMarkdown = typeof Markdown === "function";
  const compact = layout.compact;

  const handleCopy = useCallback(() => {
    void (async () => {
      try {
        await copyText(data.text);
        toast.show(t("timeline.row.copied"));
      } catch {
        toast.error(t("timeline.row.copyFailed"));
      }
    })();
  }, [data.text, t, toast]);

  return (
    <View style={[styles.wrap, { marginTop: spacing.rowMarginY }]}>
      <View
        style={[
          styles.column,
          { maxWidth: compact ? "94%" : "85%" },
        ]}
      >
        <View style={styles.labelRow}>
          <Text style={[styles.roleLabel, { color: theme.colors.foregroundMuted }]}>
            {t("timeline.chatBubble.roleAssistant")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("timeline.row.copy")}
            hitSlop={6}
            onPress={handleCopy}
            style={({ pressed }: { pressed: boolean }) => [
              styles.copyButton,
              { opacity: pressed ? 0.6 : 1 },
            ]}
          >
            <Icon name="Copy" size={11} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        <View
          style={[
            styles.bubble,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {canUseMarkdown ? (
            <Markdown>{data.text}</Markdown>
          ) : (
            <Text
              selectable
              style={[styles.text, { color: theme.colors.foreground }]}
            >
              {data.text}
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

const ChatBubbleRow = withPluginBoundary<PluginTimelineItemProps<ChatBubbleData>>(
  "dsh-chat-bubble",
  ChatBubbleRowInner,
  (props) => (
    <FailedRow
      theme={props.theme}
      message={translateForLabel("timeline.row.renderFailed")}
    />
  ),
);

function registerChatBubbleTransformer(client: PluginClientContext): () => void {
  return client.addTimelineTransformer({
    id: "dsh-chat-bubble",
    query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      return guard("timeline transformer dsh-chat-bubble", () => {
        const style = getTimelineStyle();
        if (style.chatBubbles === false) return undefined;
        if (item.type !== "assistant_message") return undefined;
        if (typeof item.text !== "string" || item.text.trim() === "") return undefined;
        return {
          items: [{
            type: "plugin" as const,
            kind: CHAT_BUBBLE_RENDERER_KIND,
            version: CHAT_BUBBLE_RENDERER_VERSION,
            data: { text: item.text, phase },
          }],
        };
      }, undefined);
    },
  });
}

export function contributeChatBubbles(client: PluginClientContext): () => void {
  const rendererCleanup = client.addTimelineRenderer({
    kind: CHAT_BUBBLE_RENDERER_KIND,
    version: CHAT_BUBBLE_RENDERER_VERSION,
    schema: chatBubbleSchema,
    Component: ChatBubbleRow,
  });

  let transformerCleanup: (() => void) | null = null;
  const syncTransformer = () => {
    const style = getTimelineStyle();
    const active = style.chatBubbles !== false;
    if (active && transformerCleanup === null) {
      transformerCleanup = registerChatBubbleTransformer(client);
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
  };
}

const styles = StyleSheet.create({
  wrap: {
    width: "100%",
    flexDirection: "row",
    justifyContent: "flex-start",
  },
  column: {
    alignItems: "flex-start",
    gap: 3,
    minWidth: 0,
    flexShrink: 1,
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 2,
  },
  roleLabel: {
    fontSize: 10,
    fontWeight: "600",
  },
  copyButton: {
    padding: 2,
  },
  bubble: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    maxWidth: "100%",
    flexShrink: 1,
    ...(Platform.OS === "web" ? {} : {}),
  },
  text: {
    fontSize: 14,
    lineHeight: 21,
  },
});
