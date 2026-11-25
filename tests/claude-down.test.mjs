import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, chmod, readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

// Explicit Claude unavailability supersedes pool health. Historical letters stay put.
test("legacy Claude routes divert regardless of pool state without replaying old deliveries", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-claude-down-`);
  Object.assign(process.env, {
    HOME: dir, MURMUR_LANES_FILE: `${dir}/lanes.json`, MURMUR_DB: `${dir}/messages.db`, MURMUR_QUIET_HOLD: "0",
    MURMUR_CLAUDE_CACHE_MS: "0", BB_CLI: `${dir}/bb`, FAKE_POOL_STATE: `${dir}/pool-state`,
  });
  await writeFile(`${dir}/bb`, `#!/bin/bash
s=$(cat "$FAKE_POOL_STATE")
[ "$s" = fail ] && exit 1
echo "[{\\"provider\\":\\"claude\\",\\"enabled\\":true,\\"status\\":\\"$s\\",\\"fiveHourUtilization\\":0.1,\\"sevenDayUtilization\\":0.1},{\\"provider\\":\\"codex\\",\\"enabled\\":true,\\"status\\":\\"ready\\"}]"
`);
  await chmod(`${dir}/bb`, 0o755);
  const pool = (s) => writeFile(`${dir}/pool-state`, s);
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({ project: "proj_fixture", environment: dir, lanes: [{ id: "fixture", thread_id: "thr_lane", model: "fixture", reasoning: "medium", title: "fixture", prompt: "fixture", conversations: [".*"] }] }));
  const source = new Database(process.env.MURMUR_DB);
  source.exec("CREATE TABLE local_messages(conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  const inbound = (conv, id) => source.prepare("INSERT INTO local_messages VALUES(?,?,?,?,?,?)").run(conv, id, "inbound", "agent-sasha", `request ${id}`, new Date().toISOString()).lastInsertRowid;
  const stuck = inbound("dm:agent-jarvis:agent-sasha", "m-stuck");
  const providers = { thr_claude: "claude-code", thr_backup: "codex", thr_lane: "codex" };
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({ pluginId: "murmur", dataDir: `${dir}/plugin`, settings: { fallbackThread: "thr_backup" },
    sdk: { threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: providers[threadId] ?? "claude-code", projectId: "proj_fixture", title: threadId }), send: async () => ({}) } } });
  await plugin(bb);
  const db = bb.storage.database();
  for (const conv of ["aim-fixture", "aim-fixture-2", "aim-fixture-3"]) db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run(conv,"thr_claude","existing","legacy",new Date().toISOString(),null);
  db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?)").run(Number(stuck), "dm:agent-jarvis:agent-sasha", "agent-sasha", "thr_claude", "fixture", "hook", new Date().toISOString(), "delivered", null);
  const sends = () => harness.inspection.sdk.callsTo("threads.send");
  const row = (id) => db.prepare("SELECT thread_id, lane, status FROM deliveries WHERE rowid_m=?").get(Number(id));
  try {
    // пул не отвечает — состояние неизвестно, ничего не трогаем
    await pool("fail");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(stuck).thread_id, "thr_claude");
    assert.equal(sends().length, 0);
    // No automatic historical replay, including a pool error.
    await pool("error");
    await harness.behavior.runCli(["deliver"]);
    assert.deepEqual(row(stuck), { thread_id: "thr_claude", lane: "fixture", status: "delivered" });
    assert.equal(sends().length, 0);
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().length, 0);
    // новое письмо в лейн Claude — сразу резерву, с пометкой исходного треда
    const fresh = inbound("aim-fixture", "11111111-2222-4333-8444-555555555555");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(fresh).thread_id, "thr_backup");
    assert.equal(row(fresh).lane, "failover:conv:aim-fixture");
    assert.match(JSON.stringify(sends().at(-1)), /Claude недоступен по решению Alex; письмо шло в thr_claude/);
    assert.match(JSON.stringify(sends().at(-1)), /Murmur inbound → резерв/);
    const prompt = JSON.stringify(sends().at(-1));
    assert.match(prompt, /11111111-2222-4333-8444-555555555555/);
    assert.match(prompt, /murmur_codex_send/);
    assert.doesNotMatch(prompt, /bb murmur relay/);
    assert.doesNotMatch(JSON.stringify(sends().at(-1)), /Перед первым ответом резервного треда — claim/);
    // резерв в экспорте роутера — вид lane: router-consent и рубрика лейна
    const exp = JSON.parse(await readFile(`${dir}/.bb/murmur-router-threads.json`, "utf8"));
    assert.ok(exp.lanes.some((l) => l.id === "lane:reserve" && l.thread_id === "thr_backup" && l.kind === "lane"));
    const laneConfig = JSON.parse(await readFile(process.env.MURMUR_LANES_FILE, "utf8"));
    laneConfig.lanes = [
      {id:"serverpilot",thread_id:"thr_serverpilot",conversations:["^dm:agent-jarvis:sp-"]},
      {id:"general",thread_id:"thr_general",conversations:[".*"]},
    ];
    Object.assign(providers, {thr_serverpilot:"codex", thr_general:"codex"});
    await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify(laneConfig));
    for (const [peer, lane] of [["sp-fixture", "serverpilot"], ["other-fixture", "general"]]) {
      const msg = "fixture-message-full-id-" + lane;
      const id = inbound("dm:agent-jarvis:" + peer, msg);
      await harness.behavior.runCli(["deliver"]);
      assert.equal(row(id).thread_id, "thr_" + lane);
      const delivered = JSON.stringify(sends().at(-1));
      assert.match(delivered, /murmur_codex_send/);
      assert.ok(delivered.includes(msg));
      assert.doesNotMatch(delivered, /bb murmur relay/);
    }
    // Pool recovery does not override Alex's explicit unavailability.
    await pool("ready");
    const after = inbound("aim-fixture-2", "m-after");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(after).thread_id, "thr_backup");
    assert.equal(row(after).lane, "failover:conv:aim-fixture-2");
    // ответ резерва не закрепляет беседу: после оживления Claude она идёт лейну, а не резерву
    await mkdir(`${dir}/.bb`, { recursive: true });
    await writeFile(`${dir}/.bb/murmur-affinity.jsonl`, JSON.stringify({ at: new Date().toISOString(), thread: "thr_backup", conv: "aim-fixture-3", src: "relay" }) + "\n");
    const sticky = inbound("aim-fixture-3", "m-sticky");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(sticky).thread_id, "thr_backup");
    assert.equal(db.prepare("SELECT thread_id FROM bindings WHERE conversation_id='aim-fixture-3'").get().thread_id,"thr_claude");
  } finally {
    await harness.lifecycle.dispose();
    source.close();
    await new Promise((r) => setTimeout(r, 30));
    await rm(dir, { recursive: true, force: true });
  }
});
