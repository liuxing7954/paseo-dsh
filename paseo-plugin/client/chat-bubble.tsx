import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useCallback, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { FailedRow, guard, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import {
  bootstrapTimelineStyle,
  getTimelineStyle,
  subscribeTimelineStyle,
} from "./timeline-style";

/**
 * Experimental main-chat bubble rows: draw the main conversation's user
 * messages ("任务") and assistant replies ("回复") in the same bordered
 * bubbles the sub-agent panel uses. Thinking and tool rows stay with Paseo /
 * Vividly. Gated by its own `chatBubbles` toggle, independent of the timeline
 * optimization master switch (like sub-agent cards) so it coexists with
 * plugins such as Vividly that draw tool/reasoning rows and fold steps.
 * Turning `chatBubbles` off detaches the transformers so Paseo re-projects
 * native rows (including native user rewind actions).
 */
export const CHAT_BUBBLE_RENDERER_KIND = "dsh-chat-bubble";
export const CHAT_BUBBLE_RENDERER_VERSION = 1;

export const chatBubbleSchema = z.object({
  role: z.enum(["user", "assistant"]).default("assistant"),
  text: z.string(),
  /** Attached file/image names, so user attachments are not silently lost. */
  attachments: z.array(z.string()).optional(),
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
  const isUser = data.role === "user";
  const canUseMarkdown = typeof Markdown === "function" && !isUser;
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
    <View style={[styles.wrap, { marginTop: spacing.rowMarginY, marginBottom: spacing.toolRowPaddingY }]}>
      <View
        style={[
          styles.column,
          isUser ? styles.userColumn : styles.assistantColumn,
          { maxWidth: compact ? (isUser ? "88%" : "94%") : (isUser ? "78%" : "85%") },
        ]}
      >
        <View style={styles.labelRow}>
          <Text style={[styles.roleLabel, { color: theme.colors.foregroundMuted }]}>
            {t(isUser ? "timeline.chatBubble.roleUser" : "timeline.chatBubble.roleAssistant")}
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
              backgroundColor: isUser ? theme.colors.surface2 : theme.colors.surface1,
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
          {data.attachments && data.attachments.length > 0 ? (
            <View style={styles.attachments}>
              {data.attachments.map((name, index) => (
                <View key={`${name}:${index}`} style={styles.attachmentChip}>
                  <Icon name="Paperclip" size={11} color={theme.colors.foregroundMuted} />
                  <Text numberOfLines={1} style={[styles.attachmentText, { color: theme.colors.foregroundMuted }]}>
                    {name}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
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

function buildBubbleItem(
  item: { type: string; text: string },
  role: "user" | "assistant",
  phase: "streaming" | "complete",
) {
  const attachments: string[] = [];
  if (role === "user" && "images" in item && Array.isArray((item as { images?: unknown }).images)) {
    for (const img of (item as { images: unknown[] }).images) {
      if (img && typeof (img as { fileName?: unknown }).fileName === "string") {
        const name = (img as { fileName: string }).fileName.trim();
        if (name !== "") attachments.push(name);
      }
    }
  }
  return {
    items: [{
      type: "plugin" as const,
      kind: CHAT_BUBBLE_RENDERER_KIND,
      version: CHAT_BUBBLE_RENDERER_VERSION,
      data: {
        role,
        text: item.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        phase,
      },
    }],
  };
}

function registerChatBubbleTransformers(client: PluginClientContext): () => void {
  const cleanups = [
    client.addTimelineTransformer({
      id: "dsh-chat-bubble-assistant",
      query: { itemType: "assistant_message" },
      transform({ item, phase }) {
        return guard("timeline transformer dsh-chat-bubble-assistant", () => {
          if (getTimelineStyle().chatBubbles === false) return undefined;
          if ((item as { type: string }).type !== "assistant_message") return undefined;
          if (typeof item.text !== "string" || item.text.trim() === "") return undefined;
          return buildBubbleItem(item, "assistant", phase);
        }, undefined);
      },
    }),
    client.addTimelineTransformer({
      id: "dsh-chat-bubble-user",
      query: { itemType: "user_message" },
      transform({ item, phase }) {
        return guard("timeline transformer dsh-chat-bubble-user", () => {
          if (getTimelineStyle().chatBubbles === false) return undefined;
          if ((item as { type: string }).type !== "user_message") return undefined;
          if (typeof item.text !== "string" || item.text.trim() === "") return undefined;
          return buildBubbleItem(item, "user", phase);
        }, undefined);
      },
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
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
      transformerCleanup = registerChatBubbleTransformers(client);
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
    gap: 3,
    minWidth: 0,
    flexShrink: 1,
  },
  userColumn: {
    alignSelf: "flex-end",
    alignItems: "flex-end",
    marginLeft: "auto",
  },
  assistantColumn: {
    alignSelf: "flex-start",
    alignItems: "flex-start",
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
  },
  text: {
    fontSize: 14,
    lineHeight: 21,
  },
  attachments: {
    marginTop: 6,
    gap: 4,
  },
  attachmentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: 260,
  },
  attachmentText: {
    fontSize: 11,
    flexShrink: 1,
  },
});
