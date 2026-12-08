import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

// Two real source DBs, one shared routing policy. First contact never replays history.
test("configured sources keep independent cursors and route to their owners", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-multi-source-`);
  const mainDb = `${dir}/main.db`;
  const relayDb = `${dir}/relay.db`;
  Object.assign(process.env, {
    HOME: dir,
    MURMUR_SOURCE_ID: "main",
    MURMUR_SOURCES_JSON: JSON.stringify([
      { id: "main", db: mainDb, self: "agent-local" },
      { id: "relay", db: relayDb, self: "agent-relay" },
    ]),
    MURMUR_LANES_FILE: `${dir}/lanes.json`,
    MURMUR_QUIET_HOLD: "0",
    BB_CLI: `${dir}/bb`,
  });
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({
    project: "proj_fixture", environment: dir,
    lanes: [{ id: "general", thread_id: "thread-lane", model: "fixture", reasoning: "medium", title: "fixture", prompt: "fixture", conversations: [".*"] }],
  }));
  await writeFile(process.env.BB_CLI, "#!/bin/sh\nexit 1\n");
  await chmod(process.env.BB_CLI, 0o755);
  const makeSource = (path) => {
    const source = new Database(path);
    source.exec("CREATE TABLE local_messages(rowid INTEGER PRIMARY KEY,conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
    return source;
  };
  const main = makeSource(mainDb);
  const relay = makeSource(relayDb);
  const inbound = (db, conv, id, sender) => db.prepare("INSERT INTO local_messages(conversation_id,msg_id,direction,sender,text,created_at) VALUES(?,?,?,?,?,?)")
    .run(conv, id, "inbound", sender, `request ${id}`, new Date().toISOString()).lastInsertRowid;
  inbound(main, "dm:agent-local:agent-alpha", "old-main", "agent-alpha");
  inbound(relay, "dm:agent-relay:agent-peer", "old-relay", "agent-peer");
  const providers = { "thread-main": "codex", "thread-relay": "pi", "thread-lane": "codex" };
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({
    pluginId: "murmur", dataDir: `${dir}/plugin`, settings: { mode: "legacy" },
    sdk: { threads: {
      get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: providers[threadId] ?? "codex", projectId: "proj_fixture", title: threadId }),
      send: async () => ({}),
    } },
  });
  try {
    await plugin(bb);
    const db = bb.storage.database();
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-local:agent-alpha", "thread-main", "existing", "main", new Date().toISOString(), null);
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-relay:agent-peer", "thread-relay", "existing", "relay", new Date().toISOString(), null);
    let result = await harness.behavior.runCli(["deliver"]);
    assert.equal(result.exitCode, 0);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length, 0);
    const firstMain = inbound(main, "dm:agent-local:agent-alpha", "new-main", "agent-alpha");
    const firstRelay = inbound(relay, "dm:agent-relay:agent-peer", "new-relay", "agent-peer");
    result = await harness.behavior.runCli(["deliver"]);
    assert.equal(result.exitCode, 0);
    const sends = harness.inspection.sdk.callsTo("threads.send");
    assert.equal(sends.length, 2, JSON.stringify({ result, sends, state: db.prepare("SELECT * FROM state").all(), sourceDeliveries: db.prepare("SELECT * FROM source_deliveries").all() }));
    assert.deepEqual(new Set(sends.map((x) => x[0].threadId)), new Set(["thread-main", "thread-relay"]));
    const relaySend = sends.find((x) => x[0].threadId === "thread-relay");
    assert.match(relaySend[0].input[0].text, /mcp_call\(server="murmur", tool="murmur_send"/);
    assert.doesNotMatch(relaySend[0].input[0].text, /--via-lane/);
    assert.equal(db.prepare("SELECT value FROM state WHERE key='cursor'").get().value, String(firstMain));
    assert.equal(db.prepare("SELECT value FROM state WHERE key='cursor:relay'").get().value, String(firstRelay));
    assert.equal(db.prepare("SELECT count(*) AS n FROM source_deliveries WHERE source='relay' AND rowid_m=?").get(Number(firstRelay)).n, 1);
  } finally {
    await harness.lifecycle.dispose();
    main.close(); relay.close();
    delete process.env.MURMUR_SOURCES_JSON;
    delete process.env.MURMUR_SOURCE_ID;
    await rm(dir, { recursive: true, force: true });
  }
});
