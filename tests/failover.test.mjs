import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse, makeTurnFailedEvent, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { installSqliteFixture } from "./sqlite-fixture.mjs";

test("rate limit reroutes pending inbound once; approval errors never trigger fallback", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-failover-`);
  await installSqliteFixture(dir);
  process.env.HOME = dir;
  process.env.MURMUR_LANES_FILE = `${dir}/lanes.json`;
  process.env.MURMUR_DB = `${dir}/messages.db`;
  await writeFile(process.env.MURMUR_LANES_FILE, JSON.stringify({project:"proj_fixture",environment:dir,lanes:[{id:"fixture",thread_id:"thread-old",model:"fixture",reasoning:"medium",title:"fixture",prompt:"fixture",conversations:[".*"]}]}));
  const source = new Database(process.env.MURMUR_DB);
  source.exec("CREATE TABLE local_messages(conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  source.prepare("INSERT INTO local_messages VALUES(?,?,?,?,?,?)").run("dm:agent-local:fixture", "inbound-fixture", "inbound", "fixture", "fixture request", new Date().toISOString());
  const { default: plugin } = await import("../dist/server.js");
  const { bb, harness } = createFakePluginHost({pluginId:"murmur",dataDir:`${dir}/plugin`,settings:{mode:"legacy",fallbackThread:"thread-backup"},sdk:{threads:{get:async ({threadId})=>makeThreadResponse({id:threadId,providerId:"codex",projectId:"proj_fixture"}),send:async()=>({})}}});
  await plugin(bb);
  const db=bb.storage.database();
  db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?)").run(1,"dm:agent-local:fixture","fixture","thread-old","fixture","poll",new Date().toISOString(),"delivered",null);
  try {
    const dryRun = await harness.behavior.runCli(["relay","dm:a:b","--check","--via-lane","fixture"]);
    assert.notEqual(dryRun.exitCode,0);
    assert.match(dryRun.stderr,/несовместим/);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length,0);
    await harness.behavior.emitThreadEvent("thread.failed",{thread:makeThreadResponse({id:"thread-old"}),error:"tool approval denied"});
    assert.equal(db.prepare("SELECT value FROM state WHERE key='paused:fixture'").get(),undefined);
    await harness.behavior.emitThreadEvent("thread.failed",{thread:makeThreadResponse({id:"thread-old"}),error:"Provider rate limit reached"});
    assert.ok(Number(db.prepare("SELECT value FROM state WHERE key='paused:fixture'").get().value)>Date.now());
    assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=1").get().thread_id,"thread-backup");
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length,1);
    await harness.behavior.emitThreadEvent("turn.failed",makeTurnFailedEvent({threadId:"thread-old",errorInfo:{category:"rate-limit",message:"quota"}}));
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length,1);
    assert.equal(harness.inspection.sdk.callsTo("threads.spawn").length,0);
    const hold=db.prepare("SELECT value FROM state WHERE key='paused:fixture'").get().value;
    const wrong=await harness.behavior.runCli(["resume","fixture","--thread","thread-other"]);
    assert.equal(wrong.exitCode,1);
    assert.equal(db.prepare("SELECT value FROM state WHERE key='paused:fixture'").get().value,hold);
    const resumed=await harness.behavior.runCli(["resume","fixture","--thread","thread-old","--json"]);
    assert.equal(resumed.exitCode,0,resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).heldUntil,0);
    assert.equal(db.prepare("SELECT value FROM state WHERE key='paused:fixture'").get().value,"0");
    const gate=await harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({thread:makeThreadResponse({id:"thread-old"})}));
    assert.equal(gate.action,"proceed");
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length,1,"resume must not replay or send");
    assert.equal(harness.inspection.sdk.callsTo("threads.spawn").length,0);

  } finally {
    await harness.lifecycle.dispose();
    source.close();
    await new Promise(r=>setTimeout(r,30));
    await rm(dir,{recursive:true,force:true});
  }
});
