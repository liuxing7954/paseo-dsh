/**
 * Turn-level timing folded with DSH Web's own `sessionStats` rules.
 *
 * DSH Web measures one step's decode window from its first token delta to
 * `assistant/message` (settlement), and sums decode time and output tokens over
 * all steps before dividing. Measuring only text deltas instead would exclude
 * reasoning and tool-argument output that is already counted in `outputTokens`,
 * inflating throughput into the thousands.
 */

export interface OpenStepTiming {
  turn: number;
  step: number;
  /** `step/start` timestamp from the durable log (epoch ms). */
  startTime: number;
  /** First token delta timestamp, once seen on `assistant/attempt` or the message stream. */
  firstTokenTime?: number;
}

export interface TurnTimingTotals {
  /** Summed output tokens over steps that recorded a decode window. */
  decodeTokens: number;
  /** Summed `firstTokenTime → assistant/message` time over those same steps. */
  decodeMs: number;
  /** Summed first-token latency over steps that recorded one. */
  ttftMs: number;
  /** Number of steps that recorded a first-token time. */
  ttftSteps: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Mirrors DSH `isTokenDelta`: text, reasoning and tool-argument deltas count. */
function isTokenDelta(chunk: Record<string, unknown>): boolean {
  switch (chunk.type) {
    case "text-delta":
    case "reasoning-delta":
      return chunk.text !== "";
    case "tool-call-delta":
      return chunk.argumentsDelta !== "" || chunk.name !== undefined;
    default:
      return false;
  }
}

/** Reconstruct member timestamps of a packed delta run and return the first token's time. */
function runFirstTokenTime(run: Record<string, unknown>): number | undefined {
  if (run.type === "tool-call-chunks" && run.name !== undefined && typeof run.time0 === "number") {
    return run.time0;
  }
  const fragments = run.type === "tool-call-chunks" ? run.args : run.texts;
  if (!Array.isArray(fragments) || typeof run.time0 !== "number") return undefined;
  const deltas = Array.isArray(run.dt) ? run.dt : [];
  let time = run.time0;
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const delta = deltas[index - 1];
      if (typeof delta === "number") time += delta;
    }
    if (fragments[index] !== "") return time;
  }
  return undefined;
}

/** Mirrors DSH `assistantStreamFirstTokenTime` over `data.stream` records. */
export function streamFirstTokenTime(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return undefined;
  for (const record of stream) {
    if (!isRecord(record)) continue;
    const time =
      record.type === "chunk"
        ? isRecord(record.chunk) && isTokenDelta(record.chunk) && typeof record.time === "number"
          ? record.time
          : undefined
        : runFirstTokenTime(record);
    if (time !== undefined) return time;
  }
  return undefined;
}

export function createTurnTimingTotals(): TurnTimingTotals {
  return { decodeTokens: 0, decodeMs: 0, ttftMs: 0, ttftSteps: 0 };
}

/**
 * Fold one settled step into `totals`. Returns false when this message does not
 * close the open step (a defensive duplicate), or when the step had no first token.
 */
export function foldAssistantTiming(
  totals: TurnTimingTotals,
  open: OpenStepTiming | undefined,
  data: Record<string, unknown>,
  eventTime: number,
): { closed: boolean; stepKey?: string } {
  const turn = typeof data.turn === "number" ? data.turn : undefined;
  const step = typeof data.step === "number" ? data.step : undefined;
  if (
    open === undefined ||
    turn === undefined ||
    step === undefined ||
    open.turn !== turn ||
    open.step !== step
  ) {
    return { closed: false };
  }
  const firstToken = open.firstTokenTime ?? streamFirstTokenTime(data.stream);
  const usage = isRecord(data.usage) ? data.usage : undefined;
  const outputTokens =
    typeof usage?.outputTokens === "number" &&
    Number.isFinite(usage.outputTokens) &&
    usage.outputTokens >= 0
      ? usage.outputTokens
      : undefined;

  if (firstToken !== undefined) {
    totals.ttftMs += Math.max(0, firstToken - open.startTime);
    totals.ttftSteps += 1;
    if (outputTokens !== undefined) {
      totals.decodeMs += Math.max(0, eventTime - firstToken);
      totals.decodeTokens += outputTokens;
    }
  }
  return { closed: true, stepKey: `${turn}:${step}` };
}

/** DSH Web's throughput: summed decode tokens divided by summed decode time. */
export function turnTokensPerSecond(totals: TurnTimingTotals): number | undefined {
  if (totals.decodeMs <= 0 || totals.decodeTokens <= 0) return undefined;
  return totals.decodeTokens / (totals.decodeMs / 1000);
}

/** DSH Web's average TTFT across steps that recorded one. */
export function turnAverageTtftMs(totals: TurnTimingTotals): number | undefined {
  if (totals.ttftSteps === 0) return undefined;
  return totals.ttftMs / totals.ttftSteps;
}
