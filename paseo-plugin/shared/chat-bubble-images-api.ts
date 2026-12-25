import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const CHAT_BUBBLE_AGENT_IMAGES_RPC = "chat-bubble.agent-images.read";
export const CHAT_BUBBLE_IMAGE_DATA_RPC = "chat-bubble.image-data.read";
export const CHAT_BUBBLE_FILE_PREVIEW_RPC = "chat-bubble.file-preview.read";

export const chatBubbleImageMetaSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
});
export type ChatBubbleImageMeta = z.infer<typeof chatBubbleImageMetaSchema>;

export const chatBubbleAttachmentMetaSchema = z.object({
  id: z.string(),
  kind: z.enum(["uploaded_file", "text", "external"]),
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  label: z.string().optional(),
});
export type ChatBubbleAttachmentMeta = z.infer<typeof chatBubbleAttachmentMetaSchema>;

export const chatBubbleUserImagesEntrySchema = z.object({
  messageId: z.string().optional(),
  clientMessageId: z.string().optional(),
  text: z.string(),
  images: z.array(chatBubbleImageMetaSchema),
  attachments: z.array(chatBubbleAttachmentMetaSchema).optional(),
});
export type ChatBubbleUserImagesEntry = z.infer<typeof chatBubbleUserImagesEntrySchema>;

export const chatBubbleAgentImagesRpc = defineRpc({
  name: CHAT_BUBBLE_AGENT_IMAGES_RPC,
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ entries: z.array(chatBubbleUserImagesEntrySchema) }),
});

export const chatBubbleImageDataRpc = defineRpc({
  name: CHAT_BUBBLE_IMAGE_DATA_RPC,
  input: z.object({ agentId: z.string().min(1), imageId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      dataUrl: z.string(),
      mimeType: z.string(),
      fileName: z.string(),
      size: z.number().int().nonnegative(),
    }),
    z.object({
      ok: z.literal(false),
      reason: z.enum(["not-found", "invalid-mime", "too-large", "read-failed"]),
    }),
  ]),
});

export const chatBubbleFilePreviewRpc = defineRpc({
  name: CHAT_BUBBLE_FILE_PREVIEW_RPC,
  input: z.object({ agentId: z.string().min(1), attachmentId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      fileName: z.string(),
      mimeType: z.string(),
      size: z.number().int().nonnegative(),
      isBinary: z.boolean(),
      content: z.string().optional(),
      truncated: z.boolean().optional(),
    }),
    z.object({
      ok: z.literal(false),
      reason: z.enum(["not-found", "too-large", "read-failed"]),
    }),
  ]),
});
