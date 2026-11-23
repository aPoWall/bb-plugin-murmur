import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

// Two real source DBs, one shared routing/delivery policy. First contact never replays history.
test("JARVIS and Kimi sources keep independent cursors and route to their owners", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-multi-source-`);
  const mainDb = `${dir}/main.db`;
  const kimiDb = `${dir}/kimi.db`;
  Object.assign(process.env, {
    HOME: dir,
    MURMUR_DB: mainDb,
    MURMUR_EXTRA_SOURCES: JSON.stringify([{ id: "kimi", db: kimiDb, self: "agent-kimi" }]),
    MURMUR_LANES_FILE: `${dir}/lanes.json`,
    MURMUR_QUIET_HOLD: "0",
    BB_CLI: `${dir}/bb`,
  });
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({
    project: "proj_fixture", environment: dir,
    lanes: [{ id: "general", thread_id: "thr_lane", model: "fixture", reasoning: "medium", title: "fixture", prompt: "fixture", conversations: [".*"] }],
  }));
  await writeFile(process.env.BB_CLI, "#!/bin/sh\nexit 1\n");
  await chmod(process.env.BB_CLI, 0o755);
  const makeSource = (path) => {
    const source = new Database(path);
    source.exec("CREATE TABLE local_messages(rowid INTEGER PRIMARY KEY,conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
    return source;
  };
  const main = makeSource(mainDb);
  const kimi = makeSource(kimiDb);
  const inbound = (db, conv, id, sender) => db.prepare("INSERT INTO local_messages(conversation_id,msg_id,direction,sender,text,created_at) VALUES(?,?,?,?,?,?)")
    .run(conv, id, "inbound", sender, `request ${id}`, new Date().toISOString()).lastInsertRowid;
  inbound(main, "dm:agent-jarvis:agent-sasha", "old-main", "agent-sasha");
  inbound(kimi, "dm:agent-kimi:agent-ternovsky", "old-kimi", "agent-ternovsky");
  const providers = { thr_main: "codex", thr_kimi: "pi", thr_lane: "codex" };
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({
    pluginId: "murmur", dataDir: `${dir}/plugin`, settings: {},
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: providers[threadId] ?? "codex", projectId: "proj_fixture", title: threadId }),
        send: async () => ({}),
      },
    },
  });
  try {
    await plugin(bb);
    const db = bb.storage.database();
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-jarvis:agent-sasha", "thr_main", "existing", "main", new Date().toISOString(), null);
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-kimi:agent-ternovsky", "thr_kimi", "existing", "kimi", new Date().toISOString(), null);
    let result = await harness.behavior.runCli(["deliver"]);
    assert.equal(result.exitCode, 0);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length, 0);
    const firstMain = inbound(main, "dm:agent-jarvis:agent-sasha", "new-main", "agent-sasha");
    const firstKimi = inbound(kimi, "dm:agent-kimi:agent-ternovsky", "new-kimi", "agent-ternovsky");
    result = await harness.behavior.runCli(["deliver"]);
    assert.equal(result.exitCode, 0);
    const sends = harness.inspection.sdk.callsTo("threads.send");
    assert.equal(sends.length, 2);
    assert.deepEqual(new Set(sends.map((x) => x[0].threadId)), new Set(["thr_main", "thr_kimi"]));
    const kimiSend = sends.find((x) => x[0].threadId === "thr_kimi");
    assert.match(kimiSend[0].input[0].text, /mcp_call\(server="murmur", tool="murmur_send"/);
    assert.doesNotMatch(kimiSend[0].input[0].text, /--via-lane/);
    assert.equal(db.prepare("SELECT value FROM state WHERE key='cursor'").get().value, String(firstMain));
    assert.equal(db.prepare("SELECT value FROM state WHERE key='cursor:kimi'").get().value, String(firstKimi));
    assert.equal(db.prepare("SELECT count(*) AS n FROM source_deliveries WHERE source='kimi' AND rowid_m=?").get(Number(firstKimi)).n, 1);
  } finally {
    await harness.lifecycle.dispose();
    main.close(); kimi.close();
    delete process.env.MURMUR_EXTRA_SOURCES;
  }
});
