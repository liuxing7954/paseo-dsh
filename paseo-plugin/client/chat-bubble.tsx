import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { FailedRow, guard, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import {
  bootstrapTimelineStyle,
  getTimelineStyle,
  isTimelineStyleBootstrapped,
  subscribeTimelineStyle,
} from "./timeline-style";
import { hasUiFence, segmentBubbleMessage } from "./chat-bubble-segments";
import { captureHostBridge, GenuiBubbleBlock } from "./chat-bubble-genui";
import {
  ChatBubbleUserImages,
  chatBubbleImagesRpcBinder,
  matchUserAttachments,
  matchUserImages,
  resetChatBubbleImageCache,
} from "./chat-bubble-images";

export { matchUserAttachments, matchUserImages, resetChatBubbleImageCache };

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
  messageId: z.string().optional(),
  clientMessageId: z.string().optional(),
});
export type ChatBubbleData = z.infer<typeof chatBubbleSchema>;

/**
 * Parse an audio `data:` URL into the base64 payload and MIME type the host
 * `playAudio` expects. Returns null when there is no comma separator.
 */
export function parseAudioDataUrl(dataUrl: string): { base64: string; mimeType: string } | null {
  if (typeof dataUrl !== "string") return null;
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return null;
  const header = dataUrl.slice(0, comma);
  const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
  const mimeType = mimeMatch?.[1] ?? "audio/wav";
  const base64 = dataUrl.slice(comma + 1);
  return { base64, mimeType };
}

/**
 * Reference-counted host audio player binding: multiple contributions can
 * acquire their own player, releasing one token never clears another, and the
 * most recently acquired live player wins.
 */
export function createPlayAudioBinder() {
  let nextToken = 0;
  const entries: Array<{ token: number; fn: (dataUrl: string) => Promise<void> }> = [];
  return {
    acquire(fn: (dataUrl: string) => Promise<void>): () => void {
      const token = nextToken++;
      entries.push({ token, fn });
      return () => {
        const index = entries.findIndex((entry) => entry.token === token);
        if (index !== -1) entries.splice(index, 1);
      };
    },
    get(): ((dataUrl: string) => Promise<void>) | null {
      if (entries.length === 0) return null;
      return entries[entries.length - 1]?.fn ?? null;
    },
  };
}

const playAudioBinder = createPlayAudioBinder();

function ChatBubbleRowInner({
  item,
  theme,
  layout,
  host,
  agentId,
  timestamp,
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
  const canUseMarkdown = typeof Markdown === "function";
  const compact = layout.compact;
  const hasUi = !isUser && hasUiFence(data.text);
  const segments = useMemo(
    () => (hasUi ? segmentBubbleMessage(data.text) : null),
    [hasUi, data.text],
  );
  const hasUiBlockSegment = segments !== null && segments.some((segment) => segment.kind === "block");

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
    <View
      ref={hasUiBlockSegment ? captureHostBridge : undefined}
      style={[styles.wrap, { marginTop: spacing.rowMarginY, marginBottom: spacing.toolRowPaddingY }]}
    >
      <View
        style={[
          styles.column,
          isUser ? styles.userColumn : styles.assistantColumn,
          {
            maxWidth: hasUiBlockSegment
              ? "100%"
              : compact ? (isUser ? "88%" : "94%") : (isUser ? "78%" : "85%"),
            ...(hasUiBlockSegment ? { width: "100%" } : {}),
          },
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
            hasUiBlockSegment ? { width: "100%", alignSelf: "stretch" } : {},
            {
              backgroundColor: isUser ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {isUser ? (
            <ChatBubbleUserImages
              agentId={agentId}
              messageId={data.messageId}
              clientMessageId={data.clientMessageId}
              text={data.text}
              theme={theme}
              compact={compact}
              hostId={host?.id}
            />
          ) : null}
          {segments !== null ? (
            <View style={styles.segments}>
              {segments.map((segment, index) =>
                segment.kind === "text" ? (
                  canUseMarkdown ? (
                    <Markdown key={`text:${index}`}>{segment.text}</Markdown>
                  ) : (
                    <Text key={`text:${index}`} selectable style={[styles.text, { color: theme.colors.foreground }]}>
                      {segment.text}
                    </Text>
                  )
                ) : (
                  <View key={`block:${segment.fenceIndex}`} style={styles.genuiBlock}>
                    <GenuiBubbleBlock
                      segment={segment}
                      agentId={agentId}
                      host={host}
                      {...(data.messageId ? { messageId: data.messageId } : {})}
                      theme={theme}
                      layout={layout}
                      timestamp={timestamp}
                      playAudio={playAudioBinder.get()}
                    />
                  </View>
                ),
              )}
            </View>
          ) : canUseMarkdown ? (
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
  {
    // Streaming snapshots change the text (and thus this key), so a transient
    // render error during a stream retries on the next snapshot instead of
    // locking the row into the fallback for the rest of the message's life.
    resetKey: (props) => {
      const data = props.item.data;
      const id = data.messageId ?? data.clientMessageId ?? "";
      const text = data.text;
      // Lightweight djb2-style fingerprint so same-length text edits still
      // retry a previously failed row without a full string allocation.
      let hash = 5381;
      for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
      }
      return `${data.role}:${id}:${text.length}:${hash}`;
    },
  },
);

function buildBubbleItem(
  item: { type: string; text: string },
  role: "user" | "assistant",
) {
  const messageId = "messageId" in item && typeof (item as { messageId?: unknown }).messageId === "string"
    ? (item as { messageId: string }).messageId
    : undefined;
  const clientMessageId = "clientMessageId" in item
    && typeof (item as { clientMessageId?: unknown }).clientMessageId === "string"
    && (item as { clientMessageId: string }).clientMessageId !== ""
    ? (item as { clientMessageId: string }).clientMessageId
    : undefined;
  return {
    items: [{
      type: "plugin" as const,
      kind: CHAT_BUBBLE_RENDERER_KIND,
      version: CHAT_BUBBLE_RENDERER_VERSION,
      data: {
        role,
        text: item.text,
        ...(messageId ? { messageId } : {}),
        ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      },
    }],
  };
}

function registerChatBubbleTransformers(client: PluginClientContext): () => void {
  const cleanups = [
    client.addTimelineTransformer({
      id: "dsh-chat-bubble-assistant",
      query: { itemType: "assistant_message" },
      transform({ item }) {
        return guard("timeline transformer dsh-chat-bubble-assistant", () => {
          if (getTimelineStyle().chatBubbles === false) return undefined;
          if ((item as { type: string }).type !== "assistant_message") return undefined;
          if (typeof item.text !== "string" || item.text.trim() === "") return undefined;
          return buildBubbleItem(item, "assistant");
        }, undefined);
      },
    }),
    client.addTimelineTransformer({
      id: "dsh-chat-bubble-user",
      query: { itemType: "user_message" },
      transform({ item }) {
        return guard("timeline transformer dsh-chat-bubble-user", () => {
          if (getTimelineStyle().chatBubbles === false) return undefined;
          if ((item as { type: string }).type !== "user_message") return undefined;
          if (typeof item.text !== "string" || item.text.trim() === "") return undefined;
          return buildBubbleItem(item, "user");
        }, undefined);
      },
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

export function contributeChatBubbles(client: PluginClientContext): () => void {
  const releasePlayAudio = typeof client.playAudio === "function"
    ? playAudioBinder.acquire(async (dataUrl: string) => {
        const parsed = parseAudioDataUrl(dataUrl);
        if (parsed === null) return;
        await client.playAudio({ base64: parsed.base64, mimeType: parsed.mimeType });
      })
    : null;
  const releaseImagesRpc = typeof client.rpc === "function"
    ? chatBubbleImagesRpcBinder.acquire(client)
    : null;

  const rendererCleanup = client.addTimelineRenderer({
    kind: CHAT_BUBBLE_RENDERER_KIND,
    version: CHAT_BUBBLE_RENDERER_VERSION,
    schema: chatBubbleSchema,
    Component: ChatBubbleRow,
  });

  let transformerCleanup: (() => void) | null = null;
  const syncTransformer = () => {
    const style = getTimelineStyle();
    const active = isTimelineStyleBootstrapped() && style.chatBubbles !== false;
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
    if (releasePlayAudio !== null) releasePlayAudio();
    if (releaseImagesRpc !== null) releaseImagesRpc();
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
    alignItems: "flex-start",
  },
  text: {
    fontSize: 14,
    lineHeight: 21,
    textAlign: "left",
  },
  segments: {
    gap: 8,
    width: "100%",
    alignSelf: "stretch",
    minWidth: 0,
  },
  genuiBlock: {
    width: "100%",
    alignSelf: "stretch",
    minWidth: 0,
  },
});
