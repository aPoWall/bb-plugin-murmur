import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, mkdir, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

test("semantic_route_peers: human DMs bypass 72h affinity and zone bindings, route to lane with hints and active zone threads", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-semantic-route-`);
  const dbPath = `${dir}/murmur.db`;
  const affinityPath = `${dir}/.bb/murmur-affinity.jsonl`;
  const routerExportPath = `${dir}/.bb/murmur-router-threads.json`;
  const now = Date.now();

  const fakeThreads = [
    { id: "thread-crm", title: "CRM project", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 5 * 60_000, folder: "Gemini · Project" },
    { id: "thread-offboard", title: "Offboarding project", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 10 * 60_000, folder: "Gemini · Project" },
    { id: "thread-daily", title: "Project-04.12", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 30 * 60_000, folder: "Gemini · Project" },
    { id: "thread-other_folder", title: "Личное", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 2 * 60_000, folder: "Gemini · мои" },
    { id: "thread-lane_project", title: "Murmur · Project lab", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 60_000, folder: "Murmur" },
    { id: "thread-ded", title: "Murmur · dedicated", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 60_000, folder: "Murmur" },
  ];
  const fakeThreadsFile = `${dir}/fake-threads.json`;
  await writeFile(fakeThreadsFile, JSON.stringify(fakeThreads));

  // Fake bb CLI handling thread list, thread search, and project-folders thread_section
  const fakeBb = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const threads = JSON.parse(readFileSync(${JSON.stringify(fakeThreadsFile)}, "utf8"));
if (args[0] === "thread" && args[1] === "list") {
  process.stdout.write(JSON.stringify(threads));
  process.exit(0);
}
if (args[0] === "thread" && args[1] === "search") {
  process.stdout.write(JSON.stringify({ active: { results: [] }, archived: { results: [] } }));
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "rpc" && args[3] === "project-folders" && args[4] === "thread_section") {
  const idx = args.indexOf("--input-file");
  const inp = JSON.parse(readFileSync(args[idx + 1], "utf8"));
  const found = threads.find((t) => t.id === inp.threadId);
  process.stdout.write(JSON.stringify({ section: found ? { compactLabel: found.folder } : null }));
  process.exit(0);
}
process.exit(1);
`;
  const fakeBbPath = `${dir}/bb.mjs`;
  await writeFile(fakeBbPath, fakeBb);
  await chmod(fakeBbPath, 0o755);

  Object.assign(process.env, {
    HOME: dir,
    MURMUR_DB: dbPath,
    MURMUR_AFFINITY_FILE: affinityPath,
    MURMUR_ROUTER_EXPORT: routerExportPath,
    MURMUR_LANES_FILE: `${dir}/lanes.json`,
    MURMUR_QUIET_HOLD: "0",
    MURMUR_REPLY_OVERRIDE_HOURS: "6",
    BB_CLI: fakeBbPath,
  });
  await mkdir(`${dir}/.bb`, { recursive: true });
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({
    project: "proj_fixture",
    environment: dir,
    semantic_route_peers: ["agent-alpha", "agent-bob", "agent-ops", "agent-dana"],
    lanes: [
      {
        id: "project",
        thread_id: "thread-lane_project",
        provider: "acp-gemini-antigravity",
        model: "gemini-4-test",
        reasoning: "medium",
        title: "Murmur · Project lab",
        prompt: "murmur-lane-project",
        conversations: ["^project-"],
        senders: ["agent-alpha", "agent-bob", "agent-ops", "agent-dana", "agent-gamma"],
        zone_label: "Gemini · Project",
      },
    ],
  }));

  const source = new Database(dbPath);
  source.exec("CREATE TABLE local_messages(rowid INTEGER PRIMARY KEY,conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  const inbound = (conv, id, sender, text) =>
    Number(source.prepare("INSERT INTO local_messages(conversation_id,msg_id,direction,sender,text,created_at) VALUES(?,?,?,?,?,?)")
      .run(conv, id, "inbound", sender, text, new Date().toISOString()).lastInsertRowid);

  // Seed cursor
  inbound("dm:agent-alpha:agent-local", "seed-0", "agent-alpha", "seed");

  const threadMap = Object.fromEntries(fakeThreads.map((t) => [t.id, t]));
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({
    pluginId: "murmur",
    dataDir: `${dir}/plugin`,
    settings: { mode: "legacy" },
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          const st = threadMap[threadId] ?? { providerId: "acp-gemini-antigravity", archivedAt: null, title: threadId };
          return makeThreadResponse({ id: threadId, providerId: st.providerId, projectId: "proj_fixture", title: st.title, archivedAt: st.archivedAt });
        },
        send: async () => ({}),
      },
    },
  });

  try {
    await plugin(bb);
    const db = bb.storage.database();
    const sends = () => harness.inspection.sdk.callsTo("threads.send");

    // Seed plugin cursor
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().length, 0);

    // 1. thread-offboard sent to dm:agent-alpha:agent-local 1 min ago (fresh hook affinity).
    // Next inbound about CRM must STILL go to semantic lane thread-lane_project with hint + all active Gemini · Project threads!
    const tSend = new Date(Date.now() - 60_000).toISOString();
    await appendFile(affinityPath, JSON.stringify({ at: tSend, thread: "thread-offboard", conv: "dm:agent-alpha:agent-local", to: "agent-alpha", src: "hook" }) + "\n");
    const rCrm = inbound("dm:agent-alpha:agent-local", "msg-crm-1", "agent-alpha", "Operator requests a CRM review");
    await harness.behavior.runCli(["deliver"]);
    assert.ok(sends().at(-1), JSON.stringify({ state: db.prepare("SELECT * FROM state").all(), deliveries: db.prepare("SELECT * FROM deliveries").all() }));
    assert.equal(sends().at(-1)[0].threadId, "thread-lane_project");
    const laneMsg = sends().at(-1)[0].input[0].text;
    assert.match(laneMsg, /Семантическая маршрутизация/);
    assert.match(laneMsg, /thread-offboard.*только подсказка/);
    assert.match(laneMsg, /thread-crm.*CRM project/);
    assert.match(laneMsg, /thread-offboard.*Offboarding/);
    assert.match(laneMsg, /thread-daily.*Project-04\.12/);
    assert.doesNotMatch(laneMsg, /thread-other_folder/);
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rCrm).thread_id, "thread-lane_project");

    // Reverse DM order (dm:agent-local:agent-alpha) is also semantic-routed
    const rRev = inbound("dm:agent-local:agent-alpha", "msg-crm-rev", "agent-alpha", "обратный порядок DM");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-lane_project");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rRev).thread_id, "thread-lane_project");

    // 2. Stale zone binding on a semantic-routed DM is ignored by resolveRoute and cleared by bb murmur session
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-alpha:agent-local", "thread-offboard", "zone", "Gemini · Project", new Date().toISOString(), "stale zone");
    const rAfterZone = inbound("dm:agent-alpha:agent-local", "msg-crm-2", "agent-alpha", "вопрос про воронку");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-lane_project");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rAfterZone).thread_id, "thread-lane_project");

    // 3. bb murmur session forwards to thread-crm WITHOUT creating sticky 72h zone binding (and clears stale zone binding)
    const ses = await harness.behavior.runCli(["session", "dm:agent-alpha:agent-local", "--thread", "thread-crm", "--note", "CRM вопрос", "--json"]);
    assert.equal(ses.exitCode, 0, ses.stderr);
    const sesOut = JSON.parse(ses.stdout);
    assert.equal(sesOut.threadId, "thread-crm");
    assert.equal(sesOut.sticky, false);
    assert.equal(sends().at(-1)[0].threadId, "thread-crm");
    assert.match(sends().at(-1)[0].input[0].text, /без 72-часовой автопривязки/);
    // Stale zone binding must be gone!
    assert.equal(db.prepare("SELECT * FROM bindings WHERE conversation_id=?").get("dm:agent-alpha:agent-local"), undefined);

    // Even after thread-crm replies (logging fresh hook affinity), the next inbound STILL goes to thread-lane_project with thread-crm as hint!
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thread-crm", conv: "dm:agent-alpha:agent-local", to: "agent-alpha", src: "hook" }) + "\n");
    const rOff = inbound("dm:agent-alpha:agent-local", "msg-offboard-reply", "agent-alpha", "По Паше всё закрыл");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-lane_project");
    assert.match(sends().at(-1)[0].input[0].text, /thread-crm.*только подсказка/);
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rOff).thread_id, "thread-lane_project");

    // 4. bb murmur route & list reflect semantic routing accurately
    const routeRes = await harness.behavior.runCli(["route", "dm:agent-alpha:agent-local", "--json"]);
    assert.equal(routeRes.exitCode, 0);
    const routeJson = JSON.parse(routeRes.stdout);
    assert.equal(routeJson.kind, "lane");
    assert.equal(routeJson.threadId, "thread-lane_project");
    assert.match(routeJson.note, /семантическая маршрутизация/);
    assert.ok(routeJson.candidates.some((c) => c.includes("последний отправитель") && c.includes("thread-crm")));
    assert.ok(routeJson.candidates.some((c) => c.includes("thread-offboard")));

    const listRes = await harness.behavior.runCli(["list", "--json"]);
    assert.equal(listRes.exitCode, 0);
    const alphaConv = JSON.parse(listRes.stdout).find((c) => c.id === "dm:agent-alpha:agent-local");
    assert.equal(alphaConv.session, null);
    assert.equal(alphaConv.binding, null);

    // 5. Explicit manual bind (existing) or dedicated binding STILL works and is not overridden by hook affinity
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-ops:agent-local", "thread-ded", "dedicated", "Dedicated", new Date(now - 3600_000).toISOString(), null);
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thread-crm", conv: "dm:agent-ops:agent-local", to: "agent-ops", src: "hook" }) + "\n");
    const rDed = inbound("dm:agent-ops:agent-local", "msg-ops-ded", "agent-ops", "dedicated ping");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-ded");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rDed).thread_id, "thread-ded");

    // 6. Named topic channel with same peer keeps normal 72h affinity (NOT stripped by semantic_route_peers)
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thread-offboard", conv: "project-alpha-topic-20261204", to: "agent-alpha", src: "hook" }) + "\n");
    const rTopic = inbound("project-alpha-topic-20261204", "msg-topic-1", "agent-alpha", "named channel reply");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-offboard");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rTopic).thread_id, "thread-offboard");

    // 7. Non-listed peer (agent-gamma) keeps existing 72h affinity AND sticky zone binding on bb murmur session
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thread-daily", conv: "dm:agent-gamma:agent-local", to: "agent-gamma", src: "hook" }) + "\n");
    const rGamma = inbound("dm:agent-gamma:agent-local", "msg-deus-1", "agent-gamma", "compass update");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thread-daily");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rGamma).thread_id, "thread-daily");

    const sesGamma = await harness.behavior.runCli(["session", "dm:agent-gamma:agent-local", "--thread", "thread-daily", "--note", "Compass", "--json"]);
    assert.equal(sesGamma.exitCode, 0, sesGamma.stderr);
    assert.equal(JSON.parse(sesGamma.stdout).sticky, true);
    assert.equal(db.prepare("SELECT mode FROM bindings WHERE conversation_id=?").get("dm:agent-gamma:agent-local").mode, "zone");
  } finally {
    await harness.lifecycle.dispose();
    source.close();
    delete process.env.MURMUR_REPLY_OVERRIDE_HOURS;
    delete process.env.MURMUR_AFFINITY_FILE;
    delete process.env.MURMUR_ROUTER_EXPORT;
    delete process.env.MURMUR_LANES_FILE;
    delete process.env.MURMUR_DB;
    delete process.env.BB_CLI;
    await rm(dir, { recursive: true, force: true });
  }
});
