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
    { id: "thr_crm", title: "🟢 CRM для лаборатории в стиле AIMindset", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 5 * 60_000, folder: "Gemini · AIM" },
    { id: "thr_offboard", title: "🟡 Offboarding — Павел Якименко (AIM)", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 10 * 60_000, folder: "Gemini · AIM" },
    { id: "thr_daily", title: "AIM-04.12", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 30 * 60_000, folder: "Gemini · AIM" },
    { id: "thr_other_folder", title: "Личное", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 2 * 60_000, folder: "Gemini · мои" },
    { id: "thr_lane_aim", title: "Murmur · AIM lab", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 60_000, folder: "Murmur" },
    { id: "thr_ded", title: "Murmur · dedicated", providerId: "acp-gemini-antigravity", archivedAt: null, deletedAt: null, updatedAt: now - 60_000, folder: "Murmur" },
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
    semantic_route_peers: ["agent-sasha", "agent-danik", "agent-misha", "agent-ira"],
    lanes: [
      {
        id: "aim",
        thread_id: "thr_lane_aim",
        provider: "acp-gemini-antigravity",
        model: "gemini-4-hydrogen",
        reasoning: "medium",
        title: "Murmur · AIM lab",
        prompt: "murmur-lane-aim",
        conversations: ["^aim-"],
        senders: ["agent-sasha", "agent-danik", "agent-misha", "agent-ira", "agent-deus"],
        zone_label: "Gemini · AIM",
      },
    ],
  }));

  const source = new Database(dbPath);
  source.exec("CREATE TABLE local_messages(rowid INTEGER PRIMARY KEY,conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  const inbound = (conv, id, sender, text) =>
    Number(source.prepare("INSERT INTO local_messages(conversation_id,msg_id,direction,sender,text,created_at) VALUES(?,?,?,?,?,?)")
      .run(conv, id, "inbound", sender, text, new Date().toISOString()).lastInsertRowid);

  // Seed cursor
  inbound("dm:agent-sasha:agent-jarvis", "seed-0", "agent-sasha", "seed");

  const threadMap = Object.fromEntries(fakeThreads.map((t) => [t.id, t]));
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({
    pluginId: "murmur",
    dataDir: `${dir}/plugin`,
    settings: {},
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

    // 1. thr_offboard sent to dm:agent-sasha:agent-jarvis 1 min ago (fresh hook affinity).
    // Next inbound about CRM must STILL go to semantic lane thr_lane_aim with hint + all active Gemini · AIM threads!
    const tSend = new Date(Date.now() - 60_000).toISOString();
    await appendFile(affinityPath, JSON.stringify({ at: tSend, thread: "thr_offboard", conv: "dm:agent-sasha:agent-jarvis", to: "agent-sasha", src: "hook" }) + "\n");
    const rCrm = inbound("dm:agent-sasha:agent-jarvis", "msg-crm-1", "agent-sasha", "Алекс смотрит crm-aim-test.aimindset.org");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thr_lane_aim");
    const laneMsg = sends().at(-1)[0].input[0].text;
    assert.match(laneMsg, /Семантическая маршрутизация/);
    assert.match(laneMsg, /thr_offboard.*только подсказка/);
    assert.match(laneMsg, /thr_crm.*CRM для лаборатории/);
    assert.match(laneMsg, /thr_offboard.*Offboarding/);
    assert.match(laneMsg, /thr_daily.*AIM-04\.12/);
    assert.doesNotMatch(laneMsg, /thr_other_folder/);
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rCrm).thread_id, "thr_lane_aim");

    // Reverse DM order (dm:agent-jarvis:agent-sasha) is also semantic-routed
    const rRev = inbound("dm:agent-jarvis:agent-sasha", "msg-crm-rev", "agent-sasha", "обратный порядок DM");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thr_lane_aim");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rRev).thread_id, "thr_lane_aim");

    // 2. Stale zone binding on a semantic-routed DM is ignored by resolveRoute and cleared by bb murmur session
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-sasha:agent-jarvis", "thr_offboard", "zone", "Gemini · AIM", new Date().toISOString(), "stale zone");
    const rAfterZone = inbound("dm:agent-sasha:agent-jarvis", "msg-crm-2", "agent-sasha", "вопрос про воронку");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thr_lane_aim");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rAfterZone).thread_id, "thr_lane_aim");

    // 3. bb murmur session forwards to thr_crm WITHOUT creating sticky 72h zone binding (and clears stale zone binding)
    const ses = await harness.behavior.runCli(["session", "dm:agent-sasha:agent-jarvis", "--thread", "thr_crm", "--note", "CRM вопрос", "--json"]);
    assert.equal(ses.exitCode, 0, ses.stderr);
    const sesOut = JSON.parse(ses.stdout);
    assert.equal(sesOut.threadId, "thr_crm");
    assert.equal(sesOut.sticky, false);
    assert.equal(sends().at(-1)[0].threadId, "thr_crm");
    assert.match(sends().at(-1)[0].input[0].text, /без 72-часовой автопривязки/);
    // Stale zone binding must be gone!
    assert.equal(db.prepare("SELECT * FROM bindings WHERE conversation_id=?").get("dm:agent-sasha:agent-jarvis"), undefined);

    // Even after thr_crm replies (logging fresh hook affinity), the next inbound STILL goes to thr_lane_aim with thr_crm as hint!
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thr_crm", conv: "dm:agent-sasha:agent-jarvis", to: "agent-sasha", src: "hook" }) + "\n");
    const rOff = inbound("dm:agent-sasha:agent-jarvis", "msg-offboard-reply", "agent-sasha", "По Паше всё закрыл");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thr_lane_aim");
    assert.match(sends().at(-1)[0].input[0].text, /thr_crm.*только подсказка/);
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rOff).thread_id, "thr_lane_aim");

    // 4. bb murmur route & list reflect semantic routing accurately
    const routeRes = await harness.behavior.runCli(["route", "dm:agent-sasha:agent-jarvis", "--json"]);
    assert.equal(routeRes.exitCode, 0);
    const routeJson = JSON.parse(routeRes.stdout);
    assert.equal(routeJson.kind, "lane");
    assert.equal(routeJson.threadId, "thr_lane_aim");
    assert.match(routeJson.note, /семантическая маршрутизация/);
    assert.ok(routeJson.candidates.some((c) => c.includes("последний отправитель") && c.includes("thr_crm")));
    assert.ok(routeJson.candidates.some((c) => c.includes("thr_offboard")));

    const listRes = await harness.behavior.runCli(["list", "--json"]);
    assert.equal(listRes.exitCode, 0);
    const sashaConv = JSON.parse(listRes.stdout).find((c) => c.id === "dm:agent-sasha:agent-jarvis");
    assert.equal(sashaConv.session, null);
    assert.equal(sashaConv.binding, null);

    // 5. Explicit manual bind (existing) or dedicated binding STILL works and is not overridden by hook affinity
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run("dm:agent-misha:agent-jarvis", "thr_ded", "dedicated", "Dedicated", new Date(now - 3600_000).toISOString(), null);
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thr_crm", conv: "dm:agent-misha:agent-jarvis", to: "agent-misha", src: "hook" }) + "\n");
    const rDed = inbound("dm:agent-misha:agent-jarvis", "msg-misha-ded", "agent-misha", "dedicated ping");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thr_ded");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rDed).thread_id, "thr_ded");

    // 6. Named topic channel with same peer keeps normal 72h affinity (NOT stripped by semantic_route_peers)
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thr_offboard", conv: "aim-sasha-topic-20261204", to: "agent-sasha", src: "hook" }) + "\n");
    const rTopic = inbound("aim-sasha-topic-20261204", "msg-topic-1", "agent-sasha", "named channel reply");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thr_offboard");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rTopic).thread_id, "thr_offboard");

    // 7. Non-listed peer (agent-deus) keeps existing 72h affinity AND sticky zone binding on bb murmur session
    await appendFile(affinityPath, JSON.stringify({ at: new Date().toISOString(), thread: "thr_daily", conv: "dm:agent-deus:agent-jarvis", to: "agent-deus", src: "hook" }) + "\n");
    const rDeus = inbound("dm:agent-deus:agent-jarvis", "msg-deus-1", "agent-deus", "compass update");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().at(-1)[0].threadId, "thr_daily");
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(rDeus).thread_id, "thr_daily");

    const sesDeus = await harness.behavior.runCli(["session", "dm:agent-deus:agent-jarvis", "--thread", "thr_daily", "--note", "Compass", "--json"]);
    assert.equal(sesDeus.exitCode, 0, sesDeus.stderr);
    assert.equal(JSON.parse(sesDeus.stdout).sticky, true);
    assert.equal(db.prepare("SELECT mode FROM bindings WHERE conversation_id=?").get("dm:agent-deus:agent-jarvis").mode, "zone");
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
