require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const {
  chatBubbleAgentImagesRpc,
  chatBubbleImageDataRpc,
} = require('../shared/chat-bubble-images-api.ts');
const { contributeChatBubbleImages } = require('../server/chat-bubble-images.ts');

const PNG_BYTES = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('fake-png-body')]);

function setupFixture(t, options = {}) {
  const { mode = 'normal' } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-bubble-images-'));
  const dbPath = path.join(dir, 'paseo.db');
  let db = null;

  if (mode === 'directory') {
    fs.mkdirSync(dbPath);
  } else if (mode !== 'missing') {
    db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, subagent_id TEXT, descriptor TEXT, child_retired INTEGER NOT NULL DEFAULT 0);');
    if (mode !== 'no-table') {
      db.exec('CREATE TABLE timeline_rows (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL DEFAULT 0, item_type TEXT, retired_by INTEGER, client_message_id TEXT, row TEXT);');
    }
  }

  const handlers = new Map();
  const server = {
    handle(contract, handler) {
      handlers.set(contract.name, handler);
    },
  };
  const cleanup = contributeChatBubbleImages(server, { dbPath, paseoHome: dir });

  t.after(() => {
    cleanup();
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function insertScope(agentId, subagentId = null) {
    return Number(
      db.prepare('INSERT INTO timeline_scopes (agent_id, subagent_id) VALUES (?, ?)').run(agentId, subagentId)
        .lastInsertRowid,
    );
  }

  function insertUserRow(scopeId, item, { envelopeExtra = {}, retiredBy = null, rawJson = null, clientMessageId = null, seqStart = null } = {}) {
    const rowJson = rawJson ?? JSON.stringify({ item, timestamp: '2026-12-25T00:00:00.000Z', ...envelopeExtra });
    const nextSeq = seqStart ?? (db.prepare('SELECT COALESCE(MAX(seq_start), 0) + 1 AS next FROM timeline_rows WHERE scope_id = ?').get(scopeId).next);
    db.prepare(
      'INSERT INTO timeline_rows (scope_id, seq_start, item_type, row, retired_by, client_message_id) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(scopeId, nextSeq, 'user_message', rowJson, retiredBy, clientMessageId);
  }

  // Paseo keeps uploads under $PASEO_HOME/uploads; the fixture dir doubles as the temp home so the
  // path-containment check in the RPC accepts these files.
  const uploadsDir = path.join(dir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  function writePng(name = 'photo.png') {
    const filePath = path.join(uploadsDir, name);
    fs.writeFileSync(filePath, PNG_BYTES);
    return filePath;
  }

  return {
    dir,
    dbPath,
    db,
    cleanup,
    insertScope,
    insertUserRow,
    writePng,
    handlers,
    listImages: (agentId) => {
      const result = handlers.get(chatBubbleAgentImagesRpc.name)({ agentId });
      return chatBubbleAgentImagesRpc.output.parse(result);
    },
    readImage: (agentId, imageId) => {
      const result = handlers.get(chatBubbleImageDataRpc.name)({ agentId, imageId });
      return chatBubbleImageDataRpc.output.parse(result);
    },
  };
}

test('chatBubbleAgentImagesRpc returns valid image metadata and ids without paths or subagent rows', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const childScope = f.insertScope('agent-1', 'subagent-1');
  const imagePath = f.writePng();

  f.insertUserRow(scope, {
    type: 'user_message',
    text: 'look at this',
    messageId: 'msg-1',
    clientMessageId: 'cm-1',
    images: [{
      id: 'img-1',
      fileName: 'photo.png',
      mimeType: 'image/png',
      size: PNG_BYTES.length,
      path: imagePath,
    }],
  });
  f.insertUserRow(scope, { type: 'user_message', text: 'plain text', messageId: 'msg-2' });
  f.insertUserRow(childScope, {
    type: 'user_message',
    text: 'child image',
    messageId: 'msg-child',
    images: [{ id: 'img-child', fileName: 'c.png', mimeType: 'image/png', size: 10, path: imagePath }],
  });
  f.insertUserRow(scope, null, { rawJson: '{broken json' });
  f.insertUserRow(scope, {
    type: 'user_message',
    text: 123,
    images: [
      { id: 'bad', fileName: 'bad.png' },
      { id: 'img-2', fileName: 'second.png', mimeType: 'image/png', size: 5, path: imagePath },
    ],
  }, { envelopeExtra: { message_id: 'row-msg', client_message_id: 'row-cm' } });
  f.insertUserRow(scope, {
    type: 'user_message',
    text: 'bad only',
    images: [{ id: 42, fileName: 'bad.png', mimeType: 'image/png', size: 5 }],
  });

  const output = f.listImages('agent-1');
  assert.equal(output.entries.length, 2);
  assert.deepEqual(output.entries[0], {
    messageId: 'msg-1',
    clientMessageId: 'cm-1',
    text: 'look at this',
    images: [{ id: 'img-1', fileName: 'photo.png', mimeType: 'image/png', size: PNG_BYTES.length }],
  });
  assert.equal(Object.keys(output.entries[0].images[0]).length, 4);
  assert.equal('path' in output.entries[0].images[0], false);
  assert.equal(output.entries[1].messageId, 'row-msg');
  assert.equal(output.entries[1].clientMessageId, 'row-cm');
  assert.equal(output.entries[1].text, '');
});

test('chatBubbleImageDataRpc reads a registered image as a data URL', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const imagePath = f.writePng('bubble.png');
  const stat = fs.statSync(imagePath);

  f.insertUserRow(scope, {
    type: 'user_message',
    images: [{ id: 'img-1', fileName: 'bubble.png', mimeType: 'image/png', size: stat.size, path: imagePath }],
  });

  const result = f.readImage('agent-1', 'img-1');
  assert.equal(result.ok, true);
  assert.ok(result.dataUrl.startsWith('data:image/png;base64,'));
  assert.equal(result.size, stat.size);
  assert.equal(result.fileName, 'bubble.png');
});

test('chatBubbleImageDataRpc returns not-found for an unregistered imageId', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const imagePath = f.writePng();
  f.insertUserRow(scope, {
    type: 'user_message',
    images: [{ id: 'img-1', fileName: 'photo.png', mimeType: 'image/png', size: PNG_BYTES.length, path: imagePath }],
  });

  assert.deepEqual(f.readImage('agent-1', 'missing-image'), { ok: false, reason: 'not-found' });
});

test('chatBubbleImageDataRpc rejects SVG and non-image MIME types', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const imagePath = f.writePng();
  f.insertUserRow(scope, {
    type: 'user_message',
    images: [
      { id: 'img-svg', fileName: 'vector.svg', mimeType: 'image/svg+xml', size: PNG_BYTES.length, path: imagePath },
      { id: 'img-text', fileName: 'note.txt', mimeType: 'text/plain', size: PNG_BYTES.length, path: imagePath },
    ],
  });

  assert.deepEqual(f.readImage('agent-1', 'img-svg'), { ok: false, reason: 'invalid-mime' });
  assert.deepEqual(f.readImage('agent-1', 'img-text'), { ok: false, reason: 'invalid-mime' });
});

test('chatBubbleImageDataRpc returns too-large when stat size exceeds 16 MiB', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const bigPath = path.join(f.dir, 'uploads', 'huge.png');
  fs.writeFileSync(bigPath, Buffer.alloc(17 * 1024 * 1024));
  f.insertUserRow(scope, {
    type: 'user_message',
    images: [{ id: 'img-big', fileName: 'huge.png', mimeType: 'image/png', size: 1, path: bigPath }],
  });

  assert.deepEqual(f.readImage('agent-1', 'img-big'), { ok: false, reason: 'too-large' });
});

test('chatBubbleImages degrades safely when DB is missing, a directory, or missing timeline_rows', (t) => {
  for (const mode of ['missing', 'directory', 'no-table']) {
    const f = setupFixture(t, { mode });
    assert.deepEqual(f.listImages('agent-1'), { entries: [] }, `entries for ${mode}`);
    assert.deepEqual(f.readImage('agent-1', 'img-1'), { ok: false, reason: 'read-failed' }, `image for ${mode}`);
  }
});

test('chatBubbleImageDataRpc does not leak images across agents', (t) => {
  const f = setupFixture(t);
  const scopeA = f.insertScope('agent-a');
  const scopeB = f.insertScope('agent-b');
  const pathA = f.writePng('a.png');
  const pathB = f.writePng('b.png');
  f.insertUserRow(scopeA, {
    type: 'user_message',
    images: [{ id: 'img-a', fileName: 'a.png', mimeType: 'image/png', size: PNG_BYTES.length, path: pathA }],
  });
  f.insertUserRow(scopeB, {
    type: 'user_message',
    images: [{ id: 'img-b', fileName: 'b.png', mimeType: 'image/png', size: PNG_BYTES.length, path: pathB }],
  });

  assert.deepEqual(f.readImage('agent-b', 'img-a'), { ok: false, reason: 'not-found' });
  assert.equal(f.readImage('agent-a', 'img-a').ok, true);
});

test('chatBubbleAgentImagesRpc filters rows with non-null retired_by', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const imagePath = f.writePng();
  f.insertUserRow(
    scope,
    { type: 'user_message', text: 'retired', images: [{ id: 'img-old', fileName: 'old.png', mimeType: 'image/png', size: 1, path: imagePath }] },
    { retiredBy: 99 },
  );
  f.insertUserRow(
    scope,
    { type: 'user_message', text: 'active', messageId: 'active', images: [{ id: 'img-new', fileName: 'new.png', mimeType: 'image/png', size: 1, path: imagePath }] },
  );

  const output = f.listImages('agent-1');
  assert.equal(output.entries.length, 1);
  assert.equal(output.entries[0].messageId, 'active');
  assert.equal(output.entries[0].images[0].id, 'img-new');
});

test('contributeChatBubbleImages cleanup can be called twice without throwing', (t) => {
  const f = setupFixture(t);
  f.cleanup();
  assert.doesNotThrow(() => f.cleanup());
});

test('chatBubbleImageDataRpc refuses paths outside PASEO_HOME even when the DB row names one', (t) => {
  const f = setupFixture(t);
  const scopeId = f.insertScope('root-escape');
  // A second temp tree that is not under the fixture's PASEO_HOME.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-bubble-images-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideFile = path.join(outside, 'secret.png');
  fs.writeFileSync(outsideFile, PNG_BYTES);

  f.insertUserRow(scopeId, {
    type: 'user_message',
    text: 'escape attempt',
    images: [{ id: 'img-escape', fileName: 'secret.png', mimeType: 'image/png', size: PNG_BYTES.length, path: outsideFile }],
  });

  // Listing still shows the metadata (no path leaks), but reading the bytes is refused.
  const listed = f.listImages('root-escape');
  assert.equal(listed.entries.length, 1);
  const result = chatBubbleImageDataRpc.output.parse(
    f.handlers.get(chatBubbleImageDataRpc.name)({ agentId: 'root-escape', imageId: 'img-escape' }),
  );
  assert.deepEqual(result, { ok: false, reason: 'read-failed' });

  // Relative paths are refused for the same reason.
  f.insertUserRow(scopeId, {
    type: 'user_message',
    text: 'relative',
    images: [{ id: 'img-rel', fileName: 'x.png', mimeType: 'image/png', size: 1, path: 'uploads/../../etc/passwd' }],
  });
  assert.deepEqual(
    chatBubbleImageDataRpc.output.parse(
      f.handlers.get(chatBubbleImageDataRpc.name)({ agentId: 'root-escape', imageId: 'img-rel' }),
    ),
    { ok: false, reason: 'read-failed' },
  );
});
