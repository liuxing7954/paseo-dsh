require('../register-typescript.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { resetSubagentDbConnections } = require('../../server/subagent-cards-db.ts');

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
    resetSubagentDbConnections();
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

module.exports = { createTempDb };
