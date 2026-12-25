import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  chatBubbleAgentImagesRpc,
  chatBubbleAttachmentMetaSchema as attachmentMetaSchema,
  chatBubbleFilePreviewRpc,
  chatBubbleImageDataRpc,
  chatBubbleImageMetaSchema as imageMetaSchema,
  type ChatBubbleAttachmentMeta,
  type ChatBubbleImageMeta,
  type ChatBubbleUserImagesEntry,
} from "../shared/chat-bubble-images-api";

const DB_LOG_PREFIX = "[dsh-paseo] chat-bubble-images:";
const SQLITE_BUSY_TIMEOUT_MS = 1000;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 128 * 1024;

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

const TEXT_PREVIEW_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/x-sh",
]);

const TEXT_PREVIEW_EXTENSIONS = new Set([
  ".txt", ".md", ".json", ".yaml", ".yml", ".toml", ".xml", ".csv", ".tsv", ".log",
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt",
  ".swift", ".c", ".h", ".cpp", ".css", ".scss", ".html", ".sql", ".sh", ".zsh",
  ".env", ".ini", ".conf",
]);

interface DbIdentity {
  dev: number;
  ino: number;
}

interface ParsedMessageRow {
  item: Record<string, unknown>;
  envelope: Record<string, unknown>;
  seqStart: number;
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

function collectRawAttachments(item: Record<string, unknown>, envelope: Record<string, unknown>): Array<Record<string, unknown>> {
  const rawList: unknown[] = [];
  if (Array.isArray(item.attachments)) rawList.push(...item.attachments);
  if (envelope !== item && Array.isArray(envelope.attachments)) rawList.push(...envelope.attachments);
  return rawList.filter(isRecord);
}

function isImageAttachment(raw: Record<string, unknown>): boolean {
  if (raw.type !== "uploaded_file") return false;
  const mimeType = typeof raw.mimeType === "string" ? raw.mimeType.toLowerCase() : "";
  return raw.role === "image" || ALLOWED_MIME_TYPES.has(mimeType);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function textAttachmentContent(raw: Record<string, unknown>): string {
  if (typeof raw.content === "string") return raw.content;
  if (typeof raw.text === "string") return raw.text;
  if (typeof raw.body === "string") return raw.body;
  return "";
}

function externalDisplayTitle(raw: Record<string, unknown>): string {
  const resource = isRecord(raw.externalResource) ? raw.externalResource : undefined;
  const title = nonEmptyString(raw.title) ?? (resource !== undefined ? nonEmptyString(resource.title) : undefined);
  const number = typeof raw.number === "number" && Number.isFinite(raw.number) ? raw.number : undefined;
  if (title !== undefined) return number !== undefined ? `#${number} ${title}` : title;
  const identifier = resource !== undefined ? nonEmptyString(resource.identifier) : undefined;
  if (identifier !== undefined) return number !== undefined && !identifier.includes(`#${number}`) ? `${identifier} #${number}` : identifier;
  if (number !== undefined) return `#${number}`;
  return typeof raw.type === "string" && raw.type !== "" ? raw.type : "Attachment";
}

function externalSummaryContent(raw: Record<string, unknown>): string {
  const resource = isRecord(raw.externalResource) ? raw.externalResource : undefined;
  const parts: string[] = [];
  const title = externalDisplayTitle(raw);
  if (title !== "") parts.push(title);
  const url = nonEmptyString(raw.url) ?? (resource !== undefined ? nonEmptyString(resource.url) : undefined);
  if (url !== undefined) parts.push(url);
  const body = nonEmptyString(raw.content) ?? nonEmptyString(raw.body);
  if (body !== undefined) parts.push(body);
  if (Array.isArray(raw.comments)) {
    for (const comment of raw.comments) {
      if (!isRecord(comment)) continue;
      const filePath = optionalString(comment.filePath);
      const line = typeof comment.lineNumber === "number" ? comment.lineNumber : undefined;
      const commentBody = optionalString(comment.body);
      parts.push(`${filePath ?? ""}${line !== undefined ? `:${line}` : ""}${commentBody !== undefined ? `\n${commentBody}` : ""}`.trim());
    }
  }
  return parts.filter((part) => part !== "").join("\n\n");
}

function parseNonImageAttachment(
  raw: Record<string, unknown>,
  index: number,
  seqStart: number,
): ChatBubbleAttachmentMeta | null {
  const type = optionalString(raw.type);
  let candidate: ChatBubbleAttachmentMeta | null = null;
  if (type === "uploaded_file") {
    const size = typeof raw.size === "number" && Number.isInteger(raw.size) && raw.size >= 0 ? raw.size : 0;
    candidate = {
      id: optionalString(raw.id) ?? `uploaded:${seqStart}:${index}`,
      kind: "uploaded_file",
      fileName: optionalString(raw.fileName) ?? "File",
      mimeType: optionalString(raw.mimeType) ?? "application/octet-stream",
      size,
    };
  } else if (type === "text") {
    const content = textAttachmentContent(raw);
    const resource = isRecord(raw.externalResource) ? raw.externalResource : undefined;
    const resourceId = resource !== undefined ? nonEmptyString(resource.identifier) : undefined;
    candidate = {
      id: optionalString(raw.id) ?? `text:${seqStart}:${index}`,
      kind: "text",
      fileName: nonEmptyString(raw.title) ?? resourceId ?? "Text",
      mimeType: "text/plain",
      size: Buffer.byteLength(content, "utf8"),
    };
  } else if (type !== undefined) {
    const mimeType = optionalString(raw.mimeType) ?? "text/plain";
    candidate = {
      id: optionalString(raw.id) ?? `${type}:${seqStart}:${index}`,
      kind: "external",
      fileName: externalDisplayTitle(raw),
      mimeType,
      size: Buffer.byteLength(externalSummaryContent(raw), "utf8"),
    };
  }
  if (candidate === null) return null;
  const parsed = attachmentMetaSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function isTextPreviewFile(fileName: string, mimeType: string): boolean {
  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (baseMime.startsWith("text/") || TEXT_PREVIEW_MIME_TYPES.has(baseMime)) return true;
  const lowerName = fileName.toLowerCase();
  if (lowerName === ".env" || lowerName.endsWith("/.env")) return true;
  return TEXT_PREVIEW_EXTENSIONS.has(extname(lowerName));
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
      const seqExpr = hasSeqStart ? "r.seq_start" : "r.rowid";
      const sql = [
        `SELECT r.row, ${hasClientMessageIdColumn ? "r.client_message_id" : "NULL AS client_message_id"}, ${seqExpr} AS seq_start FROM timeline_rows r JOIN timeline_scopes s ON s.id = r.scope_id`,
        "WHERE s.agent_id = ? AND (s.subagent_id IS NULL OR s.subagent_id = '') AND r.item_type = 'user_message'",
        ...(hasRetiredBy ? ["AND r.retired_by IS NULL"] : []),
        `ORDER BY ${seqExpr} ASC`,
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
        const seqStart = typeof row.seq_start === "number" && Number.isFinite(row.seq_start) ? row.seq_start : 0;
        const parsedRow: ParsedMessageRow = { item, envelope: parsed, seqStart };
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
    for (const { item, envelope, seqStart, clientMessageId: rowClientMessageId } of rows) {
      const images: ChatBubbleImageMeta[] = [];
      const imageIds = new Set<string>();
      if (Array.isArray(item.images)) {
        for (const rawImage of item.images) {
          const meta = parseImageMeta(rawImage);
          if (meta !== null && !imageIds.has(meta.id)) {
            imageIds.add(meta.id);
            images.push(meta);
          }
        }
      }

      const attachments: ChatBubbleAttachmentMeta[] = [];
      const attachmentIds = new Set<string>();
      const rawAttachments = collectRawAttachments(item, envelope);
      for (let idx = 0; idx < rawAttachments.length; idx += 1) {
        const raw = rawAttachments[idx]!;
        if (isImageAttachment(raw)) {
          const meta = parseImageMeta(raw);
          if (meta !== null && !imageIds.has(meta.id)) {
            imageIds.add(meta.id);
            images.push(meta);
          }
          continue;
        }
        const meta = parseNonImageAttachment(raw, idx, seqStart);
        if (meta !== null && !attachmentIds.has(meta.id)) {
          attachmentIds.add(meta.id);
          attachments.push(meta);
        }
      }

      if (images.length === 0 && attachments.length === 0) continue;

      const entry: ChatBubbleUserImagesEntry = {
        text: typeof item.text === "string" ? item.text : "",
        images,
      };
      if (attachments.length > 0) entry.attachments = attachments;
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
    for (const { item, envelope } of rows) {
      if (Array.isArray(item.images)) {
        for (const rawImage of item.images) {
          if (isRecord(rawImage) && rawImage.id === input.imageId) {
            found = { raw: rawImage };
            break;
          }
        }
      }
      if (found === null) {
        for (const rawAttachment of collectRawAttachments(item, envelope)) {
          if (rawAttachment.type === "uploaded_file" && rawAttachment.id === input.imageId) {
            found = { raw: rawAttachment };
            break;
          }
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

  server.handle(chatBubbleFilePreviewRpc, (input) => {
    const rows = queryUserMessageRows(input.agentId);
    if (rows === null) return { ok: false as const, reason: "read-failed" as const };

    let matched: { raw: Record<string, unknown>; id: string } | null = null;
    for (const { item, envelope, seqStart } of rows) {
      const rawAttachments = collectRawAttachments(item, envelope);
      for (let idx = 0; idx < rawAttachments.length; idx += 1) {
        const raw = rawAttachments[idx]!;
        const type = optionalString(raw.type);
        if (type === undefined) continue;
        const id = optionalString(raw.id)
          ?? (type === "uploaded_file" ? `uploaded:${seqStart}:${idx}` : `${type}:${seqStart}:${idx}`);
        if (id === input.attachmentId) {
          matched = { raw, id };
          break;
        }
      }
      if (matched !== null) break;
    }
    if (matched === null) return { ok: false as const, reason: "not-found" as const };

    const { raw } = matched;
    const type = optionalString(raw.type);

    if (type === "text") {
      const fullContent = textAttachmentContent(raw);
      const fullBytes = Buffer.byteLength(fullContent, "utf8");
      const truncated = fullBytes > MAX_TEXT_PREVIEW_BYTES;
      const content = truncated
        ? Buffer.from(fullContent, "utf8").subarray(0, MAX_TEXT_PREVIEW_BYTES).toString("utf8")
        : fullContent;
      const resource = isRecord(raw.externalResource) ? raw.externalResource : undefined;
      const resourceId = resource !== undefined ? nonEmptyString(resource.identifier) : undefined;
      return {
        ok: true as const,
        fileName: nonEmptyString(raw.title) ?? resourceId ?? "Text",
        mimeType: "text/plain",
        size: fullBytes,
        isBinary: false,
        content,
        truncated,
      };
    }

    if (type !== "uploaded_file") {
      const content = externalSummaryContent(raw);
      return {
        ok: true as const,
        fileName: externalDisplayTitle(raw),
        mimeType: optionalString(raw.mimeType) ?? "text/plain",
        size: Buffer.byteLength(content, "utf8"),
        isBinary: false,
        content,
        truncated: false,
      };
    }

    const filePath = optionalString(raw.path);
    const fileName = optionalString(raw.fileName) ?? (filePath !== undefined ? basename(filePath) : "File");
    const mimeType = optionalString(raw.mimeType) ?? "application/octet-stream";
    if (filePath === undefined || !isPathInsidePaseoHome(filePath, paseoHome)) {
      logError(`refusing file preview ${input.attachmentId} outside ${paseoHome}`);
      return { ok: false as const, reason: "read-failed" as const };
    }

    try {
      const stat = statSync(filePath);
      if (!stat.isFile()) return { ok: false as const, reason: "read-failed" as const };

      if (!isTextPreviewFile(fileName, mimeType)) {
        return {
          ok: true as const,
          fileName,
          mimeType,
          size: stat.size,
          isBinary: true,
        };
      }

      const buffer = Buffer.alloc(Math.min(MAX_TEXT_PREVIEW_BYTES, Math.max(stat.size, 1)));
      let bytesRead = 0;
      const fd = openSync(filePath, "r");
      try {
        bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
      } finally {
        closeSync(fd);
      }

      const headLength = Math.min(bytesRead, 4096);
      for (let i = 0; i < headLength; i += 1) {
        if (buffer[i] === 0) {
          return {
            ok: true as const,
            fileName,
            mimeType,
            size: stat.size,
            isBinary: true,
          };
        }
      }

      return {
        ok: true as const,
        fileName,
        mimeType,
        size: stat.size,
        isBinary: false,
        content: buffer.subarray(0, bytesRead).toString("utf8"),
        truncated: stat.size > MAX_TEXT_PREVIEW_BYTES,
      };
    } catch (error) {
      logError(`failed to preview file ${input.attachmentId} from ${filePath}`, error);
      return { ok: false as const, reason: "read-failed" as const };
    }
  });

  return () => {
    disposed = true;
    closeConnection();
  };
}
