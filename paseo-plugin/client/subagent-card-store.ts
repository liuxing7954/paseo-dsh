import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  subagentCardKey,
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
    return DSH_SUBAGENT_TOOLS.has(name);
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
  if (status === "running") {
    endMs = nowMs ?? Date.now();
  } else {
    if (typeof updatedAt !== "string" || updatedAt === "") return null;
    const parsedEnd = Date.parse(updatedAt);
    if (!Number.isFinite(parsedEnd)) return null;
    endMs = parsedEnd;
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

export type SubagentSyncClient = Pick<PluginClientContext, "subscribe" | "rpc">;

type SubscriptionHandle = (() => void) | {
  release?: () => Promise<void> | void;
  ready?: Promise<unknown>;
};

interface SubscriptionOptions {
  onClosed?: (closed?: { error?: unknown }) => void;
}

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

function addToSetIndex(
  index: Map<string, Set<SubagentInfo>>,
  key: string,
  info: SubagentInfo,
): void {
  if (key === "") return;
  let bucket = index.get(key);
  if (bucket === undefined) {
    bucket = new Set<SubagentInfo>();
    index.set(key, bucket);
  }
  bucket.add(info);
}

function removeFromSetIndex(
  index: Map<string, Set<SubagentInfo>>,
  key: string,
  info: SubagentInfo,
): void {
  if (key === "") return;
  const bucket = index.get(key);
  if (bucket === undefined) return;
  bucket.delete(info);
  if (bucket.size === 0) index.delete(key);
}

/** Replace one entry in place so the bucket keeps its insertion order. */
function replaceInSetIndex(
  index: Map<string, Set<SubagentInfo>>,
  key: string,
  oldInfo: SubagentInfo,
  newInfo: SubagentInfo,
): void {
  if (key === "") return;
  const bucket = index.get(key);
  if (bucket === undefined || !bucket.has(oldInfo)) {
    removeFromSetIndex(index, key, oldInfo);
    addToSetIndex(index, key, newInfo);
    return;
  }
  const next = new Set<SubagentInfo>();
  for (const entry of bucket) {
    next.add(entry === oldInfo ? newInfo : entry);
  }
  index.set(key, next);
}

function addToParentIndex(
  index: Map<string, Map<string, SubagentInfo>>,
  key: string,
  info: SubagentInfo,
): void {
  let bucket = index.get(info.parentAgentId);
  if (bucket === undefined) {
    bucket = new Map<string, SubagentInfo>();
    index.set(info.parentAgentId, bucket);
  }
  bucket.set(key, info);
}

function removeFromParentIndex(
  index: Map<string, Map<string, SubagentInfo>>,
  info: SubagentInfo,
): void {
  const key = subagentCardKey(info.parentAgentId, info.subagentId);
  const bucket = index.get(info.parentAgentId);
  if (bucket === undefined) return;
  bucket.delete(key);
  if (bucket.size === 0) index.delete(info.parentAgentId);
}

function sameParentBucket(
  left: Map<string, SubagentInfo> | undefined,
  right: Map<string, SubagentInfo> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (left.size !== right.size) return false;
  const leftEntries = left.entries();
  const rightEntries = right.entries();
  for (let i = 0; i < left.size; i++) {
    const nextLeft = leftEntries.next();
    const nextRight = rightEntries.next();
    if (nextLeft.done || nextRight.done) return false;
    if (nextLeft.value[0] !== nextRight.value[0]) return false;
    if (nextLeft.value[1] !== nextRight.value[1]) return false;
  }
  return true;
}

export interface CreateSubagentStoreOptions {
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export function createSubagentStore(options: CreateSubagentStoreOptions = {}) {
  const retryBaseMs = typeof options.retryBaseMs === "number" && options.retryBaseMs > 0
    ? options.retryBaseMs
    : 1000;
  const retryMaxMs = typeof options.retryMaxMs === "number" && options.retryMaxMs > 0
    ? options.retryMaxMs
    : 30000;

  let byKey = new Map<string, SubagentInfo>();
  let byCallId = new Map<string, Set<SubagentInfo>>();
  let bySubagentId = new Map<string, Set<SubagentInfo>>();
  let byParent = new Map<string, Map<string, SubagentInfo>>();

  let listeners = new Set<() => void>();
  let version = 0;
  let parentVersions = new Map<string, number>();
  let parentListeners = new Map<string, Set<() => void>>();

  let bindings: Array<{ client: Partial<SubagentSyncClient> | null; token: number }> = [];
  let nextBindingToken = 0;
  let subscriptionHandle: SubscriptionHandle | null = null;
  let syncActive = false;
  let syncGeneration = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;

  function activeClient(): Partial<SubagentSyncClient> | null {
    if (bindings.length === 0) return null;
    const last = bindings[bindings.length - 1];
    return last === undefined ? null : last.client;
  }

  function hasListeners(): boolean {
    if (listeners.size > 0) return true;
    for (const set of parentListeners.values()) {
      if (set.size > 0) return true;
    }
    return false;
  }

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        report("subagent store listener", error);
      }
    }
  }

  function notifyParent(parentAgentId: string): void {
    const set = parentListeners.get(parentAgentId);
    if (set === undefined) return;
    for (const listener of [...set]) {
      try {
        listener();
      } catch (error) {
        report("subagent store parent listener", error);
      }
    }
  }

  function bumpParent(parentAgentId: string): void {
    parentVersions.set(parentAgentId, (parentVersions.get(parentAgentId) ?? 0) + 1);
    notifyParent(parentAgentId);
  }

  /** Drop version entries once a parent has no subagents and no active listeners. */
  function pruneParentVersion(parentAgentId: string): void {
    if (byParent.has(parentAgentId)) return;
    const set = parentListeners.get(parentAgentId);
    if (set !== undefined && set.size > 0) return;
    parentVersions.delete(parentAgentId);
  }

  function removeFromIndices(info: SubagentInfo): void {
    if (info.toolCallId !== null) {
      removeFromSetIndex(byCallId, info.toolCallId, info);
    }
    removeFromSetIndex(bySubagentId, info.subagentId, info);
    removeFromParentIndex(byParent, info);
  }

  function addToIndices(key: string, info: SubagentInfo): void {
    if (info.toolCallId !== null) {
      addToSetIndex(byCallId, info.toolCallId, info);
    }
    addToSetIndex(bySubagentId, info.subagentId, info);
    addToParentIndex(byParent, key, info);
  }

  function reindex(key: string, oldInfo: SubagentInfo, newInfo: SubagentInfo): void {
    // `key` is derived from `parentAgentId` + `subagentId` and reindex only runs
    // for an existing `byKey.get(key)` entry: those two ids are immutable for
    // the entry. Only `toolCallId` can move between buckets.
    if (oldInfo.toolCallId === newInfo.toolCallId) {
      if (newInfo.toolCallId !== null) {
        replaceInSetIndex(byCallId, newInfo.toolCallId, oldInfo, newInfo);
      }
    } else {
      if (oldInfo.toolCallId !== null) {
        removeFromSetIndex(byCallId, oldInfo.toolCallId, oldInfo);
      }
      if (newInfo.toolCallId !== null) {
        addToSetIndex(byCallId, newInfo.toolCallId, newInfo);
      }
    }
    replaceInSetIndex(bySubagentId, newInfo.subagentId, oldInfo, newInfo);
    addToParentIndex(byParent, key, newInfo);
  }

  const getVersion = (): number => version;
  const size = (): number => byKey.size;

  const getParentVersion = (parentAgentId: string): number => {
    return parentVersions.get(parentAgentId) ?? 0;
  };

  const hasClientSubscription = (): boolean => {
    const client = activeClient();
    return client !== null && typeof client.subscribe === "function";
  };

  const applySnapshot = (items: readonly SubagentInfo[]): void => {
    const nextByKey = new Map<string, SubagentInfo>();
    const nextByCallId = new Map<string, Set<SubagentInfo>>();
    const nextBySubagentId = new Map<string, Set<SubagentInfo>>();
    const nextByParent = new Map<string, Map<string, SubagentInfo>>();
    let changed = items.length !== byKey.size;

    for (const item of items) {
      const key = subagentCardKey(item.parentAgentId, item.subagentId);
      const prev = byKey.get(key);
      let stored: SubagentInfo;
      if (prev !== undefined && sameSubagentInfo(prev, item)) {
        stored = prev;
      } else {
        stored = item;
        changed = true;
      }
      nextByKey.set(key, stored);
      if (stored.toolCallId !== null) {
        addToSetIndex(nextByCallId, stored.toolCallId, stored);
      }
      addToSetIndex(nextBySubagentId, stored.subagentId, stored);
      addToParentIndex(nextByParent, key, stored);
    }

    if (!changed && nextByKey.size === byKey.size) return;

    const changedParents: string[] = [];
    const parents = new Set<string>();
    for (const parent of byParent.keys()) parents.add(parent);
    for (const parent of nextByParent.keys()) parents.add(parent);
    for (const parent of parents) {
      if (!sameParentBucket(byParent.get(parent), nextByParent.get(parent))) {
        changedParents.push(parent);
      }
    }

    byKey = nextByKey;
    byCallId = nextByCallId;
    bySubagentId = nextBySubagentId;
    byParent = nextByParent;
    version += 1;
    notify();
    for (const parent of changedParents) {
      bumpParent(parent);
    }
    for (const parent of parents) {
      pruneParentVersion(parent);
    }
  };

  const applyUpsert = (item: SubagentInfo): void => {
    const key = subagentCardKey(item.parentAgentId, item.subagentId);
    const prev = byKey.get(key);
    if (prev !== undefined && sameSubagentInfo(prev, item)) return;
    byKey.set(key, item);
    if (prev !== undefined) {
      reindex(key, prev, item);
    } else {
      addToIndices(key, item);
    }
    version += 1;
    notify();
    bumpParent(item.parentAgentId);
  };

  const applyRemove = (parentAgentId: string, subagentId: string): void => {
    const key = subagentCardKey(parentAgentId, subagentId);
    const prev = byKey.get(key);
    if (prev === undefined) return;
    byKey.delete(key);
    removeFromIndices(prev);
    version += 1;
    notify();
    bumpParent(parentAgentId);
    pruneParentVersion(parentAgentId);
  };

  const getByCallId = (callId: string): SubagentInfo | undefined => {
    if (callId === "") return undefined;
    const bucket = byCallId.get(callId);
    if (bucket === undefined || bucket.size === 0) return undefined;
    for (const info of bucket) return info;
    return undefined;
  };

  const getBySubagentId = (subagentId: string, parentAgentId?: string): SubagentInfo | undefined => {
    if (subagentId === "") return undefined;
    if (parentAgentId !== undefined && parentAgentId !== "") {
      return byKey.get(subagentCardKey(parentAgentId, subagentId));
    }
    const bucket = bySubagentId.get(subagentId);
    if (bucket === undefined || bucket.size === 0) return undefined;
    for (const info of bucket) return info;
    return undefined;
  };

  /** Return all tracked sub-agents belonging strictly to `parentAgentId`. */
  const listByParent = (parentAgentId: string): SubagentInfo[] => {
    if (parentAgentId === "") return [];
    const bucket = byParent.get(parentAgentId);
    if (bucket === undefined) return [];
    return Array.from(bucket.values());
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      startSync();
    }
    return () => {
      listeners.delete(listener);
      if (!hasListeners()) {
        stopSync();
      }
    };
  };

  const subscribeParent = (parentAgentId: string, listener: () => void): (() => void) => {
    let set = parentListeners.get(parentAgentId);
    const isFirst = set === undefined || set.size === 0;
    if (set === undefined) {
      set = new Set<() => void>();
      parentListeners.set(parentAgentId, set);
    }
    set.add(listener);
    if (isFirst) {
      startSync();
    }
    return () => {
      const current = parentListeners.get(parentAgentId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) {
        parentListeners.delete(parentAgentId);
        pruneParentVersion(parentAgentId);
      }
      if (!hasListeners()) {
        stopSync();
      }
    };
  };

  const bindClient = (client: Partial<SubagentSyncClient> | null): (() => void) => {
    const entry = { client, token: ++nextBindingToken };
    const previousActive = activeClient();
    bindings.push(entry);
    if (previousActive !== client) {
      stopSync();
      if (hasListeners()) startSync();
    }
    return () => {
      const index = bindings.findIndex((item) => item.token === entry.token);
      if (index === -1) return;
      const before = activeClient();
      bindings.splice(index, 1);
      const after = activeClient();
      if (before !== after) {
        stopSync();
        if (hasListeners()) startSync();
      }
    };
  };

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect(_error?: unknown): void {
    clearReconnectTimer();
    const delay = Math.min(retryMaxMs, retryBaseMs * Math.pow(2, reconnectAttempts));
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!hasListeners()) return;
      const client = activeClient();
      if (client === null || typeof client.subscribe !== "function") return;
      startSync();
    }, delay);
  }

  function failSync(label: string, error: unknown, handle: SubscriptionHandle | null): void {
    report(label, error);
    syncActive = false;
    syncGeneration += 1;
    const current = handle ?? subscriptionHandle;
    if (current !== null) {
      if (subscriptionHandle === current) subscriptionHandle = null;
      disposeHandle(current);
    }
    scheduleReconnect(error);
  }

  function startSync(): void {
    if (syncActive) return;
    const client = activeClient();
    if (client === null || typeof client.subscribe !== "function") return;

    syncActive = true;
    const gen = ++syncGeneration;
    let receivedLiveEvent = false;
    let handle: SubscriptionHandle | null = null;

    const onEvent = (event:
      | { type: "snapshot"; items: SubagentInfo[] }
      | { type: "upsert"; item: SubagentInfo }
      | { type: "remove"; parentAgentId: string; subagentId: string }): void => {
      if (gen !== syncGeneration) return;
      receivedLiveEvent = true;
      reconnectAttempts = 0;
      if (event.type === "snapshot") {
        applySnapshot(event.items);
      } else if (event.type === "upsert") {
        applyUpsert(event.item);
      } else if (event.type === "remove") {
        applyRemove(event.parentAgentId, event.subagentId);
      }
    };

    const onClosed = (closed?: { error?: unknown }): void => {
      if (gen !== syncGeneration) return;
      failSync("subagent cards subscribe closed", closed?.error ?? closed, handle);
    };

    const subscribeOptions: SubscriptionOptions = { onClosed };

    try {
      handle = client.subscribe(
        subagentCardsSubscription,
        {},
        onEvent,
        subscribeOptions as never,
      ) as SubscriptionHandle;
      if (gen !== syncGeneration || !syncActive) {
        // `onClosed` (or stopSync/reset) fired synchronously inside subscribe():
        // `failSync` already invalidated `gen` and scheduled a reconnect.
        // Dispose the orphaned handle now instead of storing it as active.
        disposeHandle(handle);
        return;
      }
      subscriptionHandle = handle;
    } catch (error) {
      syncActive = false;
      syncGeneration += 1;
      scheduleReconnect(error);
      report("subagent cards subscribe", error);
      return;
    }

    if (handle !== null) {
      const readyHandle = handle as { ready?: { then?: unknown } };
      const ready = readyHandle.ready;
      if (ready !== undefined && typeof ready.then === "function") {
        try {
          void Promise.resolve(ready).catch((error) => {
            if (gen !== syncGeneration) return;
            failSync("subagent cards subscribe ready", error, handle);
          });
        } catch (error) {
          if (gen === syncGeneration) failSync("subagent cards subscribe ready", error, handle);
        }
      }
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
    clearReconnectTimer();
    syncActive = false;
    syncGeneration += 1;
    const handle = subscriptionHandle;
    subscriptionHandle = null;
    disposeHandle(handle);
  }

  const reset = (): void => {
    stopSync();
    reconnectAttempts = 0;
    bindings = [];
    byKey = new Map<string, SubagentInfo>();
    byCallId = new Map<string, Set<SubagentInfo>>();
    bySubagentId = new Map<string, Set<SubagentInfo>>();
    byParent = new Map<string, Map<string, SubagentInfo>>();
    listeners = new Set<() => void>();
    parentListeners = new Map<string, Set<() => void>>();
    parentVersions = new Map<string, number>();
    version = 0;
  };

  return {
    getVersion,
    getParentVersion,
    size,
    hasClientSubscription,
    applySnapshot,
    applyUpsert,
    applyRemove,
    getByCallId,
    getBySubagentId,
    listByParent,
    subscribe,
    subscribeParent,
    bindClient,
    reset,
  };
}

export type SubagentStore = ReturnType<typeof createSubagentStore>;

export const subagentStore = createSubagentStore();
