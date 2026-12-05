// Staged only. No transport, auth copies, or direct generated-export writes.
import { createHash } from 'node:crypto';

const SELF_AGENT = process.env.MURMUR_SELF_AGENT ?? 'agent-local';

export const hash = value => createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
export function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export function conversationKey(value) {
  if (typeof value !== 'string' || !/^dm:[a-z0-9_-]+:[a-z0-9_-]+$/.test(value)) throw new Error('exact_two_peer_dm_required');
  const peers = value.slice(3).split(':');
  if (peers[0] === peers[1]) throw new Error('distinct_peers_required');
  return 'dm:' + peers.sort().join(':');
}
const fail = reason => { throw new Error(reason); };
const validThread = value => typeof value === 'string' && /^(?:thread-[a-z0-9-]+|[a-z0-9]+_[a-z0-9]+)$/.test(value);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(value);
const routingKey = value => value.startsWith('dm:') ? conversationKey(value) : value;

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS send_owner_transfers (
    transfer_id TEXT PRIMARY KEY, conversation_key TEXT NOT NULL, revision INTEGER NOT NULL,
    from_owner TEXT NOT NULL, to_owner TEXT NOT NULL, reply_to TEXT NOT NULL,
    request_sha256 TEXT NOT NULL, authorization_id TEXT NOT NULL,
    authorization_thread TEXT NOT NULL, authorization_seq INTEGER NOT NULL,
    authorization_sha256 TEXT NOT NULL, binding_sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    UNIQUE(conversation_key,revision));
    CREATE TABLE IF NOT EXISTS send_owner_transfer_publications (
    transfer_id TEXT PRIMARY KEY REFERENCES send_owner_transfers(transfer_id),
    projection_sha256 TEXT NOT NULL, export_sha256 TEXT NOT NULL, published_at INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS owner_transfer_no_update BEFORE UPDATE ON send_owner_transfers
      BEGIN SELECT RAISE(ABORT,'immutable_owner_transfer'); END;
    CREATE TRIGGER IF NOT EXISTS owner_transfer_no_delete BEFORE DELETE ON send_owner_transfers
      BEGIN SELECT RAISE(ABORT,'immutable_owner_transfer'); END;
    CREATE TRIGGER IF NOT EXISTS owner_publication_no_update BEFORE UPDATE ON send_owner_transfer_publications
      BEGIN SELECT RAISE(ABORT,'immutable_owner_publication'); END;
    CREATE TRIGGER IF NOT EXISTS owner_publication_no_delete BEFORE DELETE ON send_owner_transfer_publications
      BEGIN SELECT RAISE(ABORT,'immutable_owner_publication'); END;
    CREATE TABLE IF NOT EXISTS initial_response_routes (
      outbound_msg_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sender TEXT NOT NULL,
      thread_id TEXT NOT NULL, lane_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS initial_response_uses (
      outbound_msg_id TEXT NOT NULL REFERENCES initial_response_routes(outbound_msg_id),
      inbound_msg_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, lane_id TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(outbound_msg_id));
    CREATE TRIGGER IF NOT EXISTS initial_response_route_no_update BEFORE UPDATE ON initial_response_routes
      BEGIN SELECT RAISE(ABORT,'immutable_initial_response_route'); END;
    CREATE TRIGGER IF NOT EXISTS initial_response_route_no_delete BEFORE DELETE ON initial_response_routes
      BEGIN SELECT RAISE(ABORT,'immutable_initial_response_route'); END;
    CREATE TRIGGER IF NOT EXISTS initial_response_use_no_update BEFORE UPDATE ON initial_response_uses
      BEGIN SELECT RAISE(ABORT,'immutable_initial_response_use'); END;
    CREATE TRIGGER IF NOT EXISTS initial_response_use_no_delete BEFORE DELETE ON initial_response_uses
      BEGIN SELECT RAISE(ABORT,'immutable_initial_response_use'); END;`);
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function userText(event) {
  return (event?.data?.input ?? []).filter(x => x?.type === 'text' && x.visibility !== 'agent-only').map(x => x.text).join('\n');
}

export function validateAuthorization(event, grant, request) {
  if (!event || event.type !== 'client/turn/requested' || event.threadId !== grant.threadId || event.seq !== grant.seq)
    fail('authorization_event_mismatch');
  const data = event.data;
  // Murmur plugin inbound can say initiator=user; it is still untrusted peer data.
  if (data?.initiator !== 'user' || data.senderThreadId !== null ||
      ![undefined, null, 'provider-codex', 'provider-acp'].includes(data.originPluginId) ||
      !['tell', 'spawn'].includes(data.source)) fail('authorization_not_direct_user');
  if (hash(userText(event)) !== grant.userTextSha256) fail('authorization_text_changed');
  if (conversationKey(grant.conversationId) !== conversationKey(request.conversationId) ||
      grant.fromOwner !== request.fromOwner || grant.toOwner !== request.toOwner ||
      grant.replyTo !== request.replyTo) fail('authorization_scope_mismatch');
  return { threadId: event.threadId, seq: event.seq, userTextSha256: grant.userTextSha256 };
}

export function createOwnerTransfer({ db, readUserEvent, readThread, readIncoming, readGrant,
  readLegacyOwners, exportRouter, readExport, readExportSync, readInitialOutbound, readInitialInbound, now = Date.now }) {
  const latest = key => db.prepare('SELECT * FROM send_owner_transfers WHERE conversation_key=? ORDER BY revision DESC LIMIT 1').get(key);
  const publication = id => db.prepare('SELECT * FROM send_owner_transfer_publications WHERE transfer_id=?').get(id);
  function binding(key) {
    const rows = db.prepare('SELECT conversation_id,thread_id,mode,created_at,note FROM bindings').all()
      .filter(row => routingKey(row.conversation_id) === key);
    if (rows.length !== 1) fail('binding_missing_or_ambiguous');
    return rows[0];
  }
  function checkBinding(row) {
    const current = binding(row.conversation_key);
    if (current.mode !== 'existing' || current.thread_id !== row.to_owner || hash(current) !== row.binding_sha256)
      fail('binding_changed_after_transfer');
  }
  function baseOwner(key, owners) {
    const matches = owners.filter(row => routingKey(row.conversation) === key && row.expires_at > now());
    if (matches.length !== 1) fail('legacy_owner_missing_or_ambiguous');
    return matches[0].thread_id;
  }
  function currentOwner(key) {
    const row = latest(key);
    if (row) {
      if (!publication(row.transfer_id)) fail('transfer_not_published');
      // A new explicit grant may hand off the last recorded owner after the
      // incoming binding changed. Native sending still checks live binding/TTL.
      return row.to_owner;
    }
    const history = db.prepare('SELECT conversation_id,thread_id,updated_at FROM relay_outbox ORDER BY updated_at DESC').all()
      .filter(entry => routingKey(entry.conversation_id) === key);
    const owners = new Set(history.filter(entry => entry.updated_at === history[0]?.updated_at).map(entry => entry.thread_id));
    if (owners.size !== 1) fail('legacy_owner_missing_or_ambiguous');
    const owner = baseOwner(key, readLegacyOwners());
    if (!owners.has(owner)) fail('legacy_owner_projection_changed');
    return owner;
  }
  function snapshot(row) {
    return { conversation: row.conversation_key, thread_id: row.to_owner, expires_at: row.expires_at,
      transfer_id: row.transfer_id, revision: row.revision, binding_sha256: row.binding_sha256 };
  }
  /** @param {any[]} [legacyOwners] @param {string | null} [publishingId] */
  function projectOwners(legacyOwners = readLegacyOwners(), publishingId = null) {
    const owners = new Map(legacyOwners.map(row => [routingKey(row.conversation), { ...row }]));
    if (owners.size !== legacyOwners.length) fail('ambiguous_legacy_owner_projection');
    const rows = db.prepare(`SELECT t.* FROM send_owner_transfers t JOIN
      (SELECT conversation_key,MAX(revision) AS revision FROM send_owner_transfers GROUP BY conversation_key) x
      ON t.conversation_key=x.conversation_key AND t.revision=x.revision`).all();
    for (const row of rows) {
      let valid = row.expires_at > now();
      try { checkBinding(row); } catch { valid = false; }
      const published = !!publication(row.transfer_id);
      if (valid && (published || publishingId === row.transfer_id)) {
        owners.set(row.conversation_key, snapshot(row));
      } else {
        // If an operator explicitly rebound the conversation to a fresh thread
        // (neither any former owner nor the superseded transfer target) after a
        // published transfer, release the permanent block to the new bound owner
        // while still keeping every former/stale thread blocked via send_owners.
        let reboundThread = null;
        if (published) {
          try {
            const cur = binding(row.conversation_key);
            const past = db.prepare(
              'SELECT from_owner, to_owner FROM send_owner_transfers WHERE conversation_key=?'
            ).all(row.conversation_key);
            const staleThreads = new Set(past.flatMap(p => [p.from_owner, p.to_owner]));
            if (['existing', 'dedicated'].includes(cur.mode) && validThread(cur.thread_id) && !staleThreads.has(cur.thread_id)) {
              reboundThread = cur.thread_id;
            }
          } catch {}
        }
        if (reboundThread) {
          owners.set(row.conversation_key, {
            conversation: row.conversation_key,
            thread_id: reboundThread,
            expires_at: Number.MAX_SAFE_INTEGER,
            transfer_id: row.transfer_id,
            revision: row.revision,
            superseded_by_bind: true,
          });
        } else {
          // Keep an explicit deny entry; never fall back to a former owner.
          owners.set(row.conversation_key, { conversation: row.conversation_key,
            thread_id: 'blocked-owner-transfer:' + row.transfer_id, expires_at: Number.MAX_SAFE_INTEGER,
            transfer_id: row.transfer_id, revision: row.revision, transfer_blocked: true });
        }
      }
    }
    const list = [...owners.values()].sort((a, b) => routingKey(a.conversation).localeCompare(routingKey(b.conversation)));
    return { owners: list, projectionSha256: hash(list) };
  }
  async function verifyRequest(request) {
    // A same-owner row is only a renewal under an exact protected grant marked
    // renewal:true. Legacy transfer semantics remain unchanged.
    const grant = request?.authorizationId ? await readGrant(request.authorizationId) : null;
    if (!request || !validId(request.transferId) || !validThread(request.fromOwner) || !validThread(request.toOwner) ||
        (request.fromOwner === request.toOwner && grant?.renewal !== true) || typeof request.replyTo !== 'string' || !/^[0-9a-f-]{36}$/.test(request.replyTo) ||
        !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0) fail('invalid_transfer_request');
    conversationKey(request.conversationId);
    // Neither event payload nor scope can be submitted by the model: the host
    // retrieves the exact reviewed grant and then the original BB event itself.
    if (!grant || grant.authorizationId !== request.authorizationId) fail('unknown_authorization');
    const event = await readUserEvent(grant.threadId, grant.seq);
    const authorization = validateAuthorization(event, grant, request);
    const target = await readThread(request.toOwner);
    if (!target || target.id !== request.toOwner || !['codex', 'acp-gemini-antigravity'].includes(target.providerId) || target.archivedAt || target.deletedAt)
      fail('target_not_active_codex');
    const incoming = await readIncoming(request.replyTo);
    if (!incoming || incoming.msg_id !== request.replyTo || incoming.direction !== 'inbound' ||
        conversationKey(incoming.conversation_id) !== conversationKey(request.conversationId) ||
        incoming.sender !== grant.incomingSender ||
        !conversationKey(request.conversationId).split(':').slice(1).includes(incoming.sender)) fail('incoming_scope_mismatch');
    return { grant, authorization };
  }
  function checkedCurrent(row) {
    const current = latest(row.conversation_key);
    if (!current || current.transfer_id !== row.transfer_id || current.request_sha256 !== row.request_sha256)
      fail('transfer_superseded');
    checkBinding(row);
    if (row.expires_at <= now()) fail('transfer_expired');
  }
  async function publish(row) {
    if (!publication(row.transfer_id)) {
      // The existing exporter owns atomic file rename. A crash between SQL and
      // publication leaves a pending row; native send must call assertOwner.
      const expected = projectOwners(readLegacyOwners(), row.transfer_id);
      const exported = await exportRouter({ publishingTransferId: row.transfer_id, expectedProjectionSha256: expected.projectionSha256 });
      const actual = await readExport();
      transaction(db, () => {
        checkedCurrent(row);
        const fresh = projectOwners(readLegacyOwners(), row.transfer_id);
        if (fresh.projectionSha256 !== expected.projectionSha256 || exported?.projectionSha256 !== fresh.projectionSha256 ||
            !/^[0-9a-f]{64}$/.test(exported?.exportSha256 ?? '') || exported.exportSha256 !== actual.sha256 ||
            hash(actual.value?.send_owners) !== fresh.projectionSha256) fail('export_revision_or_bytes_changed');
        if (!publication(row.transfer_id)) db.prepare('INSERT INTO send_owner_transfer_publications VALUES(?,?,?,?)')
          .run(row.transfer_id, fresh.projectionSha256, exported.exportSha256, now());
      });
    }
    await assertOwner({ conversationId: row.conversation_key, threadId: row.to_owner, replyTo: row.reply_to, transferId: row.transfer_id });
    const receipt = { ...snapshot(row), from_owner: row.from_owner, reply_to: row.reply_to,
      authorization: { threadId: row.authorization_thread, seq: row.authorization_seq, textSha256: row.authorization_sha256 },
      request_sha256: row.request_sha256, publication: publication(row.transfer_id), status: 'published' };
    return { ...receipt, receipt_sha256: hash(receipt) };
  }
  async function transfer(request) {
    const { grant, authorization } = await verifyRequest(request);
    const requestDigest = hash(request);
    const row = transaction(db, () => {
      const old = db.prepare('SELECT * FROM send_owner_transfers WHERE transfer_id=?').get(request.transferId);
      if (old) {
        if (old.request_sha256 !== requestDigest) fail('idempotency_conflict');
        checkedCurrent(old); return old;
      }
      const key = conversationKey(request.conversationId), bound = binding(key), previous = latest(key);
      if (bound.mode !== 'existing' || bound.thread_id !== request.toOwner) fail('incoming_binding_not_target');
      if ((previous?.revision ?? 0) !== request.expectedRevision) fail('owner_revision_conflict');
      if (currentOwner(key) !== request.fromOwner) fail('from_owner_conflict');
      if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now() || grant.expiresAt > now() + 72 * 3600000)
        fail('invalid_authorization_expiry');
      db.prepare('INSERT INTO send_owner_transfers VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        request.transferId, key, request.expectedRevision + 1, request.fromOwner, request.toOwner, request.replyTo,
        requestDigest, request.authorizationId, authorization.threadId, authorization.seq,
        authorization.userTextSha256, hash(bound), now(), grant.expiresAt);
      return latest(key);
    });
    return publish(row);
  }
  async function assertOwner({ conversationId, threadId, replyTo, transferId }) {
    const row = latest(conversationKey(conversationId));
    if (!row || row.transfer_id !== transferId || row.to_owner !== threadId || row.reply_to !== replyTo)
      fail('native_send_owner_scope_mismatch');
    checkedCurrent(row);
    if (!publication(row.transfer_id)) fail('transfer_not_published');
    const actual = await readExport();
    checkedCurrent(row); // Revalidate after filesystem await; never trust a stale export.
    const matches = (actual.value?.send_owners ?? []).filter(x => routingKey(x.conversation) === row.conversation_key);
    if (matches.length !== 1 || stable(matches[0]) !== stable(snapshot(row))) fail('effective_export_owner_mismatch');
    return snapshot(row);
  }
  // Read-only send assertion. Existing canonical aliases do not need a transfer.
  async function assertNativeOwner({conversationId,threadId,replyTo,transferId,
      expectedBindingSha256,expectedIncomingSender,expiresAt}) {
    const key=conversationKey(conversationId);
    if(!validThread(threadId)||typeof replyTo!=='string'||!/^[0-9a-f-]{36}$/.test(replyTo)||
        !/^[0-9a-f]{64}$/.test(expectedBindingSha256??'')||typeof expectedIncomingSender!=='string'||
        !Number.isSafeInteger(expiresAt)||expiresAt<=now()||typeof readExportSync!=='function')fail('invalid_native_owner_request');
    function bindingsSnapshot() {
      const rows=db.prepare('SELECT conversation_id,thread_id,mode,created_at,note FROM bindings ORDER BY conversation_id').all()
        .filter(x=>routingKey(x.conversation_id)===key);
      if(!rows.length||rows.some(x=>x.mode!=='existing'||x.thread_id!==threadId)||hash(rows)!==expectedBindingSha256)
        fail('native_binding_scope_changed');
      return rows;
    }
    bindingsSnapshot();
    const initial=latest(key);
    if(initial)await assertOwner({conversationId,threadId,replyTo,transferId});
    else if(transferId!==undefined&&transferId!==null)fail('native_transfer_missing');
    const revision=initial?.revision??0;
    const incoming=await readIncoming(replyTo);
    if(!incoming||incoming.msg_id!==replyTo||incoming.direction!=='inbound'||
        conversationKey(incoming.conversation_id)!==key||incoming.sender!==expectedIncomingSender||
        !key.split(':').slice(1).includes(incoming.sender))fail('native_incoming_scope_mismatch');
    function checkExport(actual) {
      if(!actual?.value||!Array.isArray(actual.value.lanes)||!Array.isArray(actual.value.send_owners))fail('native_export_invalid');
      const lanes=actual.value.lanes.filter(x=>typeof x.conversation==='string'&&routingKey(x.conversation)===key);
      if(!lanes.length||lanes.some(x=>x.thread_id!==threadId||x.kind!=='existing'))fail('native_export_lane_mismatch');
      const owners=actual.value.send_owners.filter(x=>typeof x.conversation==='string'&&routingKey(x.conversation)===key);
      if(initial) {
        if(owners.length!==1||stable(owners[0])!==stable(snapshot(initial)))fail('effective_export_owner_mismatch');
      } else if(owners.some(x=>x.thread_id!==threadId||x.transfer_blocked))fail('native_conflicting_send_owner');
    }
    function assertCurrent() {
      if(expiresAt<=now())fail('native_owner_authorization_expired');
      bindingsSnapshot();
      const current=latest(key);
      if(initial){checkedCurrent(initial);if(current?.revision!==revision)fail('native_owner_revision_changed');}
      else if(current)fail('native_owner_revision_changed');
      checkExport(readExportSync());
      return true;
    }
    checkExport(await readExport());
    assertCurrent();
    return Object.freeze({threadId,conversationId,incomingMsgId:replyTo,revision,
      expiresAt:Math.min(expiresAt,initial?.expires_at??expiresAt),bindingSha256:expectedBindingSha256,assertCurrent});
  }

  async function assertScopedOwner({conversationId,threadId,replyTo,transferId,expectedBindingSha256,expectedIncomingSender,expiresAt,authoritySeq}) {
 if(authoritySeq!==8388)fail('ordinary_authority_required');
 const key=conversationKey(conversationId);
 if(!validThread(threadId)||typeof replyTo!=='string'||!/^[0-9a-f-]{36}$/.test(replyTo)||!/^[a-f0-9]{64}$/.test(expectedBindingSha256??'')||typeof expectedIncomingSender!=='string'||!Number.isSafeInteger(expiresAt)||expiresAt<=now()||typeof readExportSync!=='function')fail('invalid_scoped_owner_request');
 function bindingsSnapshot(){
  const rows=db.prepare('SELECT conversation_id,thread_id,mode,created_at,note FROM bindings ORDER BY conversation_id').all().filter(x=>routingKey(x.conversation_id)===key);
  if(!rows.length||rows.some(x=>x.mode!=='existing'||x.thread_id!==threadId)||hash(rows)!==expectedBindingSha256)fail('scoped_binding_changed');
  return rows;
 }
 bindingsSnapshot();
 const initial=latest(key);
 if(initial){
  if(initial.transfer_id!==transferId||initial.to_owner!==threadId)fail('scoped_transfer_mismatch');
  await assertOwner({conversationId,threadId,replyTo:initial.reply_to,transferId:initial.transfer_id});
 }else if(transferId!==undefined&&transferId!==null)fail('scoped_transfer_missing');
 const revision=initial?.revision??0;
 const incoming=await readIncoming(replyTo);
 if(!incoming||incoming.msg_id!==replyTo||incoming.direction!=='inbound'||conversationKey(incoming.conversation_id)!==key||incoming.sender!==expectedIncomingSender||!key.split(':').slice(1).includes(incoming.sender))fail('scoped_incoming_mismatch');
 function checkExport(actual){
  if(!actual?.value||!Array.isArray(actual.value.lanes)||!Array.isArray(actual.value.send_owners))fail('scoped_export_invalid');
  const lanes=actual.value.lanes.filter(x=>typeof x.conversation==='string'&&routingKey(x.conversation)===key),owners=actual.value.send_owners.filter(x=>typeof x.conversation==='string'&&routingKey(x.conversation)===key);
  if(!lanes.length||lanes.some(x=>x.thread_id!==threadId||x.kind!=='existing'))fail('scoped_lane_mismatch');
  if(initial){if(owners.length!==1||stable(owners[0])!==stable(snapshot(initial)))fail('scoped_export_owner_mismatch');}
  else if(owners.some(x=>x.thread_id!==threadId||x.transfer_blocked))fail('scoped_conflicting_owner');
 }
 function assertCurrent(){
  if(expiresAt<=now())fail('scoped_owner_expired');
  bindingsSnapshot();const current=latest(key);
  if(initial){checkedCurrent(initial);if(current?.revision!==revision)fail('scoped_owner_revision_changed');}
  else if(current)fail('scoped_owner_revision_changed');
  checkExport(readExportSync());return true;
 }
 checkExport(await readExport());assertCurrent();
 return Object.freeze({threadId,conversationId,incomingMsgId:replyTo,revision,expiresAt:Math.min(expiresAt,initial?.expires_at??expiresAt),bindingSha256:expectedBindingSha256,assertCurrent});
}

  // JV-9: a sealed first-send grant authorizes one initiator without moving
  // the conversation's existing AIM owner or requiring a synthetic inbound.
  async function assertInitialSend({conversationId,initiatorThreadId,ownerThreadId,transferId,expectedBindingSha256,expectedExportedBindingSha256,ownershipRevision,expiresAt,authoritySeq}) {
    if(authoritySeq!==1362)fail('initial_direct_authority_required');
    const key=conversationKey(conversationId);
    if(!validThread(initiatorThreadId)||!validThread(ownerThreadId)||initiatorThreadId===ownerThreadId||!validId(transferId)||!/^[a-f0-9]{64}$/.test(expectedBindingSha256??'')||!/^[a-f0-9]{64}$/.test(expectedExportedBindingSha256??'')||!Number.isSafeInteger(ownershipRevision)||ownershipRevision<1||!Number.isSafeInteger(expiresAt)||expiresAt<=now()||typeof readExportSync!=='function')fail('invalid_initial_request');
    function bindingsSnapshot(){
      const rows=db.prepare('SELECT conversation_id,thread_id,mode,created_at,note FROM bindings ORDER BY conversation_id').all().filter(x=>routingKey(x.conversation_id)===key);
      if(rows.length!==1||rows.some(x=>x.mode!=='existing'||x.thread_id!==ownerThreadId)||hash(rows)!==expectedBindingSha256)fail('initial_binding_changed');
      return rows;
    }
    bindingsSnapshot();
    const initial=latest(key);
    if(!initial||initial.transfer_id!==transferId||initial.to_owner!==ownerThreadId||initial.revision!==ownershipRevision||initial.binding_sha256!==expectedExportedBindingSha256)fail('initial_owner_mismatch');
    await assertOwner({conversationId,threadId:ownerThreadId,replyTo:initial.reply_to,transferId:initial.transfer_id});
    function checkExport(actual){
      if(!actual?.value||!Array.isArray(actual.value.lanes)||!Array.isArray(actual.value.send_owners))fail('initial_export_invalid');
      const lanes=actual.value.lanes.filter(x=>typeof x.conversation==='string'&&routingKey(x.conversation)===key),owners=actual.value.send_owners.filter(x=>typeof x.conversation==='string'&&routingKey(x.conversation)===key);
      if(!lanes.length||lanes.some(x=>x.thread_id!==ownerThreadId||x.kind!=='existing'))fail('initial_lane_mismatch');
      if(owners.length!==1||stable(owners[0])!==stable(snapshot(initial)))fail('initial_export_owner_mismatch');
    }
    function assertCurrent(){
      if(expiresAt<=now())fail('initial_authorization_expired');
      bindingsSnapshot();checkedCurrent(initial);
      if(latest(key)?.revision!==ownershipRevision)fail('initial_owner_revision_changed');
      checkExport(readExportSync());return true;
    }
    checkExport(await readExport());assertCurrent();
    return Object.freeze({initiatorThreadId,ownerThreadId,conversationId,revision:ownershipRevision,transferId,expiresAt:Math.min(expiresAt,initial.expires_at),bindingSha256:expectedBindingSha256,exportedBindingSha256:expectedExportedBindingSha256,assertCurrent});
  }

  function registerInitialResponse({outboundMsgId,conversationId,sender,threadId,laneId,expiresAt}) {
    if(!validId(outboundMsgId)||typeof conversationId!=='string'||conversationKey(conversationId)!==conversationKey(`dm:${SELF_AGENT}:${sender}`)||!validThread(threadId)||typeof laneId!=='string'||!laneId.startsWith('initial-response:')||!Number.isSafeInteger(expiresAt)||expiresAt<=now())fail('invalid_initial_response_route');
    const existing=db.prepare('SELECT * FROM initial_response_routes WHERE outbound_msg_id=?').get(outboundMsgId);
    if(existing){if(existing.conversation_id!==conversationId||existing.sender!==sender||existing.thread_id!==threadId||existing.lane_id!==laneId||existing.expires_at!==expiresAt)fail('initial_response_route_conflict');return existing;}
    db.prepare('INSERT INTO initial_response_routes VALUES (?,?,?,?,?,?,?)').run(outboundMsgId,conversationId,sender,threadId,laneId,expiresAt,new Date(now()).toISOString());
    return db.prepare('SELECT * FROM initial_response_routes WHERE outbound_msg_id=?').get(outboundMsgId);
  }

  async function initialResponseTarget({primarySource,incomingMsgId}) {
    if(primarySource!==true||!validId(incomingMsgId)||typeof readInitialOutbound!=='function'||typeof readInitialInbound!=='function')return null;
    const inbound=await readInitialInbound(incomingMsgId);
    if(!inbound||inbound.direction!=='inbound'||!Number.isSafeInteger(inbound.rowid)||typeof inbound.text!=='string')return null;
    const correlated=id=>inbound.text.includes(id)||new RegExp('(?:^|\\n)\\s*(?:reply_to|review_reply_to)\\s*=\\s*'+id+'\\s*(?:\\n|$)').test(inbound.text);
    const prior=db.prepare('SELECT u.*,r.conversation_id,r.sender FROM initial_response_uses u JOIN initial_response_routes r ON r.outbound_msg_id=u.outbound_msg_id WHERE u.inbound_msg_id=?').get(incomingMsgId);
    if(prior)return prior.conversation_id===inbound.conversation_id&&prior.sender===inbound.sender&&correlated(prior.outbound_msg_id)?{threadId:prior.thread_id,laneId:prior.lane_id,outboundMsgId:prior.outbound_msg_id}:null;
    const routes=db.prepare('SELECT * FROM initial_response_routes WHERE conversation_id=? AND sender=? ORDER BY created_at').all(inbound.conversation_id,inbound.sender);
    for(const route of routes){
      if(route.expires_at<=now()||!correlated(route.outbound_msg_id))continue;
      const outbound=await readInitialOutbound(route.outbound_msg_id);
      if(!outbound||!Number.isSafeInteger(outbound.rowid)||outbound.rowid>=inbound.rowid||outbound.conversation_id!==route.conversation_id||outbound.sender!==SELF_AGENT||outbound.caller_thread!==route.thread_id)continue;
      return transaction(db,()=>{
        const current=db.prepare('SELECT * FROM initial_response_uses WHERE inbound_msg_id=? OR outbound_msg_id=?').all(incomingMsgId,route.outbound_msg_id);
        if(current.length)return current.length===1&&current[0].inbound_msg_id===incomingMsgId?{threadId:current[0].thread_id,laneId:current[0].lane_id,outboundMsgId:current[0].outbound_msg_id}:null;
        db.prepare('INSERT INTO initial_response_uses VALUES (?,?,?,?,?)').run(route.outbound_msg_id,incomingMsgId,route.thread_id,route.lane_id,new Date(now()).toISOString());
        return {threadId:route.thread_id,laneId:route.lane_id,outboundMsgId:route.outbound_msg_id};
      });
    }
    return null;
  }

  return { transfer, projectOwners, assertOwner, assertNativeOwner, assertScopedOwner, assertInitialSend, registerInitialResponse, initialResponseTarget, revision: conv => latest(conversationKey(conv))?.revision ?? 0 };
}

export function sdkUserEventReader(bb) {
  return async (threadId, seq) => {
    const rows = await bb.sdk.threads.events.list({ threadId, afterSeq: String(seq - 1), beforeSeq: String(seq + 1),
      limit: '3', order: 'asc', types: ['client/turn/requested'] });
    const matches = rows.filter(row => row.threadId === threadId && row.seq === seq);
    if (matches.length !== 1) fail('user_event_not_unique');
    return matches[0];
  };
}
