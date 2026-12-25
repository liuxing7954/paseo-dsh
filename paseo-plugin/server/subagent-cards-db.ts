import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DSH_PROVIDER_ID,
  type SubagentChatTurn,
  type SubagentEntry,
  type SubagentInfo,
  type SubagentStatus,
} from "../shared/subagents-api";
import {
  readSubagentTranscript,
  type SubagentTranscriptOptions,
} from "./subagent-transcript";

const MAX_TOOL_SUMMARY_CHARS = 160;
const MAX_SHELL_SUMMARY_CHARS = 140;
const MAX_MESSAGE_CHARS = 4000;
const MAX_REASONING_CHARS = 2000;
const MAX_ACTIVITY_CHARS = 140;
const MAX_TITLE_CHARS = 80;
const MAX_TIMELINE_ROWS = 200;
const MAX_ENTRIES = 40;
const MAX_CHAT_TURNS = 200;
const SQLITE_BUSY_TIMEOUT_MS = 1000;
const MIN_DEDUPE_CHARS = 40;
const MAX_HALVING_PASSES = 3;

const UNKNOWN_INPUT_FIELDS = [
  "command",
  "file_path",
  "filePath",
  "path",
  "query",
  "pattern",
  "url",
  "description",
  "prompt",
] as const;

interface RawScopeRow {
  id: number | string;
  agent_id: string | null;
  subagent_id: string | null;
  descriptor: string | null;
}

interface ParsedScope {
  scopeId: number | string;
  parentAgentId: string;
  subagentId: string;
  descriptor: Record<string, unknown>;
}

interface RawTimelineRow {
  seq_start: number;
  seq_end: number;
  item_type: string | null;
  row: string | null;
}

interface RawTextChunkRow {
  seq_start: number;
  seq: number;
  text_json: string | null;
}

interface ParsedTimelineRow {
  seqStart: number;
  seqEnd: number;
  itemType: string;
  item: Record<string, unknown>;
  timestamp: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : null;
}

function firstLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.split(/\r?\n/, 1)[0] ?? "";
  const collapsed = collapseWhitespace(line);
  return collapsed !== "" ? collapsed : null;
}

function compactText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const collapsed = collapseWhitespace(value);
  return collapsed !== "" ? collapsed : null;
}

function truncateTitle(value: string): string {
  const collapsed = collapseWhitespace(value);
  if (collapsed.length <= MAX_TITLE_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

function isMissingChildRetiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("child_retired");
}

function isMissingTimelineTextError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("timeline_text");
}

export function dedupeSnapshotText(text: string): string {
  if (typeof text !== "string" || text === "") return text;

  let current = text;
  // Pass 1: collapse adjacent identical paragraph blocks (> 40 trimmed chars).
  const initialBlocks = current.split(/\n{2,}/);
  if (initialBlocks.length >= 2) {
    const deduped: string[] = [];
    for (const block of initialBlocks) {
      const trimmedBlock = block.trim();
      const prev = deduped.length > 0 ? deduped[deduped.length - 1].trim() : null;
      if (prev !== null && trimmedBlock.length > MIN_DEDUPE_CHARS && trimmedBlock === prev) {
        continue;
      }
      deduped.push(block);
    }
    if (deduped.length !== initialBlocks.length) {
      current = deduped.join("\n\n");
    }
  }

  // Pass 2: halve repeated full snapshots (handles 2x/4x repeats, up to 3 passes).
  for (let pass = 0; pass < MAX_HALVING_PASSES; pass += 1) {
    let reduced = false;

    const blocks = current.split(/\n{2,}/);
    if (blocks.length >= 2 && blocks.length % 2 === 0) {
      const half = blocks.length / 2;
      const left = blocks.slice(0, half).join("\n\n").trim();
      const right = blocks.slice(half).join("\n\n").trim();
      if (left.length > MIN_DEDUPE_CHARS && left === right) {
        current = left;
        reduced = true;
        continue;
      }
    }

    const trimmed = current.trim();
    if (trimmed.length > MIN_DEDUPE_CHARS * 2 && trimmed.length % 2 === 0) {
      const mid = trimmed.length / 2;
      const left = trimmed.slice(0, mid);
      const right = trimmed.slice(mid);
      if (left.length > MIN_DEDUPE_CHARS && left === right) {
        current = left;
        reduced = true;
        continue;
      }
    }

    // Also handle two identical halves separated by whitespace near the midpoint.
    if (trimmed.length > MIN_DEDUPE_CHARS * 2) {
      const approxMid = Math.floor(trimmed.length / 2);
      const searchStart = Math.max(MIN_DEDUPE_CHARS, approxMid - 4);
      const searchEnd = Math.min(trimmed.length - MIN_DEDUPE_CHARS, approxMid + 4);
      for (let i = searchStart; i <= searchEnd; i += 1) {
        if (!/\s/.test(trimmed[i])) continue;
        const left = trimmed.slice(0, i).trim();
        const right = trimmed.slice(i).trim();
        if (left.length > MIN_DEDUPE_CHARS && left === right) {
          current = left;
          reduced = true;
          break;
        }
      }
    }

    if (!reduced) break;
  }

  return current;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function resolvePaseoDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PASEO_HOME;
  const home = typeof configured === "string" && configured.trim() !== ""
    ? configured.trim()
    : join(homedir(), ".paseo");
  return join(home, "paseo.db");
}

export function mapSubagentStatus(raw: unknown): SubagentStatus {
  if (typeof raw !== "string") return "completed";
  switch (raw.trim().toLowerCase()) {
    case "failed":
    case "error":
      return "failed";
    case "canceled":
    case "cancelled":
    case "aborted":
      return "canceled";
    case "running":
    case "initializing":
    case "in_progress":
    case "pending":
      return "running";
    case "idle":
    case "completed":
    case "done":
    default:
      return "completed";
  }
}

export function summarizeToolCall(item: Record<string, unknown>): string {
  const name = compactText(item.name) ?? "tool";
  const detail = isRecord(item.detail) ? item.detail : null;
  let summary: string | null = null;

  if (detail !== null) {
    const detailType = typeof detail.type === "string" ? detail.type : "";
    switch (detailType) {
      case "shell": {
        if (typeof detail.command !== "string") {
          summary = null;
          break;
        }
        const collapsed = collapseWhitespace(detail.command);
        if (collapsed === "") {
          summary = null;
          break;
        }
        summary = collapsed.length > MAX_SHELL_SUMMARY_CHARS
          ? `${collapsed.slice(0, MAX_SHELL_SUMMARY_CHARS - 1)}…`
          : collapsed;
        break;
      }
      case "read":
      case "edit":
      case "write":
        summary = compactText(detail.filePath) ?? compactText(detail.file_path);
        break;
      case "search":
        summary = compactText(detail.query) ?? compactText(detail.pattern);
        break;
      case "fetch":
        summary = compactText(detail.url);
        break;
      case "sub_agent":
        summary = compactText(detail.description) ?? compactText(detail.subAgentType);
        break;
      case "unknown":
        if (isRecord(detail.input)) {
          for (const field of UNKNOWN_INPUT_FIELDS) {
            const candidate = firstLine(detail.input[field]);
            if (candidate !== null) {
              summary = candidate;
              break;
            }
          }
        }
        break;
      default:
        break;
    }
  }

  const line = summary !== null && summary !== name
    ? `${name}: ${summary}`
    : (name || summary || "tool");
  return line.length > MAX_TOOL_SUMMARY_CHARS ? line.slice(0, MAX_TOOL_SUMMARY_CHARS) : line;
}

function openReadOnlyDb(dbPath: string): DatabaseSync | null {
  if (!dbPath || !existsSync(dbPath)) return null;
  return new DatabaseSync(dbPath, {
    readOnly: true,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
  });
}

function parseScopes(rows: RawScopeRow[], providerId: string): ParsedScope[] {
  const scopes: ParsedScope[] = [];
  for (const row of rows) {
    const descriptor = parseJsonRecord(row.descriptor);
    if (descriptor === null) continue;
    if (descriptor.provider !== providerId) continue;

    const parentAgentId = nonEmptyString(row.agent_id) ?? nonEmptyString(descriptor.parentAgentId);
    const subagentId = nonEmptyString(row.subagent_id) ?? nonEmptyString(descriptor.id);
    if (parentAgentId === null || subagentId === null) continue;

    scopes.push({
      scopeId: row.id,
      parentAgentId,
      subagentId,
      descriptor,
    });
  }
  return scopes;
}

function queryAllScopes(db: DatabaseSync, providerId: string): ParsedScope[] {
  let rows: RawScopeRow[];
  try {
    rows = db.prepare(
      "SELECT id, agent_id, subagent_id, descriptor FROM timeline_scopes WHERE subagent_id IS NOT NULL AND child_retired = 0",
    ).all() as unknown as RawScopeRow[];
  } catch (error) {
    if (!isMissingChildRetiredError(error)) throw error;
    rows = db.prepare(
      "SELECT id, agent_id, subagent_id, descriptor FROM timeline_scopes WHERE subagent_id IS NOT NULL",
    ).all() as unknown as RawScopeRow[];
  }
  return parseScopes(rows, providerId);
}

function querySingleScope(
  db: DatabaseSync,
  parentAgentId: string,
  subagentId: string,
  providerId: string,
): ParsedScope | null {
  let rows: RawScopeRow[];
  try {
    rows = db.prepare(
      "SELECT id, agent_id, subagent_id, descriptor FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ? AND child_retired = 0",
    ).all(parentAgentId, subagentId) as unknown as RawScopeRow[];
  } catch (error) {
    if (!isMissingChildRetiredError(error)) throw error;
    rows = db.prepare(
      "SELECT id, agent_id, subagent_id, descriptor FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?",
    ).all(parentAgentId, subagentId) as unknown as RawScopeRow[];
  }
  return parseScopes(rows, providerId)[0] ?? null;
}

function queryToolCount(db: DatabaseSync, scopeId: number | string): number | null {
  try {
    const result = db.prepare(
      "SELECT COUNT(DISTINCT COALESCE(json_extract(row, '$.item.callId'), json_extract(row, '$.item.id'), CAST(seq_end AS TEXT))) AS cnt FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL AND item_type = 'tool_call'",
    ).get(scopeId) as { cnt?: unknown } | undefined;
    const count = Number(result?.cnt);
    return Number.isFinite(count) ? count : 0;
  } catch {
    return null;
  }
}

function queryTimelineTextChunks(
  db: DatabaseSync,
  scopeId: number | string,
  seqStarts: number[],
): Map<number, string> {
  const result = new Map<number, string>();
  if (seqStarts.length === 0) return result;

  const placeholders = seqStarts.map(() => "?").join(", ");
  let rows: RawTextChunkRow[];
  try {
    rows = db.prepare(
      `SELECT seq_start, seq, text_json FROM timeline_text WHERE scope_id = ? AND seq_start IN (${placeholders}) ORDER BY seq_start ASC, seq ASC`,
    ).all(scopeId, ...seqStarts) as unknown as RawTextChunkRow[];
  } catch (error) {
    if (isMissingTimelineTextError(error)) return result;
    throw error;
  }

  const buffers = new Map<number, string[]>();
  for (const chunk of rows) {
    if (typeof chunk.text_json !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(chunk.text_json);
      if (typeof parsed !== "string") continue;
      let list = buffers.get(chunk.seq_start);
      if (list === undefined) {
        list = [];
        buffers.set(chunk.seq_start, list);
      }
      list.push(parsed);
    } catch {
      // Skip malformed text chunks.
    }
  }

  for (const [seqStart, parts] of buffers) {
    const joined = parts.join("");
    if (joined !== "") {
      result.set(seqStart, joined);
    }
  }
  return result;
}

function readScopeInfo(
  db: DatabaseSync,
  scope: ParsedScope,
  transcriptOptions?: SubagentTranscriptOptions,
): SubagentInfo {
  const rawRows = db.prepare(
    "SELECT seq_start, seq_end, item_type, row FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_end DESC LIMIT ?",
  ).all(scope.scopeId, MAX_TIMELINE_ROWS) as unknown as RawTimelineRow[];
  rawRows.reverse();

  const parsedRows: ParsedTimelineRow[] = [];
  const textSeqStarts = new Set<number>();

  for (const rawRow of rawRows) {
    const parsed = parseJsonRecord(rawRow.row);
    if (parsed === null || !isRecord(parsed.item)) continue;

    const item = parsed.item;
    const itemType = typeof item.type === "string"
      ? item.type
      : (typeof rawRow.item_type === "string" ? rawRow.item_type : "");
    const seqStart = typeof rawRow.seq_start === "number" ? rawRow.seq_start : rawRow.seq_end;

    if (itemType === "assistant_message" || itemType === "reasoning" || itemType === "user_message") {
      textSeqStarts.add(seqStart);
    }

    parsedRows.push({
      seqStart,
      seqEnd: rawRow.seq_end,
      itemType,
      item,
      timestamp: parseTimestamp(parsed.timestamp),
    });
  }

  const textBySeqStart = queryTimelineTextChunks(db, scope.scopeId, [...textSeqStarts]);

  const entries: SubagentEntry[] = [];
  const indexByKey = new Map<string, number>();
  const sqliteChat: SubagentChatTurn[] = [];
  const chatIndexByKey = new Map<string, number>();
  const distinctToolIds = new Set<string>();
  let lastOutput: string | null = null;

  const upsertEntry = (key: string, entry: SubagentEntry): void => {
    const existingIndex = indexByKey.get(key);
    if (existingIndex !== undefined) {
      entries[existingIndex] = entry;
      return;
    }
    indexByKey.set(key, entries.length);
    entries.push(entry);
  };

  const upsertChatTurn = (key: string, turn: SubagentChatTurn): void => {
    const existingIndex = chatIndexByKey.get(key);
    if (existingIndex !== undefined) {
      sqliteChat[existingIndex] = turn;
      return;
    }
    chatIndexByKey.set(key, sqliteChat.length);
    sqliteChat.push(turn);
  };

  for (const { seqStart, seqEnd, itemType, item, timestamp } of parsedRows) {
    if (itemType === "user_message") {
      const chunkText = textBySeqStart.get(seqStart);
      const rawText = chunkText !== undefined && chunkText !== ""
        ? chunkText
        : (typeof item.text === "string" ? item.text : "");
      if (rawText.trim() === "") continue;
      const deduped = dedupeSnapshotText(rawText);
      const text = deduped.length > MAX_MESSAGE_CHARS ? deduped.slice(0, MAX_MESSAGE_CHARS) : deduped;
      const itemId = nonEmptyString(item.id) ?? nonEmptyString(item.messageId);
      const key = itemId !== null ? `u:${itemId}` : `u-row:${seqEnd}`;
      const id = itemId ?? `u-${seqEnd}`;
      const turn: SubagentChatTurn = { id, role: "user", text };
      if (timestamp !== undefined) turn.timestamp = timestamp;
      upsertChatTurn(key, turn);
    } else if (itemType === "assistant_message") {
      const chunkText = textBySeqStart.get(seqStart);
      const rawText = chunkText !== undefined && chunkText !== ""
        ? chunkText
        : (typeof item.text === "string" ? item.text : "");
      if (rawText.trim() === "") continue;
      const deduped = dedupeSnapshotText(rawText);
      const text = deduped.length > MAX_MESSAGE_CHARS ? deduped.slice(0, MAX_MESSAGE_CHARS) : deduped;
      const itemId = nonEmptyString(item.id) ?? nonEmptyString(item.messageId);
      const key = itemId !== null ? `msg:${itemId}` : `row:${seqEnd}`;
      const id = itemId ?? `msg-${seqEnd}`;
      const entry: SubagentEntry = { id, kind: "message", text };
      if (timestamp !== undefined) entry.timestamp = timestamp;
      upsertEntry(key, entry);
      const turn: SubagentChatTurn = { id, role: "assistant", text };
      if (timestamp !== undefined) turn.timestamp = timestamp;
      upsertChatTurn(itemId !== null ? `a:${itemId}` : `a-row:${seqEnd}`, turn);
      lastOutput = text;
    } else if (itemType === "reasoning") {
      const chunkText = textBySeqStart.get(seqStart);
      const rawText = chunkText !== undefined && chunkText !== ""
        ? chunkText
        : (typeof item.text === "string" ? item.text : "");
      if (rawText.trim() === "") continue;
      const deduped = dedupeSnapshotText(rawText);
      const text = deduped.length > MAX_REASONING_CHARS ? deduped.slice(0, MAX_REASONING_CHARS) : deduped;
      const itemId = nonEmptyString(item.id) ?? nonEmptyString(item.messageId);
      const key = itemId !== null ? `reason:${itemId}` : `row:${seqEnd}`;
      const id = itemId ?? `reason-${seqEnd}`;
      const entry: SubagentEntry = { id, kind: "reasoning", text };
      if (timestamp !== undefined) entry.timestamp = timestamp;
      upsertEntry(key, entry);
    } else if (itemType === "tool_call") {
      const callId = nonEmptyString(item.callId) ?? nonEmptyString(item.id) ?? `tool-${seqEnd}`;
      distinctToolIds.add(callId);
      const entry: SubagentEntry = {
        id: callId,
        kind: "tool",
        text: summarizeToolCall(item),
        status: mapSubagentStatus(item.status),
      };
      if (timestamp !== undefined) entry.timestamp = timestamp;
      upsertEntry(`tool:${callId}`, entry);
    }
  }

  const transcript = readSubagentTranscript(scope.subagentId, transcriptOptions);
  let model = "";
  let reasoningEffort = "";
  let chat: SubagentChatTurn[];
  let liveReply = "";

  if (transcript !== null) {
    model = transcript.model;
    reasoningEffort = transcript.reasoningEffort;
    chat = transcript.chat;
    liveReply = transcript.liveReply;
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      if (chat[i].role === "assistant") {
        const text = chat[i].text;
        lastOutput = text.length > MAX_MESSAGE_CHARS ? text.slice(0, MAX_MESSAGE_CHARS) : text;
        break;
      }
    }
  } else {
    chat = sqliteChat.length > MAX_CHAT_TURNS ? sqliteChat.slice(-MAX_CHAT_TURNS) : sqliteChat;
  }

  const recentEntries = entries.length > MAX_ENTRIES ? entries.slice(-MAX_ENTRIES) : entries;
  const counted = queryToolCount(db, scope.scopeId);
  const toolCount = counted ?? distinctToolIds.size;

  let activity: string | null = null;
  for (let i = recentEntries.length - 1; i >= 0; i -= 1) {
    if (recentEntries[i].kind === "tool") {
      activity = recentEntries[i].text;
      break;
    }
  }
  if (activity === null && lastOutput !== null) {
    const collapsed = collapseWhitespace(lastOutput);
    activity = collapsed !== "" ? collapsed.slice(0, MAX_ACTIVITY_CHARS) : null;
  }

  const descriptor = scope.descriptor;
  // A subagent launched via a Paseo descriptor can lack both title and description (e.g. the first reused
  // child), leaving only its UUID. Prefer the name the parent gave it in the DSH transcript, then the child
  // session's own title, then its latest task prompt, so every card and panel row has a readable title.
  const transcriptLabel = transcript !== null ? nonEmptyString(transcript.label) : null;
  const transcriptTitle = transcript !== null ? nonEmptyString(transcript.title) : null;
  let taskTitle: string | null = null;
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    if (chat[i].role !== "user") continue;
    const line = firstLine(chat[i].text);
    if (line !== null) {
      taskTitle = line;
      break;
    }
  }
  const title = truncateTitle(
    nonEmptyString(descriptor.title)
      ?? nonEmptyString(descriptor.description)
      ?? transcriptLabel
      ?? transcriptTitle
      ?? taskTitle
      ?? scope.subagentId,
  );
  const description = typeof descriptor.description === "string" ? descriptor.description : null;
  const toolCallId = typeof descriptor.toolCallId === "string" ? descriptor.toolCallId : null;
  const createdAt = typeof descriptor.createdAt === "string" ? descriptor.createdAt : null;
  const updatedAt = typeof descriptor.updatedAt === "string" ? descriptor.updatedAt : null;

  return {
    subagentId: scope.subagentId,
    parentAgentId: scope.parentAgentId,
    toolCallId,
    title,
    description,
    status: mapSubagentStatus(descriptor.status),
    activity,
    toolCount,
    createdAt,
    updatedAt,
    lastOutput,
    entries: recentEntries,
    model,
    reasoningEffort,
    chat,
    liveReply,
  };
}

export function loadAllSubagentCards(
  dbPath: string,
  providerId: string = DSH_PROVIDER_ID,
  transcriptOptions?: SubagentTranscriptOptions,
): SubagentInfo[] {
  const db = openReadOnlyDb(dbPath);
  if (db === null) return [];
  try {
    const scopes = queryAllScopes(db, providerId);
    return scopes.map((scope) => readScopeInfo(db, scope, transcriptOptions));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export function loadSingleSubagentCard(
  dbPath: string,
  parentAgentId: string,
  subagentId: string,
  providerId: string = DSH_PROVIDER_ID,
  transcriptOptions?: SubagentTranscriptOptions,
): SubagentInfo | null {
  const db = openReadOnlyDb(dbPath);
  if (db === null) return null;
  try {
    const scope = querySingleScope(db, parentAgentId, subagentId, providerId);
    if (scope === null) return null;
    return readScopeInfo(db, scope, transcriptOptions);
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function loadDeltaSubagentCards(
  dbPath: string,
  prevCache: ReadonlyMap<string, SubagentInfo>,
  providerId: string = DSH_PROVIDER_ID,
  transcriptOptions?: SubagentTranscriptOptions,
): { upserts: SubagentInfo[]; removedKeys: string[] } {
  const db = openReadOnlyDb(dbPath);
  if (db === null) return { upserts: [], removedKeys: [] };
  try {
    const scopes = queryAllScopes(db, providerId);
    const seenKeys = new Set<string>();
    const upserts: SubagentInfo[] = [];

    for (const scope of scopes) {
      const key = `${scope.parentAgentId}:${scope.subagentId}`;
      seenKeys.add(key);
      const prev = prevCache.get(key);
      const nextUpdatedAt = typeof scope.descriptor.updatedAt === "string"
        ? scope.descriptor.updatedAt
        : null;
      const nextStatus = mapSubagentStatus(scope.descriptor.status);
      if (
        prev === undefined
        || prev.updatedAt !== nextUpdatedAt
        || prev.status === "running"
        || prev.status !== nextStatus
      ) {
        upserts.push(readScopeInfo(db, scope, transcriptOptions));
      }
    }

    const removedKeys: string[] = [];
    for (const key of prevCache.keys()) {
      if (!seenKeys.has(key)) removedKeys.push(key);
    }

    return { upserts, removedKeys };
  } catch {
    return { upserts: [], removedKeys: [] };
  } finally {
    db.close();
  }
}
