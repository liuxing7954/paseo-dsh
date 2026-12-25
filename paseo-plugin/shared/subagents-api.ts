import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Wire contract for the DSH sub-agent rich timeline card.
 *
 * Both server and client import this file. Errors cross the boundary as codes
 * and raw detail; every user-facing label lives in client/locales and follows
 * the app language.
 */

export const DSH_PROVIDER_ID = "deepseek-harness-native";
export const SUBAGENT_CARD_TIMELINE_KIND = "dsh-subagent-card";
export const SUBAGENT_CARD_TIMELINE_VERSION = 1;

export const subagentStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
export type SubagentStatus = z.infer<typeof subagentStatusSchema>;

/** Compact, display-ready projection of one entry in a child's timeline. */
export const subagentEntrySchema = z.object({
  id: z.string(),
  kind: z.enum(["message", "reasoning", "tool"]),
  /** Message/reasoning text, or tool summary line. */
  text: z.string(),
  /** Only present for `tool` entries. */
  status: subagentStatusSchema.optional(),
  timestamp: z.number().optional(),
});
export type SubagentEntry = z.infer<typeof subagentEntrySchema>;

/** A pure chat bubble between parent (user) and the sub-agent (assistant). */
export const subagentChatTurnSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  /** Pure text only — no reasoning or tool calls. */
  text: z.string(),
  timestamp: z.number().optional(),
});
export type SubagentChatTurn = z.infer<typeof subagentChatTurnSchema>;

export const subagentInfoSchema = z.object({
  /** Native Paseo subagent scope id — pass this to the `paseo/subagent` panel. */
  subagentId: z.string(),
  /** Native Paseo root agent id — pass this to the `paseo/subagent` panel. */
  parentAgentId: z.string(),
  /** Parent tool_call id this child belongs to (primary link to the timeline item). */
  toolCallId: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  status: subagentStatusSchema,
  /** One-line current/latest action (e.g. `bash: npm test`, or last text excerpt). */
  activity: z.string().nullable(),
  toolCount: z.number(),
  /** ISO timestamps when known. */
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  /** Latest non-empty assistant message text (truncated to 4000 chars). */
  lastOutput: z.string().nullable(),
  /** Legacy timeline entries; kept for schema compatibility. */
  entries: z.array(subagentEntrySchema),
  /** Full model id used by this sub-agent, including its routing/provider prefix, e.g. `provider/model`. */
  model: z.string().default(""),
  /** Thinking effort, e.g. `high` / `max` / `medium` / `off`; empty when unset/default. */
  reasoningEffort: z.string().default(""),
  /** Clean multi-turn chat: user task prompts + assistant text replies, chronological. */
  chat: z.array(subagentChatTurnSchema).default([]),
});
export type SubagentInfo = z.infer<typeof subagentInfoSchema>;

/** Timeline plugin item `data` produced by the client transformer. */
export const subagentCardDataSchema = z.object({
  callId: z.string(),
  name: z.string(),
  /** Used only while the child is not indexed yet (launching or very old history). */
  fallbackTitle: z.string(),
  fallbackTask: z.string(),
  fallbackStatus: subagentStatusSchema,
  /** Full prompt from the tool input, shown in the drawer even before the child starts. */
  prompt: z.string().optional(),
  /** Tool result text when already finished. */
  output: z.string().optional(),
});
export type SubagentCardData = z.infer<typeof subagentCardDataSchema>;

/** Stable cache/event key for one parent+child pair; `\0` cannot appear in ids, so ids containing `:` never collide. */
export function subagentCardKey(parentAgentId: string, subagentId: string): string {
  return `${parentAgentId}\0${subagentId}`;
}

export const subagentCardsSnapshotRpc = defineRpc({
  name: "subagent-cards.snapshot",
  input: z.object({}),
  output: z.object({ items: z.array(subagentInfoSchema) }),
});

export const subagentCardsSubscription = defineSubscription({
  name: "subagent-cards.subscribe",
  input: z.object({}),
  event: z.discriminatedUnion("type", [
    z.object({ type: z.literal("snapshot"), items: z.array(subagentInfoSchema) }),
    z.object({ type: z.literal("upsert"), item: subagentInfoSchema }),
    z.object({ type: z.literal("remove"), parentAgentId: z.string(), subagentId: z.string() }),
  ]),
});
