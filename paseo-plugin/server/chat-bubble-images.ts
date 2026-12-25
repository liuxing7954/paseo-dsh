import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  chatBubbleAgentImagesRpc,
  chatBubbleImageDataRpc,
  chatBubbleImageMetaSchema as imageMetaSchema,
  type ChatBubbleImageMeta,
  type ChatBubbleUserImagesEntry,
} from "../shared/chat-bubble-images-api";

const DB_LOG_PREFIX = "[dsh-paseo] chat-bubble-images:";
const SQLITE_BUSY_TIMEOUT_MS = 1000;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/heic",
  "image/heif",
  "image/bmp",
]);

interface DbIdentity {
  dev: number;
  ino: number;
}

interface ParsedMessageRow {
  item: Record<string, unknown>;
  envelope: Record<string, unknown>;
  clientMessageId?: string;
}

interface RegisteredImage {
  raw: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logError(message: string, error?: unknown): void {
  try {
    const detail = error === undefined ? "" : `: ${errorMessage(error)}`;
    process.stderr.write(`${DB_LOG_PREFIX} ${message}${detail}\n`);
  } catch {
    // stderr may be closed or unwritable; logging must never throw.
  }
}

function resolvePaseoHome(): string {
  const configured = process.env.PASEO_HOME;
  const home = typeof configured === "string" && configured.trim() !== ""
    ? configured.trim()
    : join(homedir(), ".paseo");
  return home;
}

function resolvePaseoDbPath(): string {
  return join(resolvePaseoHome(), "paseo.db");
}

/**
 * `path` comes from a database row, so treat it as untrusted input: Paseo stores uploads under
 * `$PASEO_HOME` (`uploads/`, `desktop-attachments/`), and anything resolving outside that tree
 * is refused rather than read. Symlinks are resolved before the check.
 */
function isPathInsidePaseoHome(filePath: string, paseoHome: string): boolean {
  if (!isAbsolute(filePath)) return false;
  try {
    const realTarget = realpathSync(filePath);
    const realHome = realpathSync(paseoHome);
    const rel = relative(realHome, realTarget);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseImageMeta(raw: unknown): ChatBubbleImageMeta | null {
  const parsed = imageMetaSchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    id: parsed.data.id,
    fileName: parsed.data.fileName,
    mimeType: parsed.data.mimeType,
    size: parsed.data.size,
  };
}

export function contributeChatBubbleImages(
  server: PluginServerContext,
  options?: { dbPath?: string; paseoHome?: string },
): () => void {
  const dbPath = options?.dbPath ?? resolvePaseoDbPath();
  const paseoHome = resolve(options?.paseoHome ?? resolvePaseoHome());
  let db: DatabaseSync | null = null;
  let dbIdentity: DbIdentity | null = null;
  let hasRetiredBy = false;
  let hasSeqStart = false;
  let hasClientMessageIdColumn = false;
  let statementWithRetired: StatementSync | null = null;
  let statementWithoutRetired: StatementSync | null = null;
  let disposed = false;

  function closeConnection(): void {
    const current = db;
    db = null;
    dbIdentity = null;
    hasRetiredBy = false;
    hasSeqStart = false;
    hasClientMessageIdColumn = false;
    statementWithRetired = null;
    statementWithoutRetired = null;
    if (current !== null) {
      try {
        current.close();
      } catch {
        // The connection may already be closed.
      }
    }
  }

  function getConnection(): DatabaseSync | null {
    if (disposed) return null;

    let currentIdentity: DbIdentity | null = null;
    try {
      const stat = statSync(dbPath);
      currentIdentity = { dev: stat.dev, ino: stat.ino };
    } catch {
      currentIdentity = null;
    }

    if (db !== null) {
      if (
        currentIdentity !== null
        && dbIdentity !== null
        && db.isOpen
        && dbIdentity.dev === currentIdentity.dev
        && dbIdentity.ino === currentIdentity.ino
      ) {
        return db;
      }
      closeConnection();
    }

    try {
      const opened = new DatabaseSync(dbPath, {
        readOnly: true,
        timeout: SQLITE_BUSY_TIMEOUT_MS,
      });
      try {
        const columns = opened.prepare("PRAGMA table_info(timeline_rows)").all() as Array<{ name?: unknown }>;
        const nextHasRetiredBy = columns.some((column) => column.name === "retired_by");
        const nextHasSeqStart = columns.some((column) => column.name === "seq_start");
        const nextHasClientMessageId = columns.some((column) => column.name === "client_message_id");
        db = opened;
        hasRetiredBy = nextHasRetiredBy;
        hasSeqStart = nextHasSeqStart;
        hasClientMessageIdColumn = nextHasClientMessageId;
        dbIdentity = currentIdentity;
        return opened;
      } catch (error) {
        try {
          opened.close();
        } catch {
          // Ignore close failure on a connection that failed schema probing.
        }
        throw error;
      }
    } catch (error) {
      closeConnection();
      logError(`failed to open ${dbPath}`, error);
      return null;
    }
  }

  function queryUserMessageRows(agentId: string): ParsedMessageRow[] | null {
    const connection = getConnection();
    if (connection === null) return null;

    try {
      const sql = [
        `SELECT r.row, ${hasClientMessageIdColumn ? "r.client_message_id" : "NULL AS client_message_id"} FROM timeline_rows r JOIN timeline_scopes s ON s.id = r.scope_id`,
        "WHERE s.agent_id = ? AND (s.subagent_id IS NULL OR s.subagent_id = '') AND r.item_type = 'user_message'",
        ...(hasRetiredBy ? ["AND r.retired_by IS NULL"] : []),
        `ORDER BY ${hasSeqStart ? "r.seq_start" : "r.rowid"} ASC`,
      ].join("\n");

      let statement: StatementSync;
      if (hasRetiredBy) {
        statement = statementWithRetired ?? (statementWithRetired = connection.prepare(sql));
      } else {
        statement = statementWithoutRetired ?? (statementWithoutRetired = connection.prepare(sql));
      }

      const rows = statement.all(agentId) as Array<Record<string, unknown>>;
      const parsedRows: ParsedMessageRow[] = [];
      for (const row of rows) {
        if (typeof row.row !== "string") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.row);
        } catch {
          continue;
        }
        if (!isRecord(parsed)) continue;
        const item = isRecord(parsed.item) ? parsed.item : parsed;
        const parsedRow: ParsedMessageRow = { item, envelope: parsed };
        const clientMessageId = optionalString(row.client_message_id);
        if (clientMessageId !== undefined) parsedRow.clientMessageId = clientMessageId;
        parsedRows.push(parsedRow);
      }
      return parsedRows;
    } catch (error) {
      closeConnection();
      logError(`failed to query user images for agent ${agentId}`, error);
      return null;
    }
  }

  server.handle(chatBubbleAgentImagesRpc, (input): { entries: ChatBubbleUserImagesEntry[] } => {
    const rows = queryUserMessageRows(input.agentId);
    if (rows === null) return { entries: [] };

    const entries: ChatBubbleUserImagesEntry[] = [];
    for (const { item, envelope, clientMessageId: rowClientMessageId } of rows) {
      if (!Array.isArray(item.images) || item.images.length === 0) continue;
      const images: ChatBubbleImageMeta[] = [];
      for (const rawImage of item.images) {
        const meta = parseImageMeta(rawImage);
        if (meta !== null) images.push(meta);
      }
      if (images.length === 0) continue;

      const entry: ChatBubbleUserImagesEntry = {
        text: typeof item.text === "string" ? item.text : "",
        images,
      };
      const messageId = optionalString(item.messageId ?? envelope.message_id);
      const clientMessageId = optionalString(item.clientMessageId ?? envelope.client_message_id) ?? rowClientMessageId;
      if (messageId !== undefined) entry.messageId = messageId;
      if (clientMessageId !== undefined) entry.clientMessageId = clientMessageId;
      entries.push(entry);
    }
    return { entries };
  });

  server.handle(chatBubbleImageDataRpc, (input) => {
    const rows = queryUserMessageRows(input.agentId);
    if (rows === null) return { ok: false, reason: "read-failed" } as const;

    let found: RegisteredImage | null = null;
    for (const { item } of rows) {
      if (!Array.isArray(item.images)) continue;
      for (const rawImage of item.images) {
        if (isRecord(rawImage) && rawImage.id === input.imageId) {
          found = { raw: rawImage };
          break;
        }
      }
      if (found !== null) break;
    }
    if (found === null) return { ok: false, reason: "not-found" } as const;

    const registered = found.raw;
    const mimeType = typeof registered.mimeType === "string" ? registered.mimeType.toLowerCase() : "";
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      return { ok: false, reason: "invalid-mime" } as const;
    }

    if (typeof registered.path !== "string" || registered.path === "") {
      return { ok: false, reason: "read-failed" } as const;
    }
    if (!isPathInsidePaseoHome(registered.path, paseoHome)) {
      logError(`refusing image ${input.imageId} outside ${paseoHome}: ${registered.path}`);
      return { ok: false, reason: "read-failed" } as const;
    }

    try {
      const stat = statSync(registered.path);
      if (!stat.isFile()) return { ok: false, reason: "read-failed" } as const;
      if (stat.size > MAX_IMAGE_BYTES) return { ok: false, reason: "too-large" } as const;
      const bytes = readFileSync(registered.path);
      return {
        ok: true as const,
        dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
        mimeType,
        fileName: typeof registered.fileName === "string" ? registered.fileName : "",
        size: stat.size,
      };
    } catch (error) {
      logError(`failed to read image ${input.imageId} from ${registered.path}`, error);
      return { ok: false, reason: "read-failed" } as const;
    }
  });

  return () => {
    disposed = true;
    closeConnection();
  };
}
