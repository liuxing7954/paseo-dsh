import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  DSH_PROVIDER_ID,
  subagentCardKey,
  subagentCardsSnapshotRpc,
  subagentCardsSubscription,
  type SubagentInfo,
} from "../shared/subagents-api";
import {
  isSubagentCardsLoadFailure,
  loadAllSubagentCards,
  loadDeltaSubagentCards,
  loadManySubagentCards,
  loadSingleSubagentCard,
  mapSubagentStatus,
  releaseSubagentDbConnection,
  resolvePaseoDbPath,
  type SubagentCardsLoadFailure,
} from "./subagent-cards-db";
import {
  clearSubagentTranscriptCache,
  type SubagentTranscriptOptions,
} from "./subagent-transcript";

/**
 * Live service instances sharing the process-wide transcript cache. The cache is keyed by
 * log path under the same `$DSH_HOME`, so it is only cleared when the last owner disposes;
 * a hot reload that creates the next instance before disposing the previous one keeps its entries.
 */
let liveTranscriptCacheOwners = 0;

const DEFAULT_POLL_MS = 4000;
const DEFAULT_DEBOUNCE_MS = 150;
const SUBAGENTS_UPDATE_EVENT = "agent.provider_subagents.update" as const;
/** Matches the title cap the DB loader applies, so a payload-fallback card keeps the same shape. */
const MAX_TITLE_CHARS = 80;
/** Consecutive flushDirty failures logged before the log goes quiet; the backoff keeps doubling regardless. */
const MAX_FLUSH_FAILURE_LOGS = 3;

function truncateTitle(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_TITLE_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

export type SubagentCardsEvent =
  | { type: "snapshot"; items: SubagentInfo[] }
  | { type: "upsert"; item: SubagentInfo }
  | { type: "remove"; parentAgentId: string; subagentId: string };

export interface SubagentEventSubscription {
  subscribe(observer: {
    snapshot: (snapshot: unknown) => void;
    update: (message: unknown) => void;
    error?: (error: unknown) => void;
  }): unknown;
  release?: () => unknown;
  unsubscribe?: () => unknown;
}

export interface PaseoApiLike {
  observeEvents?: (events: [typeof SUBAGENTS_UPDATE_EVENT]) => SubagentEventSubscription;
}

export interface SubagentCardsServiceOptions {
  dbPath?: string;
  providerId?: string;
  dshHome?: string;
  pollMs?: number;
  debounceMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : null;
}

function logService(message: string, error?: unknown): void {
  try {
    const detail = error === undefined
      ? ""
      : `: ${error instanceof Error ? error.message : String(error)}`;
    process.stderr.write(`[dsh-paseo] subagent-cards: ${message}${detail}\n`);
  } catch {
    // Ignore stderr failures.
  }
}

function hashText(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function shallowEqualSubagentInfo(a: SubagentInfo, b: SubagentInfo): boolean {
  if (
    a.subagentId !== b.subagentId
    || a.parentAgentId !== b.parentAgentId
    || a.toolCallId !== b.toolCallId
    || a.title !== b.title
    || a.description !== b.description
    || a.status !== b.status
    || a.activity !== b.activity
    || a.toolCount !== b.toolCount
    || a.createdAt !== b.createdAt
    || a.updatedAt !== b.updatedAt
    || a.lastOutput !== b.lastOutput
    || a.model !== b.model
    || a.reasoningEffort !== b.reasoningEffort
  ) {
    return false;
  }

  if (a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i += 1) {
    const left = a.entries[i];
    const right = b.entries[i];
    if (
      left.id !== right.id
      || left.kind !== right.kind
      || left.status !== right.status
      || left.timestamp !== right.timestamp
      || left.text.length !== right.text.length
      || hashText(left.text) !== hashText(right.text)
    ) {
      return false;
    }
  }

  if (a.chat.length !== b.chat.length) return false;
  for (let i = 0; i < a.chat.length; i += 1) {
    const left = a.chat[i];
    const right = b.chat[i];
    if (
      left.id !== right.id
      || left.role !== right.role
      || left.timestamp !== right.timestamp
      || left.text.length !== right.text.length
      || hashText(left.text) !== hashText(right.text)
    ) {
      return false;
    }
  }

  return true;
}

export class SubagentCardIndex {
  private readonly dbPath: string;
  private readonly providerId: string;
  private readonly transcriptOptions?: SubagentTranscriptOptions;
  private readonly pollMs: number;
  private readonly debounceMs: number;

  private readonly cache = new Map<string, SubagentInfo>();
  private readonly subscribers = new Set<(event: SubagentCardsEvent) => void>();
  private readonly dirtyKeys = new Map<string, { parentAgentId: string; subagentId: string }>();

  private started = false;
  private disposed = false;
  private boundPaseo = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Consecutive flushDirty failures; drives the exponential retry delay. */
  private flushFailures = 0;
  private eventSub: SubagentEventSubscription | null = null;
  private eventUnsubscribe: (() => unknown) | null = null;

  constructor(options: SubagentCardsServiceOptions = {}) {
    this.dbPath = options.dbPath ?? resolvePaseoDbPath();
    this.providerId = options.providerId ?? DSH_PROVIDER_ID;
    this.transcriptOptions = options.dshHome !== undefined ? { dshHome: options.dshHome } : undefined;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    liveTranscriptCacheOwners += 1;
  }

  ensureStarted(paseo?: PaseoApiLike): boolean {
    if (this.disposed) return false;

    let justStarted = false;
    if (!this.started) {
      this.started = true;
      justStarted = true;
      this.refreshAll(false);
    }

    if (!this.boundPaseo && paseo !== undefined && typeof paseo.observeEvents === "function") {
      this.boundPaseo = true;
      try {
        const sub = paseo.observeEvents([SUBAGENTS_UPDATE_EVENT]);
        this.eventSub = sub;
        const unsubscribe = sub.subscribe({
          snapshot: () => {},
          update: (message) => this.handleEvent(message),
          error: (error) => {
            logService("event stream error", error);
          },
        });
        if (typeof unsubscribe === "function") {
          this.eventUnsubscribe = unsubscribe as () => unknown;
        }
      } catch (error) {
        logService("could not observe subagent events", error);
      }
    }

    return justStarted;
  }

  refreshAll(broadcast = true): void {
    if (this.disposed) return;
    const result = loadAllSubagentCards(this.dbPath, this.providerId, this.transcriptOptions);
    if (isSubagentCardsLoadFailure(result)) {
      logService("refreshAll failed; keeping cached cards", result.error);
      return;
    }
    const seen = new Set<string>();
    for (const item of result) {
      seen.add(subagentCardKey(item.parentAgentId, item.subagentId));
      this.applyUpsert(item, broadcast);
    }
    for (const key of [...this.cache.keys()]) {
      if (!seen.has(key)) {
        this.removeKey(key, broadcast);
      }
    }
  }

  refreshDelta(broadcast = true): void {
    if (this.disposed) return;
    const result = loadDeltaSubagentCards(
      this.dbPath,
      this.cache,
      this.providerId,
      this.transcriptOptions,
    );
    if (isSubagentCardsLoadFailure(result)) {
      logService("refreshDelta failed; keeping cached cards", result.error);
      return;
    }
    for (const key of result.removedKeys) {
      this.removeKey(key, broadcast);
    }
    for (const item of result.upserts) {
      this.applyUpsert(item, broadcast);
    }
  }

  handleEvent(message: unknown): void {
    if (this.disposed || !isRecord(message)) return;

    let payload: Record<string, unknown> | null = null;
    if (message.type === SUBAGENTS_UPDATE_EVENT && isRecord(message.payload)) {
      payload = message.payload;
    } else if (typeof message.kind === "string") {
      payload = message;
    }
    if (payload === null) return;

    const kind = payload.kind;
    if (kind === "upsert") {
      const sub = payload.subagent;
      if (!isRecord(sub) || sub.provider !== this.providerId) return;

      const parentAgentId = nonEmptyString(sub.parentAgentId);
      const subagentId = nonEmptyString(sub.id);
      if (parentAgentId === null || subagentId === null) return;

      const fresh = loadSingleSubagentCard(
        this.dbPath,
        parentAgentId,
        subagentId,
        this.providerId,
        this.transcriptOptions,
      );
      if (isSubagentCardsLoadFailure(fresh)) {
        // The DB is unreadable right now: keep whatever the cache holds instead of broadcasting a
        // degraded card built from the event payload. The dirty sync retries once the DB is back.
        logService("handleEvent upsert reload failed; keeping cached card", fresh.error);
      } else if (fresh !== null) {
        this.applyUpsert(fresh, true);
      } else {
        const key = subagentCardKey(parentAgentId, subagentId);
        const prev = this.cache.get(key);
        const title = truncateTitle(
          nonEmptyString(sub.title)
          ?? nonEmptyString(sub.description)
          ?? prev?.title
          ?? subagentId,
        );
        const description = typeof sub.description === "string"
          ? sub.description
          : (sub.description === null ? null : (prev?.description ?? null));
        const toolCallId = typeof sub.toolCallId === "string"
          ? sub.toolCallId
          : (sub.toolCallId === null ? null : (prev?.toolCallId ?? null));
        const createdAt = typeof sub.createdAt === "string"
          ? sub.createdAt
          : (sub.createdAt === null ? null : (prev?.createdAt ?? null));
        const updatedAt = typeof sub.updatedAt === "string"
          ? sub.updatedAt
          : (sub.updatedAt === null ? null : (prev?.updatedAt ?? null));

        const merged: SubagentInfo = {
          subagentId,
          parentAgentId,
          toolCallId,
          title,
          description,
          status: mapSubagentStatus(sub.status),
          activity: prev?.activity ?? null,
          toolCount: prev?.toolCount ?? 0,
          createdAt,
          updatedAt,
          lastOutput: prev?.lastOutput ?? null,
          entries: prev?.entries ?? [],
          model: prev?.model ?? "",
          reasoningEffort: prev?.reasoningEffort ?? "",
          chat: prev?.chat ?? [],
        };
        this.applyUpsert(merged, true);
      }
      this.scheduleDirtySync(parentAgentId, subagentId);
      return;
    }

    if (kind === "timeline") {
      const parentAgentId = nonEmptyString(payload.parentAgentId);
      const subagentId = nonEmptyString(payload.subagentId);
      if (parentAgentId === null || subagentId === null) return;

      const key = subagentCardKey(parentAgentId, subagentId);
      if ("provider" in payload && payload.provider !== undefined) {
        if (payload.provider !== this.providerId) return;
      } else if (!this.cache.has(key)) {
        return;
      }
      this.scheduleDirtySync(parentAgentId, subagentId);
      return;
    }

    if (kind === "remove") {
      const parentAgentId = nonEmptyString(payload.parentAgentId);
      const subagentId = nonEmptyString(payload.subagentId);
      if (parentAgentId === null || subagentId === null) return;
      this.removeKey(subagentCardKey(parentAgentId, subagentId), true);
    }
  }

  getSnapshot(): SubagentInfo[] {
    return [...this.cache.values()];
  }

  subscribe(
    push: (event: SubagentCardsEvent) => void | Promise<void>,
    signal?: AbortSignal,
  ): () => void {
    if (this.disposed || signal?.aborted) {
      return () => {};
    }

    let active = true;
    const cleanup = (): void => {
      if (!active) return;
      active = false;
      this.subscribers.delete(listener);
      signal?.removeEventListener("abort", cleanup);
      if (this.subscribers.size === 0) {
        this.stopPoll();
      }
    };
    const listener = (event: SubagentCardsEvent): void => {
      if (!active) return;
      void Promise.resolve().then(() => push(event)).catch((error) => this.logPushFailure(error));
    };

    this.subscribers.add(listener);
    signal?.addEventListener("abort", cleanup, { once: true });
    this.startPoll();
    void Promise.resolve()
      .then(() => push({ type: "snapshot", items: this.getSnapshot() }))
      .catch((error) => this.logPushFailure(error));
    return cleanup;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.stopPoll();
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const unsubscribe = this.eventUnsubscribe;
    this.eventUnsubscribe = null;
    if (unsubscribe !== null) {
      try {
        const result = unsubscribe();
        if (result && typeof (result as Promise<unknown>).catch === "function") {
          (result as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Ignore unsubscribe failures during shutdown.
      }
    }

    const eventSub = this.eventSub;
    this.eventSub = null;
    if (eventSub !== null) {
      try {
        if (typeof eventSub.release === "function") {
          const result = eventSub.release();
          if (result && typeof (result as Promise<unknown>).catch === "function") {
            (result as Promise<unknown>).catch(() => {});
          }
        } else if (typeof eventSub.unsubscribe === "function") {
          eventSub.unsubscribe();
        } else if (typeof eventSub === "function") {
          (eventSub as () => unknown)();
        }
      } catch {
        // Ignore release failures during shutdown.
      }
    }

    this.subscribers.clear();
    this.dirtyKeys.clear();
    this.cache.clear();
    this.flushFailures = 0;

    // Release only what this instance owns: its own DB path (other paths stay cached) and, when it
    // is the last live instance, the shared transcript cache. Keeps a plugin hot reload from
    // leaking fds, prepared statements and frozen transcript snapshots.
    releaseSubagentDbConnection(this.dbPath);
    liveTranscriptCacheOwners = Math.max(0, liveTranscriptCacheOwners - 1);
    if (liveTranscriptCacheOwners === 0) {
      clearSubagentTranscriptCache();
    }
  }

  private startPoll(): void {
    if (this.disposed || this.pollTimer !== null) return;
    this.pollTimer = setInterval(() => {
      this.refreshDelta(true);
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  private stopPoll(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private logPushFailure(error: unknown): void {
    logService("push failed", error);
  }

  private broadcast(event: SubagentCardsEvent): void {
    for (const listener of [...this.subscribers]) {
      try {
        listener(event);
      } catch (error) {
        this.logPushFailure(error);
      }
    }
  }

  private applyUpsert(item: SubagentInfo, broadcast: boolean): void {
    const key = subagentCardKey(item.parentAgentId, item.subagentId);
    const prev = this.cache.get(key);
    if (prev !== undefined && shallowEqualSubagentInfo(prev, item)) return;
    this.cache.set(key, item);
    if (broadcast) {
      this.broadcast({ type: "upsert", item });
    }
  }

  private removeKey(key: string, broadcast = true): void {
    const existing = this.cache.get(key);
    this.cache.delete(key);
    this.dirtyKeys.delete(key);
    if (broadcast && existing !== undefined) {
      this.broadcast({
        type: "remove",
        parentAgentId: existing.parentAgentId,
        subagentId: existing.subagentId,
      });
    }
  }

  private armDebounceTimer(delayMs: number = this.debounceMs): void {
    if (this.disposed || this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flushDirty();
    }, delayMs);
    this.debounceTimer.unref?.();
  }

  private scheduleDirtySync(parentAgentId: string, subagentId: string): void {
    if (this.disposed) return;
    this.dirtyKeys.set(subagentCardKey(parentAgentId, subagentId), { parentAgentId, subagentId });
    this.armDebounceTimer();
  }

  private flushDirty(): void {
    if (this.disposed || this.dirtyKeys.size === 0) return;
    const batch = [...this.dirtyKeys.values()];
    this.dirtyKeys.clear();
    const result = loadManySubagentCards(
      this.dbPath,
      batch,
      this.providerId,
      this.transcriptOptions,
    );
    if (isSubagentCardsLoadFailure(result)) {
      // The DB is unavailable (deleted, locked, being replaced...). Back off exponentially, capped at
      // the poll interval, and stop logging after a few misses so an unreachable DB cannot spin the
      // event loop at debounce speed or flood stderr. A success below resets both counters.
      this.flushFailures += 1;
      if (this.flushFailures <= MAX_FLUSH_FAILURE_LOGS) {
        logService(`flushDirty failed (${this.flushFailures}); re-queueing dirty cards`, result.error);
      }
      for (const { parentAgentId, subagentId } of batch) {
        this.dirtyKeys.set(subagentCardKey(parentAgentId, subagentId), { parentAgentId, subagentId });
      }
      const backoff = Math.min(this.pollMs, this.debounceMs * 2 ** (this.flushFailures - 1));
      this.armDebounceTimer(backoff);
      return;
    }
    this.flushFailures = 0;
    for (const { parentAgentId, subagentId } of batch) {
      const key = subagentCardKey(parentAgentId, subagentId);
      const item = result.get(key);
      if (item !== undefined) {
        this.applyUpsert(item, true);
      } else {
        this.removeKey(key, true);
      }
    }
  }
}

export function createSubagentCardsService(
  options?: SubagentCardsServiceOptions,
): SubagentCardIndex {
  return new SubagentCardIndex(options);
}

export function registerSubagentCards(
  server: PluginServerContext,
  options?: SubagentCardsServiceOptions,
): () => void {
  const service = createSubagentCardsService(options);

  server.handle(subagentCardsSnapshotRpc, async (_input, context) => {
    const justStarted = service.ensureStarted(context?.paseo);
    if (!justStarted) {
      service.refreshDelta(false);
    }
    return { items: service.getSnapshot() };
  });

  // Intentionally synchronous: returning a Promise would let Paseo close the
  // subscription as soon as it settles, while returning the cleanup keeps it
  // alive until `context.signal` aborts and lets unit tests detach directly.
  server.handle(subagentCardsSubscription, (_input, context) => {
    service.ensureStarted(context?.paseo);
    const cleanup = service.subscribe((event) => context.push(event), context.signal);
    return cleanup as unknown as void;
  });

  return () => service.dispose();
}
