require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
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

function createTempDb(t) {
  const dir = makeTempDir(t, 'paseo-subagent-transcript-db-');
  const dbPath = path.join(dir, 'paseo.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE timeline_scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      subagent_id TEXT,
      descriptor TEXT,
      child_retired INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE timeline_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_id INTEGER NOT NULL,
      seq_start INTEGER NOT NULL DEFAULT 0,
      seq_end INTEGER NOT NULL,
      item_type TEXT,
      row TEXT,
      retired_by INTEGER
    );
    CREATE TABLE timeline_text (
      scope_id INTEGER NOT NULL,
      seq_start INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      text_json TEXT NOT NULL,
      PRIMARY KEY (scope_id, seq_start, seq)
    );
  `);

  t.after(() => {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  });

  const insertScope = ({ agentId, subagentId, descriptor }) => Number(
    db.prepare(
      'INSERT INTO timeline_scopes (agent_id, subagent_id, descriptor, child_retired) VALUES (?, ?, ?, 0)',
    ).run(agentId, subagentId, JSON.stringify(descriptor)).lastInsertRowid,
  );

  const insertRow = ({ scopeId, seqStart, seqEnd, item, timestamp = '2026-12-25T00:00:00.000Z' }) => {
    db.prepare(
      'INSERT INTO timeline_rows (scope_id, seq_start, seq_end, item_type, row, retired_by) VALUES (?, ?, ?, ?, ?, NULL)',
    ).run(scopeId, seqStart ?? seqEnd, seqEnd, item.type ?? null, JSON.stringify({ item, timestamp }));
  };

  const insertTextChunk = ({ scopeId, seqStart, seq, text }) => {
    db.prepare(
      'INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)',
    ).run(scopeId, seqStart, seq, JSON.stringify(text));
  };

  return { dir, dbPath, db, insertScope, insertRow, insertTextChunk };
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
  assert.equal(full.liveReply, '');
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
  // Mutating caller copy must not pollute the cache.
  first.chat.push({ id: 'mut', role: 'assistant', text: 'mutated' });

  const cached = readSubagentTranscript('sub-cache', { dshHome });
  assert.ok(cached);
  assert.equal(cached.chat.length, 1);
  assert.equal(cached.model, 'ai/model-one');

  // Rewrite with different content & size (and bump mtime explicitly to be filesystem-safe).
  const updated = compressFrame([
    { type: 'subagent/descriptor', data: { agentModel: 'ai/model-two' } },
    { type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'updated prompt text' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'updated answer' }] } } },
  ]);
  fs.writeFileSync(logPath, updated);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(logPath, future, future);

  const refreshed = readSubagentTranscript('sub-cache', { dshHome });
  assert.ok(refreshed);
  assert.equal(refreshed.model, 'ai/model-two');
  assert.equal(refreshed.chat.length, 2);
  assert.equal(refreshed.chat[1].text, 'updated answer');
});

test('integrates transcript data with SQLite loader, fallback, and SubagentCardIndex upsert preservation', (t) => {
  const { dbPath, insertScope, insertRow, insertTextChunk } = createTempDb(t);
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
  assert.equal(withLog.liveReply, '');
  assert.equal(withLog.chat.length, 2);
  assert.equal(withLog.lastOutput, 'Clean final reply from zstd');
  assert.equal(withLog.activity, 'Clean final reply from zstd');

  const noLog = loadSingleSubagentCard(dbPath, 'root-int', 'child-no-log', DSH_PROVIDER_ID, { dshHome });
  assert.ok(noLog);
  assert.equal(noLog.model, '');
  assert.equal(noLog.reasoningEffort, '');
  assert.equal(noLog.liveReply, '');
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

  // SubagentCardIndex upsert preserves model/reasoningEffort/chat/liveReply before debounced DB reload.
  const service = createSubagentCardsService({ dbPath, dshHome, pollMs: 60_000, debounceMs: 500 });
  t.after(() => service.dispose());
  service.refreshAll(false);

  const events = [];
  const detach = service.subscribe((ev) => events.push(ev));
  t.after(detach);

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

  const upsertEvent = events.find((e) => e.type === 'upsert' && e.item.subagentId === 'child-with-log');
  assert.ok(upsertEvent);
  assert.equal(subagentInfoSchema.safeParse(upsertEvent.item).success, true);
  assert.equal(upsertEvent.item.title, 'Updated live title');
  assert.equal(upsertEvent.item.model, 'ai/kimi-k3.2-flash');
  assert.equal(upsertEvent.item.reasoningEffort, 'high');
  assert.equal(upsertEvent.item.chat.length, 2);
  assert.equal(upsertEvent.item.liveReply, '');
});
