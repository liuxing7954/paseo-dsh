import type { ProviderMcpServerConfig, ProviderToolPolicy } from "@getpaseo/plugin/server/provider";
/**
 * One `dsh --profile paseo` child process, speaking the bridge's stdio JSON-RPC.
 *
 * A process owns one root agent session and its native children. DSH pins the working directory,
 * provider, model and reasoning effort at `initialize`, so a session per
 * process is what lets Paseo run several workspaces against one provider.
 *
 * @module dsh-paseo/server/dsh-process
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { resolveDshCommand } from "./dsh-command.mjs";

/** Provider/model/thinking route pinned for the life of one process. */
export interface DshRoute {
  provider: string;
  model: string;
  reasoningEffort?: string | null;
}

/** One question the model asked, mirroring DSH's `AskUserQuestionItem`. */
export interface DshQuestion {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  intent?: { kind: string; approve?: string; callId?: string };
}

/** One answer batch returned to DSH. */
export interface DshAnswer {
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
}

/** A server -> client question request raised by the DSH bridge. */
export interface DshQuestionRequest {
  requestId?: string;
  sessionId?: string;
  callId: string | null;
  timed: boolean;
  questions: DshQuestion[];
}

/** A `session.event` payload's outer envelope. */
export interface DshSessionEvent {
  sessionId: string;
  /** Present when the session is a DSH subagent child. */
  parentSessionId?: string;
  origin?: string;
  cwd?: string;
  toolCallId?: string;
  rootToolCallId?: string;
  toolName?: string;
  toolTitle?: string;
  event: { type: string; [key: string]: unknown };
}

/** A `session.status` payload's outer envelope. */
export interface DshStatusEvent {
  sessionId: string;
  status: string;
  /** Present when the status belongs to a DSH subagent child. */
  parentSessionId?: string;
  origin?: string;
  cwd?: string;
  toolCallId?: string;
  rootToolCallId?: string;
  toolName?: string;
  toolTitle?: string;
}

export interface DshApprovalRequest {
  requestId?: string;
  sessionId?: string;
  callId?: string;
  toolName: string;
  reason?: string;
}

export interface DshAssistantStream extends Omit<DshStatusEvent, "status"> {
  frame: DshAssistantFrame;
}

/** One model the runtime advertises, with its adapter-owned reasoning efforts. */
export interface DshCatalogModel {
  provider: string;
  id: string;
  name: string;
  description?: string;
  reasoning?: {
    defaultEffort?: string;
    efforts: Array<{ id: string; name: string; description?: string }>;
  };
}

/** The runtime's provider/model catalog. */
export interface DshCatalog {
  providers: Array<{ id: string; name: string }>;
  models: DshCatalogModel[];
  defaultProvider?: string;
  defaultModel?: string;
  defaultReasoningEffort?: string | null;
  planMode?: boolean;
}

/**
 * The session's current context occupancy, measured by DSH's own replay-aware
 * token meter. Fields are absent when the runtime does not know them; a caller
 * must never substitute a default, because a fabricated window is worse than none.
 */
export interface DshUsage {
  available: boolean;
  /** Current context capacity of the live route, in tokens. */
  contextWindow?: number;
  /** Tokens the next request's prompt is expected to occupy. */
  usedTokens?: number;
}

/**
 * One kind of work DSH still runs for a session, as its own archive admission
 * (`workspace/session-activity`) reports it: `turn`, `job`, `subagent`,
 * `schedule`, or whatever else the profile composes.
 */
export interface DshActivity {
  /** The native session the work belongs to; a child's jobs are reported under the child. */
  sessionId: string;
  kind: string;
  items?: Array<{ id: string; label?: string }>;
}

/**
 * One entry of the composer's `/` menu. `kind` decides how running it works:
 * a registered `command` executes in the runtime, a `skill` rides a `/name`
 * user message that DSH's skill tool turns into an injected instruction set.
 */
export interface DshCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind: "command" | "skill";
}

/** One live assistant-stream frame, already reduced by the bridge. */
export interface DshAssistantFrame {
  type: "start" | "chunk" | "end";
  attemptId: string;
  revision: number;
  /** Present on `start`. */
  turn?: number;
  step?: number;
  /** Present on a `chunk`: DSH's epoch-ms publication time. */
  time?: number;
  /** Present on a `chunk`: which row the delta belongs to. */
  kind?: "text" | "reasoning";
  /** Present on a `chunk`. */
  text?: string;
  /** Present on `end`. */
  outcome?: { kind: "committed" | "abandoned" };
}

/** One agent preset the profile declares: a persona plus whatever it adds. */
export interface DshPreset {
  id: string;
  name?: string;
  description?: string;
  /** Why the preset cannot be used, when its plugins failed to mount. */
  broken?: string;
}

/** The profile's roster of agent presets, as the bridge reports it. */
export interface DshPresetInfo {
  /** False when the profile mounts no preset registry. The other fields are then empty. */
  available: boolean;
  presets: DshPreset[];
  /** The preset this session runs; null before an agent composes one. */
  current: string | null;
  /** The preset a session gets when the caller names none. */
  default: string | null;
}

function isPresetInfo(value: unknown): value is DshPresetInfo {
  if (typeof value !== "object" || value === null) return false;
  const info = value as Record<string, unknown>;
  return (
    info.available === true &&
    Array.isArray(info.presets) &&
    info.presets.every(
      (preset) =>
        typeof preset === "object" &&
        preset !== null &&
        typeof (preset as { id?: unknown }).id === "string",
    ) &&
    (typeof info.current === "string" || info.current === null) &&
    (typeof info.default === "string" || info.default === null)
  );
}

export interface DshProcessHandlers {
  onEvent(payload: DshSessionEvent): void;
  onAssistantStream?(frame: DshAssistantFrame, payload?: DshAssistantStream): void;
  onChild?(payload: Omit<DshStatusEvent, "status">): void;
  onApproval?(request: DshApprovalRequest): Promise<{ behavior: "allow" | "deny" }>;
  onRequestCancelled?(requestId: string): void;
  /**
   * The bridge noticed that the profile's preset roster changed after it was
   * last read, typically because a plugin registered one late. Carries the
   * full roster, in the shape `presets()` returns.
   */
  onPresetsChanged?(info: DshPresetInfo): void;
  onStatus(payload: DshStatusEvent): void;
  onQuestion(request: DshQuestionRequest): Promise<DshAnswer>;
  onLog(line: string): void;
  onExit(code: number | null, signal: string | null): void;
  onProtocolError(message: string): void;
}

export interface DshProcessOptions extends DshProcessHandlers {
  cwd: string;
  route: DshRoute;
  sessionId: string;
  /**
   * Agent preset to run this session under, queued before `initialize`.
   *
   * DSH records the preset in the session header when the agent is created and
   * refuses to change it afterwards, so a pick applied after the agent exists is
   * both late and invisible: the header keeps the old value. Queueing it first
   * makes the bridge create the session with the right preset, not just run it.
   */
  preset?: string;
  /** Extra environment for the child; merged over the daemon's environment. */
  env?: Record<string, string>;
  mcpServers?: Readonly<Record<string, ProviderMcpServerConfig>>;
  systemPrompt?: string;
  toolPolicy?: ProviderToolPolicy;
  /**
   * Whether `start()` pins a route with `initialize`. Catalog reads skip it,
   * because `paseo/catalog` needs no agent and a bad route must not hide the
   * model list that would let the user pick a good one.
   */
  initializeRoute?: boolean;
}

export function resolveDshBinary(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env.DSH_BINARY, "dsh", `${env.HOME ?? ""}/.local/bin/dsh`]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const candidate of candidates) {
    if (candidate.includes("/") && existsSync(candidate)) return candidate;
    if (!candidate.includes("/")) return candidate;
  }
  return "dsh";
}

function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  if (typeof value === "object" && value !== null && "message" in value) {
    return new Error(String((value as { message: unknown }).message));
  }
  return new Error(fallback);
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class DshProcess {
  readonly #options: DshProcessOptions;
  #child: ChildProcessWithoutNullStreams | undefined;
  #buffer = "";
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #closed = false;
  #initializeTask: Promise<void> | undefined;

  constructor(options: DshProcessOptions) {
    this.#options = options;
  }

  /** Spawn the child and complete `initialize`. Idempotent. */
  start(): Promise<void> {
    this.#initializeTask ??= this.#start();
    return this.#initializeTask;
  }

  async #start(): Promise<void> {
    const env = { ...process.env, ...this.#options.env };
    const launch = resolveDshCommand(resolveDshBinary(env), env, this.#options.cwd);
    const child = spawn(launch.command, [...launch.args, "--profile", env.DSH_PASEO_PROFILE ?? "paseo"], {
      cwd: this.#options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    this.#child = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#consume(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim() !== "") this.#options.onLog(line);
      }
    });
    child.on("error", (error) => {
      this.#failAll(error);
      this.#options.onProtocolError(error.message);
    });
    child.on("exit", (code, signal) => {
      this.#closed = true;
      this.#failAll(new Error("DeepSeek Harness process ended"));
      this.#options.onExit(code, signal);
    });

    if (this.#options.initializeRoute === false) return;

    // Queue the agent preset while no session exists yet. The bridge parks it and
    // resolves it inside `createSession`, so the agent is born under it and the
    // session header records the right value. Sent before `initialize` because
    // that call is what makes the runtime usable; the preset must be known before
    // anything can create the agent.
    if (this.#options.preset !== undefined) {
      await this.#request("paseo/config/set", {
        sessionId: this.#options.sessionId,
        preset: this.#options.preset,
      });
    }

    await this.#request("initialize", {
      sessionId: this.#options.sessionId,
      mcpServers: this.#options.mcpServers ?? {},
      ...(this.#options.systemPrompt === undefined ? {} : { systemPrompt: this.#options.systemPrompt }),
      ...(this.#options.toolPolicy === undefined ? {} : { toolPolicy: this.#options.toolPolicy }),
      cwd: this.#options.cwd,
      provider: this.#options.route.provider,
      model: this.#options.route.model,
      ...(this.#options.route.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: this.#options.route.reasoningEffort }),
    });
  }

  /** Read the runtime's provider/model catalog without creating an agent. */
  async catalog(): Promise<DshCatalog> {
    return (await this.#request("paseo/catalog", {}, 60000)) as DshCatalog;
  }

  /** List the session's registered commands and user-invocable skills. */
  async commands(): Promise<DshCommand[]> {
    const result = (await this.#request(
      "paseo/commands",
      { sessionId: this.#options.sessionId },
      60000,
    )) as { commands?: DshCommand[] };
    return result.commands ?? [];
  }

  /** Execute one registered slash command (skills are sent as text instead). */
  async runCommand(name: string, args: string): Promise<{ kind: "success" | "error"; text?: string }> {
    return (await this.#request("paseo/command/run", {
      sessionId: this.#options.sessionId,
      name,
      arguments: args,
    })) as { kind: "success" | "error"; text?: string };
  }

  /** Read the session's current permission preset and the switchable ones. */
  async permission(): Promise<{
    available: boolean;
    current: string | null;
    presets: string[];
    presetDetails?: Array<{ value: string; name: string; description?: string }>;
  }> {
    return (await this.#request("paseo/permission", {
      sessionId: this.#options.sessionId,
    })) as {
      available: boolean;
      current: string | null;
      presets: string[];
      presetDetails?: Array<{ value: string; name: string; description?: string }>;
    };
  }

  /**
   * Read the session's current context occupancy from the runtime's own token
   * meter. Absent fields mean the runtime does not know them yet; they are
   * never defaulted here.
   */
  async usage(): Promise<DshUsage> {
    return (await this.#request("paseo/usage", {
      sessionId: this.#options.sessionId,
    })) as DshUsage;
  }

  /**
   * Send one text prompt. Resolves when the bridge accepts it, not when the turn
   * ends. The bridge also reports the durable event seq of the user message when
   * it has already been appended, which the rewind action needs as its token.
   */
  async prompt(
    text: string,
    contentBlocks?: unknown[],
    delivery?: "auto" | "steer",
    sessionId = this.#options.sessionId,
  ): Promise<{ disposition?: "started" | "steered" | "unavailable"; messageId?: string; seq?: number }> {
    return (await this.#request("session/prompt", {
      sessionId,
      contentBlocks: contentBlocks ?? [{ type: "text", text }],
      ...(delivery === undefined ? {} : { delivery }),
    })) as { disposition?: "started" | "steered" | "unavailable"; messageId?: string; seq?: number };
  }

  /**
   * Fork the session at a durable event boundary. `seq` is the first event the
   * new session does not keep, so `seq: 0` produces an empty conversation.
   */
  async rewind(seq: number): Promise<{ sessionId: string }> {
    return (await this.#request("paseo/rewind", {
      sessionId: this.#options.sessionId,
      seq,
    })) as { sessionId: string };
  }

  /** The session's next event seq, used to anchor a command's rewind boundary. */
  async currentSeq(): Promise<number> {
    const result = (await this.#request("paseo/seq", {
      sessionId: this.#options.sessionId,
    })) as { seq?: number };
    return typeof result.seq === "number" ? result.seq : 0;
  }

  /** Cancel the running turn while keeping the session usable afterwards. */
  async cancel(sessionId = this.#options.sessionId): Promise<void> {
    await this.#request("session/cancel", { sessionId });
  }

  async closeChild(sessionId: string): Promise<void> {
    await this.#request("session/close", { sessionId });
  }

  /**
   * The DSH work that releasing `sessionId`'s runtime would end; empty only
   * when nothing would be lost. Paseo waits 10 s for its idle-cleanup answer, so
   * this gives up first and says why instead of leaving the request to expire.
   */
  async activity(sessionId = this.#options.sessionId): Promise<DshActivity[]> {
    const result = (await this.#request("paseo/activity", { sessionId }, 8000)) as { activity?: unknown } | null;
    if (!Array.isArray(result?.activity)) {
      throw new Error("DeepSeek Harness answered paseo/activity without an activity list");
    }
    return result.activity as DshActivity[];
  }

  /** Select plan mode and return the committed state. */
  async setPlan(active: boolean): Promise<{ active: boolean; pending: boolean; outcome?: string }> {
    return (await this.#request("paseo/plan/set", {
      sessionId: this.#options.sessionId,
      active,
    })) as { active: boolean; pending: boolean; outcome?: string };
  }

  /** Read the committed plan state. */
  async getPlan(): Promise<{ active: boolean; pending: boolean; available: boolean }> {
    return (await this.#request("paseo/plan/get", {
      sessionId: this.#options.sessionId,
    })) as { active: boolean; pending: boolean; available: boolean };
  }

  /** Switch model and/or reasoning effort on the live agent. */
  async setConfig(changes: {
    model?: string;
    provider?: string;
    reasoningEffort?: string | null;
    preset?: string;
  }): Promise<{ provider: string; model: string; reasoningEffort: string | null; preset?: string | null }> {
    return (await this.#request("paseo/config/set", {
      sessionId: this.#options.sessionId,
      ...changes,
    })) as { provider: string; model: string; reasoningEffort: string | null; preset?: string | null };
  }

  /** List the profile's agent presets and the one this session runs. */
  async presets(): Promise<DshPresetInfo> {
    return (await this.#request("paseo/presets", {
      sessionId: this.#options.sessionId,
    })) as DshPresetInfo;
  }

  /** List the DSH sessions a user could import into Paseo. */
  async sessions(options: { query?: string; cwd?: string; limit?: number } = {}): Promise<
    Array<{ sessionId: string; cwd?: string; title?: string; preview?: string; updatedAt?: string }>
  > {
    const result = (await this.#request(
      "paseo/sessions",
      {
        ...(options.query === undefined ? {} : { query: options.query }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      },
      60000,
    )) as { sessions?: Array<{ sessionId: string; cwd?: string; title?: string; preview?: string; updatedAt?: string }> };
    return result.sessions ?? [];
  }

  /** Read this session's stored event log, for replaying into a timeline. */
  async history(): Promise<Array<{ type: string; seq?: number; time?: number; data: unknown }>> {
    const result = (await this.#request(
      "paseo/history",
      { sessionId: this.#options.sessionId },
      60000,
    )) as { events?: Array<{ type: string; seq?: number; time?: number; data: unknown }> };
    return result.events ?? [];
  }

  /** Ask the bridge to dispose the agent and exit. */
  async shutdown(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#request("shutdown", {}, 5000);
    } catch {
      /* the child may exit before answering */
    }
    this.kill();
  }

  /** Terminate the child without a protocol shutdown. */
  kill(): void {
    this.#closed = true;
    this.#child?.kill("SIGTERM");
    const child = this.#child;
    setTimeout(() => {
      if (child !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }, 4000).unref?.();
  }

  #request(method: string, params: unknown, timeoutMs = 120000): Promise<unknown> {
    if (this.#closed || this.#child === undefined) {
      return Promise.reject(new Error("DeepSeek Harness process is not running"));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) reject(new Error(`DeepSeek Harness did not answer ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  #send(frame: unknown): void {
    try {
      this.#child?.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch (error) {
      this.#options.onProtocolError(toError(error, "failed to write to the bridge").message);
    }
  }

  #consume(chunk: string): void {
    this.#buffer += chunk;
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.#options.onLog(line);
        continue;
      }
      void this.#dispatch(frame);
    }
  }

  async #dispatch(frame: Record<string, unknown>): Promise<void> {
    const method = typeof frame.method === "string" ? frame.method : undefined;
    const id = frame.id;

    if (method === "paseo/question" && id !== undefined) {
      try {
        const params = (frame.params ?? {}) as DshQuestionRequest;
        const answer = await this.#options.onQuestion({
          ...params,
          callId: params.callId ?? null,
          timed: params.timed === true,
          questions: params.questions ?? [],
        });
        this.#send({ jsonrpc: "2.0", id, result: answer });
      } catch (error) {
        this.#send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: toError(error, "question cancelled").message },
        });
      }
      return;
    }

    if (method === "session.event") {
      this.#options.onEvent(frame.params as DshSessionEvent);
      return;
    }
    if (method === "session.child") {
      this.#options.onChild?.(frame.params as Omit<DshStatusEvent, "status">);
      return;
    }
    if (method === "paseo/request/cancel") {
      const params = frame.params as { requestId?: string } | undefined;
      if (params?.requestId !== undefined) this.#options.onRequestCancelled?.(params.requestId);
      return;
    }
    if (method === "paseo/approval" && id !== undefined) {
      try {
        const response = await this.#options.onApproval?.(frame.params as unknown as DshApprovalRequest);
        this.#send({ jsonrpc: "2.0", id, result: response ?? { behavior: "deny" } });
      } catch (error) {
        this.#send({ jsonrpc: "2.0", id, error: { code: -32000, message: toError(error, "approval cancelled").message } });
      }
      return;
    }
    if (method === "session.status") {
      const params = frame.params as
        | { sessionId?: string; status?: string; parentSessionId?: string; origin?: string; cwd?: string }
        | undefined;
      this.#options.onStatus({
        ...params,
        sessionId: params?.sessionId ?? this.#options.sessionId,
        status: params?.status ?? "unknown",
        ...(params?.parentSessionId === undefined ? {} : { parentSessionId: params.parentSessionId }),
        ...(params?.origin === undefined ? {} : { origin: params.origin }),
        ...(params?.cwd === undefined ? {} : { cwd: params.cwd }),
      });
      return;
    }
    if (method === "assistant.stream") {
      const params = frame.params as DshAssistantStream | undefined;
      if (params?.frame !== undefined) this.#options.onAssistantStream?.(params.frame, params);
      return;
    }
    if (method === "paseo/presets/changed") {
      // A malformed roster would put arbitrary labels in the composer, so it
      // is reported rather than applied.
      if (!isPresetInfo(frame.params)) {
        this.#options.onProtocolError("malformed paseo/presets/changed notification from the bridge");
        return;
      }
      this.#options.onPresetsChanged?.(frame.params);
      return;
    }
    if (method !== undefined) {
      if (id !== undefined) {
        this.#send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported ${method}` } });
      }
      return;
    }

    if (id !== undefined && typeof id === "number") {
      const entry = this.#pending.get(id);
      if (entry === undefined) return;
      this.#pending.delete(id);
      const error = frame.error as { message?: string } | undefined;
      if (error !== undefined) entry.reject(new Error(error.message ?? "bridge request failed"));
      else entry.resolve(frame.result);
    }
  }

  #failAll(error: Error): void {
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of entries) entry.reject(error);
  }
}
