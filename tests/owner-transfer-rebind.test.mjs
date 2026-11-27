import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createOwnerTransfer, migrate, hash } from '../lib/owner-transfer.mjs';

function setupDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE bindings (
    conversation_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    created_at TEXT NOT NULL,
    note TEXT
  );`);
  migrate(db);
  return db;
}

function insertTransfer(db, {
  transferId = 'aim-ilya-owner-agy-v3-20261125',
  conv = 'dm:agent-ilya:agent-jarvis',
  revision = 3,
  fromOwner = 'thr_oldlane001',
  toOwner = 'thr_day1thread',
  bindingSha = 'deadbeef',
  expiresAt = Date.now() + 60_000,
  published = true,
}) {
  db.prepare(`INSERT INTO send_owner_transfers
    (transfer_id, conversation_key, revision, from_owner, to_owner, reply_to,
     request_sha256, authorization_id, authorization_thread, authorization_seq,
     authorization_sha256, binding_sha256, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    transferId, conv, revision, fromOwner, toOwner, '15c6ff51-a09a-48ee-b2b7-726c0de7d76a',
    'reqsha', transferId, toOwner, 1, 'authsha', bindingSha, Date.now() - 1000, expiresAt
  );
  if (published) {
    db.prepare(`INSERT INTO send_owner_transfer_publications
      (transfer_id, projection_sha256, export_sha256, published_at)
      VALUES (?,?,?,?)`).run(transferId, 'projsha', 'expsha', Date.now() - 500);
  }
}

test('explicit rebind to a fresh daily thread supersedes published owner-transfer without permanent block', () => {
  const db = setupDb();
  const conv = 'dm:agent-ilya:agent-jarvis';
  db.prepare('INSERT INTO bindings VALUES (?,?,?,?,?)').run(conv, 'thr_day2thread', 'existing', '2026-11-27T08:00:00Z', null);
  insertTransfer(db, { fromOwner: 'thr_oldlane001', toOwner: 'thr_day1thread', published: true });

  const ot = createOwnerTransfer({ db, readLegacyOwners: () => [] });
  const { owners } = ot.projectOwners([]);
  assert.equal(owners.length, 1);
  assert.equal(owners[0].conversation, conv);
  assert.equal(owners[0].thread_id, 'thr_day2thread');
  assert.equal(owners[0].transfer_blocked, undefined);
  assert.equal(owners[0].superseded_by_bind, true);
});

test('rebinding back to former owner keeps explicit blocked-owner-transfer deny entry', () => {
  const db = setupDb();
  const conv = 'dm:agent-ilya:agent-jarvis';
  db.prepare('INSERT INTO bindings VALUES (?,?,?,?,?)').run(conv, 'thr_oldlane001', 'existing', '2026-11-27T08:00:00Z', null);
  insertTransfer(db, { fromOwner: 'thr_oldlane001', toOwner: 'thr_day1thread', published: true });

  const ot = createOwnerTransfer({ db, readLegacyOwners: () => [] });
  const { owners } = ot.projectOwners([]);
  assert.equal(owners.length, 1);
  assert.equal(owners[0].transfer_blocked, true);
  assert.match(owners[0].thread_id, /^blocked-owner-transfer:/);
});

test('unpublished transfer stays blocked even if rebound to a fresh thread', () => {
  const db = setupDb();
  const conv = 'dm:agent-ilya:agent-jarvis';
  db.prepare('INSERT INTO bindings VALUES (?,?,?,?,?)').run(conv, 'thr_day2thread', 'existing', '2026-11-27T08:00:00Z', null);
  insertTransfer(db, { fromOwner: 'thr_oldlane001', toOwner: 'thr_day1thread', published: false });

  const ot = createOwnerTransfer({ db, readLegacyOwners: () => [] });
  const { owners } = ot.projectOwners([]);
  assert.equal(owners.length, 1);
  assert.equal(owners[0].transfer_blocked, true);
  assert.match(owners[0].thread_id, /^blocked-owner-transfer:/);
});

test('valid published transfer with unchanged binding keeps original snapshot', () => {
  const db = setupDb();
  const conv = 'dm:agent-ilya:agent-jarvis';
  const row = { conversation_id: conv, thread_id: 'thr_day1thread', mode: 'existing', created_at: '2026-11-25T17:00:00Z', note: null };
  db.prepare('INSERT INTO bindings VALUES (?,?,?,?,?)').run(row.conversation_id, row.thread_id, row.mode, row.created_at, row.note);
  insertTransfer(db, { fromOwner: 'thr_oldlane001', toOwner: 'thr_day1thread', bindingSha: hash(row), published: true });

  const ot = createOwnerTransfer({ db, readLegacyOwners: () => [] });
  const { owners } = ot.projectOwners([]);
  assert.equal(owners.length, 1);
  assert.equal(owners[0].thread_id, 'thr_day1thread');
  assert.equal(owners[0].superseded_by_bind, undefined);
  assert.equal(owners[0].transfer_blocked, undefined);
});
