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
  chatBubbleFilePreviewRpc,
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
    previewFile: (agentId, attachmentId) => {
      const result = handlers.get(chatBubbleFilePreviewRpc.name)({ agentId, attachmentId });
      return chatBubbleFilePreviewRpc.output.parse(result);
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

test('chatBubbleAgentImagesRpc extracts uploaded_file non-image attachments and envelope.attachments without paths', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const docPath = path.join(f.dir, 'uploads', 'notes.md');
  fs.writeFileSync(docPath, '# hello');

  f.insertUserRow(scope, {
    type: 'user_message',
    text: 'see attached',
    messageId: 'msg-file',
    attachments: [
      { type: 'uploaded_file', id: 'file-1', fileName: 'notes.md', mimeType: 'text/markdown', size: 7, path: docPath },
    ],
  });
  f.insertUserRow(scope, {
    type: 'user_message',
    text: 'envelope attachment',
    messageId: 'msg-env',
  }, {
    envelopeExtra: {
      attachments: [
        { type: 'uploaded_file', id: 'file-2', fileName: 'data.pdf', mimeType: 'application/pdf', size: 1234, path: path.join(f.dir, 'uploads', 'data.pdf') },
      ],
    },
  });

  const output = f.listImages('agent-1');
  assert.equal(output.entries.length, 2);
  assert.deepEqual(output.entries[0], {
    messageId: 'msg-file',
    text: 'see attached',
    images: [],
    attachments: [
      { id: 'file-1', kind: 'uploaded_file', fileName: 'notes.md', mimeType: 'text/markdown', size: 7 },
    ],
  });
  assert.equal('path' in output.entries[0].attachments[0], false);
  assert.equal(output.entries[1].attachments[0].id, 'file-2');
  assert.equal(output.entries[1].attachments[0].kind, 'uploaded_file');
});

test('chatBubbleAgentImagesRpc merges image uploaded_file attachments with dedupe and image-data RPC reads them', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const imagePath = f.writePng('att-photo.png');
  const stat = fs.statSync(imagePath);

  f.insertUserRow(scope, {
    type: 'user_message',
    text: 'mixed',
    attachments: [
      { type: 'uploaded_file', id: 'img-shared', fileName: 'att-photo.png', mimeType: 'image/png', size: stat.size, path: imagePath },
      { type: 'uploaded_file', id: 'img-role', fileName: 'custom.bin', role: 'image', mimeType: 'application/octet-stream', size: 4, path: imagePath },
      { type: 'uploaded_file', id: 'file-doc', fileName: 'doc.txt', mimeType: 'text/plain', size: 12, path: imagePath },
    ],
    images: [{ id: 'img-shared', fileName: 'att-photo.png', mimeType: 'image/png', size: stat.size, path: imagePath }],
  });

  const output = f.listImages('agent-1');
  assert.equal(output.entries.length, 1);
  assert.deepEqual(output.entries[0].images.map((img) => img.id), ['img-shared', 'img-role']);
  assert.deepEqual(output.entries[0].attachments.map((att) => att.id), ['file-doc']);

  const imageResult = f.readImage('agent-1', 'img-shared');
  assert.equal(imageResult.ok, true);
  assert.equal(imageResult.dataUrl, `data:image/png;base64,${PNG_BYTES.toString('base64')}`);

  // role: image attachment goes through images listing, and image-data MIME whitelist still rejects octet-stream.
  assert.deepEqual(f.readImage('agent-1', 'img-role'), { ok: false, reason: 'invalid-mime' });
});

test('chatBubbleAgentImagesRpc extracts text and external attachments with readable metadata', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  f.insertUserRow(scope, {
    type: 'user_message',
    text: 'context',
    attachments: [
      { type: 'text', title: 'Pasted snippet', text: '你好 world' },
      { type: 'text', content: 'abc', externalResource: { identifier: 'FILE.md' } },
      { type: 'github_pr', number: 123, title: 'Fix login bug', url: 'https://github.com/o/r/pull/123', body: 'PR body', mimeType: 'application/github-pr' },
      { type: 'github_issue', number: 7, title: 'Crash on start', url: 'https://github.com/o/r/issues/7', id: 'issue-7' },
      { type: 'review', mode: 'uncommitted', cwd: '/repo', comments: [{ filePath: 'a.ts', lineNumber: 3, side: 'new', body: 'nit' }], mimeType: 'application/paseo-review' },
    ],
  }, { seqStart: 77 });

  const output = f.listImages('agent-1');
  assert.equal(output.entries.length, 1);
  assert.equal(output.entries[0].images.length, 0);
  const atts = output.entries[0].attachments;
  assert.equal(atts.length, 5);
  assert.deepEqual(atts[0], {
    id: 'text:77:0',
    kind: 'text',
    fileName: 'Pasted snippet',
    mimeType: 'text/plain',
    size: Buffer.byteLength('你好 world', 'utf8'),
  });
  assert.equal(atts[1].id, 'text:77:1');
  assert.equal(atts[1].fileName, 'FILE.md');
  assert.equal(atts[2].kind, 'external');
  assert.equal(atts[2].fileName, '#123 Fix login bug');
  assert.equal(atts[3].id, 'issue-7');
  assert.equal(atts[4].kind, 'external');
});

test('chatBubbleFilePreviewRpc previews text attachments and truncates past 128 KiB', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  const longText = 'x'.repeat(140 * 1024);
  f.insertUserRow(scope, {
    type: 'user_message',
    attachments: [
      { type: 'text', id: 'txt-1', title: 'short.txt', content: 'hello text' },
      { type: 'text', id: 'txt-big', title: 'long.txt', text: longText },
    ],
  });

  const small = f.previewFile('agent-1', 'txt-1');
  assert.deepEqual(small, {
    ok: true,
    fileName: 'short.txt',
    mimeType: 'text/plain',
    size: 10,
    isBinary: false,
    content: 'hello text',
    truncated: false,
  });

  const big = f.previewFile('agent-1', 'txt-big');
  assert.equal(big.ok, true);
  assert.equal(big.isBinary, false);
  assert.equal(big.truncated, true);
  assert.equal(big.size, Buffer.byteLength(longText, 'utf8'));
  assert.equal(Buffer.byteLength(big.content, 'utf8'), 128 * 1024);

  // Stable generated id also resolves when attachment has no id.
  const listed = f.listImages('agent-1');
  const generatedId = listed.entries[0].attachments[0].id;
  assert.equal(generatedId, 'txt-1');
});

test('chatBubbleFilePreviewRpc previews external summaries and resolves generated text ids', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');
  f.insertUserRow(scope, {
    type: 'user_message',
    attachments: [
      { type: 'text', content: 'no id content' },
      { type: 'github_pr', number: 42, title: 'Add cache', url: 'https://example.test/pr/42', body: 'Details here' },
    ],
  }, { seqStart: 9 });

  const listed = f.listImages('agent-1').entries[0].attachments;
  const textPreview = f.previewFile('agent-1', listed[0].id);
  assert.equal(textPreview.ok, true);
  assert.equal(textPreview.content, 'no id content');

  const extPreview = f.previewFile('agent-1', listed[1].id);
  assert.equal(extPreview.ok, true);
  assert.equal(extPreview.isBinary, false);
  assert.equal(extPreview.fileName, '#42 Add cache');
  assert.ok(extPreview.content.includes('Add cache'));
  assert.ok(extPreview.content.includes('https://example.test/pr/42'));
  assert.ok(extPreview.content.includes('Details here'));
});

test('chatBubbleFilePreviewRpc reads text files partially, truncates large files, and flags binary content', (t) => {
  const f = setupFixture(t);
  const scope = f.insertScope('agent-1');

  const codePath = path.join(f.dir, 'uploads', 'main.ts');
  fs.writeFileSync(codePath, 'const answer = 42;\n');

  const bigTextPath = path.join(f.dir, 'uploads', 'big.log');
  const bigContent = 'line abcdefghij\n'.repeat(12000); // ~180 KB
  fs.writeFileSync(bigTextPath, bigContent);

  const nulPath = path.join(f.dir, 'uploads', 'fake.txt');
  const nulBuf = Buffer.alloc(8192, 0x61);
  nulBuf[100] = 0;
  fs.writeFileSync(nulPath, nulBuf);

  const pdfPath = path.join(f.dir, 'uploads', 'report.pdf');
  fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\nfake pdf bytes'));

  f.insertUserRow(scope, {
    type: 'user_message',
    attachments: [
      { type: 'uploaded_file', id: 'f-code', fileName: 'main.ts', mimeType: 'text/typescript', size: 1, path: codePath },
      { type: 'uploaded_file', id: 'f-big', fileName: 'big.log', mimeType: 'text/plain', size: 1, path: bigTextPath },
      { type: 'uploaded_file', id: 'f-nul', fileName: 'fake.txt', mimeType: 'text/plain', size: 1, path: nulPath },
      { type: 'uploaded_file', id: 'f-pdf', fileName: 'report.pdf', mimeType: 'application/pdf', size: 1, path: pdfPath },
    ],
  });

  const codeRes = f.previewFile('agent-1', 'f-code');
  assert.equal(codeRes.ok, true);
  assert.equal(codeRes.isBinary, false);
  assert.equal(codeRes.content, 'const answer = 42;\n');
  assert.equal(codeRes.truncated, false);
  assert.equal(codeRes.size, fs.statSync(codePath).size);

  const bigRes = f.previewFile('agent-1', 'f-big');
  assert.equal(bigRes.ok, true);
  assert.equal(bigRes.isBinary, false);
  assert.equal(bigRes.truncated, true);
  assert.equal(Buffer.byteLength(bigRes.content, 'utf8'), 128 * 1024);
  assert.equal(bigRes.size, fs.statSync(bigTextPath).size);

  const nulRes = f.previewFile('agent-1', 'f-nul');
  assert.equal(nulRes.ok, true);
  assert.equal(nulRes.isBinary, true);
  assert.equal(nulRes.content, undefined);

  const pdfRes = f.previewFile('agent-1', 'f-pdf');
  assert.deepEqual(pdfRes, {
    ok: true,
    fileName: 'report.pdf',
    mimeType: 'application/pdf',
    size: fs.statSync(pdfPath).size,
    isBinary: true,
  });
});

test('chatBubbleFilePreviewRpc rejects path escape, cross-agent reads, and missing ids', (t) => {
  const f = setupFixture(t);
  const scopeA = f.insertScope('agent-a');
  const scopeB = f.insertScope('agent-b');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-bubble-preview-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideTxt = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideTxt, 'TOP SECRET');

  // Symlink inside PASEO_HOME pointing outside must also be rejected by realpath containment.
  const symlinkPath = path.join(f.dir, 'uploads', 'link.txt');
  fs.symlinkSync(outsideTxt, symlinkPath);

  f.insertUserRow(scopeA, {
    type: 'user_message',
    attachments: [
      { type: 'uploaded_file', id: 'esc-1', fileName: 'secret.txt', mimeType: 'text/plain', size: 10, path: outsideTxt },
      { type: 'uploaded_file', id: 'esc-rel', fileName: 'secret.txt', mimeType: 'text/plain', size: 10, path: '../outside/secret.txt' },
      { type: 'uploaded_file', id: 'esc-sym', fileName: 'link.txt', mimeType: 'text/plain', size: 10, path: symlinkPath },
      { type: 'text', id: 'txt-a', content: 'private to agent-a' },
    ],
  });
  f.insertUserRow(scopeB, {
    type: 'user_message',
    attachments: [{ type: 'text', id: 'txt-b', content: 'agent-b note' }],
  });

  assert.deepEqual(f.previewFile('agent-a', 'esc-1'), { ok: false, reason: 'read-failed' });
  assert.deepEqual(f.previewFile('agent-a', 'esc-rel'), { ok: false, reason: 'read-failed' });
  assert.deepEqual(f.previewFile('agent-a', 'esc-sym'), { ok: false, reason: 'read-failed' });
  assert.deepEqual(f.previewFile('agent-a', 'missing'), { ok: false, reason: 'not-found' });
  assert.deepEqual(f.previewFile('agent-b', 'txt-a'), { ok: false, reason: 'not-found' });
  assert.equal(f.previewFile('agent-b', 'txt-b').content, 'agent-b note');

  const degraded = setupFixture(t, { mode: 'missing' });
  assert.deepEqual(degraded.previewFile('agent-a', 'txt-a'), { ok: false, reason: 'read-failed' });
});
