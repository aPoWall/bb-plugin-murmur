import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, mkdir, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

test("smart router: recent active sender intercepts replies over existing/zone binding without mutating binding", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-reply-override-`);
  const dbPath = `${dir}/murmur.db`;
  const affinityPath = `${dir}/.bb/murmur-affinity.jsonl`;
  Object.assign(process.env, {
    HOME: dir,
    MURMUR_DB: dbPath,
    MURMUR_AFFINITY_FILE: affinityPath,
    MURMUR_LANES_FILE: `${dir}/lanes.json`,
    MURMUR_QUIET_HOLD: "0",
    MURMUR_REPLY_OVERRIDE_HOURS: "6",
    BB_CLI: `${dir}/bb`,
  });
  await mkdir(`${dir}/.bb`, { recursive: true });
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({
    project: "proj_fixture",
    environment: dir,
    lanes: [{ id: "general", thread_id: "thread-lane", model: "fixture", reasoning: "medium", title: "fixture", prompt: "fixture", conversations: [".*"] }],
  }));
  await writeFile(process.env.BB_CLI, "#!/bin/sh\nexit 1\n");
  await chmod(process.env.BB_CLI, 0o755);

  const source = new Database(dbPath);
  source.exec("CREATE TABLE local_messages(rowid INTEGER PRIMARY KEY,conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  const inbound = (conv, id, sender, text) =>
    Number(source.prepare("INSERT INTO local_messages(conversation_id,msg_id,direction,sender,text,created_at) VALUES(?,?,?,?,?,?)")
      .run(conv, id, "inbound", sender, text, new Date().toISOString()).lastInsertRowid);

  // Seed cursor before test messages
  inbound("dm:agent-ops:agent-local", "seed-0", "agent-ops", "seed");

  const threadState = {
    "thread-project": { providerId: "acp-gemini-antigravity", archivedAt: null, title: "Project-25.11" },
    "thread-sender": { providerId: "acp-gemini-antigravity", archivedAt: null, title: "Broadcast thread" },
    "thread-ded": { providerId: "codex", archivedAt: null, title: "Dedicated Kimi" },
    "thread-lane": { providerId: "acp-gemini-antigravity", archivedAt: null, title: "Lane" },
  };

  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({
    pluginId: "murmur",
    dataDir: `${dir}/plugin`,
    settings: { mode: "legacy" },
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          const st = threadState[threadId] ?? { providerId: "acp-gemini-antigravity", archivedAt: null, title: threadId };
          return makeThreadResponse({ id: threadId, providerId: st.providerId, projectId: "proj_fixture", title: st.title, archivedAt: st.archivedAt });
        },
        send: async () => ({}),
      },
    },
  });

  try {
    await plugin(bb);
    const db = bb.storage.database();
    const t0 = new Date(Date.now() - 3600_000).toISOString(); // 1h ago
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-ops:agent-local", "thread-project", "existing", "Project", t0, null);
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-local:agent-relay", "thread-ded", "dedicated", "Kimi", t0, null);

    // Seed plugin cursor
    await harness.behavior.runCli(["deliver"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length, 0);

    // 1. thread-sender sends to dm:agent-ops:agent-local (newer than thread-project's binding) -> reply goes to thread-sender!
    const tSend = new Date(Date.now() - 60_000).toISOString();
    await appendFile(affinityPath, JSON.stringify({ at: tSend, thread: "thread-sender", conv: "dm:agent-ops:agent-local", to: "agent-ops", src: "hook" }) + "\n");
    const r1 = inbound("dm:agent-ops:agent-local", "m-reply-1", "agent-ops", "принял");
    await harness.behavior.runCli(["deliver"]);
    const sends = () => harness.inspection.sdk.callsTo("threads.send");
    assert.equal(sends().at(-1)[0].threadId, "thread-sender");
    assert.match(sends().at(-1)[0].input[0].text, /перехвачен поверх привязки thread-project/);
    // Permanent binding stays untouched in DB
    assert.equal(db.prepare("SELECT thread_id FROM bindings WHERE conversation_id=?").get("dm:agent-ops:agent-local").thread_id, "thread-project");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(r1).thread_id, "thread-sender");

    // 2. dedicated binding is NEVER overridden even if thread-sender writes there
    await appendFile(affinityPath, JSON.stringify({ at: tSend, thread: "thread-sender", conv: "dm:agent-relay:agent-local", to: "agent-relay", src: "hook" }) + "\n");
    const rDed = inbound("dm:agent-relay:agent-local", "m-ded-1", "agent-relay", "smoke reply");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-ded");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rDed).thread_id, "thread-ded");

    // 3. Archiving thread-sender immediately reverts routing to thread-project without unarchiving thread-sender
    threadState["thread-sender"].archivedAt = Date.now();
    const rArch = inbound("dm:agent-ops:agent-local", "m-reply-2", "agent-ops", "next project task");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-project");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rArch).thread_id, "thread-project");
    threadState["thread-sender"].archivedAt = null;

    // 4. Explicit release from thread-sender immediately reverts to thread-project
    const rel = await harness.behavior.runCli(["release", "dm:agent-ops:agent-local"]);
    assert.equal(rel.exitCode, 0);
    assert.match(rel.stdout, /возврат к привязке thread-project/);
    const rRel = inbound("dm:agent-ops:agent-local", "m-reply-3", "agent-ops", "after release");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-project");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rRel).thread_id, "thread-project");

    // 5. Newer send from thread-project beats thread-sender's earlier send
    const tSender2 = new Date(Date.now() - 30_000).toISOString();
    const tAim2 = new Date(Date.now() - 10_000).toISOString();
    await appendFile(affinityPath, JSON.stringify({ at: tSender2, thread: "thread-sender", conv: "dm:agent-ops:agent-local", src: "hook" }) + "\n");
    await appendFile(affinityPath, JSON.stringify({ at: tAim2, thread: "thread-project", conv: "dm:agent-ops:agent-local", src: "hook" }) + "\n");
    const rAim = inbound("dm:agent-ops:agent-local", "m-reply-4", "agent-ops", "reply to project");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-project");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rAim).thread_id, "thread-project");

    // 6. Expired override (> MURMUR_REPLY_OVERRIDE_HOURS) reverts to thread-project
    const tOldSender = new Date(Date.now() - 8 * 3600_000).toISOString();
    const tEvenOlderBind = new Date(Date.now() - 10 * 3600_000).toISOString();
    db.prepare("UPDATE bindings SET created_at=? WHERE conversation_id=?").run(tEvenOlderBind, "dm:agent-ops:agent-local");
    await writeFile(affinityPath, JSON.stringify({ at: tOldSender, thread: "thread-sender", conv: "dm:agent-ops:agent-local", src: "hook" }) + "\n");
    const rExp = inbound("dm:agent-ops:agent-local", "m-reply-5", "agent-ops", "after expiry");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-project");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rExp).thread_id, "thread-project");
  } finally {
    await harness.lifecycle.dispose();
    source.close();
    delete process.env.MURMUR_REPLY_OVERRIDE_HOURS;
    delete process.env.MURMUR_AFFINITY_FILE;
    await rm(dir, { recursive: true, force: true });
  }
});
