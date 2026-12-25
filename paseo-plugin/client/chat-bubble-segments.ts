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

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;

/** Cheap pre-check: returns false for messages without any ui/app fence so normal replies skip splitting. */
export function hasUiFence(text: string): boolean {
  if (typeof text !== "string") return false;
  return /^ {0,3}(?:`{3,}|~{3,})\s*(?:ui|app)\s*$/m.test(text);
}

export function segmentBubbleMessage(text: string): BubbleSegment[] {
  if (!hasUiFence(text)) return [{ kind: "text", text }];
  const lines = text.split("\n");
  const segments: BubbleSegment[] = [];
  let cursor = 0;
  let fenceIndex = 0;

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const open = FENCE_OPEN.exec(line);
    if (!open) {
      index += 1;
      continue;
    }
    const marker = open[1] ?? "```";
    const languageRaw = (open[2] ?? "").toLowerCase();
    const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
    let close = index + 1;
    while (close < lines.length && !closing.test(lines[close] ?? "")) close += 1;
    const closed = close < lines.length;

    if (languageRaw !== "ui" && languageRaw !== "app") {
      index = closed ? close + 1 : lines.length;
      continue;
    }

    const prose = lines.slice(cursor, index).join("\n").trim();
    if (prose !== "") segments.push({ kind: "text", text: prose });

    segments.push({
      kind: "block",
      language: languageRaw === "app" ? "app" : "ui",
      code: lines.slice(index + 1, close).join("\n"),
      complete: closed,
      fenceIndex: fenceIndex++,
    });
    cursor = closed ? close + 1 : lines.length;
    index = cursor;
  }

  if (cursor < lines.length) {
    const tail = lines.slice(cursor).join("\n").trim();
    if (tail !== "") segments.push({ kind: "text", text: tail });
  }

  return segments.length > 0 ? segments : [{ kind: "text", text }];
}
