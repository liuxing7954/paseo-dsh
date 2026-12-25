import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { SubagentChatTurn } from "../shared/subagents-api";

const ZSTD_MAGIC = 0xfd2fb528;
const MAX_PATH_CACHE_ENTRIES = 500;
const MAX_TRANSCRIPT_CACHE_ENTRIES = 300;
const MAX_CHAT_TEXT_CHARS = 20000;
const MAX_CHAT_TURNS = 200;

const VERSIONED_ZSTD_RE = /^session\.v(\d+)\.jsonl\.zstd$/;
const VERSIONED_JSONL_RE = /^session\.v(\d+)\.jsonl$/;
const FILTERED_USER_PREFIXES = [
  "Your final answer is delivered automatically",
  "<system-reminder>",
] as const;
const AGENT_MESSAGE_WRAPPER_RE = /^Agent\s+.+?\s+sent a message:\s*/;

export interface SubagentTranscriptData {
  /** Full model id including its provider prefix when the transcript records one, e.g. `magpie/group/flash`. */
  model: string;
  reasoningEffort: string;
  /** Label the parent gave this sub-agent at launch (`subagent/descriptor.label`), e.g. `待命子代理一`. */
  label: string;
  /** The sub-agent session's own conversation title (`session/title`). */
  title: string;
  chat: SubagentChatTurn[];
  liveReply: string;
}

export interface SubagentTranscriptOptions {
  dshHome?: string;
  env?: NodeJS.ProcessEnv;
}

interface ScannedFrame {
  start: number;
  end: number;
}

interface ScanFramesResult {
  frames: ScannedFrame[];
  tornStart?: number;
}

interface TranscriptCacheEntry {
  mtimeMs: number;
  size: number;
  data: SubagentTranscriptData;
}

const sessionPathCache = new Map<string, string>();
const transcriptCache = new Map<string, TranscriptCacheEntry>();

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

function emptyTranscriptData(): SubagentTranscriptData {
  return {
    model: "",
    reasoningEffort: "",
    label: "",
    title: "",
    chat: [],
    liveReply: "",
  };
}

function cloneTranscriptData(data: SubagentTranscriptData): SubagentTranscriptData {
  return {
    model: data.model,
    reasoningEffort: data.reasoningEffort,
    label: data.label,
    title: data.title,
    chat: data.chat.map((turn) => ({ ...turn })),
    liveReply: data.liveReply,
  };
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
 * its start offset in `tornStart` instead of throwing.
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
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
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
  } catch {
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  for (const frame of scanResult.frames) {
    try {
      chunks.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)));
    } catch {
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
      if (existsSync(dirname(cached)) && existsSync(cached)) {
        touchMapEntry(sessionPathCache, cacheKey, cached, MAX_PATH_CACHE_ENTRIES);
        return cached;
      }
      sessionPathCache.delete(cacheKey);
    }

    const sessionsDir = join(dshHome, "sessions");
    if (!existsSync(sessionsDir)) return null;

    const projectEntries = readdirSync(sessionsDir, { withFileTypes: true });
    for (const entry of projectEntries) {
      if (!entry.isDirectory()) continue;
      const candidateDir = join(sessionsDir, entry.name, subagentId);
      try {
        if (!existsSync(candidateDir) || !statSync(candidateDir).isDirectory()) continue;
        const picked = pickSessionLogFile(candidateDir);
        if (picked !== null) {
          touchMapEntry(sessionPathCache, cacheKey, picked, MAX_PATH_CACHE_ENTRIES);
          return picked;
        }
      } catch {
        // Skip unreadable project or session directories.
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Keep the whole model id: routing prefixes are part of the id (e.g. `ai/kimi-k3.2-flash`, `group/flash`). */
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

export function parseSubagentTranscriptText(jsonlText: string): SubagentTranscriptData {
  if (typeof jsonlText !== "string" || jsonlText === "") {
    return emptyTranscriptData();
  }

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

  const lines = jsonlText.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex];
    if (rawLine.trim() === "") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    const eventType = typeof parsed.type === "string" ? parsed.type : "";
    const data = isRecord(parsed.data) ? parsed.data : null;
    if (data === null) continue;

    if (eventType === "subagent/descriptor") {
      const labelCandidate = nonEmptyString(data.label);
      if (labelCandidate !== null) descriptorLabel = labelCandidate;
      const providerCandidate = nonEmptyString(data.agentProvider);
      if (providerCandidate !== null) descriptorProvider = providerCandidate;
      const candidate = nonEmptyString(data.agentModel);
      if (candidate !== null) descriptorModel = candidate;
      const effortCandidate = nonEmptyString(data.agentReasoningEffort);
      if (effortCandidate !== null) reasoningEffort = effortCandidate;
      continue;
    }

    if (eventType === "session/title") {
      const titleCandidate = nonEmptyString(data.title);
      if (titleCandidate !== null) sessionTitle = titleCandidate;
      continue;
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
      continue;
    }

    if (eventType === "request/context") {
      const providerCandidate = nonEmptyString(data.provider);
      if (providerCandidate !== null) contextProvider = providerCandidate;
      const candidate = nonEmptyString(data.model);
      if (candidate !== null) contextModel = candidate;
      continue;
    }

    if (eventType === "session/config") {
      const direct = nonEmptyString(data.reasoningEffort);
      const nested = isRecord(data.config) ? nonEmptyString(data.config.reasoningEffort) : null;
      const effortCandidate = direct ?? nested;
      if (effortCandidate !== null) reasoningEffort = effortCandidate;
      const providerCandidate = nonEmptyString(data.provider)
        ?? (isRecord(data.config) ? nonEmptyString(data.config.provider) : null);
      if (providerCandidate !== null) configProvider = providerCandidate;
      continue;
    }

    if (eventType === "user/message") {
      const source = isRecord(data.source) ? data.source : null;
      const sourceKind = source !== null ? nonEmptyString(source.kind) : null;
      const isRealUser = sourceKind !== null
        ? (sourceKind === "user" || sourceKind === "agent-message")
        : data.role === "user";
      if (!isRealUser) continue;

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
      if (joined === "") continue;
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
      continue;
    }

    if (eventType === "assistant/message" && isRecord(data.message)) {
      const content = data.message.content;
      if (!Array.isArray(content)) continue;

      const keptBlocks: string[] = [];
      for (const block of content) {
        if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
          const trimmed = block.text.trim();
          if (trimmed !== "") keptBlocks.push(trimmed);
        }
      }

      const joined = keptBlocks.join("\n\n").trim();
      if (joined === "") continue;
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
      continue;
    }

    if (isRecord(data.config)) {
      const effortCandidate = nonEmptyString(data.config.reasoningEffort);
      if (effortCandidate !== null) reasoningEffort = effortCandidate;
    }
  }

  const chosenModel = descriptorModel ?? headerModel ?? contextModel ?? "";
  const chosenProvider = descriptorModel !== null
    ? descriptorProvider
    : headerModel !== null
      ? headerProvider
      : contextModel !== null
        ? contextProvider
        : null;
  const provider = chosenProvider ?? descriptorProvider ?? headerProvider ?? contextProvider ?? configProvider ?? "";

  return {
    model: formatModelId(provider, chosenModel),
    reasoningEffort,
    label: descriptorLabel,
    title: sessionTitle,
    chat: chat.length > MAX_CHAT_TURNS ? chat.slice(-MAX_CHAT_TURNS) : chat,
    liveReply: "",
  };
}

export function readSubagentTranscript(
  subagentId: string,
  options?: SubagentTranscriptOptions,
): SubagentTranscriptData | null {
  const logPath = findSubagentSessionLogPath(subagentId, options);
  if (logPath === null) return null;

  try {
    const stat = statSync(logPath);
    const cached = transcriptCache.get(logPath);
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      touchMapEntry(transcriptCache, logPath, cached, MAX_TRANSCRIPT_CACHE_ENTRIES);
      return cloneTranscriptData(cached.data);
    }

    const rawBuffer = readFileSync(logPath);
    const text = logPath.endsWith(".zstd")
      ? decompressConcatZstd(rawBuffer).toString("utf8")
      : rawBuffer.toString("utf8");
    const data = parseSubagentTranscriptText(text);
    touchMapEntry(
      transcriptCache,
      logPath,
      { mtimeMs: stat.mtimeMs, size: stat.size, data },
      MAX_TRANSCRIPT_CACHE_ENTRIES,
    );
    return cloneTranscriptData(data);
  } catch {
    const cached = transcriptCache.get(logPath);
    if (cached !== undefined) {
      return cloneTranscriptData(cached.data);
    }
    return emptyTranscriptData();
  }
}

export function clearSubagentTranscriptCache(): void {
  sessionPathCache.clear();
  transcriptCache.clear();
}
