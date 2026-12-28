import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Image,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import {
  chatBubbleAgentImagesRpc,
  chatBubbleFilePreviewRpc,
  chatBubbleImageDataRpc,
  type ChatBubbleAttachmentMeta,
  type ChatBubbleImageMeta,
  type ChatBubbleUserImagesEntry,
} from "../shared/chat-bubble-images-api";
import { useTranslation } from "./i18n";

export const CHAT_BUBBLE_IMAGE_LRU_MAX_COUNT = 32;
export const CHAT_BUBBLE_IMAGE_LRU_MAX_BYTES = 24 * 1024 * 1024;
export const CHAT_BUBBLE_IMAGES_REFRESH_INTERVAL_MS = 800;

export type BubbleImageTarget = {
  messageId?: string;
  clientMessageId?: string;
  text: string;
};

type ListRpcInvoker = (input: { agentId: string }) => Promise<unknown>;
type DataRpcInvoker = (input: { agentId: string; imageId: string }) => Promise<unknown>;
type FilePreviewRpcInvoker = (input: { agentId: string; attachmentId: string }) => Promise<unknown>;
type Theme = PluginTheme;

type AgentSnapshot = {
  entries: ChatBubbleUserImagesEntry[];
  loading: boolean;
  lastFetchedAt: number;
};

type ImageEntryState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; dataUrl: string; sizeBytes: number }
  | { status: "error"; reason?: string };

export type ChatBubbleFilePreviewData = {
  fileName: string;
  mimeType: string;
  size: number;
  isBinary: boolean;
  content?: string;
  truncated?: boolean;
};

export type FilePreviewEntryState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; preview: ChatBubbleFilePreviewData }
  | { status: "error"; reason?: string };

const EMPTY_ENTRIES: ChatBubbleUserImagesEntry[] = [];
const INITIAL_AGENT_SNAPSHOT: AgentSnapshot = {
  entries: EMPTY_ENTRIES,
  loading: false,
  lastFetchedAt: 0,
};
const IDLE_IMAGE_STATE: ImageEntryState = { status: "idle" };
const IDLE_FILE_PREVIEW_STATE: FilePreviewEntryState = { status: "idle" };
const FILE_PREVIEW_CACHE_MAX = 32;

function nonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * Match a bubble's user message to its server-side image metadata entry.
 * Priority: messageId exact -> clientMessageId exact -> text exact.
 * Returns the matched entry's images array (empty array when nothing matches).
 */
export function matchUserImages(
  entries: readonly ChatBubbleUserImagesEntry[] | null | undefined,
  target: BubbleImageTarget,
): ChatBubbleImageMeta[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  if (nonEmpty(target.messageId)) {
    const byMessageId = entries.find((entry) => entry?.messageId === target.messageId);
    if (byMessageId) return Array.isArray(byMessageId.images) ? byMessageId.images : [];
  }
  if (nonEmpty(target.clientMessageId)) {
    const byClientMessageId = entries.find((entry) => entry?.clientMessageId === target.clientMessageId);
    if (byClientMessageId) return Array.isArray(byClientMessageId.images) ? byClientMessageId.images : [];
  }
  if (typeof target.text === "string") {
    const byText = entries.find((entry) => entry?.text === target.text && entry.images?.length > 0)
      ?? entries.find((entry) => entry?.text === target.text);
    if (byText) return Array.isArray(byText.images) ? byText.images : [];
  }
  return [];
}

function matchUserEntry(
  entries: readonly ChatBubbleUserImagesEntry[] | null | undefined,
  target: BubbleImageTarget,
): ChatBubbleUserImagesEntry | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  if (nonEmpty(target.messageId)) {
    const byMessageId = entries.find((entry) => entry?.messageId === target.messageId);
    if (byMessageId) return byMessageId;
  }
  if (nonEmpty(target.clientMessageId)) {
    const byClientMessageId = entries.find((entry) => entry?.clientMessageId === target.clientMessageId);
    if (byClientMessageId) return byClientMessageId;
  }
  if (typeof target.text === "string") {
    return entries.find(
      (entry) => entry?.text === target.text && (entry.images?.length > 0 || (entry.attachments?.length ?? 0) > 0),
    ) ?? entries.find((entry) => entry?.text === target.text);
  }
  return undefined;
}

export function matchUserAttachments(
  entries: readonly ChatBubbleUserImagesEntry[] | null | undefined,
  target: BubbleImageTarget,
): ChatBubbleAttachmentMeta[] {
  const matched = matchUserEntry(entries, target);
  return matched && Array.isArray(matched.attachments) ? matched.attachments : [];
}

export function matchUserMedia(
  entries: readonly ChatBubbleUserImagesEntry[] | null | undefined,
  target: BubbleImageTarget,
): { images: ChatBubbleImageMeta[]; attachments: ChatBubbleAttachmentMeta[] } {
  const matched = matchUserEntry(entries, target);
  return {
    images: matched && Array.isArray(matched.images) ? matched.images : [],
    attachments: matched && Array.isArray(matched.attachments) ? matched.attachments : [],
  };
}

export function extractExtensionLabel(fileName: string, mimeType?: string): string {
  const name = typeof fileName === "string" ? fileName : "";
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const rawExt = dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).trim() : "";
  const normalized = rawExt.toLowerCase();
  if (normalized === "jpeg" || normalized === "jpe" || normalized === "jpg") return "JPG";
  if (normalized === "markdown" || normalized === "mdown") return "MD";
  if (/^[a-z0-9]{1,8}$/.test(rawExt)) return rawExt.toUpperCase();

  const mime = typeof mimeType === "string" ? mimeType.toLowerCase().split(";")[0]?.trim() ?? "" : "";
  const mimeSubtype = mime.includes("/") ? mime.slice(mime.indexOf("/") + 1) : "";
  if (mimeSubtype === "jpeg" || mimeSubtype === "jpg") return "JPG";
  if (mimeSubtype === "markdown") return "MD";
  const cleanSubtype = mimeSubtype.replace(/^x-/, "").replace(/\+.*$/, "");
  return /^[a-z0-9]{1,8}$/.test(cleanSubtype) ? cleanSubtype.toUpperCase() : "FILE";
}

export function formatChatBubbleFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "py", "java", "c", "h", "cpp", "cc", "hpp",
  "cs", "go", "rs", "rb", "php", "swift", "kt", "kts", "sh", "bash", "zsh", "fish", "sql", "html", "htm",
  "css", "scss", "less", "xml", "yaml", "yml", "toml", "ini", "vue", "svelte",
]);
const DOC_EXTENSIONS = new Set([
  "md", "markdown", "txt", "text", "log", "pdf", "doc", "docx", "rtf", "csv", "tsv", "odt", "tex",
]);
const ARCHIVE_EXTENSIONS = new Set([
  "zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "jar", "war", "dmg",
]);

export function pickAttachmentIcon(meta: ChatBubbleAttachmentMeta): string {
  const base = (meta.fileName || "").split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (meta.kind === "external") return "Link";
  if (CODE_EXTENSIONS.has(ext) || meta.mimeType === "application/json" || meta.mimeType === "application/javascript") {
    return "FileCode";
  }
  if (ARCHIVE_EXTENSIONS.has(ext) || meta.mimeType === "application/zip") {
    return "FileArchive";
  }
  if (DOC_EXTENSIONS.has(ext) || meta.kind === "text" || (meta.mimeType || "").startsWith("text/")) {
    return "FileText";
  }
  return "File";
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  const base64Length = comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length;
  return Math.max(1, Math.round(base64Length * 0.75));
}

/**
 * Factory store (closure-based, zero ES6 class) holding:
 * - per-agent user-image metadata cache + in-flight list request dedup
 *   + 800ms throttled background refresh when new message ids show up;
 * - bounded LRU cache of fetched image data URLs (32 items / 24 MiB) with
 *   in-flight dedup and manual-retry-friendly failure states.
 */
export function createChatBubbleImageStore(options?: {
  maxCount?: number;
  maxBytes?: number;
  refreshIntervalMs?: number;
  now?: () => number;
}) {
  const maxCount = options?.maxCount ?? CHAT_BUBBLE_IMAGE_LRU_MAX_COUNT;
  const maxBytes = options?.maxBytes ?? CHAT_BUBBLE_IMAGE_LRU_MAX_BYTES;
  const refreshIntervalMs = options?.refreshIntervalMs ?? CHAT_BUBBLE_IMAGES_REFRESH_INTERVAL_MS;
  const now = options?.now ?? (() => Date.now());

  let generation = 0;
  const listeners = new Set<() => void>();
  const agentSnapshots = new Map<string, AgentSnapshot>();
  const listInFlight = new Map<string, Promise<ChatBubbleUserImagesEntry[]>>();
  const imageStates = new Map<string, ImageEntryState>();
  const dataInFlight = new Map<string, Promise<ImageEntryState>>();
  const fileStates = new Map<string, FilePreviewEntryState>();
  const fileInFlight = new Map<string, Promise<FilePreviewEntryState>>();
  let imageBytesTotal = 0;

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A listener throwing must never break cache bookkeeping.
      }
    }
  }

  function agentKey(agentId: string, hostId = ""): string {
    return `${hostId}\0${agentId}`;
  }

  function imageKey(agentId: string, imageId: string, hostId = ""): string {
    return `${hostId}\0${agentId}\0${imageId}`;
  }

  function fileKey(agentId: string, attachmentId: string, hostId = ""): string {
    return `${hostId}\0${agentId}\0${attachmentId}`;
  }

  function getFilePreviewState(
    agentId: string,
    attachmentId: string,
    hostId = "",
  ): FilePreviewEntryState {
    return fileStates.get(fileKey(agentId, attachmentId, hostId)) ?? IDLE_FILE_PREVIEW_STATE;
  }

  function getAgentSnapshot(agentId: string, hostId = ""): AgentSnapshot {
    return agentSnapshots.get(agentKey(agentId, hostId)) ?? INITIAL_AGENT_SNAPSHOT;
  }

  function getImageState(agentId: string, imageId: string, hostId = ""): ImageEntryState {
    return imageStates.get(imageKey(agentId, imageId, hostId)) ?? IDLE_IMAGE_STATE;
  }

  function setAgentSnapshot(agentId: string, next: AgentSnapshot, hostId = ""): void {
    agentSnapshots.set(agentKey(agentId, hostId), next);
  }

  function evictImagesIfNeeded(protectKey: string): void {
    for (const key of imageStates.keys()) {
      if (imageStates.size <= maxCount && imageBytesTotal <= maxBytes) break;
      if (key === protectKey && imageStates.size === 1) break;
      const value = imageStates.get(key);
      if (value?.status === "ready") imageBytesTotal -= value.sizeBytes;
      imageStates.delete(key);
    }
  }

  function touchImageLru(key: string, value: ImageEntryState): void {
    imageStates.delete(key);
    imageStates.set(key, value);
  }

  function loadAgentImages(
    agentId: string,
    invokeList: ListRpcInvoker,
    hostId = "",
  ): Promise<ChatBubbleUserImagesEntry[]> {
    const key = agentKey(agentId, hostId);
    const existingFlight = listInFlight.get(key);
    if (existingFlight) return existingFlight;
    const prev = agentSnapshots.get(key) ?? INITIAL_AGENT_SNAPSHOT;
    const gen = generation;
    let invokePromise: Promise<unknown>;
    try {
      invokePromise = Promise.resolve(invokeList({ agentId }));
    } catch (error) {
      invokePromise = Promise.reject(error);
    }
    const promise = invokePromise
      .then((result) => {
        if (gen !== generation) return prev.entries;
        const rawEntries = (result as { entries?: unknown } | null | undefined)?.entries;
        const entries = Array.isArray(rawEntries) ? (rawEntries as ChatBubbleUserImagesEntry[]) : [];
        setAgentSnapshot(agentId, { entries, loading: false, lastFetchedAt: now() }, hostId);
        return entries;
      })
      .catch(() => {
        if (gen !== generation) return prev.entries;
        setAgentSnapshot(agentId, {
          entries: prev.entries,
          loading: false,
          lastFetchedAt: prev.lastFetchedAt,
        }, hostId);
        return prev.entries;
      })
      .then((entries) => {
        listInFlight.delete(key);
        if (gen === generation) notify();
        return entries;
      });
    // Register in-flight BEFORE notifying so synchronous re-render effects dedup.
    listInFlight.set(key, promise);
    setAgentSnapshot(agentId, { ...prev, loading: true }, hostId);
    notify();
    return promise;
  }

  function ensureAgentImages(
    agentId: string,
    target: BubbleImageTarget,
    invokeList: ListRpcInvoker | null,
    hostId = "",
  ): Promise<ChatBubbleUserImagesEntry[]> {
    if (!agentId || invokeList === null) return Promise.resolve(EMPTY_ENTRIES);
    const key = agentKey(agentId, hostId);
    const existingFlight = listInFlight.get(key);
    if (existingFlight) return existingFlight;
    const state = agentSnapshots.get(key);
    if (!state) return loadAgentImages(agentId, invokeList, hostId);

    const missingMessageId = nonEmpty(target.messageId)
      && !state.entries.some((entry) => entry.messageId === target.messageId);
    const missingClientMessageId = nonEmpty(target.clientMessageId)
      && !state.entries.some((entry) => entry.clientMessageId === target.clientMessageId);
    if (
      (missingMessageId || missingClientMessageId)
      && now() - state.lastFetchedAt >= refreshIntervalMs
    ) {
      return loadAgentImages(agentId, invokeList, hostId);
    }
    return Promise.resolve(state.entries);
  }

  function ensureImageData(
    agentId: string,
    imageId: string,
    invokeData: DataRpcInvoker | null,
    opts?: { force?: boolean },
    hostId = "",
  ): Promise<ImageEntryState> {
    const key = imageKey(agentId, imageId, hostId);
    const force = opts?.force === true;
    if (!agentId || !imageId || invokeData === null) return Promise.resolve(getImageState(agentId, imageId, hostId));

    const existingFlight = dataInFlight.get(key);
    if (existingFlight) return existingFlight;
    const current = imageStates.get(key);
    if (current?.status === "ready") {
      if (!force) {
        touchImageLru(key, current);
        return Promise.resolve(current);
      }
    } else if (current?.status === "error" && !force) {
      return Promise.resolve(current);
    }

    const gen = generation;
    let invokePromise: Promise<unknown>;
    try {
      invokePromise = Promise.resolve(invokeData({ agentId, imageId }));
    } catch (error) {
      invokePromise = Promise.reject(error);
    }
    const promise = invokePromise
      .then((raw): ImageEntryState => {
        const res = raw as
          | { ok?: boolean; dataUrl?: unknown; size?: unknown; reason?: unknown }
          | null
          | undefined;
        if (gen !== generation) return { status: "idle" };
        if (res && res.ok === true && typeof res.dataUrl === "string" && res.dataUrl !== "") {
          const sizeBytes = typeof res.size === "number" && res.size > 0
            ? res.size
            : estimateDataUrlBytes(res.dataUrl);
          const next: ImageEntryState = { status: "ready", dataUrl: res.dataUrl, sizeBytes };
          imageStates.delete(key);
          imageStates.set(key, next);
          imageBytesTotal += sizeBytes;
          evictImagesIfNeeded(key);
          return next;
        }
        const reason = typeof res?.reason === "string" ? res.reason : undefined;
        const failed: ImageEntryState = { status: "error", ...(reason ? { reason } : {}) };
        imageStates.delete(key);
        imageStates.set(key, failed);
        return failed;
      })
      .catch((): ImageEntryState => {
        if (gen !== generation) return { status: "idle" };
        const failed: ImageEntryState = { status: "error" };
        imageStates.delete(key);
        imageStates.set(key, failed);
        return failed;
      })
      .then((state) => {
        dataInFlight.delete(key);
        if (gen === generation) notify();
        return state;
      });
    dataInFlight.set(key, promise);
    if (current?.status === "ready") imageBytesTotal -= current.sizeBytes;
    imageStates.delete(key);
    imageStates.set(key, { status: "loading" });
    notify();
    return promise;
  }

  function retryImageData(
    agentId: string,
    imageId: string,
    invokeData: DataRpcInvoker | null,
    hostId = "",
  ): Promise<ImageEntryState> {
    return ensureImageData(agentId, imageId, invokeData, { force: true }, hostId);
  }

  function trimFileCache(protectKey: string): void {
    while (fileStates.size > FILE_PREVIEW_CACHE_MAX) {
      const oldest = fileStates.keys().next().value;
      if (oldest === undefined || (oldest === protectKey && fileStates.size === 1)) break;
      fileStates.delete(oldest);
    }
  }

  function ensureFilePreview(
    agentId: string,
    attachmentId: string,
    invokeFile: FilePreviewRpcInvoker | null,
    opts?: { force?: boolean },
    hostId = "",
  ): Promise<FilePreviewEntryState> {
    const key = fileKey(agentId, attachmentId, hostId);
    const force = opts?.force === true;
    if (!agentId || !attachmentId || invokeFile === null) {
      return Promise.resolve(getFilePreviewState(agentId, attachmentId, hostId));
    }

    const existingFlight = fileInFlight.get(key);
    if (existingFlight) return existingFlight;
    const current = fileStates.get(key);
    if (current?.status === "ready" && !force) {
      fileStates.delete(key);
      fileStates.set(key, current);
      return Promise.resolve(current);
    }
    if (current?.status === "error" && !force) {
      return Promise.resolve(current);
    }

    const gen = generation;
    let invokePromise: Promise<unknown>;
    try {
      invokePromise = Promise.resolve(invokeFile({ agentId, attachmentId }));
    } catch (error) {
      invokePromise = Promise.reject(error);
    }
    const promise = invokePromise
      .then((raw): FilePreviewEntryState => {
        const res = raw as
          | {
              ok?: boolean;
              fileName?: unknown;
              mimeType?: unknown;
              size?: unknown;
              isBinary?: unknown;
              content?: unknown;
              truncated?: unknown;
              reason?: unknown;
            }
          | null
          | undefined;
        if (gen !== generation) return IDLE_FILE_PREVIEW_STATE;
        if (res && res.ok === true) {
          const content = typeof res.content === "string" ? res.content : undefined;
          const next: FilePreviewEntryState = {
            status: "ready",
            preview: {
              fileName: typeof res.fileName === "string" ? res.fileName : "",
              mimeType: typeof res.mimeType === "string" ? res.mimeType : "",
              size: typeof res.size === "number" && res.size >= 0 ? res.size : 0,
              isBinary: res.isBinary === true,
              ...(content !== undefined ? { content } : {}),
              ...(res.truncated === true ? { truncated: true } : {}),
            },
          };
          fileStates.delete(key);
          fileStates.set(key, next);
          trimFileCache(key);
          return next;
        }
        const reason = typeof res?.reason === "string" ? res.reason : "read-failed";
        const failed: FilePreviewEntryState = { status: "error", reason };
        fileStates.delete(key);
        fileStates.set(key, failed);
        trimFileCache(key);
        return failed;
      })
      .catch((): FilePreviewEntryState => {
        if (gen !== generation) return IDLE_FILE_PREVIEW_STATE;
        const failed: FilePreviewEntryState = { status: "error", reason: "read-failed" };
        fileStates.delete(key);
        fileStates.set(key, failed);
        trimFileCache(key);
        return failed;
      })
      .then((state) => {
        fileInFlight.delete(key);
        if (gen === generation) notify();
        return state;
      });
    fileInFlight.set(key, promise);
    fileStates.delete(key);
    fileStates.set(key, { status: "loading" });
    notify();
    return promise;
  }

  function retryFilePreview(
    agentId: string,
    attachmentId: string,
    invokeFile: FilePreviewRpcInvoker | null,
    hostId = "",
  ): Promise<FilePreviewEntryState> {
    return ensureFilePreview(agentId, attachmentId, invokeFile, { force: true }, hostId);
  }

  function reset(): void {
    generation += 1;
    agentSnapshots.clear();
    listInFlight.clear();
    imageStates.clear();
    dataInFlight.clear();
    fileStates.clear();
    fileInFlight.clear();
    imageBytesTotal = 0;
    notify();
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getAgentSnapshot,
    getImageState,
    getFilePreviewState,
    getImageBytesTotal: () => imageBytesTotal,
    loadAgentImages,
    ensureAgentImages,
    ensureImageData,
    retryImageData,
    ensureFilePreview,
    retryFilePreview,
    reset,
  };
}

export type ChatBubbleImageStore = ReturnType<typeof createChatBubbleImageStore>;

const defaultImageStore = createChatBubbleImageStore();

export function resetChatBubbleImageCache(): void {
  defaultImageStore.reset();
}

export function getChatBubbleImageStore(): ChatBubbleImageStore {
  return defaultImageStore;
}

/**
 * Reference-counted client.rpc binder (same lifecycle pattern as
 * createPlayAudioBinder): the latest acquired live client wins, releasing an
 * older token never clears a newer one, and mounted bubbles re-read via
 * useSyncExternalStore when bindings change.
 */
export function createChatBubbleImagesRpcBinder() {
  let nextToken = 0;
  let version = 0;
  const entries: Array<{ token: number; client: { rpc?: unknown } }> = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    version += 1;
    for (const listener of [...listeners]) listener();
  };
  return {
    acquire(client: { rpc?: unknown }): () => void {
      const token = nextToken++;
      entries.push({ token, client });
      notify();
      return () => {
        const index = entries.findIndex((entry) => entry.token === token);
        if (index !== -1) {
          entries.splice(index, 1);
          notify();
        }
      };
    },
    getClient(): { rpc?: unknown } | null {
      if (entries.length === 0) return null;
      return entries[entries.length - 1]?.client ?? null;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion(): number {
      return version;
    },
  };
}

export const chatBubbleImagesRpcBinder = createChatBubbleImagesRpcBinder();

function callBoundClientRpc(
  boundClient: { rpc?: unknown },
  contract: { name: string },
  input: unknown,
): Promise<unknown> {
  const rpcFn = boundClient.rpc;
  if (typeof rpcFn !== "function") {
    return Promise.reject(new Error("client.rpc is unavailable"));
  }
  const call = rpcFn as (contractOrName: unknown, input: unknown) => unknown;
  try {
    const direct = call.call(boundClient, contract, input);
    return Promise.resolve(direct).then((value) => {
      if (value !== undefined) return value;
      return call.call(boundClient, contract.name, input);
    });
  } catch {
    return Promise.resolve(call.call(boundClient, contract.name, input));
  }
}

/** Fallback useRpc hook; returns null instead of throwing outside plugin RPC context. */
function useSafeContextRpc(contract: unknown): ((input: never) => Promise<unknown>) | null {
  let fn: unknown = null;
  try {
    fn = useRpc(contract as never);
  } catch {
    fn = null;
  }
  const stable = useCallback(
    (input: never) => (fn as (value: never) => Promise<unknown>)(input),
    [fn],
  );
  return typeof fn === "function" ? stable : null;
}

function useBubbleImageInvokers(): {
  invokeList: ListRpcInvoker | null;
  invokeData: DataRpcInvoker | null;
  invokeFile: FilePreviewRpcInvoker | null;
} {
  useSyncExternalStore(
    chatBubbleImagesRpcBinder.subscribe,
    chatBubbleImagesRpcBinder.getVersion,
    chatBubbleImagesRpcBinder.getVersion,
  );
  const boundClient = chatBubbleImagesRpcBinder.getClient();
  const hookListRpc = useSafeContextRpc(chatBubbleAgentImagesRpc);
  const hookDataRpc = useSafeContextRpc(chatBubbleImageDataRpc);
  const hookFileRpc = useSafeContextRpc(chatBubbleFilePreviewRpc);

  const invokeList = useMemo<ListRpcInvoker | null>(() => {
    if (hookListRpc) return (input) => hookListRpc(input as never);
    if (boundClient && typeof boundClient.rpc === "function") {
      return (input) => callBoundClientRpc(boundClient, chatBubbleAgentImagesRpc, input) as Promise<{
        entries: ChatBubbleUserImagesEntry[];
      }>;
    }
    return null;
  }, [boundClient, hookListRpc]);

  const invokeData = useMemo<DataRpcInvoker | null>(() => {
    if (hookDataRpc) return (input) => hookDataRpc(input as never);
    if (boundClient && typeof boundClient.rpc === "function") {
      return (input) => callBoundClientRpc(boundClient, chatBubbleImageDataRpc, input);
    }
    return null;
  }, [boundClient, hookDataRpc]);

  const invokeFile = useMemo<FilePreviewRpcInvoker | null>(() => {
    if (hookFileRpc) return (input) => hookFileRpc(input as never);
    if (boundClient && typeof boundClient.rpc === "function") {
      return (input) => callBoundClientRpc(boundClient, chatBubbleFilePreviewRpc, input);
    }
    return null;
  }, [boundClient, hookFileRpc]);

  return { invokeList, invokeData, invokeFile };
}

export function ChatBubbleUserImages({
  agentId,
  messageId,
  clientMessageId,
  text,
  theme,
  compact,
  hostId,
}: {
  agentId: string;
  messageId?: string;
  clientMessageId?: string;
  text: string;
  theme: Theme;
  compact?: boolean;
  hostId?: string;
}) {
  void compact;
  const { t } = useTranslation();
  const { invokeList, invokeData } = useBubbleImageInvokers();
  const subscribe = useCallback(
    (listener: () => void) => defaultImageStore.subscribe(listener),
    [],
  );
  const getSnapshot = useCallback(() => defaultImageStore.getAgentSnapshot(agentId, hostId), [agentId, hostId]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [openAttachment, setOpenAttachment] = useState<ChatBubbleAttachmentMeta | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!agentId) return;
    void defaultImageStore.ensureAgentImages(
      agentId,
      {
        ...(messageId !== undefined ? { messageId } : {}),
        ...(clientMessageId !== undefined ? { clientMessageId } : {}),
        text,
      },
      invokeList,
      hostId,
    );
  }, [agentId, messageId, clientMessageId, text, invokeList, hostId]);

  const media = useMemo(
    () =>
      matchUserMedia(snapshot.entries, {
        ...(messageId !== undefined ? { messageId } : {}),
        ...(clientMessageId !== undefined ? { clientMessageId } : {}),
        text,
      }),
    [snapshot.entries, messageId, clientMessageId, text],
  );

  const images = media.images;
  const attachments = media.attachments;
  const totalCount = images.length + attachments.length;
  if (totalCount === 0 || !agentId) return null;

  const hasText = typeof text === "string" && text.length > 0;
  const renderChips = () => [
    ...images.map((meta, index) => (
      <ChatBubbleThumbnailItem
        key={meta.id || `img-${index}`}
        agentId={agentId}
        meta={meta}
        theme={theme}
        retryLabel={t("timeline.chatBubble.imageRetry")}
        loadFailedLabel={t("timeline.chatBubble.imageLoadFailed")}
        openLabel={t("timeline.chatBubble.openImage")}
        onOpen={() => setViewerIndex(index)}
        onRetry={(imageId) => {
          void defaultImageStore.retryImageData(agentId, imageId, invokeData, hostId);
        }}
        hostId={hostId}
      />
    )),
    ...attachments.map((meta, index) => (
      <ChatBubbleAttachmentChip
        key={meta.id || `att-${index}`}
        meta={meta}
        theme={theme}
        openLabel={t("timeline.chatBubble.fileOpen")}
        onOpen={() => setOpenAttachment(meta)}
      />
    )),
  ];

  return (
    <View style={styles.imagesRoot}>
      {totalCount === 1 ? (
        <View
          testID="chat-bubble-media-chips"
          style={[styles.chipsRow, { marginBottom: hasText ? 6 : 0 }]}
        >
          {renderChips()}
        </View>
      ) : (
        <View style={[styles.summarySection, { marginBottom: hasText ? 6 : 0 }]}>
          <ChatBubbleMediaSummaryChip
            agentId={agentId}
            images={images}
            attachments={attachments}
            expanded={expanded}
            onToggle={() => setExpanded((value) => !value)}
            theme={theme}
            invokeData={invokeData}
            hostId={hostId}
          />
          {expanded ? (
            <View
              testID="chat-bubble-media-chips"
              style={[styles.chipsRow, styles.expandedChipsRow]}
            >
              {renderChips()}
            </View>
          ) : null}
        </View>
      )}
      {viewerIndex !== null && images.length > 0 ? (
        <ChatBubbleImageLightbox
          open={true}
          agentId={agentId}
          images={images}
          initialIndex={viewerIndex}
          theme={theme}
          onClose={() => setViewerIndex(null)}
          hostId={hostId}
        />
      ) : null}
      {openAttachment !== null ? (
        <ChatBubbleFilePreviewModal
          open={true}
          agentId={agentId}
          attachment={openAttachment}
          theme={theme}
          onClose={() => setOpenAttachment(null)}
          hostId={hostId}
        />
      ) : null}
    </View>
  );
}

type MediaStackItem =
  | { kind: "image"; meta: ChatBubbleImageMeta }
  | { kind: "file"; meta: ChatBubbleAttachmentMeta };

export function ChatBubbleStackImageThumb({
  agentId,
  imageId,
  theme,
  invokeData,
  hostId,
}: {
  agentId: string;
  imageId: string;
  theme: Theme;
  invokeData: DataRpcInvoker | null;
  hostId?: string;
}) {
  const getImageSnapshot = useCallback(
    () => defaultImageStore.getImageState(agentId, imageId, hostId),
    [agentId, imageId, hostId],
  );
  const imageState = useSyncExternalStore(
    defaultImageStore.subscribe,
    getImageSnapshot,
    getImageSnapshot,
  );

  useEffect(() => {
    if (!invokeData || !imageId) return;
    void defaultImageStore.ensureImageData(agentId, imageId, invokeData, undefined, hostId);
  }, [agentId, imageId, invokeData, hostId]);

  if (imageState.status === "ready") {
    return (
      <Image
        source={{ uri: imageState.dataUrl }}
        resizeMode="cover"
        style={styles.stackThumbImage}
      />
    );
  }
  return <Icon name="Image" size={12} color={theme.colors.foregroundMuted} />;
}

export function ChatBubbleMediaSummaryChip({
  agentId,
  images,
  attachments,
  expanded,
  onToggle,
  theme,
  invokeData,
  hostId,
}: {
  agentId: string;
  images: ChatBubbleImageMeta[];
  attachments: ChatBubbleAttachmentMeta[];
  expanded: boolean;
  onToggle: () => void;
  theme: Theme;
  invokeData: DataRpcInvoker | null;
  hostId?: string;
}) {
  const { t } = useTranslation();
  const totalCount = images.length + attachments.length;
  const stackItems: MediaStackItem[] = [
    ...images.map((meta): MediaStackItem => ({ kind: "image", meta })),
    ...attachments.map((meta): MediaStackItem => ({ kind: "file", meta })),
  ].slice(0, 3);

  const countLabel = t("timeline.chatBubble.attachmentsCount", { count: totalCount });
  let subtitleLabel: string;
  if (attachments.length === 0) {
    subtitleLabel = t("timeline.chatBubble.imagesCount", { count: images.length });
  } else if (images.length === 0) {
    subtitleLabel = t("timeline.chatBubble.filesCount", { count: attachments.length });
  } else {
    subtitleLabel = `${t("timeline.chatBubble.imagesCount", { count: images.length })} · ${t(
      "timeline.chatBubble.filesCount",
      { count: attachments.length },
    )}`;
  }

  return (
    <Pressable
      testID="chat-bubble-media-summary"
      accessibilityRole="button"
      accessibilityLabel={
        expanded
          ? t("timeline.chatBubble.attachmentsCollapse")
          : t("timeline.chatBubble.attachmentsExpand")
      }
      accessibilityState={{ expanded }}
      onPress={onToggle}
      style={({ pressed }: { pressed: boolean }) => [
        styles.mediaChip,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      <View testID="chat-bubble-media-summary-stack" style={styles.stackRow}>
        {stackItems.map((item, index) => (
          <View
            key={item.meta.id || `stack-${index}`}
            testID={`chat-bubble-media-stack-item-${index}`}
            style={[
              styles.stackItem,
              { backgroundColor: theme.colors.surface2 },
              index > 0 ? styles.stackItemOverlap : null,
              index > 0 ? { borderColor: theme.colors.surface1 } : null,
            ]}
          >
            {item.kind === "image" ? (
              <ChatBubbleStackImageThumb
                agentId={agentId}
                imageId={item.meta.id}
                theme={theme}
                invokeData={invokeData}
                hostId={hostId}
              />
            ) : (
              <Icon name={pickAttachmentIcon(item.meta)} size={12} color={theme.colors.foregroundMuted} />
            )}
          </View>
        ))}
      </View>
      <View style={styles.summaryTextColumn}>
        <Text numberOfLines={1} style={[styles.summaryTitle, { color: theme.colors.foreground }]}>
          {countLabel}
        </Text>
        <Text numberOfLines={1} style={[styles.summarySubtitle, { color: theme.colors.foregroundMuted }]}>
          {subtitleLabel}
        </Text>
      </View>
      <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={13} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

export function ChatBubbleThumbnailItem({
  agentId,
  meta,
  theme,
  retryLabel,
  loadFailedLabel,
  openLabel,
  onOpen,
  onRetry,
  hostId,
}: {
  agentId: string;
  meta: ChatBubbleImageMeta;
  single?: boolean;
  compact?: boolean;
  theme: Theme;
  retryLabel: string;
  loadFailedLabel: string;
  openLabel: string;
  onOpen: () => void;
  onRetry: (imageId: string) => void;
  hostId?: string;
}) {
  const { invokeData } = useBubbleImageInvokers();
  const getImageSnapshot = useCallback(
    () => defaultImageStore.getImageState(agentId, meta.id, hostId),
    [agentId, meta.id, hostId],
  );
  const imageState = useSyncExternalStore(
    defaultImageStore.subscribe,
    getImageSnapshot,
    getImageSnapshot,
  );

  useEffect(() => {
    if (!invokeData) return;
    void defaultImageStore.ensureImageData(agentId, meta.id, invokeData, undefined, hostId);
  }, [agentId, meta.id, invokeData, hostId]);

  const extLabel = extractExtensionLabel(meta.fileName, meta.mimeType);
  const isError = imageState.status === "error";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${openLabel}: ${meta.fileName}`}
      testID={`chat-bubble-image-thumb-${meta.id}`}
      onPress={onOpen}
      style={({ pressed }: { pressed: boolean }) => [
        styles.mediaChip,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      {imageState.status === "ready" ? (
        <Image
          source={{ uri: imageState.dataUrl }}
          resizeMode="cover"
          style={styles.chipThumbImage}
          accessibilityLabel={meta.fileName}
        />
      ) : (
        <View
          testID={`chat-bubble-image-placeholder-${meta.id}`}
          style={[styles.chipThumbBox, { backgroundColor: theme.colors.surface2 }]}
        >
          <Icon name="Image" size={13} color={theme.colors.foregroundMuted} />
        </View>
      )}
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={[styles.chipFileName, { color: theme.colors.foreground }]}
      >
        {meta.fileName}
      </Text>
      {isError ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${retryLabel} ${loadFailedLabel}`.trim()}
          testID={`chat-bubble-image-retry-${meta.id}`}
          hitSlop={6}
          onPress={() => onRetry(meta.id)}
          style={({ pressed }: { pressed: boolean }) => [
            styles.chipRetryButton,
            { opacity: pressed ? 0.5 : 1 },
          ]}
        >
          <Icon name="RotateCw" size={11} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
      <Text style={[styles.chipExtLabel, { color: theme.colors.foregroundMuted }]}>
        {extLabel}
      </Text>
    </Pressable>
  );
}

export function ChatBubbleAttachmentChip({
  meta,
  theme,
  openLabel,
  onOpen,
}: {
  meta: ChatBubbleAttachmentMeta;
  theme: Theme;
  openLabel: string;
  onOpen: () => void;
}) {
  const iconName = pickAttachmentIcon(meta);
  const title = meta.fileName || meta.label || "";
  const tag = meta.label && meta.label.trim() !== "" ? meta.label : extractExtensionLabel(title, meta.mimeType);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${openLabel}: ${title}`}
      testID={`chat-bubble-attachment-chip-${meta.id}`}
      onPress={onOpen}
      style={({ pressed }: { pressed: boolean }) => [
        styles.mediaChip,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      <View style={[styles.chipThumbBox, { backgroundColor: theme.colors.surface2 }]}>
        <Icon name={iconName} size={13} color={theme.colors.foregroundMuted} />
      </View>
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={[styles.chipFileName, { color: theme.colors.foreground }]}
      >
        {title}
      </Text>
      {tag ? (
        <Text style={[styles.chipExtLabel, { color: theme.colors.foregroundMuted }]}>
          {tag}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function ChatBubbleFilePreviewModal({
  open = true,
  agentId,
  attachment,
  theme,
  onClose,
  hostId,
}: {
  open?: boolean;
  agentId: string;
  attachment: ChatBubbleAttachmentMeta | null;
  theme: Theme;
  onClose: () => void;
  hostId?: string;
}) {
  const { t } = useTranslation();
  const { invokeFile } = useBubbleImageInvokers();
  const attachmentId = attachment?.id ?? "";
  const getPreviewSnapshot = useCallback(
    () => (attachmentId ? defaultImageStore.getFilePreviewState(agentId, attachmentId, hostId) : IDLE_FILE_PREVIEW_STATE),
    [agentId, attachmentId, hostId],
  );
  const previewState = useSyncExternalStore(
    defaultImageStore.subscribe,
    getPreviewSnapshot,
    getPreviewSnapshot,
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [agentId, attachmentId, open]);

  useEffect(() => {
    if (!open || !agentId || !attachmentId) return;
    void defaultImageStore.ensureFilePreview(agentId, attachmentId, invokeFile, undefined, hostId);
  }, [open, agentId, attachmentId, invokeFile, hostId]);

  if (!open || !attachment) return null;

  const iconName = pickAttachmentIcon(attachment);
  const preview = previewState.status === "ready" ? previewState.preview : null;
  const fileName = preview?.fileName || attachment.fileName || attachment.label || "";
  const mimeType = preview?.mimeType || attachment.mimeType || "";
  const size = preview ? preview.size : attachment.size;
  const extLabel = attachment.label && attachment.label.trim() !== ""
    ? attachment.label
    : extractExtensionLabel(fileName, mimeType);
  const canCopyText = preview !== null && preview.isBinary === false && typeof preview.content === "string";
  const content = canCopyText && preview ? preview.content ?? "" : "";

  const handleCopy = () => {
    if (!canCopyText) return;
    void (async () => {
      try {
        await copyText(content);
        setCopied(true);
      } catch {
        setCopied(false);
      }
    })();
  };

  const errorLabel = previewState.status === "error"
    ? previewState.reason === "not-found"
      ? t("timeline.chatBubble.filePreviewNotFound")
      : previewState.reason === "too-large"
        ? t("timeline.chatBubble.filePreviewTooLarge")
        : t("timeline.chatBubble.filePreviewLoadFailed")
    : "";

  return (
    <Modal
      visible={open}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.fileModalRoot}>
        <Pressable
          testID="chat-bubble-file-preview-backdrop"
          accessibilityLabel={t("timeline.chatBubble.closeImage")}
          onPress={onClose}
          style={[styles.lightboxBackdrop, { backgroundColor: "rgba(0, 0, 0, 0.5)" }]}
        />
        <View
          testID="chat-bubble-file-preview-card"
          style={[styles.fileModalCard, { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border }]}
        >
          <View style={[styles.fileModalHeader, { borderBottomColor: theme.colors.border }]}>
            <Icon name={iconName} size={16} color={theme.colors.foregroundMuted} />
            <View style={styles.fileModalHeaderText}>
              <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.fileModalTitle, { color: theme.colors.foreground }]}>
                {fileName}
              </Text>
              <Text numberOfLines={1} style={[styles.fileModalMeta, { color: theme.colors.foregroundMuted }]}>
                {`${formatChatBubbleFileSize(size)}${mimeType ? ` · ${mimeType}` : ""}`}
              </Text>
            </View>
            {extLabel ? (
              <Text style={[styles.chipExtLabel, { color: theme.colors.foregroundMuted }]}>{extLabel}</Text>
            ) : null}
            {canCopyText ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("timeline.chatBubble.fileCopyContent")}
                testID="chat-bubble-file-preview-copy"
                onPress={handleCopy}
                style={({ pressed }: { pressed: boolean }) => [
                  styles.fileModalActionBtn,
                  { borderColor: theme.colors.border, opacity: pressed ? 0.6 : 1 },
                ]}
              >
                <Icon
                  name={copied ? "Check" : "Copy"}
                  size={14}
                  color={copied ? (theme.colors.accent ?? theme.colors.foreground) : theme.colors.foregroundMuted}
                />
                {copied ? (
                  <Text testID="chat-bubble-file-preview-copied" style={[styles.fileModalActionText, { color: theme.colors.foreground }]}>
                    {t("timeline.row.copied")}
                  </Text>
                ) : null}
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("timeline.chatBubble.closeImage")}
              testID="chat-bubble-file-preview-close"
              onPress={onClose}
              style={({ pressed }: { pressed: boolean }) => [
                styles.fileModalActionBtn,
                { borderColor: theme.colors.border, opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>

          <View style={styles.fileModalBody}>
            {previewState.status === "loading" || previewState.status === "idle" ? (
              <View style={styles.fileModalCenterState}>
                <Text style={[styles.fileModalStateText, { color: theme.colors.foregroundMuted }]}>
                  {t("timeline.chatBubble.filePreviewLoading")}
                </Text>
              </View>
            ) : previewState.status === "error" ? (
              <View style={styles.fileModalCenterState}>
                <Icon name={iconName} size={22} color={theme.colors.foregroundMuted} />
                <Text style={[styles.fileModalStateText, { color: theme.colors.foreground }]}>
                  {errorLabel}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("timeline.chatBubble.imageRetry")}
                  testID="chat-bubble-file-preview-retry"
                  onPress={() => {
                    void defaultImageStore.retryFilePreview(agentId, attachment.id, invokeFile, hostId);
                  }}
                  style={({ pressed }: { pressed: boolean }) => [
                    styles.fileModalRetryBtn,
                    { backgroundColor: theme.colors.surface2, opacity: pressed ? 0.7 : 1 },
                  ]}
                >
                  <Text style={[styles.fileModalRetryText, { color: theme.colors.foreground }]}>
                    {t("timeline.chatBubble.imageRetry")}
                  </Text>
                </Pressable>
              </View>
            ) : preview && preview.isBinary ? (
              <View testID="chat-bubble-file-preview-binary" style={[styles.fileBinaryCard, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }]}>
                <Icon name={iconName} size={28} color={theme.colors.foregroundMuted} />
                <View style={styles.fileBinaryInfo}>
                  <Text style={[styles.fileModalTitle, { color: theme.colors.foreground }]}>{preview.fileName || fileName}</Text>
                  <Text style={[styles.fileModalMeta, { color: theme.colors.foregroundMuted }]}>
                    {`MIME: ${preview.mimeType || mimeType || "-"}`}
                  </Text>
                  <Text style={[styles.fileModalMeta, { color: theme.colors.foregroundMuted }]}>
                    {`${formatChatBubbleFileSize(preview.size)} · ${preview.size} B`}
                  </Text>
                </View>
                <Text style={[styles.fileModalStateText, { color: theme.colors.foregroundMuted }]}>
                  {t("timeline.chatBubble.filePreviewBinaryHint")}
                </Text>
              </View>
            ) : (
              <ScrollView style={styles.filePreviewScroll} nestedScrollEnabled>
                <Text
                  selectable
                  testID="chat-bubble-file-preview-text"
                  style={[styles.filePreviewCodeText, { color: theme.colors.foreground }]}
                >
                  {content}
                </Text>
                {preview?.truncated ? (
                  <Text
                    testID="chat-bubble-file-preview-truncated"
                    style={[styles.fileTruncatedText, { color: theme.colors.foregroundMuted, borderTopColor: theme.colors.border }]}
                  >
                    {t("timeline.chatBubble.filePreviewTruncated")}
                  </Text>
                ) : null}
              </ScrollView>
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 5;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
export const LIGHTBOX_DOUBLE_TAP_INTERVAL_MS = 280;

export type LightboxTransform = { scale: number; x: number; y: number };
export type LightboxPoint = { x: number; y: number };

export const INITIAL_LIGHTBOX_TRANSFORM: LightboxTransform = { scale: 1, x: 0, y: 0 };

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

export function clampLightboxScale(scale: number): number {
  return clampNumber(scale, LIGHTBOX_MIN_SCALE, LIGHTBOX_MAX_SCALE);
}

export function clampLightboxOffset(
  offset: { x: number; y: number },
  scale: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  const safeScale = Number.isFinite(scale) ? scale : 1;
  const maxX = Math.max(0, (Math.max(0, viewportWidth) * (safeScale - 1)) / 2);
  const maxY = Math.max(0, (Math.max(0, viewportHeight) * (safeScale - 1)) / 2);
  const rawX = Number.isFinite(offset.x) ? offset.x : 0;
  const rawY = Number.isFinite(offset.y) ? offset.y : 0;
  return {
    x: clampNumber(rawX, -maxX, maxX) + 0 || 0,
    y: clampNumber(rawY, -maxY, maxY) + 0 || 0,
  };
}

export function getPinchDistance(a: LightboxPoint, b: LightboxPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function getPinchMidpoint(a: LightboxPoint, b: LightboxPoint): LightboxPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function computePinchTransform(
  base: LightboxTransform,
  startDistance: number,
  startMidpoint: LightboxPoint,
  currentDistance: number,
  currentMidpoint: LightboxPoint,
  viewportWidth: number,
  viewportHeight: number,
): LightboxTransform {
  const ratio = startDistance > 0 && Number.isFinite(currentDistance) ? currentDistance / startDistance : 1;
  const scale = clampLightboxScale(base.scale * ratio);
  const offset = clampLightboxOffset(
    {
      x: base.x + (currentMidpoint.x - startMidpoint.x),
      y: base.y + (currentMidpoint.y - startMidpoint.y),
    },
    scale,
    viewportWidth,
    viewportHeight,
  );
  return { scale, x: offset.x, y: offset.y };
}

export function computeLightboxPanTransform(
  base: LightboxTransform,
  dx: number,
  dy: number,
  viewportWidth: number,
  viewportHeight: number,
): LightboxTransform {
  const offset = clampLightboxOffset(
    { x: base.x + dx, y: base.y + dy },
    base.scale,
    viewportWidth,
    viewportHeight,
  );
  return { scale: base.scale, x: offset.x, y: offset.y };
}

function readResponderTouches(event: unknown): LightboxPoint[] {
  const nativeEvent = (event as { nativeEvent?: { touches?: unknown; pageX?: unknown; pageY?: unknown; locationX?: unknown; locationY?: unknown } })?.nativeEvent;
  const rawTouches = Array.isArray(nativeEvent?.touches) ? nativeEvent.touches : [];
  const toPoint = (raw: unknown): LightboxPoint => {
    const t = raw as { pageX?: number; locationX?: number; pageY?: number; locationY?: number } | null | undefined;
    return {
      x: typeof t?.pageX === "number" ? t.pageX : typeof t?.locationX === "number" ? t.locationX : 0,
      y: typeof t?.pageY === "number" ? t.pageY : typeof t?.locationY === "number" ? t.locationY : 0,
    };
  };
  if (rawTouches.length > 0) return rawTouches.map(toPoint);
  if (nativeEvent && typeof nativeEvent.pageX === "number") return [toPoint(nativeEvent)];
  return [];
}

type LightboxGestureTracker = {
  mode: "none" | "tap" | "pan" | "pinch";
  base: LightboxTransform;
  startDistance: number;
  startMidpoint: LightboxPoint;
  panStart: LightboxPoint;
  touchStartTime: number;
  lastTapTime: number;
  moved: boolean;
  hadPinch: boolean;
};

export function ChatBubbleImageLightbox({
  open = true,
  agentId,
  images,
  initialIndex = 0,
  theme,
  onClose,
  hostId,
}: {
  open?: boolean;
  agentId: string;
  images: ChatBubbleImageMeta[];
  initialIndex?: number;
  theme: Theme;
  onClose: () => void;
  hostId?: string;
}) {
  const { t } = useTranslation();
  const { invokeData } = useBubbleImageInvokers();
  const windowDims = typeof useWindowDimensions === "function"
    ? useWindowDimensions()
    : { width: 800, height: 600 };
  const viewportWidth = Math.max(240, windowDims?.width || 800);
  const viewportHeight = Math.max(240, windowDims?.height || 600);

  const imagesLength = Array.isArray(images) ? images.length : 0;
  const clampIndex = useCallback(
    (value: number) => {
      if (imagesLength === 0) return 0;
      if (!Number.isFinite(value)) return 0;
      return Math.min(Math.max(Math.trunc(value), 0), imagesLength - 1);
    },
    [imagesLength],
  );

  const [index, setIndex] = useState(() => clampIndex(initialIndex));
  const [transform, setTransform] = useState<LightboxTransform>(INITIAL_LIGHTBOX_TRANSFORM);
  const [imageError, setImageError] = useState(false);
  const transformRef = useRef<LightboxTransform>(transform);
  transformRef.current = transform;
  const gestureRef = useRef<LightboxGestureTracker>({
    mode: "none",
    base: INITIAL_LIGHTBOX_TRANSFORM,
    startDistance: 0,
    startMidpoint: { x: 0, y: 0 },
    panStart: { x: 0, y: 0 },
    touchStartTime: 0,
    lastTapTime: 0,
    moved: false,
    hadPinch: false,
  });

  const applyTransform = useCallback((next: LightboxTransform) => {
    transformRef.current = next;
    setTransform(next);
  }, []);

  const resetTransform = useCallback(() => {
    applyTransform(INITIAL_LIGHTBOX_TRANSFORM);
  }, [applyTransform]);

  useEffect(() => {
    if (open) {
      setIndex(clampIndex(initialIndex));
      resetTransform();
      setImageError(false);
    }
  }, [open, initialIndex, clampIndex, resetTransform]);

  const step = useCallback(
    (delta: number) => {
      if (imagesLength === 0) return;
      resetTransform();
      setImageError(false);
      setIndex((current) => (current + delta + imagesLength) % imagesLength);
    },
    [imagesLength, resetTransform],
  );

  const goPrev = useCallback(() => step(-1), [step]);
  const goNext = useCallback(() => step(1), [step]);

  const currentMeta = images && images.length > 0 ? images[index] ?? images[0] : undefined;
  const getCurrentImageSnapshot = useCallback(
    () => currentMeta ? defaultImageStore.getImageState(agentId, currentMeta.id, hostId) : IDLE_IMAGE_STATE,
    [agentId, currentMeta, hostId],
  );
  const currentImageState = useSyncExternalStore(
    defaultImageStore.subscribe,
    getCurrentImageSnapshot,
    getCurrentImageSnapshot,
  );

  useEffect(() => {
    if (!open || !currentMeta || !invokeData) return;
    void defaultImageStore.ensureImageData(agentId, currentMeta.id, invokeData, undefined, hostId);
  }, [open, agentId, currentMeta, invokeData, hostId]);

  useEffect(() => {
    if (!open || Platform.OS !== "web") return;
    const g = globalThis as unknown as {
      addEventListener?: (type: string, listener: (event: any) => void) => void;
      removeEventListener?: (type: string, listener: (event: any) => void) => void;
      document?: {
        addEventListener?: (type: string, listener: (event: any) => void) => void;
        removeEventListener?: (type: string, listener: (event: any) => void) => void;
      };
    } | undefined;
    if (!g) return;
    const docLike = g.document;
    const target = typeof g.addEventListener === "function"
      ? g
      : docLike && typeof docLike.addEventListener === "function"
        ? docLike
        : null;
    if (!target || typeof target.addEventListener !== "function" || typeof target.removeEventListener !== "function") {
      return;
    }
    const onKeyDown = (event: { key?: string; preventDefault?: () => void }) => {
      if (event.key === "Escape") {
        event.preventDefault?.();
        onClose();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault?.();
        goPrev();
      } else if (event.key === "ArrowRight") {
        event.preventDefault?.();
        goNext();
      }
    };
    target.addEventListener("keydown", onKeyDown);
    return () => {
      target.removeEventListener?.("keydown", onKeyDown);
    };
  }, [open, onClose, goPrev, goNext]);

  if (!open || !currentMeta || !images || images.length === 0) return null;

  const closeLabel = t("timeline.chatBubble.closeImage");
  const hasMultiple = images.length > 1;
  const isReady = currentImageState.status === "ready" && !imageError;
  const zoomed = transform.scale > 1.01;

  const beginPinch = (points: LightboxPoint[]) => {
    const g = gestureRef.current;
    const a = points[0] ?? { x: 0, y: 0 };
    const b = points[1] ?? a;
    g.mode = "pinch";
    g.base = transformRef.current;
    g.startDistance = Math.max(1, getPinchDistance(a, b));
    g.startMidpoint = getPinchMidpoint(a, b);
    g.moved = true;
    g.hadPinch = true;
  };

  const beginSingleTouch = (point: LightboxPoint, hadPinch: boolean) => {
    const g = gestureRef.current;
    g.mode = "tap";
    g.base = transformRef.current;
    g.panStart = point;
    g.touchStartTime = Date.now();
    g.moved = false;
    g.hadPinch = hadPinch;
  };

  const handleStageResponderGrant = (event: unknown) => {
    const points = readResponderTouches(event);
    if (points.length >= 2) beginPinch(points);
    else beginSingleTouch(points[0] ?? { x: 0, y: 0 }, false);
  };

  const handleStageResponderMove = (event: unknown) => {
    const points = readResponderTouches(event);
    const g = gestureRef.current;
    if (points.length >= 2) {
      const a = points[0]!;
      const b = points[1]!;
      const distance = Math.max(1, getPinchDistance(a, b));
      const midpoint = getPinchMidpoint(a, b);
      if (g.mode !== "pinch") {
        beginPinch(points);
        return;
      }
      const next = computePinchTransform(
        g.base,
        g.startDistance,
        g.startMidpoint,
        distance,
        midpoint,
        viewportWidth,
        viewportHeight,
      );
      applyTransform(next);
      return;
    }
    const point = points[0];
    if (!point) return;
    if (g.mode === "pinch") {
      // 双指松开一根变单指：以剩余手指位置重置基准，画面不跳变。
      beginSingleTouch(point, true);
      g.mode = transformRef.current.scale > 1.01 ? "pan" : "tap";
      return;
    }
    if (g.mode === "none") return;
    const dx = point.x - g.panStart.x;
    const dy = point.y - g.panStart.y;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) g.moved = true;
    if (g.moved && transformRef.current.scale > 1.01) {
      g.mode = "pan";
      applyTransform(
        computeLightboxPanTransform(g.base, dx, dy, viewportWidth, viewportHeight),
      );
    }
  };

  const handleStageResponderRelease = (event: unknown) => {
    const points = readResponderTouches(event);
    const g = gestureRef.current;
    if (points.length >= 2) {
      beginPinch(points);
      return;
    }
    if (points.length === 1) {
      const wasPinch = g.hadPinch || g.mode === "pinch";
      beginSingleTouch(points[0]!, wasPinch);
      if (wasPinch && transformRef.current.scale > 1.01) g.mode = "pan";
      return;
    }
    const now = Date.now();
    if (!g.moved && !g.hadPinch && now - g.touchStartTime <= LIGHTBOX_DOUBLE_TAP_INTERVAL_MS) {
      if (g.lastTapTime > 0 && now - g.lastTapTime <= LIGHTBOX_DOUBLE_TAP_INTERVAL_MS) {
        g.lastTapTime = 0;
        if (transformRef.current.scale > 1.01) {
          resetTransform();
        } else {
          applyTransform({ scale: LIGHTBOX_DOUBLE_TAP_SCALE, x: 0, y: 0 });
        }
      } else {
        g.lastTapTime = now;
      }
    }
    g.mode = "none";
    g.hadPinch = false;
    g.moved = false;
  };

  const handleStageResponderTerminate = () => {
    const g = gestureRef.current;
    g.mode = "none";
    g.hadPinch = false;
    g.moved = false;
  };

  return (
    <Modal
      visible={open}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View
        testID="chat-bubble-lightbox-root"
        style={[styles.lightboxRoot, { backgroundColor: "rgba(0, 0, 0, 0.88)" }]}
      >
        <Pressable
          testID="chat-bubble-lightbox-backdrop"
          accessibilityLabel={closeLabel}
          onPress={onClose}
          style={styles.lightboxBackdrop}
        />

        <View
          testID="chat-bubble-lightbox-stage"
          style={styles.lightboxStage}
          pointerEvents="auto"
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={handleStageResponderGrant}
          onResponderMove={handleStageResponderMove}
          onResponderRelease={handleStageResponderRelease}
          onResponderTerminate={handleStageResponderTerminate}
        >
          {currentImageState.status === "loading" || currentImageState.status === "idle" ? (
            <View style={styles.lightboxPlaceholder}>
              <Icon name="Image" size={40} color="rgba(255, 255, 255, 0.72)" />
            </View>
          ) : !isReady ? (
            <View style={styles.lightboxPlaceholder}>
              <Icon name="ImageOff" size={36} color="rgba(255, 255, 255, 0.72)" />
              <Text style={[styles.lightboxErrorText]}>{t("timeline.chatBubble.imageLoadFailed")}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("timeline.chatBubble.imageRetry")}
                testID="chat-bubble-lightbox-retry"
                onPress={() => {
                  setImageError(false);
                  void defaultImageStore.retryImageData(agentId, currentMeta.id, invokeData, hostId);
                }}
                style={[styles.lightboxRetryButton, { backgroundColor: theme.colors.accent }]}
              >
                <Text style={[styles.lightboxRetryText, { color: theme.colors.accentForeground }]}>
                  {t("timeline.chatBubble.imageRetry")}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View
              testID="chat-bubble-lightbox-transform"
              style={{ transform: [{ translateX: transform.x }, { translateY: transform.y }, { scale: transform.scale }] }}
            >
              <Image
                testID="chat-bubble-lightbox-image"
                source={{ uri: currentImageState.dataUrl }}
                resizeMode="contain"
                onError={() => setImageError(true)}
                style={{ width: viewportWidth, height: viewportHeight }}
              />
            </View>
          )}
        </View>

        <View style={styles.lightboxTopBar} pointerEvents="box-none">
          <View style={styles.lightboxTitleWrap}>
            <Text numberOfLines={1} style={styles.lightboxFileName}>
              {currentMeta.fileName}
            </Text>
            {hasMultiple ? (
              <Text style={styles.lightboxCounter}>{`${index + 1} / ${images.length}`}</Text>
            ) : null}
          </View>
          <View style={styles.lightboxTopActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(zoomed ? "timeline.chatBubble.zoomReset" : "timeline.chatBubble.zoomIn")}
              testID="chat-bubble-lightbox-zoom"
              hitSlop={12}
              onPress={() => {
                if (transformRef.current.scale > 1.01) resetTransform();
                else applyTransform({ scale: LIGHTBOX_DOUBLE_TAP_SCALE, x: 0, y: 0 });
              }}
              style={({ pressed }: { pressed: boolean }) => [
                styles.iconButton,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Icon name={zoomed ? "Minimize2" : "ZoomIn"} size={20} color="#ffffff" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={closeLabel}
              testID="chat-bubble-lightbox-close"
              hitSlop={12}
              onPress={onClose}
              style={({ pressed }: { pressed: boolean }) => [
                styles.iconButton,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Icon name="X" size={22} color="#ffffff" />
            </Pressable>
          </View>
        </View>

        {hasMultiple ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("timeline.chatBubble.prevImage")}
              testID="chat-bubble-lightbox-prev"
              onPress={goPrev}
              style={({ pressed }: { pressed: boolean }) => [
                styles.navButton,
                styles.navButtonLeft,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Icon name="ChevronLeft" size={28} color="#ffffff" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("timeline.chatBubble.nextImage")}
              testID="chat-bubble-lightbox-next"
              onPress={goNext}
              style={({ pressed }: { pressed: boolean }) => [
                styles.navButton,
                styles.navButtonRight,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Icon name="ChevronRight" size={28} color="#ffffff" />
            </Pressable>
          </>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  imagesRoot: {
    alignSelf: "flex-start",
    alignItems: "flex-start",
    maxWidth: "100%",
  },
  summarySection: {
    alignSelf: "flex-start",
    alignItems: "flex-start",
    maxWidth: "100%",
  },
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    justifyContent: "flex-start",
    alignItems: "flex-start",
  },
  expandedChipsRow: {
    marginTop: 6,
  },
  stackRow: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  stackItem: {
    width: 22,
    height: 22,
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  stackItemOverlap: {
    marginLeft: -8,
    borderWidth: 1.5,
  },
  stackThumbImage: {
    width: "100%",
    height: "100%",
  },
  summaryTextColumn: {
    alignItems: "flex-start",
    flexShrink: 1,
    minWidth: 0,
  },
  summaryTitle: {
    fontSize: 12.5,
    fontWeight: "500",
  },
  summarySubtitle: {
    fontSize: 11.5,
  },
  mediaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
    maxWidth: "100%",
  },
  chipThumbImage: {
    width: 22,
    height: 22,
    borderRadius: 4,
  },
  chipThumbBox: {
    width: 22,
    height: 22,
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  chipFileName: {
    fontSize: 12.5,
    fontWeight: "500",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: 220,
  },
  chipExtLabel: {
    fontSize: 11,
  },
  chipRetryButton: {
    padding: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  fileModalRoot: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
  },
  fileModalCard: {
    width: "92%",
    maxWidth: 680,
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
  },
  fileModalHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  fileModalHeaderText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  fileModalTitle: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  fileModalMeta: {
    fontSize: 11.5,
  },
  fileModalActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    minWidth: 30,
    height: 30,
    paddingHorizontal: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  fileModalActionText: {
    fontSize: 12,
  },
  fileModalBody: {
    padding: 12,
  },
  fileModalCenterState: {
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingVertical: 24,
  },
  fileModalStateText: {
    fontSize: 13,
  },
  fileModalRetryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 8,
  },
  fileModalRetryText: {
    fontSize: 13,
    fontWeight: "600",
  },
  filePreviewScroll: {
    maxHeight: 460,
  },
  filePreviewCodeText: {
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 12.5,
    lineHeight: 19,
  },
  fileTruncatedText: {
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: 1,
    fontSize: 12,
  },
  fileBinaryCard: {
    alignItems: "center",
    gap: 12,
    padding: 18,
    borderRadius: 10,
    borderWidth: 1,
  },
  fileBinaryInfo: {
    alignItems: "center",
    gap: 3,
  },
  lightboxRoot: {
    flex: 1,
  },
  lightboxBackdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  lightboxStage: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  lightboxPlaceholder: {
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
  },
  lightboxErrorText: {
    color: "#ffffff",
    fontSize: 14,
  },
  lightboxRetryButton: {
    backgroundColor: "rgba(255, 255, 255, 0.2)",
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  lightboxRetryText: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "600",
  },
  lightboxTopBar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    paddingTop: Platform.OS === "ios" ? 58 : Platform.OS === "android" ? 50 : 20,
    paddingHorizontal: 18,
    paddingBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: "rgba(0, 0, 0, 0.32)",
    gap: 12,
  },
  lightboxTitleWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  lightboxFileName: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "600",
  },
  lightboxCounter: {
    color: "rgba(255, 255, 255, 0.75)",
    fontSize: 12,
  },
  lightboxTopActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  iconButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
    alignItems: "center",
    justifyContent: "center",
  },
  navButton: {
    position: "absolute",
    top: "50%",
    marginTop: -22,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
    alignItems: "center",
    justifyContent: "center",
  },
  navButtonLeft: {
    left: 14,
  },
  navButtonRight: {
    right: 14,
  },
});
