require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

const {
  DSH_PROVIDER_ID,
  subagentCardsSnapshotRpc,
  subagentCardsSubscription,
} = require('../shared/subagents-api.ts');
const {
  dedupeSnapshotText,
  loadAllSubagentCards,
  loadDeltaSubagentCards,
  loadSingleSubagentCard,
  mapSubagentStatus,
  resolvePaseoDbPath,
  summarizeToolCall,
} = require('../server/subagent-cards-db.ts');
const {
  createSubagentCardsService,
  registerSubagentCards,
} = require('../server/subagent-cards.ts');

function createTempDb(t, { withChildRetired = true, withTimelineText = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-subagent-cards-'));
  const dbPath = path.join(dir, 'paseo.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE timeline_scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      subagent_id TEXT,
      descriptor TEXT${withChildRetired ? ',\n      child_retired INTEGER NOT NULL DEFAULT 0' : ''}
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
    CREATE INDEX idx_timeline_rows_scope ON timeline_rows(scope_id, seq_end);
    ${withTimelineText ? `
    CREATE TABLE timeline_text (
      scope_id INTEGER NOT NULL,
      seq_start INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      text_json TEXT NOT NULL,
      PRIMARY KEY (scope_id, seq_start, seq)
    );` : ''}
  `);

  t.after(() => {
    try {
      db.close();
    } catch {
      // Already closed by test.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const insertScope = ({ agentId, subagentId, descriptor, childRetired = 0 }) => {
    if (withChildRetired) {
      return Number(
        db.prepare(
          'INSERT INTO timeline_scopes (agent_id, subagent_id, descriptor, child_retired) VALUES (?, ?, ?, ?)',
        ).run(agentId, subagentId, JSON.stringify(descriptor), childRetired).lastInsertRowid,
      );
    }
    return Number(
      db.prepare(
        'INSERT INTO timeline_scopes (agent_id, subagent_id, descriptor) VALUES (?, ?, ?)',
      ).run(agentId, subagentId, JSON.stringify(descriptor)).lastInsertRowid,
    );
  };

  const insertRow = ({ scopeId, seqStart, seqEnd, item, timestamp = '2026-12-24T10:00:00.000Z', retiredBy = null }) => {
    const start = seqStart ?? seqEnd;
    db.prepare(
      'INSERT INTO timeline_rows (scope_id, seq_start, seq_end, item_type, row, retired_by) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(scopeId, start, seqEnd, item.type ?? null, JSON.stringify({ item, timestamp }), retiredBy);
  };

  const insertTextChunk = ({ scopeId, seqStart, seq, text }) => {
    db.prepare(
      'INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)',
    ).run(scopeId, seqStart, seq, JSON.stringify(text));
  };

  return { dir, dbPath, db, insertScope, insertRow, insertTextChunk };
}

function createMockServer() {
  const handlers = new Map();
  return {
    handlers,
    handle(contract, handler) {
      handlers.set(contract.name, handler);
    },
  };
}

function createFakePaseo() {
  let lastObserver = null;
  let observedEvents = null;
  let released = 0;
  let unsubscribed = 0;

  const paseo = {
    observeEvents(events) {
      observedEvents = events;
      return {
        subscribe(observer) {
          lastObserver = observer;
          return () => {
            unsubscribed += 1;
          };
        },
        async release() {
          released += 1;
        },
      };
    },
  };

  return {
    paseo,
    emit(message) {
      assert.ok(lastObserver, 'expected observeEvents subscriber to be attached');
      lastObserver.update(message);
    },
    get observedEvents() {
      return observedEvents;
    },
    get released() {
      return released;
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('full snapshot filters to DSH provider and maps nested subagent fields accurately', (t) => {
  const { dbPath, insertScope, insertRow } = createTempDb(t);

  const missingDb = resolvePaseoDbPath({ PASEO_HOME: path.join(os.tmpdir(), 'nonexistent-paseo-home-xyz') });
  assert.deepEqual(loadAllSubagentCards(missingDb), []);
  assert.equal(loadSingleSubagentCard(missingDb, 'a', 'b'), null);

  // Root DSH child
  const scope1 = insertScope({
    agentId: 'root-agent-1',
    subagentId: 'child-1',
    descriptor: {
      id: 'child-1',
      parentAgentId: 'root-agent-1',
      provider: DSH_PROVIDER_ID,
      title: 'Audit backend',
      description: 'Check SQLite queries',
      status: 'running',
      toolCallId: 'call-1',
      createdAt: '2026-12-24T10:00:00.000Z',
      updatedAt: '2026-12-24T10:01:00.000Z',
    },
  });
  insertRow({
    scopeId: scope1,
    seqEnd: 1,
    item: { type: 'assistant_message', id: 'm1', text: 'Starting audit...' },
    timestamp: 1700000001000,
  });
  insertRow({
    scopeId: scope1,
    seqEnd: 2,
    item: {
      type: 'tool_call',
      callId: 't1',
      name: 'bash',
      status: 'running',
      detail: { type: 'shell', command: 'npm test\nsecond line' },
    },
    timestamp: '2026-12-24T10:00:05.000Z',
  });

  // Nested DSH child (has parentSubagentId, still anchored to root parentAgentId)
  const scope2 = insertScope({
    agentId: 'root-agent-1',
    subagentId: 'grandchild-1',
    descriptor: {
      id: 'grandchild-1',
      parentAgentId: 'root-agent-1',
      parentSubagentId: 'child-1',
      provider: DSH_PROVIDER_ID,
      title: '',
      description: 'Verify schema fallback',
      status: 'completed',
      toolCallId: 'call-nested',
      createdAt: '2026-12-24T10:02:00.000Z',
      updatedAt: '2026-12-24T10:03:00.000Z',
    },
  });
  insertRow({
    scopeId: scope2,
    seqEnd: 1,
    item: { type: 'assistant_message', id: 'm2', text: 'All checks   passed\non first run' },
    timestamp: '2026-12-24T10:02:30.000Z',
  });

  // Non-DSH provider child (must be ignored)
  insertScope({
    agentId: 'root-agent-1',
    subagentId: 'codex-child',
    descriptor: {
      id: 'codex-child',
      parentAgentId: 'root-agent-1',
      provider: 'codex',
      title: 'Other provider',
      status: 'running',
    },
  });

  // Parent scope without subagent_id (must be ignored)
  insertScope({
    agentId: 'root-agent-1',
    subagentId: null,
    descriptor: { provider: DSH_PROVIDER_ID, title: 'Parent' },
  });

  const cards = loadAllSubagentCards(dbPath);
  assert.equal(cards.length, 2);

  const byId = new Map(cards.map((card) => [card.subagentId, card]));
  const first = byId.get('child-1');
  assert.equal(first.parentAgentId, 'root-agent-1');
  assert.equal(first.toolCallId, 'call-1');
  assert.equal(first.title, 'Audit backend');
  assert.equal(first.description, 'Check SQLite queries');
  assert.equal(first.status, 'running');
  assert.equal(first.toolCount, 1);
  assert.equal(first.activity, 'bash: npm test second line');
  assert.equal(first.lastOutput, 'Starting audit...');
  assert.equal(first.entries.length, 2);
  assert.equal(first.entries[0].timestamp, 1700000001000);
  assert.equal(first.entries[1].timestamp, Date.parse('2026-12-24T10:00:05.000Z'));

  const nested = byId.get('grandchild-1');
  assert.equal(nested.parentAgentId, 'root-agent-1');
  assert.equal(nested.title, 'Verify schema fallback');
  assert.equal(nested.toolCallId, 'call-nested');
  assert.equal(nested.status, 'completed');
  assert.equal(nested.toolCount, 0);
  assert.equal(nested.activity, 'All checks passed on first run');
  assert.equal(nested.lastOutput, 'All checks   passed\non first run');

  assert.equal(
    summarizeToolCall({ name: 'read', detail: { type: 'read', file_path: 'src/a.ts' } }),
    'read: src/a.ts',
  );
  assert.equal(
    summarizeToolCall({ name: 'grep', detail: { type: 'search', pattern: 'foo' } }),
    'grep: foo',
  );
  assert.equal(
    summarizeToolCall({ name: 'fetch', detail: { type: 'fetch', url: 'https://example.com' } }),
    'fetch: https://example.com',
  );
  assert.equal(
    summarizeToolCall({ name: 'subagent', detail: { type: 'sub_agent', description: 'Run child' } }),
    'subagent: Run child',
  );
  assert.equal(
    summarizeToolCall({ name: 'custom', detail: { type: 'unknown', input: { prompt: 'Line 1\nLine 2' } } }),
    'custom: Line 1',
  );
  assert.equal(
    summarizeToolCall({ name: 'bash', detail: { type: 'shell', command: 'python3 -c "\nprint(\'hi\')\n"' } }),
    'bash: python3 -c " print(\'hi\') "',
  );
  assert.equal(
    summarizeToolCall({ name: 'bash', detail: { type: 'shell', command: '   \n  ' } }),
    'bash',
  );
  const longCmd = `echo ${'x'.repeat(300)}`;
  const longSummary = summarizeToolCall({ name: 'bash', detail: { type: 'shell', command: longCmd } });
  assert.equal(longSummary.startsWith('bash: echo '), true);
  assert.equal(longSummary.length, 'bash: '.length + 140);
  assert.equal(longSummary.endsWith('…'), true);
});

test('reads chunked timeline_text, falls back cleanly, dedupes snapshot repeats, and honors messageId', (t) => {
  const { dbPath, insertScope, insertRow, insertTextChunk } = createTempDb(t, { withTimelineText: true });
  const scopeId = insertScope({
    agentId: 'root-text',
    subagentId: 'child-text',
    descriptor: { provider: DSH_PROVIDER_ID, title: 'Chunked child', status: 'completed' },
  });

  // Assistant message with empty row.item.text, real text split across timeline_text chunks, and messageId dedupe.
  const para = 'This is a long repeated paragraph returned from the real snapshot store.';
  insertRow({
    scopeId,
    seqStart: 10,
    seqEnd: 12,
    item: { type: 'assistant_message', text: '', messageId: 'assistant:1:3' },
  });
  insertTextChunk({ scopeId, seqStart: 10, seq: 1, text: `${para}\n\n` });
  insertTextChunk({ scopeId, seqStart: 10, seq: 2, text: para });
  // Duplicate snapshot update with the same messageId must replace in place.
  insertRow({
    scopeId,
    seqStart: 10,
    seqEnd: 13,
    item: { type: 'assistant_message', text: '', messageId: 'assistant:1:3' },
  });

  // Reasoning with chunks in timeline_text.
  insertRow({
    scopeId,
    seqStart: 20,
    seqEnd: 21,
    item: { type: 'reasoning', text: '', messageId: 'reasoning:1:1' },
  });
  insertTextChunk({ scopeId, seqStart: 20, seq: 0, text: 'Step 1 ' });
  insertTextChunk({ scopeId, seqStart: 20, seq: 1, text: 'Step 2' });

  // Message without timeline_text rows falls back to row.item.text.
  insertRow({
    scopeId,
    seqStart: 30,
    seqEnd: 30,
    item: { type: 'assistant_message', id: 'inline-msg', text: 'Inline fallback text' },
  });

  const card = loadSingleSubagentCard(dbPath, 'root-text', 'child-text');
  assert.ok(card);
  assert.equal(card.entries.length, 3);
  assert.equal(card.entries[0].id, 'assistant:1:3');
  assert.equal(card.entries[0].text, para);
  assert.equal(card.entries[1].id, 'reasoning:1:1');
  assert.equal(card.entries[1].kind, 'reasoning');
  assert.equal(card.entries[1].text, 'Step 1 Step 2');
  assert.equal(card.entries[2].id, 'inline-msg');
  assert.equal(card.entries[2].text, 'Inline fallback text');
  assert.equal(card.lastOutput, 'Inline fallback text');

  // Legacy DB without timeline_text table degrades silently to row.item.text.
  const noTextDb = createTempDb(t, { withTimelineText: false });
  const legacyScope = noTextDb.insertScope({
    agentId: 'root-notext',
    subagentId: 'child-notext',
    descriptor: { provider: DSH_PROVIDER_ID, title: 'No text table', status: 'completed' },
  });
  noTextDb.insertRow({
    scopeId: legacyScope,
    seqStart: 1,
    seqEnd: 1,
    item: { type: 'assistant_message', id: 'm-inline', text: 'Still works without timeline_text' },
  });
  const legacyCard = loadSingleSubagentCard(noTextDb.dbPath, 'root-notext', 'child-notext');
  assert.ok(legacyCard);
  assert.equal(legacyCard.entries.length, 1);
  assert.equal(legacyCard.entries[0].text, 'Still works without timeline_text');

  // dedupeSnapshotText unit cases
  const blockA = 'Paragraph alpha has more than forty characters in total for deduplication.';
  const blockB = 'Paragraph beta also exceeds forty characters to verify multi-block halving.';
  assert.equal(dedupeSnapshotText(`${blockA}\n\n${blockA}`), blockA);
  assert.equal(dedupeSnapshotText(`${blockA}\n\n${blockB}\n\n${blockA}\n\n${blockB}`), `${blockA}\n\n${blockB}`);
  const tight = 'Tightly concatenated sentence that is definitely longer than forty characters.';
  assert.equal(dedupeSnapshotText(`${tight}${tight}`), tight);
  assert.equal(dedupeSnapshotText(`${tight} ${tight}`), tight);
  assert.equal(dedupeSnapshotText(`${blockA}\n\n${blockA}\n\n${blockA}\n\n${blockA}`), blockA);

  // Short duplicates (<= 40 chars) must stay intact.
  const shortText = 'ok done';
  assert.equal(dedupeSnapshotText(`${shortText}\n\n${shortText}`), `${shortText}\n\n${shortText}`);
  assert.equal(dedupeSnapshotText('short short'), 'short short');
});

test('excludes retired rows and retired scopes, and falls back when child_retired column is absent', (t) => {
  const modern = createTempDb(t, { withChildRetired: true });
  const activeScope = modern.insertScope({
    agentId: 'root-1',
    subagentId: 'active-child',
    childRetired: 0,
    descriptor: { provider: DSH_PROVIDER_ID, title: 'Active', status: 'completed' },
  });
  modern.insertScope({
    agentId: 'root-1',
    subagentId: 'retired-child',
    childRetired: 1,
    descriptor: { provider: DSH_PROVIDER_ID, title: 'Retired', status: 'completed' },
  });
  modern.insertRow({
    scopeId: activeScope,
    seqEnd: 1,
    item: { type: 'assistant_message', id: 'old-msg', text: 'Retired message' },
    retiredBy: 99,
  });
  modern.insertRow({
    scopeId: activeScope,
    seqEnd: 2,
    item: { type: 'tool_call', callId: 'retired-tool', name: 'bash', status: 'running', detail: { type: 'shell', command: 'ls' } },
    retiredBy: 100,
  });
  modern.insertRow({
    scopeId: activeScope,
    seqEnd: 3,
    item: { type: 'assistant_message', id: 'live-msg', text: 'Live message' },
  });

  const modernCards = loadAllSubagentCards(modern.dbPath);
  assert.equal(modernCards.length, 1);
  assert.equal(modernCards[0].subagentId, 'active-child');
  assert.equal(modernCards[0].toolCount, 0);
  assert.equal(modernCards[0].entries.length, 1);
  assert.equal(modernCards[0].entries[0].text, 'Live message');
  assert.equal(loadSingleSubagentCard(modern.dbPath, 'root-1', 'retired-child'), null);

  // Legacy schema without child_retired column
  const legacy = createTempDb(t, { withChildRetired: false });
  const legacyScope = legacy.insertScope({
    agentId: 'root-legacy',
    subagentId: 'legacy-child',
    descriptor: { provider: DSH_PROVIDER_ID, title: 'Legacy child', status: 'idle' },
  });
  legacy.insertRow({
    scopeId: legacyScope,
    seqEnd: 1,
    item: { type: 'assistant_message', id: 'lm1', text: 'Works on old schema' },
  });

  const legacyCards = loadAllSubagentCards(legacy.dbPath);
  assert.equal(legacyCards.length, 1);
  assert.equal(legacyCards[0].subagentId, 'legacy-child');
  assert.equal(legacyCards[0].status, 'completed');
  assert.equal(loadSingleSubagentCard(legacy.dbPath, 'root-legacy', 'legacy-child')?.title, 'Legacy child');
});

test('caps entries at 40 in order, deduplicates tool calls, truncates text, and ignores other types', (t) => {
  const { dbPath, insertScope, insertRow } = createTempDb(t);
  const scopeId = insertScope({
    agentId: 'root-cap',
    subagentId: 'child-cap',
    descriptor: { provider: DSH_PROVIDER_ID, title: 'Heavy child', status: 'completed' },
  });

  let seq = 1;
  // Empty reasoning & unrelated item types must be ignored.
  insertRow({ scopeId, seqEnd: seq++, item: { type: 'reasoning', id: 'r-empty', text: '   \n  ' } });
  insertRow({ scopeId, seqEnd: seq++, item: { type: 'user_message', id: 'u1', text: 'ignored' } });
  insertRow({ scopeId, seqEnd: seq++, item: { type: 'todo', id: 'td1', text: 'ignored' } });
  insertRow({ scopeId, seqEnd: seq++, item: { type: 'notification', id: 'n1', text: 'ignored' } });
  insertRow({ scopeId, seqEnd: seq++, item: { type: 'plan', id: 'p1', text: 'ignored' } });
  insertRow({ scopeId, seqEnd: seq++, item: { type: 'error', id: 'e1', text: 'ignored' } });

  // Deduplicated tool_call (running -> completed)
  insertRow({
    scopeId,
    seqEnd: seq++,
    item: {
      type: 'tool_call',
      callId: 'dup-call',
      name: 'bash',
      status: 'running',
      detail: { type: 'shell', command: 'echo start' },
    },
  });
  insertRow({
    scopeId,
    seqEnd: seq++,
    item: {
      type: 'tool_call',
      callId: 'dup-call',
      name: 'bash',
      status: 'completed',
      detail: { type: 'shell', command: 'echo done' },
    },
  });

  // Add enough distinct messages and reasoning entries to exceed 40.
  for (let i = 1; i <= 45; i += 1) {
    insertRow({
      scopeId,
      seqEnd: seq++,
      item: { type: 'assistant_message', id: `msg-${i}`, text: `message-${i}` },
    });
  }
  const longReasoning = Array.from({ length: 400 }, (_, i) => `reason-${i}`).join(' ').slice(0, 2500);
  const longMessage = Array.from({ length: 700 }, (_, i) => `output-${i}`).join(' ').slice(0, 4500);
  assert.equal(longReasoning.length, 2500);
  assert.equal(longMessage.length, 4500);
  insertRow({
    scopeId,
    seqEnd: seq++,
    item: { type: 'reasoning', id: 'r-long', text: longReasoning },
  });
  insertRow({
    scopeId,
    seqEnd: seq++,
    item: { type: 'assistant_message', id: 'msg-long', text: longMessage },
  });

  const card = loadSingleSubagentCard(dbPath, 'root-cap', 'child-cap');
  assert.ok(card);
  assert.equal(card.toolCount, 1);
  assert.equal(card.entries.length, 40);
  // Oldest items (dup-call and msg-1..msg-7) were trimmed, leaving msg-8..msg-45 + r-long + msg-long.
  assert.equal(card.entries[0].id, 'msg-8');
  assert.equal(card.entries[37].id, 'msg-45');
  assert.equal(card.entries[38].id, 'r-long');
  assert.equal(card.entries[38].kind, 'reasoning');
  assert.equal(card.entries[38].text.length, 2000);
  assert.equal(card.entries[39].id, 'msg-long');
  assert.equal(card.entries[39].kind, 'message');
  assert.equal(card.entries[39].text.length, 4000);
  assert.equal(card.lastOutput.length, 4000);

  // Check dedupe directly on a small scope with one running->completed tool call.
  const dedupeScope = insertScope({
    agentId: 'root-cap',
    subagentId: 'child-dedupe',
    descriptor: { provider: DSH_PROVIDER_ID, title: 'Dedupe child', status: 'completed' },
  });
  insertRow({
    scopeId: dedupeScope,
    seqEnd: 1,
    item: { type: 'tool_call', callId: 'c1', name: 'bash', status: 'running', detail: { type: 'shell', command: 'sleep 1' } },
  });
  insertRow({
    scopeId: dedupeScope,
    seqEnd: 2,
    item: { type: 'assistant_message', id: 'm1', text: 'Working...' },
  });
  insertRow({
    scopeId: dedupeScope,
    seqEnd: 3,
    item: { type: 'tool_call', callId: 'c1', name: 'bash', status: 'completed', detail: { type: 'shell', command: 'sleep 1' } },
  });
  const dedupeCard = loadSingleSubagentCard(dbPath, 'root-cap', 'child-dedupe');
  assert.ok(dedupeCard);
  assert.equal(dedupeCard.toolCount, 1);
  assert.equal(dedupeCard.entries.length, 2);
  assert.equal(dedupeCard.entries[0].id, 'c1');
  assert.equal(dedupeCard.entries[0].status, 'completed');
  assert.equal(dedupeCard.entries[1].id, 'm1');
});

test('maps all subagent statuses consistently', () => {
  assert.equal(mapSubagentStatus('running'), 'running');
  assert.equal(mapSubagentStatus('initializing'), 'running');
  assert.equal(mapSubagentStatus('IN_PROGRESS'), 'running');
  assert.equal(mapSubagentStatus('pending'), 'running');
  assert.equal(mapSubagentStatus('completed'), 'completed');
  assert.equal(mapSubagentStatus('idle'), 'completed');
  assert.equal(mapSubagentStatus('done'), 'completed');
  assert.equal(mapSubagentStatus('failed'), 'failed');
  assert.equal(mapSubagentStatus('error'), 'failed');
  assert.equal(mapSubagentStatus('canceled'), 'canceled');
  assert.equal(mapSubagentStatus('cancelled'), 'canceled');
  assert.equal(mapSubagentStatus('aborted'), 'canceled');
  assert.equal(mapSubagentStatus('unknown'), 'completed');
  assert.equal(mapSubagentStatus(undefined), 'completed');
});

test('RPC and subscription handlers validate wire schemas and stop pushing after cleanup or abort', async (t) => {
  const { dbPath, insertScope, insertRow } = createTempDb(t);
  const scopeId = insertScope({
    agentId: 'root-h',
    subagentId: 'child-h',
    descriptor: {
      id: 'child-h',
      parentAgentId: 'root-h',
      provider: DSH_PROVIDER_ID,
      title: 'Handler child',
      status: 'running',
      updatedAt: '2026-12-24T10:00:00.000Z',
    },
  });
  insertRow({
    scopeId,
    seqEnd: 1,
    item: { type: 'assistant_message', id: 'hm1', text: 'Initial output' },
  });

  const server = createMockServer();
  const fakePaseo = createFakePaseo();
  const dispose = registerSubagentCards(server, { dbPath, pollMs: 60_000, debounceMs: 25 });
  t.after(dispose);

  const snapshotHandler = server.handlers.get(subagentCardsSnapshotRpc.name);
  const subHandler = server.handlers.get(subagentCardsSubscription.name);
  assert.ok(snapshotHandler);
  assert.ok(subHandler);
  assert.equal(subHandler.constructor.name, 'Function', 'subscription handler must be synchronous');

  const snapshotOutput = await snapshotHandler({}, { paseo: fakePaseo.paseo });
  const parsedSnapshot = subagentCardsSnapshotRpc.output.parse(snapshotOutput);
  assert.equal(parsedSnapshot.items.length, 1);
  assert.equal(parsedSnapshot.items[0].subagentId, 'child-h');

  // Cleanup-based subscriber
  const events1 = [];
  const cleanup1 = subHandler({}, {
    paseo: fakePaseo.paseo,
    signal: new AbortController().signal,
    push: (event) => {
      events1.push(subagentCardsSubscription.event.parse(event));
    },
  });
  assert.equal(typeof cleanup1, 'function');

  // AbortSignal-based subscriber
  const abortController = new AbortController();
  const events2 = [];
  subHandler({}, {
    paseo: fakePaseo.paseo,
    signal: abortController.signal,
    push: (event) => {
      events2.push(subagentCardsSubscription.event.parse(event));
    },
  });

  assert.equal(events1.length, 1);
  assert.equal(events1[0].type, 'snapshot');
  assert.equal(events2.length, 1);
  assert.equal(events2[0].type, 'snapshot');

  // Trigger live upsert
  fakePaseo.emit({
    type: 'agent.provider_subagents.update',
    payload: {
      kind: 'upsert',
      subagent: {
        id: 'child-h',
        parentAgentId: 'root-h',
        provider: DSH_PROVIDER_ID,
        title: 'Updated title',
        description: 'Live description',
        status: 'completed',
        toolCallId: 'call-h',
        createdAt: '2026-12-24T10:00:00.000Z',
        updatedAt: '2026-12-24T10:05:00.000Z',
      },
    },
  });

  assert.equal(events1.length, 2);
  assert.equal(events1[1].type, 'upsert');
  assert.equal(events1[1].item.title, 'Updated title');
  assert.equal(events1[1].item.lastOutput, 'Initial output');
  assert.equal(events2.length, 2);

  // Detach both subscribers
  cleanup1();
  abortController.abort();

  fakePaseo.emit({
    type: 'agent.provider_subagents.update',
    payload: {
      kind: 'upsert',
      subagent: {
        id: 'child-h',
        parentAgentId: 'root-h',
        provider: DSH_PROVIDER_ID,
        title: 'After detach',
        description: null,
        status: 'failed',
        toolCallId: 'call-h',
        createdAt: '2026-12-24T10:00:00.000Z',
        updatedAt: '2026-12-24T10:06:00.000Z',
      },
    },
  });

  assert.equal(events1.length, 2);
  assert.equal(events2.length, 2);
});

test('observeEvents merges upsert, debounced timeline reload, remove, and disposes cleanly', async (t) => {
  const { dbPath, insertScope, insertRow } = createTempDb(t);
  const service = createSubagentCardsService({ dbPath, pollMs: 60_000, debounceMs: 30 });
  const fakePaseo = createFakePaseo();
  const events = [];

  service.ensureStarted(fakePaseo.paseo);
  assert.deepEqual(fakePaseo.observedEvents, ['agent.provider_subagents.update']);

  const detach = service.subscribe((event) => {
    events.push(event);
  });
  t.after(() => {
    detach();
    service.dispose();
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'snapshot');
  assert.equal(events[0].items.length, 0);

  // Upsert for another provider is ignored.
  fakePaseo.emit({
    type: 'agent.provider_subagents.update',
    payload: {
      kind: 'upsert',
      subagent: {
        id: 'other-1',
        parentAgentId: 'root-e',
        provider: 'codex',
        title: 'Ignored',
        description: null,
        status: 'running',
        toolCallId: null,
        createdAt: '2026-12-24T10:00:00.000Z',
        updatedAt: '2026-12-24T10:00:00.000Z',
      },
    },
  });
  assert.equal(service.getSnapshot().length, 0);

  // Insert child into DB and emit upsert + timeline event.
  const scopeId = insertScope({
    agentId: 'root-e',
    subagentId: 'child-e',
    descriptor: {
      id: 'child-e',
      parentAgentId: 'root-e',
      provider: DSH_PROVIDER_ID,
      title: 'Live worker',
      description: 'Investigate logs',
      status: 'running',
      toolCallId: 'call-e',
      createdAt: '2026-12-24T10:00:00.000Z',
      updatedAt: '2026-12-24T10:00:01.000Z',
    },
  });
  fakePaseo.emit({
    type: 'agent.provider_subagents.update',
    payload: {
      kind: 'upsert',
      subagent: {
        id: 'child-e',
        parentAgentId: 'root-e',
        provider: DSH_PROVIDER_ID,
        title: 'Live worker',
        description: 'Investigate logs',
        status: 'running',
        toolCallId: 'call-e',
        createdAt: '2026-12-24T10:00:00.000Z',
        updatedAt: '2026-12-24T10:00:01.000Z',
      },
    },
  });

  assert.equal(events.length, 2);
  assert.equal(events[1].type, 'upsert');
  assert.equal(events[1].item.toolCount, 0);

  insertRow({
    scopeId,
    seqEnd: 1,
    item: {
      type: 'tool_call',
      callId: 'live-tool-1',
      name: 'bash',
      status: 'completed',
      detail: { type: 'shell', command: 'echo ok' },
    },
  });
  // Direct payload without outer message envelope is also accepted.
  fakePaseo.emit({
    kind: 'timeline',
    parentAgentId: 'root-e',
    subagentId: 'child-e',
  });

  await wait(80);
  const afterTimeline = service.getSnapshot();
  assert.equal(afterTimeline.length, 1);
  assert.equal(afterTimeline[0].toolCount, 1);
  assert.equal(afterTimeline[0].activity, 'bash: echo ok');
  assert.ok(events.length >= 3);
  assert.equal(events[events.length - 1].item.toolCount, 1);

  // Delta reload picks up non-running scope updates only when updatedAt changes.
  const deltaEmpty = loadDeltaSubagentCards(dbPath, new Map([['root-e:child-e', afterTimeline[0]]]));
  assert.equal(deltaEmpty.upserts.length, 1, 'running scope is rechecked in delta load');

  // Remove event clears cache.
  fakePaseo.emit({
    type: 'agent.provider_subagents.update',
    payload: {
      kind: 'remove',
      parentAgentId: 'root-e',
      subagentId: 'child-e',
    },
  });
  assert.equal(service.getSnapshot().length, 0);

  service.dispose();
  assert.equal(fakePaseo.unsubscribed, 1);
  assert.equal(fakePaseo.released, 1);
});
