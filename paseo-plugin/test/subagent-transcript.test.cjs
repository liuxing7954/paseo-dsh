require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { statSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { constants, zstdCompressSync } = require('node:zlib');

const {
  DSH_PROVIDER_ID,
  subagentInfoSchema,
} = require('../shared/subagents-api.ts');
const {
  clearSubagentTranscriptCache,
  decompressConcatZstd,
  findSubagentSessionLogPath,
  formatModelId,
  formatModelName,
  isSubagentTranscriptReadFailure,
  parseSubagentTranscriptText,
  readSubagentTranscript,
  resolveDshHome,
  scanZstdFrames,
} = require('../server/subagent-transcript.ts');
const {
  loadAllSubagentCards,
  loadSingleSubagentCard,
} = require('../server/subagent-cards-db.ts');
const {
  createSubagentCardsService,
} = require('../server/subagent-cards.ts');
const {createTempDb} = require('./helpers/subagent-db-helper.cjs');

function compressFrame(events) {
  const payload = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
  return zstdCompressSync(Buffer.from(payload, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
}

function makeTempDir(t, prefix = 'paseo-subagent-transcript-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    clearSubagentTranscriptCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeSessionFile(dshHome, projectName, subagentId, fileName, content) {
  const dir = path.join(dshHome, 'sessions', projectName, subagentId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, content);
  return filePath;
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('resolves dshHome and keeps full model ids', () => {
  assert.equal(resolveDshHome({ dshHome: '  /custom/dsh  ' }), '/custom/dsh');
  assert.equal(resolveDshHome({ env: { DSH_HOME: '  /env/dsh  ' } }), '/env/dsh');
  assert.equal(resolveDshHome({ env: {} }), path.join(os.homedir(), '.dsh'));

  assert.equal(formatModelName('ai/kimi-k3.2-flash'), 'ai/kimi-k3.2-flash');
  assert.equal(
    formatModelName('router-ccrh-glgtjt/deepseek-v4.1-flash-1214'),
    'router-ccrh-glgtjt/deepseek-v4.1-flash-1214',
  );
  assert.equal(formatModelName('  plain-model  '), 'plain-model');
  assert.equal(formatModelName('   '), '');

  assert.equal(formatModelId('magpie', 'group/flash'), 'magpie/group/flash');
  assert.equal(formatModelId('magpie-responses', 'ai/kimi-k3.2-flash'), 'magpie-responses/ai/kimi-k3.2-flash');
  assert.equal(formatModelId('magpie', 'magpie/group/flash'), 'magpie/group/flash');
  assert.equal(formatModelId('', 'ai/kimi-k3.2-flash'), 'ai/kimi-k3.2-flash');
  assert.equal(formatModelId('magpie', ''), '');
});

test('decompresses concatenated multi-frame zstd logs and ignores trailing torn frame', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const frame1 = compressFrame([
    { type: 'session', seq: 1, time: 1700000001000, data: { id: 'sub-multi' } },
    { type: 'subagent/descriptor', seq: 2, time: 1700000001100, data: { agentModel: 'ai/kimi-k3.2-flash' } },
  ]);
  const frame2 = compressFrame([
    {
      type: 'request/header',
      seq: 3,
      time: 1700000002000,
      data: { header: { config: { model: 'fallback/header-model', reasoningEffort: 'medium' } } },
    },
    {
      type: 'user/message',
      seq: 4,
      time: 1700000002100,
      data: {
        id: 'u1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'First frame question' }],
      },
    },
  ]);
  const frame3 = compressFrame([
    {
      type: 'assistant/message',
      seq: 5,
      time: 1700000003000,
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: 'Hidden reasoning' },
            { type: 'tool-call', name: 'bash', input: { command: 'ls' } },
            { type: 'text', text: 'Answer from frame 3' },
          ],
        },
      },
    },
  ]);
  const frame4 = compressFrame([
    {
      type: 'assistant/message',
      seq: 6,
      time: 1700000004000,
      data: {
        turn: 1,
        step: 2,
        message: {
          content: [{ type: 'text', text: 'Continuation in frame 4' }],
        },
      },
    },
  ]);

  const concat = Buffer.concat([frame1, frame2, frame3, frame4]);
  const scan = scanZstdFrames(concat);
  assert.equal(scan.frames.length, 4);
  assert.equal(scan.tornStart, undefined);

  const torn = frame4.subarray(0, Math.max(1, frame4.length - 30));
  const withTorn = Buffer.concat([frame1, frame2, frame3, torn]);
  const tornScan = scanZstdFrames(withTorn);
  assert.equal(tornScan.frames.length, 3);
  assert.equal(tornScan.tornStart, frame1.length + frame2.length + frame3.length);

  assert.throws(() => scanZstdFrames(Buffer.from('not-a-zstd-stream')));
  assert.equal(decompressConcatZstd(Buffer.from('not-a-zstd-stream')).length, 0);

  writeSessionFile(dshHome, 'proj-a', 'sub-multi', 'session.v4.jsonl.zstd', concat);
  const full = readSubagentTranscript('sub-multi', { dshHome });
  assert.ok(full);
  assert.equal(full.model, 'ai/kimi-k3.2-flash');
  assert.equal(full.reasoningEffort, 'medium');
  assert.equal(full.chat.length, 2);
  assert.equal(full.chat[0].role, 'user');
  assert.equal(full.chat[0].text, 'First frame question');
  assert.equal(full.chat[1].role, 'assistant');
  assert.equal(full.chat[1].text, 'Answer from frame 3\n\nContinuation in frame 4');

  writeSessionFile(dshHome, 'proj-a', 'sub-torn', 'session.v4.jsonl.zstd', withTorn);
  const parsedTorn = readSubagentTranscript('sub-torn', { dshHome });
  assert.ok(parsedTorn);
  assert.equal(parsedTorn.chat.length, 2);
  assert.equal(parsedTorn.chat[1].text, 'Answer from frame 3');
});

test('extracts model fallbacks and latest reasoningEffort', () => {
  const headerFallback = parseSubagentTranscriptText([
    JSON.stringify({
      type: 'request/header',
      data: { header: { config: { model: 'router-x/header-v1', reasoningEffort: 'low' } } },
    }),
    JSON.stringify({
      type: 'request/context',
      data: { model: 'router-y/context-v1' },
    }),
    JSON.stringify({
      type: 'request/header',
      data: { header: { config: { reasoningEffort: 'high' } } },
    }),
  ].join('\n'));
  assert.equal(headerFallback.model, 'router-x/header-v1');
  assert.equal(headerFallback.reasoningEffort, 'high');

  const contextFallback = parseSubagentTranscriptText([
    JSON.stringify({
      type: 'request/context',
      data: { model: 'provider/context-only' },
    }),
    JSON.stringify({
      type: 'session/config',
      data: { reasoningEffort: 'max' },
    }),
  ].join('\n'));
  assert.equal(contextFallback.model, 'provider/context-only');
  assert.equal(contextFallback.reasoningEffort, 'max');

  const unset = parseSubagentTranscriptText(JSON.stringify({
    type: 'request/context',
    data: { model: 'solo-model' },
  }));
  assert.equal(unset.model, 'solo-model');
  assert.equal(unset.reasoningEffort, '');

  // DSH stores provider and model separately; expose the full model id and the sub-agent's label/title.
  const magpie = parseSubagentTranscriptText([
    JSON.stringify({
      type: 'subagent/descriptor',
      data: {
        label: '待命子代理一',
        agentProvider: 'magpie',
        agentModel: 'group/flash',
        agentReasoningEffort: 'max',
      },
    }),
    JSON.stringify({
      type: 'session/title',
      data: { title: '什么都不用做。不要调用任何' },
    }),
    JSON.stringify({
      type: 'request/header',
      data: { header: { config: { provider: 'magpie', model: 'group/flash' } } },
    }),
  ].join('\n'));
  assert.equal(magpie.model, 'magpie/group/flash');
  assert.equal(magpie.reasoningEffort, 'max');
  assert.equal(magpie.label, '待命子代理一');
  assert.equal(magpie.title, '什么都不用做。不要调用任何');

  const headerProvider = parseSubagentTranscriptText(JSON.stringify({
    type: 'request/header',
    data: { header: { config: { provider: 'magpie-responses', model: 'ai/kimi-k3.2-flash', reasoningEffort: 'high' } } },
  }));
  assert.equal(headerProvider.model, 'magpie-responses/ai/kimi-k3.2-flash');
  assert.equal(headerProvider.reasoningEffort, 'high');
});

test('filters injected user messages/blocks, merges turns, and enforces text and count caps', () => {
  const events = [
    {
      type: 'user/message',
      seq: 1,
      time: 1000,
      data: { source: { kind: 'runtime-context' }, role: 'user', content: [{ type: 'text', text: 'drop runtime' }] },
    },
    {
      type: 'user/message',
      seq: 2,
      time: 1001,
      data: { source: { kind: 'skill-catalog' }, role: 'user', content: [{ type: 'text', text: 'drop skill' }] },
    },
    {
      type: 'user/message',
      seq: 3,
      time: 1002,
      data: { source: { kind: 'agent-instructions' }, role: 'user', content: [{ type: 'text', text: 'drop instr' }] },
    },
    {
      type: 'user/message',
      seq: 4,
      time: 1003,
      data: { source: { kind: 'user-approval' }, role: 'user', content: [{ type: 'text', text: 'drop approval' }] },
    },
    {
      type: 'user/message',
      seq: 5,
      time: 1004,
      data: { source: { kind: 'tool-jobs' }, role: 'user', content: [{ type: 'text', text: 'drop tool-jobs' }] },
    },
    {
      type: 'user/message',
      seq: 6,
      time: 1005,
      data: {
        id: 'u-real-1',
        source: { kind: 'user' },
        role: 'user',
        content: [
          { type: 'text', text: '  <system-reminder>ignore me</system-reminder>' },
          { type: 'text', text: 'Task part 1' },
          { type: 'text', text: 'Your final answer is delivered automatically to the parent.' },
        ],
      },
    },
    {
      type: 'user/message',
      seq: 7,
      time: 1006,
      data: {
        id: 'u-real-2',
        source: { kind: 'user' },
        role: 'user',
        content: [{ type: 'text', text: 'Steer part 2' }],
      },
    },
    {
      type: 'assistant/message',
      seq: 8,
      time: 2000,
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: 'Secret thoughts' },
            { type: 'tool-call', name: 'read', input: { file_path: 'a.ts' } },
          ],
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 9,
      time: 2001,
      data: {
        turn: 1,
        step: 2,
        message: {
          content: [
            { type: 'text', text: 'Step 2 reply' },
          ],
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 10,
      time: 2002,
      data: {
        turn: 1,
        step: 3,
        message: {
          content: [
            { type: 'text', text: 'Step 3 reply' },
          ],
        },
      },
    },
    {
      type: 'user/message',
      seq: 11,
      time: 3000,
      data: {
        role: 'user',
        content: 'Follow-up without source',
      },
    },
    {
      type: 'assistant/message',
      seq: 12,
      time: 3001,
      data: {
        turn: 2,
        step: 1,
        message: {
          content: [{ type: 'text', text: 'x'.repeat(25000) }],
        },
      },
    },
  ];

  const parsed = parseSubagentTranscriptText(events.map((e) => JSON.stringify(e)).join('\n'));
  assert.equal(parsed.chat.length, 4);
  assert.deepEqual(parsed.chat.map((c) => c.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(parsed.chat[0].id, 'u-real-1');
  assert.equal(parsed.chat[0].text, 'Task part 1\n\nSteer part 2');
  assert.equal(parsed.chat[0].timestamp, 1006);
  assert.equal(parsed.chat[1].id, 'a-1-2');
  assert.equal(parsed.chat[1].text, 'Step 2 reply\n\nStep 3 reply');
  assert.equal(parsed.chat[1].timestamp, 2002);
  assert.equal(parsed.chat[2].text, 'Follow-up without source');
  assert.equal(parsed.chat[3].text.length, 20000);

  // Multi-turn follow-up delivered via source.kind === "agent-message".
  const relayEvents = [
    {
      type: 'user/message',
      seq: 1,
      time: 1000,
      data: { source: { kind: 'tool-jobs' }, role: 'user', content: [{ type: 'text', text: 'drop tool-jobs' }] },
    },
    {
      type: 'user/message',
      seq: 2,
      time: 1001,
      data: {
        id: 'u-init',
        source: { kind: 'user' },
        role: 'user',
        content: [{ type: 'text', text: 'Initial task' }],
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 2000,
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: 'First reply' }] },
      },
    },
    {
      type: 'user/message',
      seq: 4,
      time: 3000,
      data: {
        id: 'u-relay-2',
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'lead-1' },
        role: 'user',
        content: [
          { type: 'text', text: 'Agent lead sent a message: ' },
          { type: 'text', text: 'Continue and finish verification.' },
          { type: 'text', text: '<system-reminder>ignore</system-reminder>' },
        ],
      },
    },
    {
      type: 'assistant/message',
      seq: 5,
      time: 4000,
      data: {
        turn: 2,
        step: 1,
        message: { content: [{ type: 'text', text: 'Second reply' }] },
      },
    },
  ];
  const relayParsed = parseSubagentTranscriptText(relayEvents.map((e) => JSON.stringify(e)).join('\n'));
  assert.deepEqual(relayParsed.chat.map((c) => c.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(relayParsed.chat[2].text, 'Continue and finish verification.');
  assert.equal(relayParsed.chat[2].text.includes('sent a message:'), false);

  // Single-block agent-message wrapper prefix is stripped inline.
  const singleBlockRelay = parseSubagentTranscriptText(JSON.stringify({
    type: 'user/message',
    seq: 1,
    time: 1000,
    data: {
      id: 'u-inline-relay',
      source: { kind: 'agent-message', form: 'relay' },
      role: 'user',
      content: [{ type: 'text', text: 'Agent planner sent a message: Check edge cases.' }],
    },
  }));
  assert.equal(singleBlockRelay.chat.length, 1);
  assert.equal(singleBlockRelay.chat[0].role, 'user');
  assert.equal(singleBlockRelay.chat[0].text, 'Check edge cases.');

  // Verify 200-turn cap retains the latest 200 entries.
  const many = [];
  for (let i = 1; i <= 110; i += 1) {
    many.push(JSON.stringify({
      type: 'user/message',
      seq: i * 2 - 1,
      data: { id: `u-${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `q${i}` }] },
    }));
    many.push(JSON.stringify({
      type: 'assistant/message',
      seq: i * 2,
      data: { turn: i, step: 1, message: { content: [{ type: 'text', text: `a${i}` }] } },
    }));
  }
  const capped = parseSubagentTranscriptText(many.join('\n'));
  assert.equal(capped.chat.length, 200);
  assert.equal(capped.chat[0].text, 'q11');
  assert.equal(capped.chat[199].text, 'a110');
});

test('caches transcripts by mtime and size, selects highest version, and refreshes on change', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  // Version priority: highest .zstd wins when v4 is absent.
  writeSessionFile(dshHome, 'proj-1', 'sub-ver', 'session.v2.jsonl', '{"type":"request/context","data":{"model":"m/v2"}}\n');
  writeSessionFile(dshHome, 'proj-1', 'sub-ver', 'session.v3.jsonl.zstd', compressFrame([
    { type: 'request/context', data: { model: 'm/v3' } },
  ]));
  const picked = findSubagentSessionLogPath('sub-ver', { dshHome });
  assert.ok(picked);
  assert.equal(path.basename(picked), 'session.v3.jsonl.zstd');

  const logPath = writeSessionFile(dshHome, 'proj-1', 'sub-cache', 'session.v4.jsonl.zstd', compressFrame([
    { type: 'subagent/descriptor', data: { agentModel: 'ai/model-one' } },
    { type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } },
  ]));
  const first = readSubagentTranscript('sub-cache', { dshHome });
  assert.ok(first);
  assert.equal(first.model, 'ai/model-one');
  // Cached transcript snapshots are frozen read-only data.
  assert.equal(Object.isFrozen(first.chat), true);
  assert.equal(Object.isFrozen(first), true);

  const cached = readSubagentTranscript('sub-cache', { dshHome });
  assert.ok(cached);
  assert.equal(cached, first);
  assert.equal(cached.chat.length, 1);
  assert.equal(cached.model, 'ai/model-one');

  // Rewrite with different content & size (atomic replace changes the inode).
  const updated = compressFrame([
    { type: 'subagent/descriptor', data: { agentModel: 'ai/model-two' } },
    { type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'updated prompt text' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'updated answer' }] } } },
  ]);
  const updatedTmp = `${logPath}.updated`;
  fs.writeFileSync(updatedTmp, updated);
  fs.renameSync(updatedTmp, logPath);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(logPath, future, future);

  const refreshed = readSubagentTranscript('sub-cache', { dshHome });
  assert.ok(refreshed);
  assert.equal(refreshed.model, 'ai/model-two');
  assert.equal(refreshed.chat.length, 2);
  assert.equal(refreshed.chat[1].text, 'updated answer');

  // In-place rewrite (same inode, grown): the stale incremental offset lands mid-stream, so the
  // reader must drop its state and reread from byte 0 instead of serving the stale cache forever.
  const inPlace = compressFrame([
    { type: 'subagent/descriptor', data: { agentModel: 'ai/model-three' } },
    { type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'in-place prompt' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'in-place first answer' }] } } },
    { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'in-place second answer' }] } } },
  ]);
  assert.ok(inPlace.length > updated.length, 'in-place rewrite must be longer than the cached offset');
  const inodeBefore = statSync(logPath).ino;
  fs.writeFileSync(logPath, inPlace);
  assert.equal(statSync(logPath).ino, inodeBefore, 'writeFileSync must keep the inode for this regression');
  const grown = readSubagentTranscript('sub-cache', { dshHome });
  assert.ok(grown);
  assert.equal(grown.model, 'ai/model-three');
  assert.equal(grown.chat.length, 2);
  assert.equal(grown.chat[0].text, 'in-place prompt');
  assert.equal(grown.chat[1].text, 'in-place first answer\n\nin-place second answer');
});

test('integrates transcript data with SQLite loader, fallback, and SubagentCardIndex upsert preservation', async (t) => {
  const { db, dbPath, insertScope, insertRow, insertTextChunk } = createTempDb(t);
  const dshHome = makeTempDir(t, 'paseo-subagent-dsh-home-');
  clearSubagentTranscriptCache();

  // Child 1: has DSH transcript log (overrides lastOutput, activity, model, reasoningEffort, chat).
  const scope1 = insertScope({
    agentId: 'root-int',
    subagentId: 'child-with-log',
    descriptor: {
      id: 'child-with-log',
      parentAgentId: 'root-int',
      provider: DSH_PROVIDER_ID,
      title: 'With log',
      status: 'completed',
      updatedAt: '2026-12-25T00:00:01.000Z',
    },
  });
  insertRow({
    scopeId: scope1,
    seqEnd: 1,
    item: { type: 'assistant_message', id: 'm-db', text: 'Stale DB text' },
  });
  writeSessionFile(dshHome, 'proj-int', 'child-with-log', 'session.v4.jsonl.zstd', Buffer.concat([
    compressFrame([
      { type: 'subagent/descriptor', data: { agentModel: 'ai/kimi-k3.2-flash' } },
      { type: 'request/header', data: { header: { config: { reasoningEffort: 'high' } } } },
    ]),
    compressFrame([
      { type: 'user/message', time: 1700000001000, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check logs' }] } },
      { type: 'assistant/message', time: 1700000002000, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Clean final reply from zstd' }] } } },
    ]),
  ]));

  // Child 2: no DSH log (falls back to SQLite pure text chat without adding user_message to entries).
  const scope2 = insertScope({
    agentId: 'root-int',
    subagentId: 'child-no-log',
    descriptor: {
      id: 'child-no-log',
      parentAgentId: 'root-int',
      provider: DSH_PROVIDER_ID,
      title: 'Fallback child',
      status: 'completed',
      updatedAt: '2026-12-25T00:00:02.000Z',
    },
  });
  insertRow({
    scopeId: scope2,
    seqStart: 1,
    seqEnd: 1,
    item: { type: 'user_message', id: 'u-sql', text: '' },
    timestamp: 1700000010000,
  });
  insertTextChunk({ scopeId: scope2, seqStart: 1, seq: 0, text: 'Fallback user prompt' });
  insertRow({
    scopeId: scope2,
    seqStart: 2,
    seqEnd: 2,
    item: { type: 'reasoning', id: 'r-sql', text: 'Must not appear in chat' },
  });
  insertRow({
    scopeId: scope2,
    seqStart: 3,
    seqEnd: 3,
    item: { type: 'assistant_message', id: 'a-sql', text: 'Fallback assistant answer' },
    timestamp: 1700000011000,
  });

  const all = loadAllSubagentCards(dbPath, DSH_PROVIDER_ID, { dshHome });
  assert.equal(all.length, 2);
  for (const card of all) {
    assert.equal(subagentInfoSchema.safeParse(card).success, true);
  }

  const withLog = loadSingleSubagentCard(dbPath, 'root-int', 'child-with-log', DSH_PROVIDER_ID, { dshHome });
  assert.ok(withLog);
  assert.equal(withLog.model, 'ai/kimi-k3.2-flash');
  assert.equal(withLog.reasoningEffort, 'high');
  assert.equal(withLog.chat.length, 2);
  assert.equal(withLog.lastOutput, 'Clean final reply from zstd');
  assert.equal(withLog.activity, 'Clean final reply from zstd');

  const noLog = loadSingleSubagentCard(dbPath, 'root-int', 'child-no-log', DSH_PROVIDER_ID, { dshHome });
  assert.ok(noLog);
  assert.equal(noLog.model, '');
  assert.equal(noLog.reasoningEffort, '');
  assert.deepEqual(noLog.entries.map((e) => e.kind), ['reasoning', 'message']);
  assert.deepEqual(noLog.chat.map((c) => c.role), ['user', 'assistant']);
  assert.equal(noLog.chat[0].text, 'Fallback user prompt');
  assert.equal(noLog.chat[1].text, 'Fallback assistant answer');
  assert.equal(noLog.lastOutput, 'Fallback assistant answer');

  // Child 3: descriptor lacks title/description (reused child); the DSH transcript's label, session title
  // and full provider/model id fill the card and panel header without falling back to the UUID.
  const scope3 = insertScope({
    agentId: 'root-int',
    subagentId: 'child-with-label',
    descriptor: {
      id: 'child-with-label',
      parentAgentId: 'root-int',
      provider: DSH_PROVIDER_ID,
      title: null,
      description: null,
      status: 'completed',
      updatedAt: '2026-12-25T00:00:03.000Z',
    },
  });
  assert.ok(scope3);
  writeSessionFile(dshHome, 'proj-int', 'child-with-label', 'session.v4.jsonl.zstd', compressFrame([
    {
      type: 'subagent/descriptor',
      data: {
        label: '待命子代理一',
        agentProvider: 'magpie',
        agentModel: 'group/flash',
        agentReasoningEffort: 'max',
      },
    },
    { type: 'session/title', data: { title: '什么都不用做。不要调用任何' } },
  ]));
  const labeled = loadSingleSubagentCard(dbPath, 'root-int', 'child-with-label', DSH_PROVIDER_ID, { dshHome });
  assert.ok(labeled);
  assert.equal(labeled.title, '待命子代理一');
  assert.equal(labeled.model, 'magpie/group/flash');
  assert.equal(labeled.reasoningEffort, 'max');

  // SubagentCardIndex upsert reloads the DB card while preserving transcript-derived fields.
  const service = createSubagentCardsService({ dbPath, dshHome, pollMs: 60_000, debounceMs: 500 });
  t.after(() => service.dispose());
  service.refreshAll(false);

  const events = [];
  const detach = service.subscribe((ev) => events.push(ev));
  t.after(detach);
  await flushMicrotasks();

  // Make the DB descriptor differ from the cached card so the reload broadcasts an upsert.
  db.prepare("UPDATE timeline_scopes SET descriptor = json_set(descriptor, '$.updatedAt', '2026-12-25T00:01:00.000Z') WHERE id = ?").run(scope1);

  service.handleEvent({
    type: 'agent.provider_subagents.update',
    payload: {
      kind: 'upsert',
      subagent: {
        id: 'child-with-log',
        parentAgentId: 'root-int',
        provider: DSH_PROVIDER_ID,
        title: 'Updated live title',
        description: null,
        status: 'running',
        toolCallId: null,
        createdAt: null,
        updatedAt: '2026-12-25T00:01:00.000Z',
      },
    },
  });

  await waitFor(() => events.some((e) => e.type === 'upsert' && e.item.subagentId === 'child-with-log'));
  const upsertEvent = events.find((e) => e.type === 'upsert' && e.item.subagentId === 'child-with-log');
  assert.ok(upsertEvent);
  assert.equal(subagentInfoSchema.safeParse(upsertEvent.item).success, true);
  assert.equal(upsertEvent.item.title, 'With log');
  assert.equal(upsertEvent.item.status, 'completed');
  assert.equal(upsertEvent.item.updatedAt, '2026-12-25T00:01:00.000Z');
  assert.equal(upsertEvent.item.model, 'ai/kimi-k3.2-flash');
  assert.equal(upsertEvent.item.reasoningEffort, 'high');
  assert.equal(upsertEvent.item.chat.length, 2);

  detach();
  service.dispose();
});

test('H5: incrementally parses JSONL transcripts only after complete lines and returns frozen results', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const firstLine = JSON.stringify({
    type: 'user/message',
    data: {
      id: 'u-h5-1',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'First line without newline' }],
    },
  });
  const logPath = writeSessionFile(dshHome, 'proj-h5', 'sub-jsonl-h5', 'session.v4.jsonl', firstLine);

  const pending = readSubagentTranscript('sub-jsonl-h5', { dshHome });
  assert.ok(pending);
  assert.equal(isSubagentTranscriptReadFailure(pending), false);
  assert.equal(pending.chat.length, 0);

  const secondLine = JSON.stringify({
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { content: [{ type: 'text', text: 'Second line answer' }] },
    },
  });
  fs.appendFileSync(logPath, `\n${secondLine}\n`);

  const parsed = readSubagentTranscript('sub-jsonl-h5', { dshHome });
  assert.ok(parsed);
  assert.equal(isSubagentTranscriptReadFailure(parsed), false);
  assert.equal(parsed.chat.length, 2);
  assert.equal(parsed.chat[0].text, 'First line without newline');
  assert.equal(parsed.chat[1].text, 'Second line answer');
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.chat), true);
});

test('H5: incrementally reads appended zstd frames as a new frozen snapshot', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const logPath = writeSessionFile(dshHome, 'proj-h5z', 'sub-zstd-h5', 'session.v4.jsonl.zstd', Buffer.concat([
    compressFrame([
      { type: 'subagent/descriptor', data: { agentModel: 'ai/model-z1' } },
    ]),
    compressFrame([
      { type: 'user/message', data: { id: 'u-z1', source: { kind: 'user' }, content: [{ type: 'text', text: 'zstd first question' }] } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'zstd first answer' }] } } },
    ]),
  ]));

  const first = readSubagentTranscript('sub-zstd-h5', { dshHome });
  assert.ok(first);
  assert.equal(isSubagentTranscriptReadFailure(first), false);
  assert.equal(first.chat.length, 2);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.chat), true);

  const thirdFrame = compressFrame([
    {
      type: 'assistant/message',
      data: {
        turn: 2,
        step: 1,
        message: { content: [{ type: 'text', text: 'third frame reply' }] },
      },
    },
  ]);
  fs.appendFileSync(logPath, thirdFrame);

  const second = readSubagentTranscript('sub-zstd-h5', { dshHome });
  assert.ok(second);
  assert.equal(isSubagentTranscriptReadFailure(second), false);
  assert.notEqual(second, first);
  assert.equal(second.chat.length, 3);
  assert.equal(second.chat[2].text, 'third frame reply');
  assert.equal(Object.isFrozen(second), true);
  assert.equal(Object.isFrozen(second.chat), true);
});

test('H5: returns a transcript object instead of throwing when the log is truncated', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const lines = [];
  for (let i = 1; i <= 40; i += 1) {
    lines.push(JSON.stringify({
      type: 'user/message',
      data: {
        id: `u-trunc-${i}`,
        source: { kind: 'user' },
        content: [{ type: 'text', text: `message ${i} ${'x'.repeat(100)}` }],
      },
    }));
  }
  const logPath = writeSessionFile(
    dshHome,
    'proj-trunc',
    'sub-trunc-h5',
    'session.v4.jsonl',
    `${lines.join('\n')}\n`,
  );

  const first = readSubagentTranscript('sub-trunc-h5', { dshHome });
  assert.ok(first);
  assert.equal(isSubagentTranscriptReadFailure(first), false);
  assert.ok(first.chat.length >= 1);

  fs.truncateSync(logPath, 10);
  let second;
  assert.doesNotThrow(() => {
    second = readSubagentTranscript('sub-trunc-h5', { dshHome });
  });
  assert.ok(second);
  assert.equal(isSubagentTranscriptReadFailure(second), false);
});

test('H5: clears large cached transcripts and keeps reading under the byte budget', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const bigText = 'b'.repeat(2_000_000);
  const logPath = writeSessionFile(
    dshHome,
    'proj-big',
    'sub-big-h5',
    'session.v4.jsonl',
    `${JSON.stringify({
      type: 'user/message',
      data: {
        id: 'u-big',
        source: { kind: 'user' },
        content: [{ type: 'text', text: bigText }],
      },
    })}\n`,
  );
  assert.ok(fs.statSync(logPath).size > 2_000_000);

  const first = readSubagentTranscript('sub-big-h5', { dshHome });
  assert.ok(first);
  assert.equal(isSubagentTranscriptReadFailure(first), false);
  assert.equal(first.chat.length, 1);
  assert.equal(first.chat[0].text.length, 20000);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.chat), true);

  clearSubagentTranscriptCache();
  const second = readSubagentTranscript('sub-big-h5', { dshHome });
  assert.ok(second);
  assert.equal(isSubagentTranscriptReadFailure(second), false);
  assert.notEqual(second, first);
  assert.equal(second.chat.length, 1);
  assert.equal(second.chat[0].text.length, 20000);
  assert.equal(second.chat[0].text, first.chat[0].text);
});

test('scans and skips zstd skippable frames', () => {
  const frame = compressFrame([
    {
      type: 'user/message',
      data: {
        id: 'u-skip',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Visible after skippable frame' }],
      },
    },
  ]);
  const payload = Buffer.from('skip', 'utf8');
  const skippable = Buffer.alloc(8 + payload.length);
  skippable.writeUInt32LE(0x184d2a50, 0);
  skippable.writeUInt32LE(payload.length, 4);
  payload.copy(skippable, 8);

  const concat = Buffer.concat([skippable, frame]);
  const scan = scanZstdFrames(concat);
  assert.equal(scan.frames.length, 2);
  assert.equal(scan.frames[0].skippable, true);
  assert.equal(scan.tornStart, undefined);

  const parsed = parseSubagentTranscriptText(decompressConcatZstd(concat).toString('utf8'));
  assert.equal(parsed.chat.length, 1);
  assert.equal(parsed.chat[0].text, 'Visible after skippable frame');
});

test('invalidates cache on same-size in-place rewrite when mtime changes', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const lineOne = `${JSON.stringify({ type: 'request/context', data: { model: 'm/one' } })}\n`;
  const lineTwo = `${JSON.stringify({ type: 'request/context', data: { model: 'm/two' } })}\n`;
  assert.equal(Buffer.byteLength(lineOne), Buffer.byteLength(lineTwo));

  const logPath = writeSessionFile(dshHome, 'proj-same-size', 'sub-same-size', 'session.v4.jsonl', lineOne);
  const first = readSubagentTranscript('sub-same-size', { dshHome });
  assert.ok(first);
  assert.equal(first.model, 'm/one');

  fs.writeFileSync(logPath, lineTwo);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(logPath, future, future);

  const second = readSubagentTranscript('sub-same-size', { dshHome });
  assert.ok(second);
  assert.equal(second.model, 'm/two');
});

test('StringDecoder preserves multi-byte UTF-8 characters split across JSONL chunks', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const line = `${JSON.stringify({
    type: 'user/message',
    data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '你好👋' }] },
  })}\n`;
  const fullBuf = Buffer.from(line, 'utf8');
  const emojiOffset = fullBuf.indexOf(Buffer.from('👋', 'utf8'));
  assert.ok(emojiOffset > 0);
  const cut = emojiOffset + 2;

  const logPath = writeSessionFile(dshHome, 'proj-utf8', 'sub-utf8-split', 'session.v4.jsonl', fullBuf.subarray(0, cut));
  const first = readSubagentTranscript('sub-utf8-split', { dshHome });
  assert.ok(first);
  assert.equal(first.chat.length, 0);

  fs.appendFileSync(logPath, fullBuf.subarray(cut));
  const second = readSubagentTranscript('sub-utf8-split', { dshHome });
  assert.ok(second);
  assert.equal(second.chat.length, 1);
  assert.equal(second.chat[0].text, '你好👋');
  assert.equal(second.chat[0].text.includes('\uFFFD'), false);
});

test('keeps earlier decompressed zstd frames when a later frame fails to decompress', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const logPath = writeSessionFile(dshHome, 'proj-zstd-corrupt', 'sub-zstd-corrupt', 'session.v4.jsonl.zstd', Buffer.concat([
    compressFrame([
      { type: 'user/message', data: { id: 'u-a', source: { kind: 'user' }, content: [{ type: 'text', text: 'frame A question' }] } },
    ]),
    compressFrame([
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'frame B answer' }] } } },
    ]),
  ]));
  const first = readSubagentTranscript('sub-zstd-corrupt', { dshHome });
  assert.ok(first);
  assert.equal(first.chat.length, 2);

  const frameC = compressFrame([
    { type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'frame C answer' }] } } },
  ]);
  // Valid frame/block structure so scanZstdFrames accepts it, but corrupted payload/checksum bytes
  // so zstdDecompressSync fails on this single frame.
  const corruptFrame = compressFrame([
    { type: 'assistant/message', data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'corrupted frame payload should never appear' }] } } },
  ]);
  corruptFrame[corruptFrame.length - 6] ^= 0xff;
  corruptFrame[corruptFrame.length - 7] ^= 0xff;
  fs.appendFileSync(logPath, Buffer.concat([frameC, corruptFrame]));

  let third;
  assert.doesNotThrow(() => {
    third = readSubagentTranscript('sub-zstd-corrupt', { dshHome });
  });
  assert.ok(third);
  assert.equal(isSubagentTranscriptReadFailure(third), false);
  assert.equal(third.chat.some((turn) => turn.text.includes('frame C answer')), true);
  assert.equal(third.chat.some((turn) => turn.text.includes('corrupted frame payload')), false);
});

test('resets transcript cache and accumulator when JSONL file is truncated to zero', (t) => {
  const dshHome = makeTempDir(t);
  clearSubagentTranscriptCache();

  const initial = [
    JSON.stringify({ type: 'user/message', data: { id: 'u-t1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first q' }] } }),
    JSON.stringify({ type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'first a' }] } } }),
  ].join('\n') + '\n';
  const logPath = writeSessionFile(dshHome, 'proj-trunc0', 'sub-trunc-zero', 'session.v4.jsonl', initial);

  const first = readSubagentTranscript('sub-trunc-zero', { dshHome });
  assert.ok(first);
  assert.equal(first.chat.length, 2);

  fs.truncateSync(logPath, 0);
  const afterTruncate = readSubagentTranscript('sub-trunc-zero', { dshHome });
  assert.ok(afterTruncate);
  assert.equal(afterTruncate.chat.length, 0);

  fs.appendFileSync(logPath, `${JSON.stringify({
    type: 'user/message',
    data: { id: 'u-t2', source: { kind: 'user' }, content: [{ type: 'text', text: 'after truncate' }] },
  })}\n`);
  const afterAppend = readSubagentTranscript('sub-trunc-zero', { dshHome });
  assert.ok(afterAppend);
  assert.equal(afterAppend.chat.length, 1);
  assert.equal(afterAppend.chat[0].text, 'after truncate');
});
