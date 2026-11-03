import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, chmod, readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { installSqliteFixture } from "./sqlite-fixture.mjs";

// 20.10: Claude лёг по пулу (недельный лимит 19.10, invalid_grant 20.10), а письма шли в Claude-треды
// и висели часами. Проверяем: застрявшее в Claude-треде уходит резерву, новое — сразу резерву,
// при живом Claude и при неизвестном состоянии пула маршрут не меняется.
test("Claude down by pool: stuck and new inbound go to the Codex fallback; up or unknown keeps the route", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-claude-down-`);
  await installSqliteFixture(dir);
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
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({ project: "proj_fixture", environment: dir, lanes: [{ id: "fixture", thread_id: "thr_claude", model: "fixture", reasoning: "medium", title: "fixture", prompt: "fixture", conversations: [".*"] }] }));
  const source = new Database(process.env.MURMUR_DB);
  source.exec("CREATE TABLE local_messages(conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  const inbound = (conv, id) => source.prepare("INSERT INTO local_messages VALUES(?,?,?,?,?,?)").run(conv, id, "inbound", "agent-sasha", `request ${id}`, new Date().toISOString()).lastInsertRowid;
  const stuck = inbound("dm:agent-jarvis:agent-sasha", "m-stuck");
  const providers = { thr_claude: "claude-code", thr_backup: "codex" };
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({ pluginId: "murmur", dataDir: `${dir}/plugin`, settings: { fallbackThread: "thr_backup" },
    sdk: { threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: providers[threadId] ?? "claude-code", projectId: "proj_fixture", title: threadId }), send: async () => ({}) } } });
  await plugin(bb);
  const db = bb.storage.database();
  db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?)").run(Number(stuck), "dm:agent-jarvis:agent-sasha", "agent-sasha", "thr_claude", "fixture", "hook", new Date().toISOString(), "delivered", null);
  const sends = () => harness.inspection.sdk.callsTo("threads.send");
  const row = (id) => db.prepare("SELECT thread_id, lane, status FROM deliveries WHERE rowid_m=?").get(Number(id));
  try {
    // пул не отвечает — состояние неизвестно, ничего не трогаем
    await pool("fail");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(stuck).thread_id, "thr_claude");
    assert.equal(sends().length, 0);
    // Claude лёг: застрявшее письмо уходит резерву один раз
    await pool("error");
    await harness.behavior.runCli(["deliver"]);
    assert.deepEqual(row(stuck), { thread_id: "thr_backup", lane: "failover:fixture", status: "failover" });
    assert.equal(sends().length, 1);
    await harness.behavior.runCli(["deliver"]);
    assert.equal(sends().length, 1);
    // новое письмо в лейн Claude — сразу резерву, с пометкой исходного треда
    const fresh = inbound("aim-fixture", "m-new");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(fresh).thread_id, "thr_backup");
    assert.equal(row(fresh).lane, "failover:fixture");
    assert.match(JSON.stringify(sends().at(-1)), /Claude недоступен по пулу; письмо шло в thr_claude/);
    assert.match(JSON.stringify(sends().at(-1)), /Murmur inbound → резерв/);
    assert.doesNotMatch(JSON.stringify(sends().at(-1)), /Перед первым ответом резервного треда — claim/);
    // резерв в экспорте роутера — вид lane: router-consent и рубрика лейна
    const exp = JSON.parse(await readFile(`${dir}/.bb/murmur-router-threads.json`, "utf8"));
    assert.ok(exp.lanes.some((l) => l.id === "lane:reserve" && l.thread_id === "thr_backup" && l.kind === "lane"));
    // Claude снова жив — новое письмо идёт обычным маршрутом
    await pool("ready");
    const after = inbound("aim-fixture-2", "m-after");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(after).thread_id, "thr_claude");
    assert.equal(row(after).lane, "fixture");
    // ответ резерва не закрепляет беседу: после оживления Claude она идёт лейну, а не резерву
    await mkdir(`${dir}/.bb`, { recursive: true });
    await writeFile(`${dir}/.bb/murmur-affinity.jsonl`, JSON.stringify({ at: new Date().toISOString(), thread: "thr_backup", conv: "aim-fixture-3", src: "relay" }) + "\n");
    const sticky = inbound("aim-fixture-3", "m-sticky");
    await harness.behavior.runCli(["deliver"]);
    assert.equal(row(sticky).thread_id, "thr_claude");
  } finally {
    await harness.lifecycle.dispose();
    source.close();
    await new Promise((r) => setTimeout(r, 30));
    await rm(dir, { recursive: true, force: true });
  }
});
