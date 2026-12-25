import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  subagentCardsSnapshotRpc,
  subagentCardsSubscription,
  type SubagentCardData,
  type SubagentChatTurn,
  type SubagentEntry,
  type SubagentInfo,
  type SubagentStatus,
} from "../shared/subagents-api";
import { report } from "./guard";

const DSH_SUBAGENT_TYPE = "Sub-agent / 子代理";
const FOREIGN_SUBAGENT_TOOLS = new Set(["invoke_subagent", "manage_subagents", "task"]);
const DSH_SUBAGENT_TOOLS = new Set(["subagent", "subagent_fork", "workflow"]);
const DSH_UNKNOWN_SUBAGENT_TOOLS = new Set(["subagent", "subagent_fork"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line === "" ? value.trim() : line;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/**
 * Identify tool_call timeline items emitted for DSH sub-agent launches.
 *
 * Shared by `client/timeline.tsx` (so `dsh-tool-row` yields) and
 * `client/subagent-card.tsx` (so `dsh-subagent-card` claims).
 *
 * Foreign sub-agent tools (`invoke_subagent`, `manage_subagents`, `task`)
 * always return `false` so Antigravity/Claude cards stay untouched.
 */
export function isDshSubagentItem(item: unknown): boolean {
  if (!isRecord(item) || item.type !== "tool_call") return false;
  const name = typeof item.name === "string" ? item.name : "";
  const detail = isRecord(item.detail) ? item.detail : undefined;
  const detailType = typeof detail?.type === "string" ? detail.type : undefined;

  if (detailType === "sub_agent") {
    if (FOREIGN_SUBAGENT_TOOLS.has(name)) return false;
    return DSH_SUBAGENT_TOOLS.has(name) || detail?.subAgentType === DSH_SUBAGENT_TYPE;
  }

  if (detailType === "unknown") {
    return DSH_UNKNOWN_SUBAGENT_TOOLS.has(name);
  }

  return false;
}

/** Map a tool_call status string to the card status enum. */
export function normalizeSubagentStatus(status: unknown): SubagentStatus {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "error") return "failed";
  if (status === "canceled" || status === "cancelled") return "canceled";
  return "running";
}

/**
 * Convert a DSH sub-agent `tool_call` item into `subagentCardDataSchema` data.
 * Returns `null` when the item is not a DSH sub-agent call or has no call id.
 */
export function buildSubagentCardData(item: unknown): SubagentCardData | null {
  if (!isDshSubagentItem(item) || !isRecord(item)) return null;
  const callId = nonEmptyString(item.callId) ?? nonEmptyString(item.id);
  if (callId === undefined) return null;

  const name = typeof item.name === "string" && item.name !== "" ? item.name : "subagent";
  const detail = isRecord(item.detail) ? item.detail : undefined;
  const input = isRecord(detail?.input) ? detail.input : undefined;

  const detailDesc = nonEmptyString(detail?.description);
  const inputDesc = nonEmptyString(input?.description);
  const subAgentType = nonEmptyString(detail?.subAgentType);
  const specificType = subAgentType !== undefined && subAgentType !== DSH_SUBAGENT_TYPE
    ? subAgentType
    : undefined;

  const rawTitle = detailDesc ?? inputDesc ?? specificType ?? name;
  const fallbackTitle = truncate(firstLine(rawTitle), 200);

  const inputPrompt = nonEmptyString(input?.prompt);
  const detailPrompt = nonEmptyString(detail?.prompt);
  const rawTask = detailDesc ?? inputDesc ?? inputPrompt ?? detailPrompt ?? "";
  const fallbackTask = truncate(rawTask, 600);

  const fallbackStatus = normalizeSubagentStatus(item.status);
  const logText = nonEmptyString(detail?.log);

  const data: SubagentCardData = {
    callId,
    name,
    fallbackTitle,
    fallbackTask,
    fallbackStatus,
  };
  if (inputPrompt !== undefined) {
    data.prompt = truncate(inputPrompt, 4000);
  }
  if (logText !== undefined) {
    data.output = truncate(logText, 2000);
  }
  return data;
}

/** Format elapsed duration from ISO timestamps, e.g. `12s`, `1m25s`, `2h3m`. */
export function formatSubagentDuration(
  createdAt: string | null | undefined,
  updatedAt: string | null | undefined,
  status: SubagentStatus,
  nowMs?: number,
): string | null {
  if (typeof createdAt !== "string" || createdAt === "") return null;
  const startMs = Date.parse(createdAt);
  if (!Number.isFinite(startMs)) return null;

  let endMs: number;
  if (status !== "running" && typeof updatedAt === "string" && updatedAt !== "") {
    const parsedEnd = Date.parse(updatedAt);
    endMs = Number.isFinite(parsedEnd) ? parsedEnd : (nowMs ?? Date.now());
  } else {
    endMs = nowMs ?? Date.now();
  }

  const seconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return remSeconds === 0 ? `${minutes}m` : `${minutes}m${remSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0 ? `${hours}h` : `${hours}h${remMinutes}m`;
}

function sameEntry(left: SubagentEntry, right: SubagentEntry): boolean {
  return left.id === right.id
    && left.kind === right.kind
    && left.text === right.text
    && left.status === right.status
    && left.timestamp === right.timestamp;
}

function sameChatTurn(left: SubagentChatTurn, right: SubagentChatTurn): boolean {
  return left.id === right.id
    && left.role === right.role
    && left.text === right.text
    && left.timestamp === right.timestamp;
}

/**
 * Resolve clean chronological chat turns for the sub-agent bubble view.
 *
 * Uses `info.chat` when present; otherwise falls back to description/title plus
 * non-empty `message` entries (never `tool` or `reasoning`) and `lastOutput`.
 * While running, appends `info.liveReply` when it differs from the final reply.
 */
export function resolveChatTurns(info: SubagentInfo): SubagentChatTurn[] {
  const turns: SubagentChatTurn[] = [];
  if (Array.isArray(info.chat) && info.chat.length > 0) {
    for (const turn of info.chat) {
      if (typeof turn.text !== "string" || turn.text.trim() === "") continue;
      const copy: SubagentChatTurn = {
        id: turn.id,
        role: turn.role,
        text: turn.text,
      };
      if (turn.timestamp !== undefined) copy.timestamp = turn.timestamp;
      turns.push(copy);
    }
  } else {
    const userText = nonEmptyString(info.description) ?? nonEmptyString(info.title);
    if (userText !== undefined) {
      turns.push({
        id: "fallback-user",
        role: "user",
        text: userText,
      });
    }

    let hasMessage = false;
    if (Array.isArray(info.entries)) {
      for (const entry of info.entries) {
        if (entry.kind !== "message" || typeof entry.text !== "string" || entry.text.trim() === "") {
          continue;
        }
        hasMessage = true;
        const msgTurn: SubagentChatTurn = {
          id: entry.id,
          role: "assistant",
          text: entry.text,
        };
        if (entry.timestamp !== undefined) msgTurn.timestamp = entry.timestamp;
        turns.push(msgTurn);
      }
    }

    if (!hasMessage) {
      const outputText = nonEmptyString(info.lastOutput);
      if (outputText !== undefined) {
        turns.push({
          id: "fallback-assistant",
          role: "assistant",
          text: outputText,
        });
      }
    }
  }

  if (info.status === "running" && typeof info.liveReply === "string" && info.liveReply.trim() !== "") {
    const last = turns[turns.length - 1];
    if (last === undefined || last.role !== "assistant" || last.text.trim() !== info.liveReply.trim()) {
      turns.push({
        id: "live-reply",
        role: "assistant",
        text: info.liveReply,
      });
    }
  }

  return turns;
}

export function sameSubagentInfo(left: SubagentInfo, right: SubagentInfo): boolean {
  if (left === right) return true;
  const leftChat = left.chat ?? [];
  const rightChat = right.chat ?? [];
  if (
    left.subagentId !== right.subagentId
    || left.parentAgentId !== right.parentAgentId
    || left.toolCallId !== right.toolCallId
    || left.title !== right.title
    || left.description !== right.description
    || left.status !== right.status
    || left.activity !== right.activity
    || left.toolCount !== right.toolCount
    || left.createdAt !== right.createdAt
    || left.updatedAt !== right.updatedAt
    || left.lastOutput !== right.lastOutput
    || left.model !== right.model
    || left.reasoningEffort !== right.reasoningEffort
    || left.liveReply !== right.liveReply
    || leftChat.length !== rightChat.length
    || left.entries.length !== right.entries.length
  ) {
    return false;
  }
  const chatLen = leftChat.length;
  if (chatLen > 0) {
    if (!sameChatTurn(leftChat[chatLen - 1], rightChat[chatLen - 1])) return false;
    if (!sameChatTurn(leftChat[0], rightChat[0])) return false;
    for (let i = 1; i < chatLen - 1; i++) {
      if (!sameChatTurn(leftChat[i], rightChat[i])) return false;
    }
  }
  const len = left.entries.length;
  if (len === 0) return true;
  if (!sameEntry(left.entries[len - 1], right.entries[len - 1])) return false;
  if (!sameEntry(left.entries[0], right.entries[0])) return false;
  for (let i = 1; i < len - 1; i++) {
    if (!sameEntry(left.entries[i], right.entries[i])) return false;
  }
  return true;
}

function entryKey(item: Pick<SubagentInfo, "parentAgentId" | "subagentId">): string {
  return `${item.parentAgentId}:${item.subagentId}`;
}

export type SubagentSyncClient = Pick<PluginClientContext, "subscribe" | "rpc">;

type SubscriptionHandle = (() => void) | { release?: () => Promise<void> | void };

function disposeHandle(handle: SubscriptionHandle | null): void {
  if (handle === null) return;
  try {
    if (typeof handle === "function") {
      handle();
    } else if (typeof handle.release === "function") {
      void Promise.resolve(handle.release()).catch((error) => {
        report("subagent cards unsubscribe", error);
      });
    }
  } catch (error) {
    report("subagent cards unsubscribe", error);
  }
}

export function createSubagentStore() {
  let byKey = new Map<string, SubagentInfo>();
  let listeners = new Set<() => void>();
  let version = 0;
  let boundClient: Partial<SubagentSyncClient> | null = null;
  let subscriptionHandle: SubscriptionHandle | null = null;
  let syncActive = false;
  let syncGeneration = 0;

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        report("subagent store listener", error);
      }
    }
  }

  const getVersion = (): number => version;
  const size = (): number => byKey.size;

  const hasClientSubscription = (): boolean => {
    return boundClient !== null && typeof boundClient.subscribe === "function";
  };

  const applySnapshot = (items: readonly SubagentInfo[]): void => {
    const nextMap = new Map<string, SubagentInfo>();
    let changed = items.length !== byKey.size;

    for (const item of items) {
      const key = entryKey(item);
      const prev = byKey.get(key);
      if (prev !== undefined && sameSubagentInfo(prev, item)) {
        nextMap.set(key, prev);
      } else {
        nextMap.set(key, item);
        changed = true;
      }
    }

    if (!changed && nextMap.size === byKey.size) return;
    byKey = nextMap;
    version += 1;
    notify();
  };

  const applyUpsert = (item: SubagentInfo): void => {
    const key = entryKey(item);
    const prev = byKey.get(key);
    if (prev !== undefined && sameSubagentInfo(prev, item)) return;
    byKey.set(key, item);
    version += 1;
    notify();
  };

  const getByCallId = (callId: string): SubagentInfo | undefined => {
    if (callId === "") return undefined;
    for (const info of byKey.values()) {
      if (info.toolCallId !== null && info.toolCallId === callId) {
        return info;
      }
    }
    return undefined;
  };

  const getBySubagentId = (subagentId: string, parentAgentId?: string): SubagentInfo | undefined => {
    if (subagentId === "") return undefined;
    if (parentAgentId !== undefined && parentAgentId !== "") {
      return byKey.get(`${parentAgentId}:${subagentId}`);
    }
    for (const info of byKey.values()) {
      if (info.subagentId === subagentId) return info;
    }
    return undefined;
  };

  /** Return all tracked sub-agents belonging strictly to `parentAgentId`. */
  const listByParent = (parentAgentId: string): SubagentInfo[] => {
    if (parentAgentId === "") return [];
    const result: SubagentInfo[] = [];
    for (const info of byKey.values()) {
      if (info.parentAgentId === parentAgentId) {
        result.push(info);
      }
    }
    return result;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      startSync();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        stopSync();
      }
    };
  };

  const bindClient = (client: Partial<SubagentSyncClient> | null): (() => void) => {
    if (boundClient === client) {
      return () => {
        if (boundClient === client) {
          stopSync();
          boundClient = null;
        }
      };
    }
    stopSync();
    boundClient = client;
    if (listeners.size > 0) {
      startSync();
    }
    return () => {
      if (boundClient === client) {
        stopSync();
        boundClient = null;
      }
    };
  };

  function startSync(): void {
    if (syncActive) return;
    const client = boundClient;
    if (client === null || typeof client.subscribe !== "function") return;

    syncActive = true;
    const gen = ++syncGeneration;
    let receivedLiveEvent = false;

    try {
      const handle = client.subscribe(
        subagentCardsSubscription,
        {},
        (event) => {
          if (gen !== syncGeneration) return;
          receivedLiveEvent = true;
          if (event.type === "snapshot") {
            applySnapshot(event.items);
          } else if (event.type === "upsert") {
            applyUpsert(event.item);
          }
        },
      );
      subscriptionHandle = handle as SubscriptionHandle;
    } catch (error) {
      report("subagent cards subscribe", error);
      syncActive = false;
      return;
    }

    if (typeof client.rpc === "function") {
      try {
        void Promise.resolve(client.rpc(subagentCardsSnapshotRpc, {}))
          .then((result) => {
            if (gen !== syncGeneration || receivedLiveEvent) return;
            if (result !== undefined && Array.isArray(result.items)) {
              applySnapshot(result.items);
            }
          })
          .catch((error) => {
            report("subagent cards snapshot", error);
          });
      } catch (error) {
        report("subagent cards snapshot", error);
      }
    }
  }

  function stopSync(): void {
    syncActive = false;
    syncGeneration += 1;
    const handle = subscriptionHandle;
    subscriptionHandle = null;
    disposeHandle(handle);
  }

  const reset = (): void => {
    stopSync();
    boundClient = null;
    byKey.clear();
    listeners.clear();
    version = 0;
  };

  return {
    getVersion,
    size,
    hasClientSubscription,
    applySnapshot,
    applyUpsert,
    getByCallId,
    getBySubagentId,
    listByParent,
    subscribe,
    bindClient,
    reset,
  };
}

export type SubagentStore = ReturnType<typeof createSubagentStore>;

export const subagentStore = createSubagentStore();
