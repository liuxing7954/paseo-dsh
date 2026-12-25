import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  DSH_PROVIDER_ID,
  subagentCardsSnapshotRpc,
  subagentCardsSubscription,
  type SubagentInfo,
} from "../shared/subagents-api";
import {
  loadAllSubagentCards,
  loadDeltaSubagentCards,
  loadSingleSubagentCard,
  mapSubagentStatus,
  resolvePaseoDbPath,
} from "./subagent-cards-db";
import type { SubagentTranscriptOptions } from "./subagent-transcript";

const DEFAULT_POLL_MS = 4000;
const DEFAULT_DEBOUNCE_MS = 150;
const SUBAGENTS_UPDATE_EVENT = "agent.provider_subagents.update" as const;

export type SubagentCardsEvent =
  | { type: "snapshot"; items: SubagentInfo[] }
  | { type: "upsert"; item: SubagentInfo };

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

function cacheKey(parentAgentId: string, subagentId: string): string {
  return `${parentAgentId}:${subagentId}`;
}

export class SubagentCardIndex {
  private readonly dbPath: string;
  private readonly providerId: string;
  private readonly transcriptOptions?: SubagentTranscriptOptions;
  private readonly pollMs: number;
  private readonly debounceMs: number;

  private readonly cache = new Map<string, SubagentInfo>();
  private readonly serialized = new Map<string, string>();
  private readonly subscribers = new Set<(event: SubagentCardsEvent) => void>();
  private readonly dirtyKeys = new Map<string, { parentAgentId: string; subagentId: string }>();

  private started = false;
  private disposed = false;
  private boundPaseo = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private eventSub: SubagentEventSubscription | null = null;
  private eventUnsubscribe: (() => unknown) | null = null;

  constructor(options: SubagentCardsServiceOptions = {}) {
    this.dbPath = options.dbPath ?? resolvePaseoDbPath();
    this.providerId = options.providerId ?? DSH_PROVIDER_ID;
    this.transcriptOptions = options.dshHome !== undefined ? { dshHome: options.dshHome } : undefined;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  ensureStarted(paseo?: PaseoApiLike): boolean {
    if (this.disposed) return false;

    let justStarted = false;
    if (!this.started) {
      this.started = true;
      justStarted = true;
      this.refreshAll(false);
      this.pollTimer = setInterval(() => {
        this.refreshDelta(true);
      }, this.pollMs);
      this.pollTimer.unref?.();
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
            process.stderr.write(
              `[dsh-paseo] subagent cards event stream error: ${error instanceof Error ? error.message : String(error)}\n`,
            );
          },
        });
        if (typeof unsubscribe === "function") {
          this.eventUnsubscribe = unsubscribe as () => unknown;
        }
      } catch (error) {
        process.stderr.write(
          `[dsh-paseo] could not observe subagent events: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }

    return justStarted;
  }

  refreshAll(broadcast = true): void {
    if (this.disposed) return;
    const items = loadAllSubagentCards(this.dbPath, this.providerId, this.transcriptOptions);
    const seen = new Set<string>();
    for (const item of items) {
      seen.add(cacheKey(item.parentAgentId, item.subagentId));
      this.applyUpsert(item, broadcast);
    }
    for (const key of [...this.cache.keys()]) {
      if (!seen.has(key)) {
        this.removeKey(key);
      }
    }
  }

  refreshDelta(broadcast = true): void {
    if (this.disposed) return;
    const { upserts, removedKeys } = loadDeltaSubagentCards(
      this.dbPath,
      this.cache,
      this.providerId,
      this.transcriptOptions,
    );
    for (const key of removedKeys) {
      this.removeKey(key);
    }
    for (const item of upserts) {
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

      const key = cacheKey(parentAgentId, subagentId);
      const prev = this.cache.get(key);
      const title = nonEmptyString(sub.title)
        ?? nonEmptyString(sub.description)
        ?? prev?.title
        ?? subagentId;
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
        liveReply: prev?.liveReply ?? "",
      };
      this.applyUpsert(merged, true);
      this.scheduleDirtySync(parentAgentId, subagentId);
      return;
    }

    if (kind === "timeline") {
      const parentAgentId = nonEmptyString(payload.parentAgentId);
      const subagentId = nonEmptyString(payload.subagentId);
      if (parentAgentId === null || subagentId === null) return;

      const key = cacheKey(parentAgentId, subagentId);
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
      this.removeKey(cacheKey(parentAgentId, subagentId));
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
    };
    const listener = (event: SubagentCardsEvent): void => {
      if (!active) return;
      void Promise.resolve(push(event)).catch(() => {});
    };

    this.subscribers.add(listener);
    signal?.addEventListener("abort", cleanup, { once: true });
    void Promise.resolve(push({ type: "snapshot", items: this.getSnapshot() })).catch(() => {});
    return cleanup;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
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
  }

  private applyUpsert(item: SubagentInfo, broadcast: boolean): void {
    const key = cacheKey(item.parentAgentId, item.subagentId);
    const encoded = JSON.stringify(item);
    if (this.serialized.get(key) === encoded) return;
    this.cache.set(key, item);
    this.serialized.set(key, encoded);
    if (broadcast) {
      const event: SubagentCardsEvent = { type: "upsert", item };
      for (const listener of [...this.subscribers]) {
        listener(event);
      }
    }
  }

  private removeKey(key: string): void {
    this.cache.delete(key);
    this.serialized.delete(key);
    this.dirtyKeys.delete(key);
  }

  private scheduleDirtySync(parentAgentId: string, subagentId: string): void {
    if (this.disposed) return;
    this.dirtyKeys.set(cacheKey(parentAgentId, subagentId), { parentAgentId, subagentId });
    if (this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flushDirty();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private flushDirty(): void {
    if (this.disposed || this.dirtyKeys.size === 0) return;
    const batch = [...this.dirtyKeys.values()];
    this.dirtyKeys.clear();
    for (const { parentAgentId, subagentId } of batch) {
      const fresh = loadSingleSubagentCard(
        this.dbPath,
        parentAgentId,
        subagentId,
        this.providerId,
        this.transcriptOptions,
      );
      if (fresh !== null) {
        this.applyUpsert(fresh, true);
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
