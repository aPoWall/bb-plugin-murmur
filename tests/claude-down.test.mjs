import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, chmod, readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { installSqliteFixture } from "./sqlite-fixture.mjs";

// Explicit Claude unavailability supersedes pool health. Historical letters stay put.
test("legacy Claude routes divert regardless of pool state without replaying old deliveries", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-claude-down-`);
  await installSqliteFixture(dir);
  Object.assign(process.env, {
    HOME: dir, MURMUR_LANES_FILE: `${dir}/lanes.json`, MURMUR_DB: `${dir}/messages.db`, MURMUR_QUIET_HOLD: "0",
    MURMUR_CLAUDE_CACHE_MS: "0", BB_CLI: `${dir}/bb`, FAKE_POOL_STATE: `${dir}/pool-state`,
    MURMUR_ROUTER_EXPORT: `${dir}/router.json`, MURMUR_AFFINITY_FILE: `${dir}/affinity.jsonl`,
  });
  await writeFile(`${dir}/bb`, `#!/bin/bash
s=$(cat "$FAKE_POOL_STATE")
[ "$s" = fail ] && exit 1
echo "[{\\"provider\\":\\"claude\\",\\"enabled\\":true,\\"status\\":\\"$s\\",\\"fiveHourUtilization\\":0.1,\\"sevenDayUtilization\\":0.1},{\\"provider\\":\\"codex\\",\\"enabled\\":true,\\"status\\":\\"ready\\"}]"
`);
  await chmod(`${dir}/bb`, 0o755);
  const pool = (s) => writeFile(`${dir}/pool-state`, s);
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({ project: "proj_fixture", environment: dir, lanes: [{ id: "fixture", thread_id: "thread-lane", model: "fixture", reasoning: "medium", title: "fixture", prompt: "fixture", conversations: [".*"] }] }));
  const source = new Database(process.env.MURMUR_DB);
  source.exec("CREATE TABLE local_messages(conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  const inbound = (conv, id) => source.prepare("INSERT INTO local_messages VALUES(?,?,?,?,?,?)").run(conv, id, "inbound", "agent-alpha", `request ${id}`, new Date().toISOString()).lastInsertRowid;
  const stuck = inbound("dm:agent-local:agent-alpha", "m-stuck");
  const providers = { "thread-claude": "claude-code", "thread-backup": "codex", "thread-lane": "codex" };
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({ pluginId: "murmur", dataDir: `${dir}/plugin`, settings: { mode: "legacy", fallbackThread: "thread-backup" },
    sdk: { threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: providers[threadId] ?? "claude-code", projectId: "proj_fixture", title: threadId }), send: async () => ({}) } } });
  await plugin(bb);
  const db = bb.storage.database();
  for (const conv of ["project-fixture", "project-fixture-2", "project-fixture-3"]) db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run(conv,"thread-claude","existing","legacy",new Date().toISOString(),null);
  db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?)").run(Number(stuck), "dm:agent-local:agent-alpha", "agent-alpha", "thread-claude", "fixture", "hook", new Date().toISOString(), "delivered", null);
  const sends = () => harness.inspection.sdk.callsTo("threads.send");
  const row = (id) => db.prepare("SELECT thread_id, lane, status FROM deliveries WHERE rowid_m=?").get(Number(id));
  try {
    // пул не отвечает — состояние неизвестно, ничего не трогаем
    await pool("fail");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(stuck).thread_id, "thread-claude");
    assert.equal(sends().length, 0);
    // No automatic historical replay, including a pool error.
    await pool("error");
    await harness.behavior.runCli(["deliver"]);
    assert.deepEqual(row(stuck), { thread_id: "thread-claude", lane: "fixture", status: "delivered" });
    assert.equal(sends().length, 0);
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().length, 0);
    // новое письмо в лейн Claude — сразу резерву, с пометкой исходного треда
    const fresh = inbound("project-fixture", "11111111-2222-4333-8444-555555555555");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(fresh).thread_id, "thread-backup");
    assert.equal(row(fresh).lane, "failover:conv:project-fixture");
    assert.match(JSON.stringify(sends().at(-1)), /Claude недоступен по настройке оператора; письмо шло в thread-claude/);
    assert.match(JSON.stringify(sends().at(-1)), /Murmur inbound → reserve/);
    const prompt = JSON.stringify(sends().at(-1));
    assert.match(prompt, /11111111-2222-4333-8444-555555555555/);
    assert.match(prompt, /configured native sender/);
    assert.doesNotMatch(prompt, /bb murmur relay/);
    assert.doesNotMatch(JSON.stringify(sends().at(-1)), /Перед первым ответом резервного треда — claim/);
    // резерв в экспорте роутера — вид lane: router-consent и рубрика лейна
    const exp = JSON.parse(await readFile(`${dir}/router.json`, "utf8"));
    assert.ok(exp.lanes.some((l) => l.id === "lane:reserve" && l.thread_id === "thread-backup" && l.kind === "lane"));
    const laneConfig = JSON.parse(await readFile(process.env.MURMUR_LANES_FILE, "utf8"));
    laneConfig.lanes = [
      {id:"infrastructure",thread_id:"thread-infrastructure",conversations:["^dm:agent-local:sp-"]},
      {id:"general",thread_id:"thread-general",conversations:[".*"]},
    ];
    Object.assign(providers, {"thread-infrastructure":"codex", "thread-general":"codex"});
    await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify(laneConfig));
    for (const [peer, lane] of [["sp-fixture", "infrastructure"], ["other-fixture", "general"]]) {
      const msg = "fixture-message-full-id-" + lane;
      const id = inbound("dm:agent-local:" + peer, msg);
      await harness.behavior.runCli(["deliver"]);
      assert.equal(row(id).thread_id, "thread-" + lane);
      const delivered = JSON.stringify(sends().at(-1));
      assert.match(delivered, /configured native sender/);
      assert.ok(delivered.includes(msg));
      assert.doesNotMatch(delivered, /bb murmur relay/);
    }
    // Pool recovery does not override the operator's explicit unavailability setting.
    await pool("ready");
    const after = inbound("project-fixture-2", "m-after");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(after).thread_id, "thread-backup");
    assert.equal(row(after).lane, "failover:conv:project-fixture-2");
    // ответ резерва не закрепляет беседу: после оживления Claude она идёт лейну, а не резерву
    await mkdir(`${dir}/.bb`, { recursive: true });
    await writeFile(`${dir}/affinity.jsonl`, JSON.stringify({ at: new Date().toISOString(), thread: "thread-backup", conv: "project-fixture-3", src: "relay" }) + "\n");
    const sticky = inbound("project-fixture-3", "m-sticky");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(sticky).thread_id, "thread-backup");
    assert.equal(db.prepare("SELECT thread_id FROM bindings WHERE conversation_id='project-fixture-3'").get().thread_id,"thread-claude");
  } finally {
    await harness.lifecycle.dispose();
    source.close();
    await new Promise((r) => setTimeout(r, 30));
    await rm(dir, { recursive: true, force: true });
  }
});
