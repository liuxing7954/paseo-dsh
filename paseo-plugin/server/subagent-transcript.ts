import { existsSync, openSync, closeSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import type { SubagentChatTurn } from "../shared/subagents-api";

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MAGIC_MASK = 0xfffffff0;
const ZSTD_SKIPPABLE_MAGIC_BASE = 0x184d2a50;
const MAX_PATH_CACHE_ENTRIES = 500;
const MAX_TRANSCRIPT_CACHE_BYTES = 32 * 1024 * 1024;
const PATH_RESCAN_INTERVAL_MS = 30_000;
const MAX_CHAT_TEXT_CHARS = 20000;
const MAX_CHAT_TURNS = 200;
const LOG_PREFIX = "[dsh-paseo] subagent-transcript:";

const VERSIONED_ZSTD_RE = /^session\.v(\d+)\.jsonl\.zstd$/;
const VERSIONED_JSONL_RE = /^session\.v(\d+)\.jsonl$/;
const FILTERED_USER_PREFIXES = [
  "Your final answer is delivered automatically",
  "<system-reminder>",
] as const;
const AGENT_MESSAGE_WRAPPER_RE = /^Agent\s+.+?\s+sent a message:\s*/;

export interface SubagentTranscriptData {
  /** Full model id including its provider prefix when the transcript records one, e.g. `provider/model`. */
  model: string;
  reasoningEffort: string;
  /** Label the parent gave this sub-agent at launch (`subagent/descriptor.label`), e.g. `待命子代理一`. */
  label: string;
  /** The sub-agent session's own conversation title (`session/title`). */
  title: string;
  chat: SubagentChatTurn[];
}

export interface SubagentTranscriptReadFailure {
  readonly ok: false;
  readonly reason: "stat-failed" | "read-failed" | "decompress-failed" | "parse-failed";
  readonly error: string;
}

export function isSubagentTranscriptReadFailure(value: unknown): value is SubagentTranscriptReadFailure {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.ok !== false) return false;
  if (
    record.reason !== "stat-failed"
    && record.reason !== "read-failed"
    && record.reason !== "decompress-failed"
    && record.reason !== "parse-failed"
  ) {
    return false;
  }
  return typeof record.error === "string";
}

export interface SubagentTranscriptOptions {
  dshHome?: string;
  env?: NodeJS.ProcessEnv;
}

interface ScannedFrame {
  start: number;
  end: number;
  skippable?: boolean;
}

interface ScanFramesResult {
  frames: ScannedFrame[];
  tornStart?: number;
}

interface TranscriptAccumulator {
  ingestLine(line: string, lineIndex: number): void;
  finish(): SubagentTranscriptData;
}

interface TranscriptCacheEntry {
  mtimeMs: number;
  size: number;
  inode: number;
  /** Compressed byte offset consumed so far (or raw byte offset for `.jsonl`). */
  offset: number;
  /** Trailing text of an incomplete JSONL line, waiting for the next newline. */
  partial: string;
  /** Cumulative decompressed text bytes, used for the byte budget. */
  rawTextBytes: number;
  data: SubagentTranscriptData;
  accumulator: TranscriptAccumulator;
  nextLineIndex: number;
  decoder: StringDecoder;
}

interface SessionPathCacheEntry {
  path: string;
  lastRescanMs: number;
}

const sessionPathCache = new Map<string, SessionPathCacheEntry>();
const transcriptCache = new Map<string, TranscriptCacheEntry>();
let transcriptCacheBytes = 0;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logTranscriptError(message: string): void {
  try {
    process.stderr.write(`${LOG_PREFIX} ${message}\n`);
  } catch {
    return;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : null;
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreeze(record[key]);
    }
  }
  return value;
}

function touchMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function estimateTranscriptEntryBytes(entry: TranscriptCacheEntry): number {
  let bytes = entry.rawTextBytes;
  for (const turn of entry.data.chat) {
    bytes += Buffer.byteLength(turn.text, "utf8");
  }
  return bytes;
}

function removeTranscriptCacheEntry(logPath: string): void {
  const existing = transcriptCache.get(logPath);
  if (existing === undefined) return;
  transcriptCacheBytes -= estimateTranscriptEntryBytes(existing);
  if (transcriptCacheBytes < 0) transcriptCacheBytes = 0;
  transcriptCache.delete(logPath);
}

function evictTranscriptCache(): void {
  while (transcriptCacheBytes > MAX_TRANSCRIPT_CACHE_BYTES && transcriptCache.size > 0) {
    const oldest = transcriptCache.keys().next();
    if (oldest.done) break;
    removeTranscriptCacheEntry(oldest.value);
  }
}

function setTranscriptCacheEntry(logPath: string, entry: TranscriptCacheEntry): void {
  removeTranscriptCacheEntry(logPath);
  transcriptCache.set(logPath, entry);
  transcriptCacheBytes += estimateTranscriptEntryBytes(entry);
  evictTranscriptCache();
}

function touchTranscriptCacheEntry(logPath: string, entry: TranscriptCacheEntry): void {
  if (transcriptCache.get(logPath) !== entry) return;
  transcriptCache.delete(logPath);
  transcriptCache.set(logPath, entry);
}

export function resolveDshHome(options?: SubagentTranscriptOptions): string {
  const explicit = options?.dshHome;
  if (typeof explicit === "string" && explicit.trim() !== "") {
    return explicit.trim();
  }
  const env = options?.env ?? process.env;
  const fromEnv = env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
    return fromEnv.trim();
  }
  return join(homedir(), ".dsh");
}

/**
 * Locate complete frames in a concatenated Zstandard stream without decompressing
 * their blocks. Invalid frame structure throws; EOF inside the final frame returns
 * its start offset in `tornStart` instead of throwing. Skippable frames are reported
 * with `skippable: true`.
 */
export function scanZstdFrames(
  buffer: Buffer,
  maxFrames = Number.POSITIVE_INFINITY,
): ScanFramesResult {
  const frames: ScannedFrame[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) {
      return { frames, tornStart: start };
    }
    const magic = buffer.readUInt32LE(offset);
    if ((magic & ZSTD_SKIPPABLE_MAGIC_MASK) === ZSTD_SKIPPABLE_MAGIC_BASE) {
      if (buffer.length - offset < 8) {
        return { frames, tornStart: start };
      }
      const frameSize = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + frameSize;
      if (end > buffer.length) {
        return { frames, tornStart: start };
      }
      frames.push({ start, end, skippable: true });
      offset = end;
      if (frames.length === maxFrames) {
        return { frames };
      }
      continue;
    }
    if (magic !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) {
      return { frames, tornStart: start };
    }
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) {
      return { frames, tornStart: start };
    }
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) {
        return { frames, tornStart: start };
      }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) {
        return { frames, tornStart: start };
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) {
        return { frames, tornStart: start };
      }
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) {
      return { frames };
    }
  }
  return { frames };
}

/**
 * Decompress a concatenated multi-frame Zstandard buffer frame-by-frame.
 * Torn trailing bytes and failing frames stop decoding without throwing,
 * preserving all earlier complete frames.
 */
export function decompressConcatZstd(buffer: Buffer): Buffer {
  if (buffer.length === 0) return Buffer.alloc(0);
  let scanResult: ScanFramesResult;
  try {
    scanResult = scanZstdFrames(buffer);
  } catch (error) {
    logTranscriptError(`decompress-failed: ${errorMessage(error)}`);
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  for (const frame of scanResult.frames) {
    if (frame.skippable) continue;
    try {
      chunks.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)));
    } catch (error) {
      logTranscriptError(`decompress-failed: ${errorMessage(error)}`);
      break;
    }
  }
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

function pickHighestVersion(files: string[], pattern: RegExp): string | null {
  let bestFile: string | null = null;
  let bestVersion = -1;
  for (const file of files) {
    const match = pattern.exec(file);
    if (!match) continue;
    const version = Number(match[1]);
    if (!Number.isFinite(version)) continue;
    if (version > bestVersion) {
      bestVersion = version;
      bestFile = file;
    }
  }
  return bestFile;
}

function pickSessionLogFile(sessionDir: string): string | null {
  const files = readdirSync(sessionDir);
  if (files.includes("session.v4.jsonl.zstd")) {
    return join(sessionDir, "session.v4.jsonl.zstd");
  }
  const latestZstd = pickHighestVersion(files, VERSIONED_ZSTD_RE);
  if (latestZstd !== null) {
    return join(sessionDir, latestZstd);
  }
  if (files.includes("session.v4.jsonl")) {
    return join(sessionDir, "session.v4.jsonl");
  }
  const latestJsonl = pickHighestVersion(files, VERSIONED_JSONL_RE);
  if (latestJsonl !== null) {
    return join(sessionDir, latestJsonl);
  }
  return null;
}

export function findSubagentSessionLogPath(
  subagentId: string,
  options?: SubagentTranscriptOptions,
): string | null {
  try {
    if (
      typeof subagentId !== "string"
      || subagentId.trim() === ""
      || subagentId === "."
      || subagentId === ".."
      || subagentId.includes("/")
      || subagentId.includes("\\")
    ) {
      return null;
    }

    const dshHome = resolveDshHome(options);
    const cacheKey = `${dshHome}\0${subagentId}`;
    const cached = sessionPathCache.get(cacheKey);
    if (cached !== undefined) {
      if (existsSync(dirname(cached.path)) && existsSync(cached.path)) {
        const now = Date.now();
        if (now - cached.lastRescanMs > PATH_RESCAN_INTERVAL_MS) {
          let picked: string | null = null;
          try {
            picked = pickSessionLogFile(dirname(cached.path));
          } catch (error) {
            logTranscriptError(`scan failed for ${dirname(cached.path)}: ${errorMessage(error)}`);
            picked = null;
          }
          if (picked !== null && picked !== cached.path) {
            const updated: SessionPathCacheEntry = { path: picked, lastRescanMs: now };
            touchMapEntry(sessionPathCache, cacheKey, updated, MAX_PATH_CACHE_ENTRIES);
            return picked;
          }
          const refreshed: SessionPathCacheEntry = { path: cached.path, lastRescanMs: now };
          touchMapEntry(sessionPathCache, cacheKey, refreshed, MAX_PATH_CACHE_ENTRIES);
          return cached.path;
        }
        touchMapEntry(sessionPathCache, cacheKey, cached, MAX_PATH_CACHE_ENTRIES);
        return cached.path;
      }
      sessionPathCache.delete(cacheKey);
    }

    const sessionsDir = join(dshHome, "sessions");
    if (!existsSync(sessionsDir)) return null;

    let projectEntries;
    try {
      projectEntries = readdirSync(sessionsDir, { withFileTypes: true });
    } catch (error) {
      logTranscriptError(`readdir failed for ${sessionsDir}: ${errorMessage(error)}`);
      return null;
    }
    for (const entry of projectEntries) {
      if (!entry.isDirectory()) continue;
      const candidateDir = join(sessionsDir, entry.name, subagentId);
      try {
        if (!existsSync(candidateDir) || !statSync(candidateDir).isDirectory()) continue;
        const picked = pickSessionLogFile(candidateDir);
        if (picked !== null) {
          const record: SessionPathCacheEntry = { path: picked, lastRescanMs: Date.now() };
          touchMapEntry(sessionPathCache, cacheKey, record, MAX_PATH_CACHE_ENTRIES);
          return picked;
        }
      } catch (error) {
        logTranscriptError(`scan failed for ${candidateDir}: ${errorMessage(error)}`);
      }
    }
    return null;
  } catch (error) {
    logTranscriptError(`path lookup failed for ${subagentId}: ${errorMessage(error)}`);
    return null;
  }
}

/** Keep the whole model id: routing prefixes are part of the id (e.g. `vendor/model-id`, `group/name`). */
export function formatModelName(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw.trim();
}

/** Full model id with the provider prefix when the transcript stores them separately: `magpie` + `group/flash`. */
export function formatModelId(provider: string, model: string): string {
  const full = formatModelName(model);
  if (full === "") return "";
  const prefix = formatModelName(provider);
  if (prefix === "" || full.startsWith(`${prefix}/`)) return full;
  return `${prefix}/${full}`;
}

function shouldFilterUserBlock(text: string): boolean {
  const trimmedStart = text.trimStart();
  for (const prefix of FILTERED_USER_PREFIXES) {
    if (trimmedStart.startsWith(prefix)) return true;
  }
  return false;
}

function createTranscriptAccumulator(): TranscriptAccumulator {
  let descriptorModel: string | null = null;
  let descriptorProvider: string | null = null;
  let headerModel: string | null = null;
  let headerProvider: string | null = null;
  let contextModel: string | null = null;
  let contextProvider: string | null = null;
  let configProvider: string | null = null;
  let descriptorLabel = "";
  let sessionTitle = "";
  let reasoningEffort = "";

  const chat: SubagentChatTurn[] = [];
  const bubbleTurns: Array<number | undefined> = [];

  function ingestLine(rawLine: string, lineIndex: number): void {
    if (rawLine.trim() === "") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const eventType = typeof parsed.type === "string" ? parsed.type : "";
    const data = isRecord(parsed.data) ? parsed.data : null;
    if (data === null) return;

    if (eventType === "subagent/descriptor") {
      const labelCandidate = nonEmptyString(data.label);
      if (labelCandidate !== null) descriptorLabel = labelCandidate;
      const providerCandidate = nonEmptyString(data.agentProvider);
      if (providerCandidate !== null) descriptorProvider = providerCandidate;
      const candidate = nonEmptyString(data.agentModel);
      if (candidate !== null) descriptorModel = candidate;
      const effortCandidate = nonEmptyString(data.agentReasoningEffort);
      if (effortCandidate !== null) reasoningEffort = effortCandidate;
      return;
    }

    if (eventType === "session/title") {
      const titleCandidate = nonEmptyString(data.title);
      if (titleCandidate !== null) sessionTitle = titleCandidate;
      return;
    }

    if (eventType === "request/header") {
      const header = isRecord(data.header) ? data.header : null;
      const config = header !== null && isRecord(header.config) ? header.config : null;
      if (config !== null) {
        const providerCandidate = nonEmptyString(config.provider);
        if (providerCandidate !== null) headerProvider = providerCandidate;
        const modelCandidate = nonEmptyString(config.model);
        if (modelCandidate !== null) headerModel = modelCandidate;
        const effortCandidate = nonEmptyString(config.reasoningEffort);
        if (effortCandidate !== null) reasoningEffort = effortCandidate;
      }
      return;
    }

    if (eventType === "request/context") {
      const providerCandidate = nonEmptyString(data.provider);
      if (providerCandidate !== null) contextProvider = providerCandidate;
      const candidate = nonEmptyString(data.model);
      if (candidate !== null) contextModel = candidate;
      return;
    }

    if (eventType === "session/config") {
      const direct = nonEmptyString(data.reasoningEffort);
      const nested = isRecord(data.config) ? nonEmptyString(data.config.reasoningEffort) : null;
      const effortCandidate = direct ?? nested;
      if (effortCandidate !== null) reasoningEffort = effortCandidate;
      const providerCandidate = nonEmptyString(data.provider)
        ?? (isRecord(data.config) ? nonEmptyString(data.config.provider) : null);
      if (providerCandidate !== null) configProvider = providerCandidate;
      return;
    }

    if (eventType === "user/message") {
      const source = isRecord(data.source) ? data.source : null;
      const sourceKind = source !== null ? nonEmptyString(source.kind) : null;
      const isRealUser = sourceKind !== null
        ? (sourceKind === "user" || sourceKind === "agent-message")
        : data.role === "user";
      if (!isRealUser) return;

      const rawBlocks: string[] = [];
      if (typeof data.content === "string") {
        rawBlocks.push(data.content);
      } else if (Array.isArray(data.content)) {
        for (const block of data.content) {
          if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
            rawBlocks.push(block.text);
          }
        }
      }

      const isAgentMessage = sourceKind === "agent-message";
      const keptBlocks: string[] = [];
      for (const blockText of rawBlocks) {
        if (shouldFilterUserBlock(blockText)) continue;
        let cleaned = blockText;
        if (isAgentMessage) {
          cleaned = cleaned.trimStart().replace(AGENT_MESSAGE_WRAPPER_RE, "");
        }
        const trimmed = cleaned.trim();
        if (trimmed !== "") keptBlocks.push(trimmed);
      }

      const joined = keptBlocks.join("\n\n").trim();
      if (joined === "") return;
      const text = truncateText(joined, MAX_CHAT_TEXT_CHARS);
      const timestamp = typeof parsed.time === "number" && Number.isFinite(parsed.time)
        ? parsed.time
        : undefined;

      const prev = chat.length > 0 ? chat[chat.length - 1] : null;
      if (prev !== null && prev.role === "user") {
        prev.text = truncateText(`${prev.text}\n\n${text}`, MAX_CHAT_TEXT_CHARS);
        if (timestamp !== undefined) prev.timestamp = timestamp;
      } else {
        const id = nonEmptyString(data.id) ?? `u-${parsed.seq ?? lineIndex}`;
        const bubble: SubagentChatTurn = { id, role: "user", text };
        if (timestamp !== undefined) bubble.timestamp = timestamp;
        chat.push(bubble);
        bubbleTurns.push(undefined);
      }
      return;
    }

    if (eventType === "assistant/message" && isRecord(data.message)) {
      const content = data.message.content;
      if (!Array.isArray(content)) return;

      const keptBlocks: string[] = [];
      for (const block of content) {
        if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
          const trimmed = block.text.trim();
          if (trimmed !== "") keptBlocks.push(trimmed);
        }
      }

      const joined = keptBlocks.join("\n\n").trim();
      if (joined === "") return;
      const text = truncateText(joined, MAX_CHAT_TEXT_CHARS);
      const turn = typeof data.turn === "number" && Number.isFinite(data.turn)
        ? data.turn
        : undefined;
      const step = typeof data.step === "number" && Number.isFinite(data.step)
        ? data.step
        : 0;
      const timestamp = typeof parsed.time === "number" && Number.isFinite(parsed.time)
        ? parsed.time
        : undefined;

      const prev = chat.length > 0 ? chat[chat.length - 1] : null;
      const prevTurn = bubbleTurns.length > 0 ? bubbleTurns[bubbleTurns.length - 1] : undefined;
      if (prev !== null && prev.role === "assistant" && turn !== undefined && prevTurn === turn) {
        prev.text = truncateText(`${prev.text}\n\n${text}`, MAX_CHAT_TEXT_CHARS);
        if (timestamp !== undefined) prev.timestamp = timestamp;
      } else {
        const id = `a-${turn ?? parsed.seq ?? lineIndex}-${step}`;
        const bubble: SubagentChatTurn = { id, role: "assistant", text };
        if (timestamp !== undefined) bubble.timestamp = timestamp;
        chat.push(bubble);
        bubbleTurns.push(turn);
      }
      return;
    }

    if (isRecord(data.config)) {
      const effortCandidate = nonEmptyString(data.config.reasoningEffort);
      if (effortCandidate !== null) reasoningEffort = effortCandidate;
    }
  }

  function finish(): SubagentTranscriptData {
    const chosenModel = descriptorModel ?? headerModel ?? contextModel ?? "";
    const chosenProvider = descriptorModel !== null
      ? descriptorProvider
      : headerModel !== null
        ? headerProvider
        : contextModel !== null
          ? contextProvider
          : null;
    const provider = chosenProvider ?? descriptorProvider ?? headerProvider ?? contextProvider ?? configProvider ?? "";
    const cappedChat = chat.length > MAX_CHAT_TURNS ? chat.slice(-MAX_CHAT_TURNS) : chat;
    const snapshot: SubagentTranscriptData = {
      model: formatModelId(provider, chosenModel),
      reasoningEffort,
      label: descriptorLabel,
      title: sessionTitle,
      chat: cappedChat.map((turn) => ({ ...turn })),
    };
    return deepFreeze(snapshot);
  }

  return { ingestLine, finish };
}

export function parseSubagentTranscriptText(jsonlText: string): SubagentTranscriptData {
  const accumulator = createTranscriptAccumulator();
  if (typeof jsonlText !== "string" || jsonlText === "") {
    return accumulator.finish();
  }
  const lines = jsonlText.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    accumulator.ingestLine(lines[lineIndex], lineIndex);
  }
  return accumulator.finish();
}

function ingestTranscriptText(
  text: string,
  partial: string,
  accumulator: TranscriptAccumulator,
  lineIndex: number,
): { partial: string; lineIndex: number } {
  const combined = partial + text;
  if (combined === "") return { partial: "", lineIndex };
  const segments = combined.split("\n");
  let nextPartial = "";
  let nextLineIndex = lineIndex;
  const lastIndex = segments.length - 1;
  for (let index = 0; index < segments.length; index += 1) {
    if (index === lastIndex) {
      nextPartial = segments[index];
      break;
    }
    accumulator.ingestLine(segments[index], nextLineIndex);
    nextLineIndex += 1;
  }
  return { partial: nextPartial, lineIndex: nextLineIndex };
}

function makeReadFailure(
  reason: SubagentTranscriptReadFailure["reason"],
  message: string,
): SubagentTranscriptReadFailure {
  return { ok: false, reason, error: message };
}

export function readSubagentTranscript(
  subagentId: string,
  options?: SubagentTranscriptOptions,
): SubagentTranscriptData | SubagentTranscriptReadFailure | null {
  const logPath = findSubagentSessionLogPath(subagentId, options);
  if (logPath === null) return null;

  const oldCached = transcriptCache.get(logPath);
  const fallbackOnFailure = (
    reason: SubagentTranscriptReadFailure["reason"],
    message: string,
  ): SubagentTranscriptData | SubagentTranscriptReadFailure => {
    const existing = transcriptCache.get(logPath);
    if (existing !== undefined) {
      touchTranscriptCacheEntry(logPath, existing);
      return existing.data;
    }
    return makeReadFailure(reason, message);
  };

  let stat;
  try {
    stat = statSync(logPath);
  } catch (error) {
    const message = errorMessage(error);
    logTranscriptError(`stat-failed for ${logPath}: ${message}`);
    return fallbackOnFailure("stat-failed", message);
  }

  let cached = oldCached;
  if (
    cached !== undefined
    && (
      cached.inode !== stat.ino
      || stat.size < cached.offset
      || (stat.size === cached.offset && cached.mtimeMs !== stat.mtimeMs)
    )
  ) {
    removeTranscriptCacheEntry(logPath);
    cached = undefined;
  }
  if (cached !== undefined && stat.size === cached.offset && cached.mtimeMs === stat.mtimeMs) {
    touchTranscriptCacheEntry(logPath, cached);
    return cached.data;
  }

  const startOffset = cached !== undefined ? cached.offset : 0;
  const toRead = Math.max(0, stat.size - startOffset);
  let newBytes = Buffer.alloc(0);
  if (toRead > 0) {
    let fd = -1;
    try {
      fd = openSync(logPath, "r");
      const buffer = Buffer.allocUnsafe(toRead);
      let total = 0;
      while (total < toRead) {
        const read = readSync(fd, buffer, total, toRead - total, startOffset + total);
        if (read <= 0) break;
        total += read;
      }
      newBytes = total === toRead ? buffer : buffer.subarray(0, total);
    } catch (error) {
      const message = errorMessage(error);
      logTranscriptError(`read-failed for ${logPath}: ${message}`);
      return fallbackOnFailure("read-failed", message);
    } finally {
      if (fd !== -1) {
        try {
          closeSync(fd);
        } catch (error) {
          logTranscriptError(`close failed for ${logPath}: ${errorMessage(error)}`);
        }
      }
    }
  }

  const accumulator = cached !== undefined ? cached.accumulator : createTranscriptAccumulator();
  const decoder = cached !== undefined ? cached.decoder : new StringDecoder("utf8");
  let partial = cached !== undefined ? cached.partial : "";
  let offset = cached !== undefined ? cached.offset : 0;
  let rawTextBytes = cached !== undefined ? cached.rawTextBytes : 0;
  let nextLineIndex = cached !== undefined ? cached.nextLineIndex : 0;

  let textToIngest = "";
  let incrementalStale = false;
  if (logPath.endsWith(".zstd")) {
    if (newBytes.length > 0) {
      const chunks: Buffer[] = [];
      let lastSuccessEnd = 0;
      let scanError: string | null = null;
      let frames: ScannedFrame[] = [];
      try {
        frames = scanZstdFrames(newBytes).frames;
      } catch (error) {
        scanError = errorMessage(error);
      }
      if (scanError !== null) {
        if (cached === undefined) {
          logTranscriptError(`decompress-failed for ${logPath}: ${scanError}`);
          return makeReadFailure("decompress-failed", scanError);
        }
        // The file was rewritten in place (same inode, grown): the old offset points into the middle
        // of the new stream. Drop the incremental state and restart from byte 0 once instead of
        // serving the stale cache forever.
        logTranscriptError(
          `decompress-failed at offset ${cached.offset} for ${logPath}: ${scanError}; rereading from start`,
        );
        incrementalStale = true;
      } else {
        let decompressError: string | null = null;
        for (const frame of frames) {
          if (frame.skippable) {
            lastSuccessEnd = frame.end;
            continue;
          }
          try {
            chunks.push(zstdDecompressSync(newBytes.subarray(frame.start, frame.end)));
            lastSuccessEnd = frame.end;
          } catch (error) {
            decompressError = errorMessage(error);
            logTranscriptError(
              `zstd frame decompress failed for ${logPath} at offset ${offset + frame.start}: ${decompressError}`,
            );
            break;
          }
        }
        offset += lastSuccessEnd;
        if (chunks.length === 0 && decompressError !== null) {
          if (cached === undefined) {
            return makeReadFailure("decompress-failed", decompressError);
          }
          logTranscriptError(
            `decompress-failed at offset ${cached.offset} for ${logPath}: ${decompressError}; rereading from start`,
          );
          incrementalStale = true;
        } else if (chunks.length > 0) {
          const decompressed = Buffer.concat(chunks);
          rawTextBytes += decompressed.length;
          textToIngest = decoder.write(decompressed);
        }
      }
    }
  } else if (newBytes.length > 0) {
    const newText = decoder.write(newBytes);
    offset += newBytes.length;
    rawTextBytes += newBytes.length;
    textToIngest = newText;
  }

  if (incrementalStale) {
    removeTranscriptCacheEntry(logPath);
    return readSubagentTranscript(subagentId, options);
  }

  try {
    if (textToIngest !== "" || partial !== "") {
      const ingested = ingestTranscriptText(textToIngest, partial, accumulator, nextLineIndex);
      partial = ingested.partial;
      nextLineIndex = ingested.lineIndex;
    }
  } catch (error) {
    const message = errorMessage(error);
    logTranscriptError(`parse-failed for ${logPath}: ${message}`);
    removeTranscriptCacheEntry(logPath);
    return oldCached !== undefined ? oldCached.data : makeReadFailure("parse-failed", message);
  }

  let data: SubagentTranscriptData;
  try {
    data = accumulator.finish();
  } catch (error) {
    const message = errorMessage(error);
    logTranscriptError(`parse-failed for ${logPath}: ${message}`);
    removeTranscriptCacheEntry(logPath);
    return oldCached !== undefined ? oldCached.data : makeReadFailure("parse-failed", message);
  }

  const entry: TranscriptCacheEntry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    inode: stat.ino,
    offset,
    partial,
    rawTextBytes,
    data,
    accumulator,
    nextLineIndex,
    decoder,
  };
  setTranscriptCacheEntry(logPath, entry);
  return data;
}

export function clearSubagentTranscriptCache(): void {
  sessionPathCache.clear();
  transcriptCache.clear();
  transcriptCacheBytes = 0;
}
