import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

test("Unavailable providers cannot launch a sender or reserve a reply", async () => {
  const dir = await mkdtemp(tmpdir() + "/bb-relay-provider-");
  const conv = "dm:agent-fixture:agent-local";
  const tid = "thread-fixture";
  Object.assign(process.env, { HOME: dir, MURMUR_DB: dir + "/source.db", MURMUR_LANES_FILE: dir + "/lanes.json",
    MURMUR_QUIET_HOLD: "0", MURMUR_NATIVE_ONLY_PEERS: "agent-alpha" });
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({project:"fixture",environment:dir,
    lanes:[{id:"general",thread_id:"thread-lane",conversations:[".*"]}]}));
  const source = new Database(process.env.MURMUR_DB);
  source.exec("CREATE TABLE local_messages(conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  source.prepare("INSERT INTO local_messages VALUES(?,?,?,?,?,?)").run(conv,"inbound-fixture","inbound","agent-fixture","hello",new Date().toISOString());
  const { default: plugin } = await import("../dist/server.js");
  let provider = "codex";
  const { bb, harness } = createFakePluginHost({ pluginId:"murmur", dataDir:dir+"/plugin", settings:{mode:"legacy"},
    sdk:{threads:{get:async ({threadId})=>makeThreadResponse({id:threadId, providerId:provider, projectId:"fixture", title:"test"})}} });
  try {
    await plugin(bb);
    const db=bb.storage.database();
    db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run(conv,tid,"existing","fixture",new Date().toISOString(),null);
    const run=(extra)=>harness.behavior.runCli(["relay",conv,"reply","--reply-to","inbound-fixture",...extra],{threadId:tid});
    const historical = await harness.behavior.runCli(["relay","dm:agent-alpha:agent-local","fixture"],{threadId:tid});
    assert.match(historical.stderr, /native_transport_required_legacy_transport_held/);
    const sent=await run([]);
    assert.notEqual(sent.exitCode,0);
    assert.match(sent.stderr,/отправщик Codex/);
    provider="claude-code";
    const held=await run([]);
    assert.notEqual(held.exitCode,0);
    assert.match(held.stderr,/paused/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM relay_outbox").get().n,0);
  } finally {
    await harness.lifecycle.dispose();
    source.close();
    await new Promise(resolve=>setTimeout(resolve,40));
    await rm(dir,{recursive:true,force:true});
  }
});
