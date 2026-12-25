import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  DSH_PROVIDER_ID,
  subagentCardKey,
  type SubagentChatTurn,
  type SubagentEntry,
  type SubagentInfo,
  type SubagentStatus,
} from "../shared/subagents-api";
import {
  readSubagentTranscript,
  isSubagentTranscriptReadFailure,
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
const MIDPOINT_WINDOW_CHARS = 4;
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

export interface SubagentCardsLoadFailure {
  readonly ok: false;
  readonly reason: "db-unavailable" | "read-failed";
  readonly error: string;
}

export function isSubagentCardsLoadFailure(value: unknown): value is SubagentCardsLoadFailure {
  return isRecord(value) && value.ok === false;
}

const DB_LOG_PREFIX = "[dsh-paseo] subagent-cards-db:";

interface SchemaFlags {
  hasChildRetired: boolean;
  hasRetiredBy: boolean;
  hasTimelineText: boolean;
}

const connections = new Map<string, DatabaseSync>();
const statements = new Map<string, StatementSync>();
const schemaFlags = new Map<string, SchemaFlags>();
const dbIdentity = new Map<string, { dev: number; ino: number }>();
const openFailures = new Map<string, SubagentCardsLoadFailure>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logDbError(message: string, error: unknown): void {
  try {
    process.stderr.write(`${DB_LOG_PREFIX} ${message}: ${errorMessage(error)}\n`);
  } catch {
    // stderr may be closed or unwritable; logging must never throw.
  }
}

function missingDbFailure(): SubagentCardsLoadFailure {
  return { ok: false, reason: "db-unavailable", error: "database not found" };
}

function readFailedFailure(error: unknown): SubagentCardsLoadFailure {
  return { ok: false, reason: "read-failed", error: errorMessage(error) };
}

export function dedupeSnapshotText(text: string): string {
  if (typeof text !== "string" || text === "") return text;

  let current = text;
  // Pass 1: collapse adjacent identical paragraph blocks longer than MIN_DEDUPE_CHARS.
  // Short blocks are kept: repeated short lines are normal content, not snapshot repeats.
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
      const searchStart = Math.max(MIN_DEDUPE_CHARS, approxMid - MIDPOINT_WINDOW_CHARS);
      const searchEnd = Math.min(trimmed.length - MIN_DEDUPE_CHARS, approxMid + MIDPOINT_WINDOW_CHARS);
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

function invalidateConnection(dbPath: string, db: DatabaseSync | null): void {
  if (db !== null) {
    try {
      db.close();
    } catch {
      // Connection may already be closed.
    }
  }
  connections.delete(dbPath);
  const prefix = `${dbPath}\0`;
  for (const key of [...statements.keys()]) {
    if (key.startsWith(prefix)) statements.delete(key);
  }
  schemaFlags.delete(dbPath);
  dbIdentity.delete(dbPath);
}

/**
 * Release the cached read-only connection for one database path. A service that owns a single
 * path calls this on dispose so a plugin hot reload does not keep the fd and prepared statements
 * of the previous instance alive. Other paths stay cached.
 */
export function releaseSubagentDbConnection(dbPath: string): void {
  invalidateConnection(dbPath, connections.get(dbPath) ?? null);
  openFailures.delete(dbPath);
}

function probeSchemaFlags(db: DatabaseSync): SchemaFlags {
  const scopeColumns = db.prepare("PRAGMA table_info(timeline_scopes)").all();
  const rowColumns = db.prepare("PRAGMA table_info(timeline_rows)").all();
  const textColumns = db.prepare("PRAGMA table_info(timeline_text)").all();
  return {
    hasChildRetired: scopeColumns.some((column) => column.name === "child_retired"),
    hasRetiredBy: rowColumns.some((column) => column.name === "retired_by"),
    hasTimelineText: textColumns.length > 0,
  };
}

function openCachedReadOnlyDb(dbPath: string): DatabaseSync | null {
  let opened: DatabaseSync | null = null;
  try {
    if (!existsSync(dbPath)) {
      openFailures.set(dbPath, missingDbFailure());
      return null;
    }
    const stat = statSync(dbPath);
    const identity = { dev: stat.dev, ino: stat.ino };
    const cached = connections.get(dbPath);
    if (cached !== undefined) {
      const knownIdentity = dbIdentity.get(dbPath);
      if (
        cached.isOpen
        && knownIdentity !== undefined
        && knownIdentity.dev === identity.dev
        && knownIdentity.ino === identity.ino
      ) {
        openFailures.delete(dbPath);
        return cached;
      }
      invalidateConnection(dbPath, cached);
    }
    const db = new DatabaseSync(dbPath, {
      readOnly: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    opened = db;
    connections.set(dbPath, db);
    schemaFlags.set(dbPath, probeSchemaFlags(db));
    dbIdentity.set(dbPath, identity);
    openFailures.delete(dbPath);
    return db;
  } catch (error) {
    logDbError(`failed to open ${dbPath}`, error);
    invalidateConnection(dbPath, opened);
    openFailures.set(dbPath, readFailedFailure(error));
    return null;
  }
}

function openFailureFor(dbPath: string): SubagentCardsLoadFailure {
  return openFailures.get(dbPath) ?? missingDbFailure();
}

function getSchemaFlags(db: DatabaseSync, dbPath: string): SchemaFlags {
  const cached = schemaFlags.get(dbPath);
  if (cached !== undefined) return cached;
  const flags = probeSchemaFlags(db);
  schemaFlags.set(dbPath, flags);
  return flags;
}

function getStatement(db: DatabaseSync, dbPath: string, sql: string): StatementSync {
  const key = `${dbPath}\0${sql}`;
  const cached = statements.get(key);
  if (cached !== undefined) return cached;
  const statement = db.prepare(sql);
  statements.set(key, statement);
  return statement;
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

function queryAllScopes(
  db: DatabaseSync,
  dbPath: string,
  flags: SchemaFlags,
  providerId: string,
): ParsedScope[] {
  const retiredClause = flags.hasChildRetired ? " AND child_retired = 0" : "";
  const sql = `SELECT id, agent_id, subagent_id, descriptor FROM timeline_scopes WHERE subagent_id IS NOT NULL${retiredClause} AND CASE WHEN json_valid(descriptor) THEN json_extract(descriptor, '$.provider') END = ?`;
  const rows = getStatement(db, dbPath, sql).all(providerId) as unknown as RawScopeRow[];
  return parseScopes(rows, providerId);
}

function querySingleScope(
  db: DatabaseSync,
  dbPath: string,
  flags: SchemaFlags,
  parentAgentId: string,
  subagentId: string,
  providerId: string,
): ParsedScope | null {
  const retiredClause = flags.hasChildRetired ? " AND child_retired = 0" : "";
  const sql = `SELECT id, agent_id, subagent_id, descriptor FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?${retiredClause} LIMIT 1`;
  const rows = getStatement(db, dbPath, sql).all(parentAgentId, subagentId) as unknown as RawScopeRow[];
  return parseScopes(rows, providerId)[0] ?? null;
}

function queryToolCount(
  db: DatabaseSync,
  dbPath: string,
  flags: SchemaFlags,
  scopeId: number | string,
): number | null {
  const retiredClause = flags.hasRetiredBy ? " AND retired_by IS NULL" : "";
  const sql = `SELECT COUNT(DISTINCT COALESCE(json_extract(row, '$.item.callId'), json_extract(row, '$.item.id'), CAST(seq_end AS TEXT))) AS cnt FROM timeline_rows WHERE scope_id = ?${retiredClause} AND item_type = 'tool_call'`;
  try {
    const result = getStatement(db, dbPath, sql).get(scopeId) as { cnt?: unknown } | undefined;
    const count = Number(result?.cnt);
    return Number.isFinite(count) ? count : 0;
  } catch (error) {
    logDbError(`tool count query failed for ${dbPath}`, error);
    return null;
  }
}

function queryTimelineTextChunks(
  db: DatabaseSync,
  dbPath: string,
  flags: SchemaFlags,
  scopeId: number | string,
  seqStarts: number[],
): Map<number, string> {
  const result = new Map<number, string>();
  if (!flags.hasTimelineText || seqStarts.length === 0) return result;

  const placeholders = seqStarts.map(() => "?").join(", ");
  const sql = `SELECT seq_start, seq, text_json FROM timeline_text WHERE scope_id = ? AND seq_start IN (${placeholders}) ORDER BY seq_start ASC, seq ASC`;
  const rows = getStatement(db, dbPath, sql).all(
    scopeId,
    ...seqStarts,
  ) as unknown as RawTextChunkRow[];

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
  dbPath: string,
  flags: SchemaFlags,
  scope: ParsedScope,
  transcriptOptions?: SubagentTranscriptOptions,
): SubagentInfo {
  const retiredClause = flags.hasRetiredBy ? " AND retired_by IS NULL" : "";
  const rowsSql = `SELECT seq_start, seq_end, item_type, row FROM timeline_rows WHERE scope_id = ?${retiredClause} ORDER BY seq_end DESC LIMIT ?`;
  const rawRows = getStatement(db, dbPath, rowsSql).all(
    scope.scopeId,
    MAX_TIMELINE_ROWS,
  ) as unknown as RawTimelineRow[];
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

  const textBySeqStart = queryTimelineTextChunks(
    db,
    dbPath,
    flags,
    scope.scopeId,
    [...textSeqStarts],
  );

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

  const transcriptRaw = readSubagentTranscript(scope.subagentId, transcriptOptions);
  // A read failure is not "no transcript": fall through to the SQLite chat instead of
  // pretending the session log is empty. The transcript reader has already logged it.
  const transcript = isSubagentTranscriptReadFailure(transcriptRaw) ? null : transcriptRaw;
  let model = "";
  let reasoningEffort = "";
  let chat: SubagentChatTurn[] = sqliteChat.length > MAX_CHAT_TURNS
    ? sqliteChat.slice(-MAX_CHAT_TURNS)
    : sqliteChat;

  if (transcript !== null) {
    model = transcript.model;
    reasoningEffort = transcript.reasoningEffort;
    // Keep the SQLite chat when the transcript has no chat turns.
    if (transcript.chat.length > 0) {
      chat = transcript.chat;
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        if (chat[i].role === "assistant") {
          const text = chat[i].text;
          lastOutput = text.length > MAX_MESSAGE_CHARS ? text.slice(0, MAX_MESSAGE_CHARS) : text;
          break;
        }
      }
    }
  }

  const recentEntries = entries.length > MAX_ENTRIES ? entries.slice(-MAX_ENTRIES) : entries;
  const counted = queryToolCount(db, dbPath, flags, scope.scopeId);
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
  };
}

export function loadAllSubagentCards(
  dbPath: string,
  providerId: string = DSH_PROVIDER_ID,
  transcriptOptions?: SubagentTranscriptOptions,
): SubagentInfo[] | SubagentCardsLoadFailure {
  const db = openCachedReadOnlyDb(dbPath);
  if (db === null) return openFailureFor(dbPath);
  try {
    const flags = getSchemaFlags(db, dbPath);
    const scopes = queryAllScopes(db, dbPath, flags, providerId);
    return scopes.map((scope) => readScopeInfo(db, dbPath, flags, scope, transcriptOptions));
  } catch (error) {
    logDbError(`failed to load cards from ${dbPath}`, error);
    invalidateConnection(dbPath, db);
    return readFailedFailure(error);
  }
}

export function loadSingleSubagentCard(
  dbPath: string,
  parentAgentId: string,
  subagentId: string,
  providerId: string = DSH_PROVIDER_ID,
  transcriptOptions?: SubagentTranscriptOptions,
): SubagentInfo | null | SubagentCardsLoadFailure {
  const db = openCachedReadOnlyDb(dbPath);
  if (db === null) return openFailureFor(dbPath);
  try {
    const flags = getSchemaFlags(db, dbPath);
    const scope = querySingleScope(db, dbPath, flags, parentAgentId, subagentId, providerId);
    if (scope === null) return null;
    return readScopeInfo(db, dbPath, flags, scope, transcriptOptions);
  } catch (error) {
    logDbError(`failed to load card ${parentAgentId}/${subagentId} from ${dbPath}`, error);
    invalidateConnection(dbPath, db);
    return readFailedFailure(error);
  }
}

export function loadDeltaSubagentCards(
  dbPath: string,
  prevCache: ReadonlyMap<string, SubagentInfo>,
  providerId: string = DSH_PROVIDER_ID,
  transcriptOptions?: SubagentTranscriptOptions,
): { upserts: SubagentInfo[]; removedKeys: string[] } | SubagentCardsLoadFailure {
  const db = openCachedReadOnlyDb(dbPath);
  if (db === null) return openFailureFor(dbPath);
  try {
    const flags = getSchemaFlags(db, dbPath);
    const scopes = queryAllScopes(db, dbPath, flags, providerId);
    const seenKeys = new Set<string>();
    const upserts: SubagentInfo[] = [];

    for (const scope of scopes) {
      const key = subagentCardKey(scope.parentAgentId, scope.subagentId);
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
        upserts.push(readScopeInfo(db, dbPath, flags, scope, transcriptOptions));
      }
    }

    const removedKeys: string[] = [];
    for (const key of prevCache.keys()) {
      if (!seenKeys.has(key)) removedKeys.push(key);
    }

    return { upserts, removedKeys };
  } catch (error) {
    logDbError(`failed to load delta cards from ${dbPath}`, error);
    invalidateConnection(dbPath, db);
    return readFailedFailure(error);
  }
}

export function loadManySubagentCards(
  dbPath: string,
  keys: ReadonlyArray<{ parentAgentId: string; subagentId: string }>,
  providerId: string = DSH_PROVIDER_ID,
  transcriptOptions?: SubagentTranscriptOptions,
): Map<string, SubagentInfo> | SubagentCardsLoadFailure {
  const result = new Map<string, SubagentInfo>();
  if (keys.length === 0) return result;
  const db = openCachedReadOnlyDb(dbPath);
  if (db === null) return openFailureFor(dbPath);
  try {
    const flags = getSchemaFlags(db, dbPath);
    const retiredClause = flags.hasChildRetired ? " AND child_retired = 0" : "";
    const values = keys.map(() => "(?, ?)").join(", ");
    const params: string[] = [];
    for (const key of keys) {
      params.push(key.parentAgentId, key.subagentId);
    }
    const sql = `SELECT id, agent_id, subagent_id, descriptor FROM timeline_scopes WHERE (agent_id, subagent_id) IN (VALUES ${values})${retiredClause}`;
    const rows = getStatement(db, dbPath, sql).all(...params) as unknown as RawScopeRow[];
    const scopes = parseScopes(rows, providerId);
    for (const scope of scopes) {
      const key = subagentCardKey(scope.parentAgentId, scope.subagentId);
      if (result.has(key)) continue;
      result.set(key, readScopeInfo(db, dbPath, flags, scope, transcriptOptions));
    }
    return result;
  } catch (error) {
    logDbError(`failed to load cards by key from ${dbPath}`, error);
    invalidateConnection(dbPath, db);
    return readFailedFailure(error);
  }
}

export function resetSubagentDbConnections(): void {
  for (const db of connections.values()) {
    try {
      db.close();
    } catch {
      // Ignore close failures during reset.
    }
  }
  connections.clear();
  statements.clear();
  schemaFlags.clear();
  dbIdentity.clear();
  openFailures.clear();
}
