/**
 * A Paseo-drivable DeepSeek Harness runtime over one JSON-RPC transport peer.
 *
 * The surface is the shipped SDK contract (`initialize`, `session/prompt`,
 * `shutdown` plus the `session.event` / `session.status` notifications) with
 * Paseo-specific additions on top, among them:
 *
 * - `paseo/plan/get` and `paseo/plan/set` drive the mounted plan-mode service.
 * - `paseo/config/set` mutates the live per-agent model selection, which is how
 *   the thinking-effort control takes effect without restarting the runtime.
 * - `paseo/activity` reports the DSH work that releasing a session's runtime
 *   would end, so Paseo's idle cleanup can wait for it (see `activity.js`).
 * - `paseo/question` is a *server -> client request*: the bridge sends it when
 *   the model calls the user-question tool and waits for the answer batch.
 * - `paseo/presets/changed` is a notification: the roster of agent presets
 *   changed after it was last read, so the composer can offer the new entry.
 *
 * @module dsh-paseo-bridge/server
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { brandString } from '@deepseek-ai/dsh-brand';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { runtimeActivity } from './activity.js';
import { mountLaunchContext } from './launch.js';
import { Subsessions } from './subsessions.js';

/**
 * How long after the first roster read the bridge keeps watching for presets
 * that register late, and how often it looks.
 *
 * A plugin that registers presets itself does so within seconds of finding the
 * `agentPresets` service. Anything later belongs to a bundle installed into
 * the profile, which only a new process loads.
 */
const PRESET_WATCH_MS = 60_000;
const PRESET_WATCH_INTERVAL_MS = 500;

function encodedImage(block) {
  return block.type === 'image' && 'data' in block;
}

/** True when the log's newest turn boundary is a start rather than an end. */
function hasOpenTurn(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === 'turn/end') return false;
    if (events[i].type === 'turn/start') return true;
  }
  return false;
}

/** Wait for the turn that was running at `fromSeq` to close. */
async function waitForTurnEnd(session, fromSeq, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = session.snapshotEvents();
    const last = events[events.length - 1];
    if (last !== undefined && last.type === 'turn/end' && last.seq >= fromSeq) return true;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return false;
}

/**
 * Cut before the turn that owns `seq`.
 *
 * `seq` is usually a user/message event seq. A command token uses the next
 * exclusive log offset instead, so an offset that has no event at that index
 * cuts directly before it. Mirrors dsh-tui's scan: stop at turn/start, and do
 * not cross a turn/end.
 */
function rewindBoundary(events, seq) {
  if (seq >= events.length || events[seq]?.seq !== seq) return seq - 1;
  let boundary = seq;
  for (let i = seq; i >= 0; i -= 1) {
    const event = events[i];
    if (event === undefined) break;
    if (event.type === 'turn/start') {
      boundary = event.seq - 1;
      break;
    }
    if (event.type === 'turn/end') break;
  }
  return boundary;
}

/** Copy the source log through an inclusive seq, refusing an open-turn cut. */
function sliceRewindSeed(events, boundary) {
  if (boundary < 0) return [];
  if (boundary >= events.length) {
    throw new Error(`rewind boundary ${String(boundary)} is outside the session log`);
  }
  const boundaryEvent = events[boundary];
  if (boundaryEvent === undefined || boundaryEvent.seq !== boundary) {
    throw new Error(`rewind boundary ${String(boundary)} is not a contiguous event`);
  }
  const seed = events.slice(0, boundary + 1);
  let lastTurn;
  for (const event of seed) {
    if (event.type === 'turn/start' || event.type === 'turn/end') lastTurn = event;
  }
  if (lastTurn?.type === 'turn/start') {
    throw new Error(`rewind boundary ${String(boundary)} ends inside an open turn`);
  }
  return seed;
}

/**
 * Media type read from the raster's own magic bytes, or undefined when the
 * bytes are not one of the formats DSH admits.
 *
 * The prompt's declared `mimeType` is not trustworthy: Paseo derives it from
 * the upload's filename extension, so a JPEG saved as `foo.png` arrives as
 * `{mimeType: "image/png", data: <jpeg>}`. DSH verifies the declared type
 * against the decoded bytes and refuses a mismatch, which would reject a
 * perfectly readable picture. The bytes are the authoritative answer, and this
 * is a trusted translator rather than a caller asserting content, so read the
 * type from them.
 */
function sniffImageMediaType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12
    && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

async function durablePromptContent(ctx, blocks) {
  const images = blocks.filter(encodedImage);
  if (images.length === 0) return blocks;
  const attachments = ctx.get('attachments');
  if (attachments === undefined) throw new Error('image prompt requires an attachment store');
  const refs = await admitEncodedImages(
    attachments,
    images.map((image) => {
      const bytes = Buffer.from(typeof image.data === 'string' ? image.data : '', 'base64');
      // Prefer the bytes; keep the declared type only when they are unreadable,
      // so an unsupported format still fails loudly with DSH's own error.
      const mediaType = sniffImageMediaType(bytes) ?? image.mimeType;
      return { data: image.data, mediaType };
    }),
  );
  let next = 0;
  return blocks.map((block) =>
    encodedImage(block) ? { type: 'image', attachment: refs[next++] } : block,
  );
}

function effortOf(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return ReasoningEffortId(value);
}

/** Await a promise, rejecting if it has not settled within `ms`. */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Reduce one DSH live assistant-stream frame to the part Paseo can render.
 *
 * Text and reasoning deltas are forwarded. Tool-call deltas keep their
 * end-of-step presentation. Start and end frames reset the accumulator on a
 * retry or abandonment.
 */
function liveAssistantFrame(frame) {
  if (frame.type === 'chunk') {
    // Text and reasoning both become live rows. A forwarded chunk names which
    // row it belongs to; tool-call deltas keep their end-of-step presentation.
    const kind = frame.chunk?.type === 'text-delta'
      ? 'text'
      : frame.chunk?.type === 'reasoning-delta'
        ? 'reasoning'
        : undefined;
    if (kind === undefined) return undefined;
    return {
      type: 'chunk',
      attemptId: String(frame.attemptId),
      revision: frame.revision,
      index: frame.index,
      time: frame.time,
      kind,
      text: frame.chunk.text,
    };
  }
  if (frame.type === 'start') {
    return {
      type: 'start',
      attemptId: String(frame.attemptId),
      revision: frame.revision,
      turn: frame.turn,
      step: frame.step,
    };
  }
  if (frame.type === 'end') {
    return {
      type: 'end',
      attemptId: String(frame.attemptId),
      revision: frame.revision,
      outcome: frame.outcome,
    };
  }
  return undefined;
}

export class PaseoHarnessServer {
  constructor(ctx, transport, options = {}) {
    this.ctx = ctx;
    this.transport = transport;
    this.options = options;

    this.cwd = process.cwd();
    // Deliberately unset: a hardcoded route would silently pick a provider for a
    // deployment that never configured one. `initialize` falls back to the
    // profile's own default instead, and fails loudly when there is none.
    this.provider = options.provider;
    this.model = options.model;
    this.reasoningEffort = effortOf(options.reasoningEffort);
    this.maxTokens = undefined;
    this.configTail = Promise.resolve();
    this.disposeLaunch = undefined;

    /**
     * Plan-mode intent recorded before a session's agent exists. Paseo opens a
     * session purely to read its composer features and never prompts it, so plan
     * and route changes must be queueable instead of requiring a live agent.
     */
    this.pendingPlanMode = false;

    /**
     * sessionId -> preset id chosen before its agent existed. A preset is a
     * creation-time choice (DSH locks it once the session's first turn starts),
     * so a pick made while the composer is still being configured is remembered
     * here and applied when the agent is created.
     */
    this.pendingPresets = new Map();

    /** Stops the roster poll started by the first `presets()` read; see {@link PaseoHarnessServer.watchPresets}. */
    this.presetWatch = undefined;

    /** sessionId -> { selection, dispose } for live per-agent model control. */
    this.controls = new Map();
    /** sessionId -> { handle } for agents this server owns. */
    this.sessions = new Map();
    /**
     * Agents replaced by a rewind. The host closes this bridge immediately
     * after the persistence update, so their old handle is torn down during
     * shutdown together with the live one. Disposing it here, while the old
     * advisor may still be retrying a failed model call, closes the log under
     * an in-flight flush.
     */
    this.retiredHandles = [];
    this.sessionCreations = new Map();
    /** `${sessionId}:${messageId}` -> resolve(seq) for prompts awaiting their durable user event. */
    this.userMessageWaiters = new Map();
    this.disposers = [];
    this.initialized = false;
    this.shuttingDown = false;
    this.shutdownTask = undefined;
    this.llmFiber = undefined;
    this.primarySessionId = undefined;
    this.subsessions = new Subsessions(ctx,
      id => id === this.primarySessionId || this.sessions.has(id) || this.sessionCreations.has(id),
      (method, params) => this.transport.notify(method, params));

    this.disposers.push(
      ctx.on('session/event', (session, event) => {
        if (!this.subsessions.owns(session)) return;
        if (event.type === 'user/message' && typeof event.data?.id === 'string') {
          const key = `${String(session.id)}:${event.data.id}`;
          const waiter = this.userMessageWaiters.get(key);
          if (waiter !== undefined) {
            this.userMessageWaiters.delete(key);
            waiter(event.seq);
          }
        }
        this.transport.notify('session.event', this.subsessions.envelope(session, { event }));
      }),
    );
    this.disposers.push(
      ctx.on('agent/status', ({ agent, status }) => {
        if (!this.subsessions.owns(agent.session)) return;
        this.transport.notify('session.status', this.subsessions.envelope(agent.session, { status }));
      }),
    );
    // Live token deltas. The durable log only carries one complete message per
    // step, so without this the answer can only be replayed after the model has
    // finished writing it. Only sessions this bridge drives are forwarded.
    this.disposers.push(
      ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (!this.subsessions.owns(agent.session)) return;
        const live = liveAssistantFrame(frame);
        if (live !== undefined) this.transport.notify('assistant.stream', this.subsessions.envelope(agent.session, { frame: live }));
      }),
    );
  }

  /** Whether this server owns the live agent behind a session id. */
  owns(sessionId) {
    return this.subsessions.owns(sessionId);
  }

  /**
   * The route the profile itself configured, used when neither the caller nor
   * the constructor named one. Undefined when no default-model service is
   * composed, which callers must treat as an error rather than guess around.
   */
  profileDefault() {
    try {
      const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.();
      if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') return selection;
    } catch {
      /* the deployment composes no default-model service */
    }
    return undefined;
  }

  /** Validate the route and record the defaults applied to every created agent. */
  async initialize(params) {
    if (this.initialized) throw new Error('paseo bridge is already initialized');
    if (params.cwd === undefined) throw new TypeError('initialize requires cwd');
    if (params.reasoningEffort !== undefined) effortOf(params.reasoningEffort);
    const cwd = resolve(params.cwd);
    const fallback = this.profileDefault();
    const provider = params.provider ?? this.provider ?? fallback?.provider;
    const model = params.model ?? this.model ?? fallback?.model;
    if (provider === undefined || model === undefined) {
      throw new Error('no provider/model was given and this profile configures no default model');
    }
    const reasoningEffort = params.reasoningEffort !== undefined
      ? effortOf(params.reasoningEffort)
      : this.reasoningEffort
        ?? (fallback?.provider === provider && fallback?.model === model
          ? effortOf(fallback.reasoningEffort) : undefined);

    if (!this.hasAdapterFor(provider)) {
      const adapter = this.options.adapters?.[provider];
      if (adapter === undefined) {
        throw new Error(
          `no adapter registered for provider "${provider}"; declare it in the profile's llm route `
          + 'or list it under the paseo-bridge `adapters` config',
        );
      }
      const mod = await import(adapter);
      this.llmFiber = await this.ctx.plugin(mod);
    }

    await this.ctx.get('llm').resolveCallConfig({
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens }),
    });

    this.cwd = cwd;
    this.provider = provider;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    this.maxTokens = params.maxTokens;
    this.primarySessionId = params.sessionId;
    // One bridge process serves one Paseo root. Host-level contributions survive
    // preset rebinding and child composeFrom(), while explicit tool filters hold.
    this.disposeLaunch = await mountLaunchContext(this.ctx, { ...params, cwd });
    // A native composition failure (including a preset shadowing a launch MCP
    // namespace) is an open failure, not an optional command-discovery failure.
    if (typeof params.sessionId === 'string') await this.getOrCreateSession(params.sessionId);
    this.initialized = true;
    return {
      serverInfo: { name: 'deepseek-harness-paseo-bridge', version: '0.1.0' },
      route: { provider, model, reasoningEffort: reasoningEffort ?? null },
    };
  }

  /** Queue one identified prompt for a session, creating its agent on first use. */
  async prompt(params) {
    if (!this.initialized) throw new Error('paseo bridge is not initialized');
    if (this.subsessions.session(params.sessionId)?.header.origin === 'subagent' && this.owns(params.sessionId)) {
      const child = this.requireChild(params.sessionId);
      const subagents = this.ctx.get('subagents');
      if (subagents?.prompt === undefined) throw new Error('DSH subagent continuation is unavailable');
      if (params.delivery === 'steer') {
        const liveChild = this.ctx.agents.get(child.id);
        if (liveChild?.status !== 'running') {
          return { disposition: 'unavailable' };
        }
      }
      // Use DSH's continuation manager so a cold child retains its recorded
      // composition and policy. Never resume a child as an unrelated root.
      // Both 0.3 and 0.4 resolve only after the child's inbox accepts the
      // message, but their public receipt carries just the message id. Add the
      // requested disposition for Paseo; a history seq does not exist yet.
      const receipt = await subagents.prompt({
        requestId: brandString(randomUUID()),
        parentSessionId: child.header.parentSession,
        childSessionId: child.id,
        mode: 'continuable',
        delivery: params.delivery === 'steer' ? 'steer' : 'queue',
        content: params.contentBlocks ?? [],
      }, new AbortController().signal);
      if (typeof receipt?.messageId !== 'string' || receipt.messageId === '') {
        throw new Error('DSH subagent prompt returned no accepted message id');
      }
      return {
        disposition: params.delivery === 'steer' ? 'steered' : 'started',
        messageId: receipt.messageId,
      };
    }
    const rec = await this.getOrCreateSession(params.sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    const content = await durablePromptContent(this.ctx, params.contentBlocks ?? []);
    this.assertLiveAgent(rec, params.sessionId);
    // A steer belongs inside a turn that is still running. If the turn ended
    // before admission, refuse before enqueueing so the host can start a fresh
    // turn once without waking a second turn in DSH first.
    if (params.delivery === 'steer') {
      const agent = rec.handle.agent;
      if (agent.status !== 'running') {
        return { disposition: 'unavailable' };
      }
      const message = createUserMessage({ content, source: { kind: 'user' } });
      const seqPromise = this.waitForUserMessageSeq(params.sessionId, String(message.id), 100);
      agent.steer(message);
      const seq = await seqPromise;
      return {
        disposition: 'steered',
        messageId: String(message.id),
        ...(seq === undefined ? {} : { seq }),
      };
    }
    const message = createUserMessage({ content, source: { kind: 'user' } });
    // Register before enqueueing: the user/message event can be appended before
    // `followup` returns. The seq is the rewind token Paseo stores for this row.
    const seqPromise = this.waitForUserMessageSeq(params.sessionId, String(message.id), 5000);
    rec.handle.agent.followup(message);
    const seq = await seqPromise;
    return {
      disposition: 'started',
      messageId: String(message.id),
      ...(seq === undefined ? {} : { seq }),
    };
  }

  /**
   * Resolve with the durable seq of one just-enqueued user message.
   *
   * A prompt is accepted before its turn starts, so the event may not exist yet;
   * `undefined` after the timeout is honest and simply leaves that row without a
   * rewind token (a steer queued behind a long turn behaves this way).
   */
  waitForUserMessageSeq(sessionId, messageId, timeoutMs) {
    const key = `${sessionId}:${messageId}`;
    return new Promise((resolveSeq) => {
      const timer = setTimeout(() => {
        this.userMessageWaiters.delete(key);
        resolveSeq(undefined);
      }, timeoutMs);
      timer.unref?.();
      this.userMessageWaiters.set(key, (seq) => {
        clearTimeout(timer);
        resolveSeq(typeof seq === 'number' ? seq : undefined);
      });
    });
  }

  /**
   * Cancel the running turn while keeping the session and its history alive, so
   * the conversation can continue afterwards.
   */
  async cancel(params) {
    if (this.subsessions.session(params.sessionId)?.header.origin === 'subagent' && this.owns(params.sessionId)) {
      const child = this.requireChild(params.sessionId);
      const subagents = this.ctx.get('subagents');
      if (subagents?.interrupt === undefined) throw new Error('DSH subagent interruption is unavailable');
      subagents.interrupt(child.id, { kind: 'user', parentSessionId: child.header.parentSession });
      return { canceled: true };
    }
    const rec = this.requireSession(params.sessionId);
    rec.handle.agent.cancel({ kind: 'user' });
    return { canceled: true };
  }

  requireChild(sessionId) {
    const session = this.subsessions.session(sessionId);
    if (!this.owns(sessionId) || session?.header.origin !== 'subagent') throw new Error(`unknown native child session: ${sessionId}`);
    return session;
  }

  /**
   * Report the DSH work that releasing one session's runtime would end.
   *
   * A root is this bridge's primary session; releasing it shuts the process
   * down, so every live agent is in scope. A native child is released by
   * draining it, so only its own subtree is. Any other id is not ours to answer
   * for, and failing lets Paseo keep the runtime rather than guess.
   */
  async activity(params) {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new TypeError('paseo/activity requires sessionId');
    }
    const child = this.subsessions.session(sessionId)?.header.origin === 'subagent';
    if (child) this.requireChild(sessionId);
    else if (sessionId !== this.primarySessionId) throw new Error(`unknown session: ${sessionId}`);
    const activity = await runtimeActivity(this.ctx, {
      sessionId,
      wholeProcess: !child,
      parentOf: (id) => {
        const parent = this.subsessions.session(id)?.header.parentSession;
        return parent === undefined ? undefined : String(parent);
      },
    });
    return { activity };
  }

  async closeChild(params) {
    const child = this.requireChild(params.sessionId);
    const subagents = this.ctx.get('subagents');
    if (subagents?.drainChildren !== undefined) {
      const parent = this.ctx.agents.get(child.header.parentSession);
      if (parent === undefined) throw new Error('DSH subagent teardown is unavailable');
      await subagents.drainChildren(parent, [child.id]);
      return { closed: true };
    }
    // DSH 0.2.1 dropped `drainChildren`. Its replacement, `drainDescendants`, only
    // accepts a subagent tree root and ignores ordinary members, so handing it this
    // child would answer "closed" and stop nothing. A child with no work in flight
    // has nothing left to release, so dismissing it is honest; a running one cannot
    // be closed through any public API, and saying so keeps Paseo's list in step
    // with the sessions DSH still holds.
    const live = this.ctx.agents.get(child.id);
    if (live !== undefined && live.status !== 'idle') {
      throw new Error(`this dsh version cannot close a running subagent session: ${child.id}; interrupt it first`);
    }
    return { closed: true };
  }

  /** The live session's next event seq, i.e. the boundary after its last event. */
  currentSeq(params) {
    this.requireSession(params.sessionId);
    const session = this.ctx.get('sessions')?.get(brandString(params.sessionId));
    return { seq: typeof session?.seq === 'number' ? session.seq : 0 };
  }

  /**
   * Fork the live session before the turn that owns event `seq` and return the
   * new session id.
   *
   * DSH never mutates a live log; rewinding is a fork of the durable prefix.
   * The cut is before the turn start, not before the user message: a seed that
   * ends inside an open turn would replay a half-finished turn. If a turn is
   * still running it is cancelled and allowed to settle first, matching the
   * dsh-tui /rewind path.
   *
   * The branch records `parentSession` but no `origin`: it is a normal branch,
   * not a subagent, so the plugin must not attach it as a child. The caller
   * reopens the session with the returned id and replays its events.
   */
  async rewind(params) {
    const rec = this.requireSession(params.sessionId);
    const store = this.ctx.get('sessions');
    if (store === undefined) throw new Error('session store is not mounted');
    const source = store.get(brandString(params.sessionId));
    if (source === undefined) throw new Error(`unknown session: ${params.sessionId}`);
    const seq = params.seq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > source.seq) {
      throw new Error(`invalid rewind boundary: ${String(seq)}`);
    }

    // A rewind while the agent is working must not snapshot an open turn. Ask
    // the agent to cancel, then wait for its turn/end event to reach the log.
    let events = source.snapshotEvents();
    if (hasOpenTurn(events)) {
      const cancelSeq = source.seq;
      rec.handle.agent.cancel({ kind: 'user' });
      if (!await waitForTurnEnd(source, cancelSeq, 30_000)) {
        throw new Error('rewind could not settle the running turn');
      }
      events = source.snapshotEvents();
    }

    const boundary = rewindBoundary(events, seq);
    if (boundary < 0) throw new Error('cannot rewind past the very first message');
    const seed = sliceRewindSeed(events, boundary);
    const newId = randomUUID();

    // Keep the live route and preset. A fork is a new agent, so the model
    // selection must be installed on it before its first turn.
    const initial = this.modelSelection(rec);
    const control = { dispose: undefined };
    const planMode = this.ctx.get('planMode');
    let planActive = false;
    if (planMode !== undefined) {
      try {
        planActive = planMode.get(rec.handle.agent).active === true;
      } catch {
        planActive = false;
      }
    }
    const installSelection = (agentCtx) => {
      control.dispose = installModelSelection(agentCtx);
    };
    const clearInbox = (agent) => {
      try {
        agent?.inbox?.clear?.();
      } catch {
        /* an older runtime has no inbox handle; the seed is still valid */
      }
    };
    const presets = this.ctx.get('agentPresets');
    let agentPreset;
    let setup = (agentCtx, agent) => {
      installSelection(agentCtx);
      clearInbox(agent);
    };
    if (presets !== undefined) {
      let storedPreset;
      try {
        storedPreset = this.ctx.get('sessionProjections')?.stateOf(source, 'agentPreset');
      } catch {
        storedPreset = undefined;
      }
      const resolvedId = (await presets.resolve(storedPreset)).id;
      agentPreset = resolvedId;
      setup = async (agentCtx, agent) => {
        installSelection(agentCtx);
        await presets.mount(agentCtx, resolvedId);
        clearInbox(agent);
      };
    }

    const meta = {
      cwd: source.header?.cwd ?? this.cwd,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(seed.length === 0 ? {} : { isSeeded: true, parentSession: source.id }),
    };
    const agentOptions = {
      ...initial,
      ...(this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens }),
    };
    const agents = this.ctx.agents;
    const sessionData = this.ctx.get('sessionData');
    const createSessionData = typeof sessionData?.create === 'function' ? sessionData.create.bind(sessionData) : undefined;
    const createFromData = typeof agents.createFromData === 'function' ? agents.createFromData.bind(agents) : undefined;
    let handle;
    if (createFromData !== undefined && createSessionData !== undefined) {
      // DSH 0.4 only accepts history through writable SessionData handed to
      // createFromData. DSH 0.3.0-rc.5 has the same pair, but its start path
      // requires `mode: 'create'`; 0.4 ignores that value and rejects only
      // 'restore', so this one call is safe for both. The agent loop appends
      // and flushes the inherited seed marker itself. Ownership of `data`
      // transfers on entry to createFromData: it closes the data on startup
      // failure too, so the bridge must neither flush nor close it here.
      const data = await createSessionData(
        brandString(newId),
        meta,
        seed.length === 0 ? {} : { seed, inheritedEventCount: seed.length },
      );
      handle = await createFromData(data, { mode: 'create', agentOptions, setup });
    } else {
      // Older runtimes without the SessionData API take the seed directly.
      handle = await agents.create({
        sessionId: brandString(newId),
        meta,
        agentOptions,
        setup,
        ...(seed.length === 0 ? {} : { seed, inheritedEventCount: seed.length }),
      });
    }
    // The seed may contain an older recorded choice, which takes precedence
    // over agentOptions. Retain the live route through the native model API.
    handle.agent.model.select(initial);

    if (planActive && planMode !== undefined) {
      try {
        planMode.set(handle.agent, true);
      } catch (error) {
        process.stderr.write(
          `[bridge] plan mode could not be restored after rewind: ${String(error?.message ?? error)}\n`,
        );
      }
    }

    this.controls.set(params.sessionId, control);
    this.sessions.set(params.sessionId, { handle, control });
    try {
      rec.control?.dispose?.();
    } catch {
      /* the old selection belongs to an agent that is about to be disposed */
    }
    // Do not dispose the old agent here: the host closes this bridge right
    // after the persistence update, and an advisor retry from the old turn can
    // otherwise flush into a handle this method just closed. Keep ownership
    // until shutdown, where the process is already going away.
    this.retiredHandles.push(rec.handle);
    return { sessionId: newId };
  }

  /** Report the mounted plan state for one session, or the queued intent before it exists. */
  async planGet(params) {
    const planMode = this.ctx.get('planMode');
    if (planMode === undefined) return { available: false, active: false, pending: false };
    const rec = this.sessions.get(params.sessionId);
    if (rec === undefined) {
      return { available: true, active: this.pendingPlanMode === true, pending: false };
    }
    this.assertLiveAgent(rec, params.sessionId);
    const state = planMode.get(rec.handle.agent);
    return { available: true, active: state.active === true, pending: state.pending === true };
  }

  /** Select plan mode for one session, queueing the intent until its agent exists. */
  async planSet(params) {
    const planMode = this.ctx.get('planMode');
    if (planMode === undefined) throw new Error('plan mode is not mounted in this profile');
    const active = params.active === true;
    const rec = this.sessions.get(params.sessionId);
    if (rec === undefined) {
      this.pendingPlanMode = active;
      return { available: true, active, pending: false, outcome: 'queued' };
    }
    this.assertLiveAgent(rec, params.sessionId);
    const outcome = planMode.set(rec.handle.agent, active);
    const state = planMode.get(rec.handle.agent);
    return {
      available: true,
      active: state.active === true,
      pending: state.pending === true,
      outcome,
    };
  }

  /** Mutate the per-agent route, or the default route while no agent exists yet. */
  async configSet(params) {
    // Native validation is asynchronous. Preserve receive order, as DSH's ACP
    // model control does, without letting a rejected choice wedge later ones.
    const task = this.configTail.then(() => this.applyConfig(params));
    this.configTail = task.then(() => {}, () => {});
    return task;
  }

  /** The preset a session runs (chosen, else the stored projection, else default). */
  currentPreset(sessionId) {
    const service = this.ctx.get('agentPresets');
    if (service === undefined) return null;
    // A preset chosen or applied in this process is authoritative: the session
    // projection folds the selection event asynchronously, so reading it right
    // after a switch would still show the previous value.
    const chosen = this.pendingPresets.get(sessionId);
    if (chosen !== undefined) return chosen;
    const rec = this.sessions.get(sessionId);
    if (rec !== undefined) {
      try {
        const stored = this.ctx.get('sessionProjections')?.stateOf(rec.handle.agent.session, 'agentPreset');
        if (stored !== undefined) return stored;
      } catch {
        /* projection unavailable; fall through to the default value */
      }
    }
    return service.defaultId ?? null;
  }

  /**
   * Choose a session's agent preset. Before the agent exists the choice is
   * queued; once it does, DSH's `select` applies it — and refuses once the
   * session's first turn has started, which is the lock the composer must honor.
   */
  async setPreset(sessionId, id) {
    const service = this.ctx.get('agentPresets');
    if (service === undefined) throw new Error('agent presets are not mounted in this profile');
    const rec = this.sessions.get(sessionId);
    if (rec === undefined) {
      this.pendingPresets.set(sessionId, id);
      return;
    }
    this.assertLiveAgent(rec, sessionId);
    const applied = await service.select(rec.handle.agent, id);
    this.pendingPresets.set(sessionId, applied ?? id);
  }

  /**
   * Report the configured agent presets and the one this session runs.
   *
   * Also starts watching the roster ({@link PaseoHarnessServer.watchPresets}):
   * a preset that registers after this read still has to reach the composer.
   */
  async presets(params) {
    const service = this.ctx.get('agentPresets');
    if (service === undefined) return { available: false, presets: [], current: null, default: null };
    const info = await this.presetInfo(service, params.sessionId);
    this.watchPresets(service, params.sessionId, JSON.stringify(info.presets));
    return info;
  }

  /** The roster as the composer renders it, plus the preset this session runs. */
  async presetInfo(service, sessionId) {
    const list = await service.list();
    return {
      available: true,
      default: service.defaultId ?? null,
      current: this.currentPreset(sessionId),
      presets: list.map((preset) => ({
        id: preset.id,
        ...(preset.name === undefined ? {} : { name: preset.name }),
        ...(preset.description === undefined ? {} : { description: preset.description }),
        ...(preset.broken === undefined ? {} : { broken: preset.broken }),
      })),
    };
  }

  /**
   * Re-read the roster for a while and announce each change as a
   * `paseo/presets/changed` notification carrying the new {@link presetInfo}.
   *
   * Why a poll: presets declared as loader rows (a bundle's patch, the
   * profile patch) are settled before `initialize` answers, but a plugin may
   * call `agentPresets.register()` itself as soon as it finds the service.
   * That can land after Paseo has read the roster for the composer, and the
   * registry emits no event for it. A failed or missing read is retried on
   * the next tick; the registry going away ends nothing, since `presets()`
   * reports that on its next call.
   *
   * The window closes after {@link PRESET_WATCH_MS}: a preset that appears
   * later comes from a bundle installed into the profile, which only a new
   * process loads.
   *
   * @param service - The profile's `agentPresets` service.
   * @param sessionId - Session whose current preset the announcement carries.
   * @param signature - Roster as the caller just read it, so a change between
   *   that read and the first tick is announced rather than swallowed.
   */
  watchPresets(service, sessionId, signature) {
    if (this.presetWatch !== undefined || this.shuttingDown) return;
    const started = Date.now();
    let last = signature;
    const stop = () => {
      clearInterval(timer);
      this.presetWatch = undefined;
    };
    const timer = setInterval(async () => {
      if (this.shuttingDown) return stop();
      try {
        const info = await this.presetInfo(service, sessionId);
        if (this.shuttingDown) return stop();
        const next = JSON.stringify(info.presets);
        if (next === last) return;
        last = next;
        this.transport.notify('paseo/presets/changed', info);
      } catch {
        /* the roster could not be read this tick; the next one retries */
      }
      if (Date.now() - started >= PRESET_WATCH_MS) stop();
    }, PRESET_WATCH_INTERVAL_MS);
    timer.unref?.();
    this.presetWatch = stop;
    this.disposers.push(stop);
  }

  /**
   * List the DSH sessions a user can import into Paseo. Reads the persistence
   * backend directly: the session-query corpus is not mounted for listing here
   * (`openAt: never`), and it hangs rather than answering. Titles are
   * best-effort; a missing title never hides an importable session.
   */
  async listSessions(params = {}) {
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) return { available: false, sessions: [] };
    let snapshots = [];
    try {
      snapshots = await persistence.list();
    } catch {
      snapshots = [];
    }
    const query = typeof params.query === 'string' && params.query !== '' ? params.query.toLowerCase() : undefined;
    const cwdFilter = typeof params.cwd === 'string' && params.cwd !== '' ? params.cwd : undefined;
    const candidates = [];
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id === undefined ? undefined : String(snapshot.header.id);
      if (id === undefined || id === '') continue;
      if (cwdFilter !== undefined && snapshot.header.cwd !== cwdFilter) continue;
      if (query !== undefined && !id.toLowerCase().includes(query)) continue;
      candidates.push(snapshot);
    }
    candidates.sort((a, b) => (b.header.createdAt ?? 0) - (a.header.createdAt ?? 0));
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 40;
    const picked = candidates.slice(0, limit);
    // A title and a first-message preview make sessions distinguishable; both
    // come from the log prefix, read concurrently so a long list stays quick.
    const summaries = await Promise.all(picked.map((snapshot) => this.#sessionSummary(persistence, snapshot)));
    return { available: true, sessions: summaries };
  }

  /** Read one session's log prefix for its title and first user message. */
  async #sessionSummary(persistence, snapshot) {
    const id = String(snapshot.header.id);
    const row = {
      sessionId: id,
      ...(snapshot.header.cwd === undefined ? {} : { cwd: snapshot.header.cwd }),
      ...(snapshot.header.createdAt === undefined
        ? {}
        : { updatedAt: new Date(snapshot.header.createdAt).toISOString() }),
    };
    let handle;
    try {
      handle = await withTimeout(persistence.open(id, 'read'), 10000, 'opening session summary');
      const result = await withTimeout(handle.read(0, 200), 10000, 'reading session summary');
      let title;
      let preview;
      for (const event of result.events ?? []) {
        if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title !== '') {
          title = event.data.title;
        }
        if (preview === undefined && event.type === 'user/message' && event.data?.source?.kind === 'user') {
          const text = (event.data.content ?? [])
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (text !== '') preview = text.slice(0, 120);
        }
      }
      if (typeof title === 'string' && title !== '') row.title = title;
      if (typeof preview === 'string' && preview !== '') row.preview = preview;
    } catch {
      /* A session that will not read is still listed, just without a summary. */
    } finally {
      try {
        await handle?.close();
      } catch {
        /* idempotent close */
      }
    }
    return row;
  }

  /**
   * Read one stored session's raw event log, for replay into a Paseo timeline.
   * Read-only, so it works while a live agent still owns the session.
   */
  async history(params) {
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) return { available: false, events: [] };
    let handle;
    try {
      // A session mid-write can stall a read; bound it so a stuck read never
      // stalls the session open that asked for the replay.
      handle = await withTimeout(persistence.open(params.sessionId, 'read'), 15000, 'opening session history');
    } catch {
      // Unknown/unmaterialized session (or a stalled read): an empty history is
      // the honest answer.
      return { available: true, events: [] };
    }
    try {
      const result = await withTimeout(handle.read(), 15000, 'reading session history');
      return {
        available: true,
        events: (result.events ?? []).map((event) => ({
          type: event.type,
          ...(event.seq === undefined ? {} : { seq: event.seq }),
          ...(event.time === undefined ? {} : { time: event.time }),
          data: event.data,
        })),
      };
    } catch {
      return { available: true, events: [] };
    } finally {
      try {
        await handle.close();
      } catch {
        /* handle close is idempotent; a failure here must not mask the read */
      }
    }
  }

  /**
   * The slash-commands the composer may offer for one session: the registered
   * human commands plus every user-invocable skill.
   *
   * Skills ship a `userInvocable` policy precisely so a human-facing catalog can
   * advertise them next to commands, and DSH injects a skill from a bare
   * `/name` token in user input. They are not registered commands, so the two
   * are tagged and handled differently when run.
   */
  async commands(params) {
    const rec = await this.getOrCreateSession(params.sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    const agent = rec.handle.agent;
    const out = [];
    const seen = new Set();
    const commands = this.ctx.get('commands');
    if (commands !== undefined) {
      for (const command of commands.list(agent)) {
        if (seen.has(command.name)) continue;
        seen.add(command.name);
        out.push({
          name: command.name,
          description: command.description,
          ...(command.input?.hint === undefined ? {} : { argumentHint: command.input.hint }),
          kind: 'command',
        });
      }
    }
    const skills = this.ctx.get('skills');
    if (skills !== undefined) {
      let list;
      try {
        list = await skills.list({ cwd: this.cwd, scope: agent });
      } catch {
        // A skill source that fails discovery must not take commands down with it.
        list = [];
      }
      for (const skill of list) {
        if (skill.invocation?.userInvocable !== true) continue;
        if (seen.has(skill.name)) continue;
        seen.add(skill.name);
        out.push({ name: skill.name, description: skill.description, kind: 'skill' });
      }
    }
    return { commands: out };
  }

  /**
   * Run one registered command for a session. A skill is not handled here: the
   * plugin sends its `/name` line as ordinary user input, which is how DSH's own
   * `skill` tool injects it.
   */
  async runCommand(params) {
    const rec = this.requireSession(params.sessionId);
    const commands = this.ctx.get('commands');
    if (commands === undefined) throw new Error('command registry is not mounted in this profile');
    const line = typeof params.arguments === 'string' && params.arguments.trim() !== ''
      ? `/${params.name} ${params.arguments}`
      : `/${params.name}`;
    const execution = await commands.execute(rec.handle.agent, line, [], new AbortController().signal);
    if (execution === undefined) throw new Error(`unknown command "${params.name}"`);
    return {
      kind: execution.result.kind,
      ...(execution.result.text === undefined ? {} : { text: execution.result.text }),
    };
  }

  /** Report the session's permission preset and the switchable ones. */
  async permission(params) {
    const service = this.ctx.get('permissionPresets');
    if (service === undefined) return { available: false, current: null, presets: [] };
    const rec = await this.getOrCreateSession(params.sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    const presets = [...service.names];
    return {
      available: true,
      current: service.current(rec.handle.agent.session),
      presets,
      // Paseo's select only renders a label, so carry DSH's own display name
      // alongside the machine value. `presets` stays untouched for older
      // plugins that only know the names.
      presetDetails: presets.map((name) => {
        const option = service.optionOf(name);
        return {
          value: name,
          name: option.name,
          ...(option.description === undefined ? {} : { description: option.description }),
        };
      }),
    };
  }

  /**
   * Report the session's current context occupancy for the composer's usage
   * readout.
   *
   * The figure is DSH's own replay-aware token meter, never a sum of the log:
   * `contextPressure` pairs the newest provider-reported prompt pressure with
   * the newest known route capacity, which is what DSH's own meter shows.
   * Summing `tokenUsage` would report cumulative billing: it overstates a
   * compacted session and counts cache reads twice. Capacity is resolved for
   * the session's *current* route, so a model switch cannot pair the previous
   * model's window with the new model's pressure. Unknown fields are omitted
   * rather than defaulted; a fabricated occupancy is worse than none.
   */
  async usage(params) {
    // Measuring a resumed session needs its agent, and an agent otherwise only
    // exists after the first prompt. Create it here so a reopened composer shows
    // its stored occupancy before the next turn, like `commands` and
    // `permission` already do.
    const rec = await this.getOrCreateSession(params.sessionId);
    this.assertLiveAgent(rec, params.sessionId);
    const session = rec.handle.agent.session;
    const loggedRoute = session.requestContext?.();
    const selection = this.controls.get(params.sessionId)?.selection?.current;
    const route = selection ?? loggedRoute;
    const sameRoute = route?.provider === loggedRoute?.provider && route?.model === loggedRoute?.model;
    const pressure = this.#contextPressure(session);
    // A prior model's pressure/limit must not be presented as a measurement of
    // the newly selected model. Reprice via DSH when the route changed.
    const usedTokens = sameRoute
      ? pressure?.projectedTokens ?? pressure?.pressureTokens ?? this.#measuredTokens(session)
      : this.#measuredTokens(session, route);
    const contextWindow = await this.#routeContextWindow(route);
    return {
      available: true,
      ...(Number.isSafeInteger(usedTokens) && usedTokens >= 0 ? { usedTokens } : {}),
      ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    };
  }

  /** DSH's `contextPressure` projection: newest pressure sample and route capacity. */
  #contextPressure(session) {
    try {
      return this.ctx.get('sessionProjections')?.snapshot(session, ['contextPressure'])?.values
        ?.contextPressure;
    } catch {
      return undefined;
    }
  }

  /** Current request pressure straight from the token meter, before any sample exists. */
  #measuredTokens(session, route) {
    try {
      const header = session.requestHeader?.();
      const requestHeader = route?.provider !== undefined && route?.model !== undefined
        ? {
          ...(header?.tools === undefined ? {} : { tools: header.tools }),
          config: {
            ...(header?.config ?? {}),
            provider: route.provider,
            model: route.model,
          },
        }
        : undefined;
      const measured = this.ctx.get('tokenMeter')?.measure(session, requestHeader);
      return typeof measured?.totalTokens === 'number' ? measured.totalTokens : undefined;
    } catch {
      return undefined;
    }
  }

  /** The live route's resolved context capacity, preferring the current selection. */
  async #routeContextWindow(route) {
    if (route?.provider === undefined || route?.model === undefined) return undefined;
    try {
      const info = await this.ctx.get('llm')?.resolveModelInfo(route.provider, route.model);
      const contextWindow = info?.context?.contextWindow;
      return typeof contextWindow === 'number' && contextWindow > 0 ? contextWindow : undefined;
    } catch {
      return undefined;
    }
  }

  /** Report the routes and models the runtime can serve, for the Paseo catalog. */
  async catalog() {
    const llm = this.ctx.get('llm');
    if (llm === undefined) {
      return { providers: [], models: [], planMode: this.ctx.get('planMode') !== undefined };
    }
    // DSH 0.2.1 materializes a provider's model catalog asynchronously after a
    // route resolves. The Paseo catalog probe deliberately skips `initialize`
    // (it must not pin a route), so warm the profile's default and then poll
    // briefly while the adapters finish registering their models.
    const warm = this.profileDefault();
    if (warm !== undefined) {
      try {
        await llm.resolveCallConfig({ provider: warm.provider, model: warm.model });
      } catch {
        /* best-effort: an unresolvable default may still leave other routes */
      }
    }

    const collect = async () => {
      const providers = llm.listProviders().map((entry) => ({ id: entry.id, name: entry.name }));
      const models = [];
      // A provider with no credential, or a model with no resolved capability
      // record, reports nothing; it must not take the whole catalog down.
      for (const provider of providers) {
        try {
          for (const model of await llm.listModels(provider.id)) {
            let reasoning;
            try {
              const info = await llm.resolveModelInfo(provider.id, model.id);
              if (info?.reasoning !== undefined) {
                reasoning = {
                  ...(info.reasoning.defaultEffort === undefined
                    ? {}
                    : { defaultEffort: String(info.reasoning.defaultEffort) }),
                  efforts: (info.reasoning.efforts ?? []).map((effort) => ({
                    id: String(effort.id),
                    name: effort.name,
                    ...(effort.description === undefined ? {} : { description: effort.description }),
                  })),
                };
              }
            } catch {
              /* model declares no reasoning control */
            }
            models.push({
              provider: model.provider,
              id: model.id,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
              ...(reasoning === undefined ? {} : { reasoning }),
            });
          }
        } catch {
          /* provider advertises no usable catalog yet */
        }
      }
      return { providers, models };
    };

    // DSH materializes an adapter's model catalog asynchronously after a route
    // resolves. The Paseo catalog probe deliberately skips `initialize`, so the
    // warm-up above is the only resolve that happens; a provider that seeds its
    // models locally (a plugin-owned catalog) answers at once while the rest are
    // still loading. "Some models exist" is therefore not "the catalog is
    // ready": returning at that point reports the one fast provider and hides
    // every other route.
    //
    // Wait for the profile's own default route to show up — that is the single
    // resolve this probe performed, so it is the honest readiness signal — then
    // give the remaining adapters a short settling window. A profile with no
    // configured default keeps the old "wait for any model" behaviour, and the
    // deadline bounds a route that can never resolve.
    const warmRoute = warm === undefined ? undefined : `${warm.provider}/${warm.model}`;
    const deadline = Date.now() + 8000;
    let { providers, models } = await collect();
    while (Date.now() < deadline) {
      const ready = models.length > 0
        && (warmRoute === undefined || models.some((model) => `${model.provider}/${model.id}` === warmRoute));
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
      ({ providers, models } = await collect());
    }
    // One adapter answering is not every adapter answering: a second catalog can
    // land a moment later, which is exactly what a fast plugin catalog masked.
    if (models.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      ({ providers, models } = await collect());
    }

    // A catalog read happens before any session pins a route, so the profile's
    // configured default is the honest answer.
    let defaultProvider = this.provider;
    let defaultModel = this.model;
    let defaultReasoningEffort = this.reasoningEffort ?? null;
    const selection = this.profileDefault();
    if (selection !== undefined) {
      defaultProvider = selection.provider;
      defaultModel = selection.model;
      defaultReasoningEffort = selection.reasoningEffort ?? null;
    }
    return {
      providers,
      models,
      defaultProvider,
      defaultModel,
      defaultReasoningEffort,
      planMode: this.ctx.get('planMode') !== undefined,
    };
  }

  /** Dispose server-owned agents, the fallback adapter and subscriptions. */
  shutdown() {
    this.shutdownTask ??= this.performShutdown();
    return this.shutdownTask;
  }

  async performShutdown() {
    this.shuttingDown = true;
    await Promise.allSettled([...this.sessionCreations.values()]);
    this.sessionCreations.clear();
    const records = [...this.sessions.values()];
    this.sessions.clear();
    const retired = this.retiredHandles.splice(0);
    const failures = [];
    while (this.disposers.length > 0) {
      try {
        this.disposers.pop()?.();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const rec of records) {
      try {
        rec.control?.dispose?.();
      } catch (error) {
        failures.push(error);
      }
    }
    this.controls.clear();
    const teardown = await Promise.allSettled([
      ...records.map((rec) => Promise.resolve().then(() => rec.handle.dispose())),
      ...retired.map((handle) => Promise.resolve().then(() => handle.dispose())),
      ...(this.llmFiber === undefined
        ? []
        : [Promise.resolve().then(() => this.llmFiber?.dispose())]),
    ]);
    this.subsessions.dispose();
    try { await this.disposeLaunch?.(); } catch (error) { failures.push(error); }
    this.disposeLaunch = undefined;
    this.llmFiber = undefined;
    failures.push(
      ...teardown.filter((result) => result.status === 'rejected').map((result) => result.reason),
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'paseo bridge teardown failed');
    return {};
  }

  /** Dispatch one incoming JSON-RPC request to its typed handler. */
  async handleRequest(method, params) {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'session/prompt':
        return this.prompt(params);
      case 'session/cancel':
        return this.cancel(params);
      case 'session/close':
        return this.closeChild(params);
      case 'paseo/activity':
        return this.activity(params);
      case 'paseo/catalog':
        return this.catalog();
      case 'paseo/commands':
        return this.commands(params);
      case 'paseo/command/run':
        return this.runCommand(params);
      case 'paseo/permission':
        return this.permission(params);
      case 'paseo/usage':
        return this.usage(params);
      case 'paseo/presets':
        return this.presets(params);
      case 'paseo/sessions':
        return this.listSessions(params);
      case 'paseo/history':
        return this.history(params);
      case 'paseo/plan/get':
        return this.planGet(params);
      case 'paseo/plan/set':
        return this.planSet(params);
      case 'paseo/config/set':
        return this.configSet(params);
      case 'paseo/seq':
        return this.currentSeq(params);
      case 'paseo/rewind':
        return this.rewind(params);
      case 'shutdown':
        return this.shutdown();
      default:
        throw new Error(`unknown paseo bridge method: ${method}`);
    }
  }

  requireSession(sessionId) {
    const rec = this.sessions.get(sessionId);
    if (rec === undefined) throw new Error(`unknown or not-yet-created session: ${sessionId}`);
    this.assertLiveAgent(rec, sessionId);
    return rec;
  }

  assertLiveAgent(rec, sessionId) {
    if (this.ctx.agents.get(rec.handle.agent.id) !== rec.handle.agent) {
      throw new Error(`session agent was disposed outside the server: ${sessionId}`);
    }
  }

  async getOrCreateSession(sessionId) {
    if (this.shuttingDown) throw new Error('paseo bridge is shutting down');
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const pending = this.sessionCreations.get(sessionId);
    if (pending !== undefined) return pending;
    const creation = this.createSession(sessionId);
    this.sessionCreations.set(sessionId, creation);
    creation.then(
      () => this.sessionCreations.delete(sessionId),
      () => this.sessionCreations.delete(sessionId),
    );
    return creation;
  }

  async createSession(sessionId) {
    // Initial options seed fresh agents; the native model API owns recorded
    // choices, subsequent changes and selections restored from durable logs.
    const initial = {
      provider: this.provider,
      model: this.model,
      ...(this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort }),
    };
    const control = { dispose: undefined };
    const installSelection = (agentCtx) => {
      control.dispose = installModelSelection(agentCtx);
    };

    // A session that runs under an agent preset mounts it during setup, exactly
    // like api-session-controller's composeAgent. Without a preset registry in
    // the profile this is skipped and the session composes at the host plane as
    // before, so preset support stays opt-in.
    const presets = this.ctx.get('agentPresets');
    let agentPreset;
    let composedPreset;
    let setup = installSelection;
    if (presets !== undefined) {
      const resolvedId = (await presets.resolve(this.pendingPresets.get(sessionId))).id;
      agentPreset = resolvedId;
      composedPreset = resolvedId;
      setup = async (agentCtx, agent) => {
        installSelection(agentCtx);
        await presets.mount(agentCtx, resolvedId);
      };
    }

    const agentOptions = {
      ...initial,
      ...(this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens }),
    };
    const meta = { cwd: this.cwd, ...(agentPreset === undefined ? {} : { agentPreset }) };
    let handle;
    try {
      handle = await this.ctx.agents.create({
        sessionId: brandString(sessionId),
        meta,
        agentOptions,
        setup,
      });
    } catch (error) {
      // DSH persists sessions, so opening an id it already knows is a conflict
      // rather than a failure. Paseo re-opens an agent with its existing session
      // id on refresh and reconnect, so resume the persisted session and keep
      // the conversation alive instead of failing the open.
      if (!/already exists/i.test(String(error?.message ?? error))) throw error;
      // A resumed session keeps the preset it was created with; re-mount the same
      // one so its projected composition stays consistent.
      let resumeSetup = installSelection;
      if (presets !== undefined) {
        const session = this.ctx.get('sessions')?.get(brandString(sessionId));
        let storedPreset;
        try {
          storedPreset = session === undefined ? undefined : this.ctx.get('sessionProjections')?.stateOf(session, 'agentPreset');
        } catch {
          storedPreset = undefined;
        }
        const resolvedId = (await presets.resolve(storedPreset ?? this.pendingPresets.get(sessionId))).id;
        composedPreset = resolvedId;
        resumeSetup = async (agentCtx) => {
          installSelection(agentCtx);
          await presets.mount(agentCtx, resolvedId);
        };
      }
      handle = await this.ctx.agents.resume({
        resumeSessionId: brandString(sessionId),
        agentOptions,
        setup: resumeSetup,
      });
    }
    const rec = { handle, control };
    this.controls.set(sessionId, control);
    this.sessions.set(sessionId, rec);
    // A preset can be chosen while the agent was being created: setPreset saw no
    // session and queued it, but createSession had already resolved the default.
    // Apply the queued choice now, before the first turn locks composition.
    const queuedPreset = this.pendingPresets.get(sessionId);
    if (presets !== undefined && queuedPreset !== undefined && queuedPreset !== composedPreset) {
      try {
        await presets.select(handle.agent, queuedPreset);
      } catch (error) {
        process.stderr.write(
          `[bridge] queued preset "${queuedPreset}" could not be applied: ${String(error?.message ?? error)}\n`,
        );
      }
    }
    if (this.pendingPlanMode) {
      const planMode = this.ctx.get('planMode');
      if (planMode !== undefined) planMode.set(handle.agent, true);
    }
    return rec;
  }

  hasAdapterFor(provider) {
    return this.ctx.get('llm')?.listProviders().some((entry) => entry.id === provider) ?? false;
  }

  modelSelection(rec) {
    const model = rec.handle.agent.model;
    if (typeof model?.current !== 'function' || typeof model?.select !== 'function') {
      throw new Error('DSH runtime must expose agent.model.current() and agent.model.select()');
    }
    const current = model.current();
    if (typeof current?.provider !== 'string' || typeof current?.model !== 'string') {
      throw new Error('DSH agent has no current model selection');
    }
    return { ...current };
  }

  async applyConfig(params) {
    if (typeof params.preset === 'string' && params.preset !== '') {
      await this.setPreset(params.sessionId, params.preset);
    }
    const rec = this.sessions.get(params.sessionId);
    if (rec === undefined) {
      if (typeof params.provider === 'string') this.provider = params.provider;
      if (typeof params.model === 'string') this.model = params.model;
      if (params.reasoningEffort !== undefined) {
        this.reasoningEffort = effortOf(params.reasoningEffort);
      }
      return {
        provider: this.provider,
        model: this.model,
        reasoningEffort: this.reasoningEffort ?? null,
        preset: this.currentPreset(params.sessionId),
      };
    }
    this.assertLiveAgent(rec, params.sessionId);
    const current = this.modelSelection(rec);
    const next = { ...current };
    if (typeof params.provider === 'string') next.provider = params.provider;
    if (typeof params.model === 'string') next.model = params.model;
    if (params.reasoningEffort !== undefined) {
      const effort = effortOf(params.reasoningEffort);
      if (effort === undefined) delete next.reasoningEffort;
      else next.reasoningEffort = effort;
    }
    if (next.provider === undefined || next.model === undefined) {
      throw new Error('model selection requires both provider and model');
    }
    const changed = next.provider !== current.provider || next.model !== current.model
      || next.reasoningEffort !== current.reasoningEffort;
    if (changed) {
      await this.ctx.get('llm').resolveCallConfig(next);
      this.assertLiveAgent(rec, params.sessionId);
      rec.handle.agent.model.select(next);
    }
    const applied = this.modelSelection(rec);
    return {
      ...applied,
      reasoningEffort: applied.reasoningEffort ?? null,
      preset: this.currentPreset(params.sessionId),
    };
  }
}
