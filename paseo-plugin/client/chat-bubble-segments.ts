/**
 * Pure segmentation of assistant text into prose and `ui` / `app` fences.
 *
 * Mirrors the fence grammar of Generative UI (`genui`) so a bubble can render
 * prose itself and hand each `ui` / `app` block to genui's own renderer.
 * Pure and free of React / host globals so unit tests run in plain Node.
 */
export type BubbleSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "block";
      readonly language: "ui" | "app";
      readonly code: string;
      readonly complete: boolean;
      readonly fenceIndex: number;
    };

/** Opening fence: up to 3 spaces, 3+ backticks/tildes, then an info token. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]*)/;

interface ScannedFence {
  /** 0-based line index of the opening fence. */
  readonly line: number;
  /** 0-based line index of the closing fence, or `lines.length` when unclosed. */
  readonly close: number;
  readonly closed: boolean;
  /** Normalized language when the fence is a top-level `ui`/`app` fence. */
  readonly language: "ui" | "app" | null;
}

function normalizeSource(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function isClosingFence(line: string, markerChar: string, markerLength: number): boolean {
  const pattern = markerChar === "`" ? "`" : "~";
  return new RegExp(`^ {0,3}${pattern}{${markerLength},}[ \\t]*$`).test(line);
}

/**
 * Single fence scanner shared by `hasUiFence` and `segmentBubbleMessage`.
 *
 * Tracks fence open/close state line by line so `ui`/`app` lines that live
 * inside a longer fence (e.g. ```` ```` ````) or inside another language's
 * fence body (e.g. ```markdown) are never mistaken for top-level ui fences.
 * A closing fence must use the same character and be at least as long as the
 * opener; backtick and tilde fences never close each other.
 */
function scanFences(source: string): ScannedFence[] {
  const lines = source.split("\n");
  const fences: ScannedFence[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const open = FENCE_OPEN.exec(line);
    if (!open) {
      index += 1;
      continue;
    }
    const marker = open[1] ?? "```";
    const markerChar = marker.charAt(0);
    const markerLength = marker.length;
    const languageRaw = (open[2] ?? "").toLowerCase();
    let close = index + 1;
    while (close < lines.length && !isClosingFence(lines[close] ?? "", markerChar, markerLength)) {
      close += 1;
    }
    const closed = close < lines.length;
    const language = languageRaw === "ui" || languageRaw === "app" ? languageRaw : null;
    fences.push({ line: index, close, closed, language });
    index = closed ? close + 1 : lines.length;
  }
  return fences;
}

function isBlankLine(line: string): boolean {
  return line.trim() === "";
}

/**
 * Strip only leading/trailing blank lines (whole line whitespace-only) while
 * preserving content-line indentation and internal line breaks.
 */
function stripEdgeBlankLines(lines: readonly string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && isBlankLine(lines[start] ?? "")) start += 1;
  while (end > start && isBlankLine(lines[end - 1] ?? "")) end -= 1;
  return lines.slice(start, end).join("\n");
}

/**
 * Cheap pre-check: returns false for messages without any top-level ui/app
 * fence so normal replies skip splitting.
 *
 * Shares the exact scanner with `segmentBubbleMessage` so the two can never
 * disagree. Case-insensitive so a ```UI / ```App fence still routes to genui,
 * tolerant of CRLF / CR line endings, and exact on the language token
 * (`(?![A-Za-z0-9_-])` semantics): "```uix" is not a ui fence, while a trailing
 * title ("```ui chart") is.
 */
export function hasUiFence(text: string): boolean {
  if (typeof text !== "string") return false;
  const source = normalizeSource(text);
  return scanFences(source).some((fence) => fence.language !== null);
}

export function segmentBubbleMessage(text: string): BubbleSegment[] {
  // Normalize CRLF / lone CR up front so fence bodies and prose come out clean
  // (genui splits on "\n" too; stripping "\r" only makes the hand-off tidier).
  const source = typeof text === "string" ? normalizeSource(text) : text;
  if (typeof source !== "string") return [{ kind: "text", text: source }];
  const fences = scanFences(source);
  const uiFences = fences.filter((fence) => fence.language !== null);
  if (uiFences.length === 0) return [{ kind: "text", text: source }];

  const lines = source.split("\n");
  const segments: BubbleSegment[] = [];
  let cursor = 0;
  let fenceIndex = 0;

  for (const fence of uiFences) {
    const prose = stripEdgeBlankLines(lines.slice(cursor, fence.line));
    if (prose !== "") segments.push({ kind: "text", text: prose });

    segments.push({
      kind: "block",
      language: fence.language === "app" ? "app" : "ui",
      code: lines.slice(fence.line + 1, fence.close).join("\n"),
      complete: fence.closed,
      fenceIndex: fenceIndex++,
    });
    cursor = fence.closed ? fence.close + 1 : lines.length;
  }

  if (cursor < lines.length) {
    const tail = stripEdgeBlankLines(lines.slice(cursor));
    if (tail !== "") segments.push({ kind: "text", text: tail });
  }

  return segments.length > 0 ? segments : [{ kind: "text", text: source }];
}
