import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, chmod, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";

test("controlled handoff: export before dispatch, fail-closed crashes, no history replay, legacy fallback", async t => {
  const dir=await mkdtemp(`${tmpdir()}/murmur-handoff-`);
  const exportPath=`${dir}/router.json`;
  Object.assign(process.env,{HOME:dir,BB_CLI:`${dir}/bb`,MURMUR_LANES_FILE:`${dir}/lanes.json`,MURMUR_DB:`${dir}/source.db`,MURMUR_QUIET_HOLD:"0",
    MURMUR_ROUTER_EXPORT:exportPath,MURMUR_PROMPTS_DIR:dir,MURMUR_DEDICATED_PROMPT:`${dir}/dedicated.md`,
    BB_MODEL_ROLES_FILE:`${dir}/roles.json`,MURMUR_ANALYSIS_LANES:"project",FAKE_ROOT:dir});
  await writeFile(`${dir}/roles.json`,JSON.stringify({version:1,roles:{standard:{providerId:"codex",model:"gpt-test",reasoningLevel:"medium",startupSkills:["murmur"]},analysis:{providerId:"codex",model:"gpt-test",reasoningLevel:"high",startupSkills:["murmur"]}}}));
  await writeFile(`${dir}/dedicated.md`,"Dedicated <<CONVERSATION>>; <<NOTE>>");
  await writeFile(`${dir}/lane.md`,"Synthetic lane: no outbound.");
  await writeFile(`${dir}/queue.json`,"[]");
  await writeFile(`${dir}/calls.json`,"[]");
  await writeFile(`${dir}/bb`,`#!/usr/bin/env python3
import sys,json,os
from pathlib import Path
r=Path(os.environ['FAKE_ROOT']); a=sys.argv[1:]
calls=json.loads((r/'calls.json').read_text())
q=json.loads((r/'queue.json').read_text())
if a[:2]==['thread','spawn']:
 p=sys.stdin.read(); tid='thread-new'+str(len([c for c in calls if c['kind']=='spawn'])+1)
 calls.append({'kind':'spawn','args':a,'prompt':p,'threadId':tid})
 q.append({'id':'q_'+tid,'threadId':tid,'sendAt':253402214400000,'content':[{'type':'text','text':p,'mentions':[]}]})
 (r/'queue.json').write_text(json.dumps(q)); (r/'calls.json').write_text(json.dumps(calls))
 if (r/'spawn-error').exists(): sys.exit(1)
 print(json.dumps({'id':tid}))
elif a[:3]==['thread','queue','update']:
 assert '--clear-send-at' in a and 'send' not in a
 exp=json.loads((r/'router.json').read_text())
 assert any(x['thread_id']==a[3] for x in exp['lanes']), 'released before export'
 calls.append({'kind':'release','threadId':a[3],'messageId':a[4]})
 for x in q:
  if x['id']==a[4]: x['sendAt']=None
 (r/'queue.json').write_text(json.dumps(q)); (r/'calls.json').write_text(json.dumps(calls)); print('{}')
elif a[:2]==['thread','list']: print('[]')
elif a[:3]==['pool','account','list']: raise AssertionError('must not depend on Claude pool')
else: print('{}')
`);
  await chmod(`${dir}/bb`,0o755);
  const lanes=["project","infrastructure","general"].map(id=>({id,title:id,prompt:"lane",thread_id:`thread-${id}`,zone_folder:"zone",zone_label:"Zone"}));
  await writeFile(`${dir}/lanes.json`,JSON.stringify({project:"proj_fixture",environment:dir,lanes}));
  const source=new Database(`${dir}/source.db`);
  source.exec("CREATE TABLE local_messages(conversation_id TEXT,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,created_at TEXT)");
  const inbound=(id,conv="dm:agent-local:legacy")=>Number(source.prepare("INSERT INTO local_messages VALUES(?,?,?,?,?,?)").run(conv,id,"inbound","legacy",`fixture ${id}`,new Date().toISOString()).lastInsertRowid);
  const old=inbound("history");
  const queue=async()=>JSON.parse(await readFile(`${dir}/queue.json`,"utf8"));
  const calls=async()=>JSON.parse(await readFile(`${dir}/calls.json`,"utf8"));
  let fallbackAlive=true; let beforeReleaseChecks=0;
  const providers={"thread-project":"claude-code","thread-infrastructure":"claude-code","thread-general":"claude-code","thread-dedicated":"claude-code","thread-legacy":"claude-code","thread-reserve":"codex"};
  const {default:plugin}=await import("../dist/server.js");
  let host=createFakePluginHost({pluginId:"murmur",dataDir:`${dir}/plugin`,settings:{mode:"legacy",fallbackThread:"thread-reserve"},sdk:{threads:{
    get:async({threadId})=>makeThreadResponse({id:threadId,providerId:providers[threadId]??"codex",projectId:"proj_fixture",status:"idle",archivedAt:threadId==="thread-legacy"||threadId==="thread-reserve"&&!fallbackAlive?Date.now():null}),
    send:async()=>({}),queue:{list:queue},queuedMessages:{
      list:async({threadId})=>{const rows=(await queue()).filter(q=>q.threadId===threadId);
        if(rows[0]) {const decision=await host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({thread:makeThreadResponse({id:threadId}),input:{text:rows[0].content[0].text,blocks:rows[0].content}}));assert.equal(decision.action,"wait");assert.equal(decision.sendAt,253402214400000);beforeReleaseChecks++;}
        return rows;},
      delete:async({threadId,queuedMessageId})=>{await writeFile(`${dir}/queue.json`,JSON.stringify((await queue()).filter(q=>!(q.threadId===threadId&&q.id===queuedMessageId))));return {};},
      create:async()=>({})}}}});
  await plugin(host.bb);
  const db=host.bb.storage.database();
  const bind=(conv,tid,mode="existing")=>db.prepare("INSERT INTO bindings VALUES(?,?,?,?,?,?)").run(conv,tid,mode,"fixture",new Date().toISOString(),"original note");
  bind("dm:agent-local:legacy","thread-legacy");
  bind("dm:agent-local:dedicated","thread-dedicated","dedicated");
  bind("dm:agent-local:reserved","thread-reserve");
  db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?)").run(old,"dm:agent-local:legacy","legacy","thread-legacy","conv:legacy","poll",new Date().toISOString(),"delivered",null);
  db.prepare("INSERT INTO relay_outbox VALUES(?,?,?,?,?,?,?,?,?)").run("reply_fixture","dm:agent-local:legacy","history","thread-legacy","unchanged","enqueued",null,Date.now(),Date.now());
  const outboxBefore=db.prepare("SELECT * FROM relay_outbox").all();
  const invoke=async(args)=>{const r=await host.harness.behavior.runCli(args);assert.equal(r.exitCode,0,r.stderr);return r.stdout?JSON.parse(r.stdout):null;};
  try {
    await t.test("first dispatch holds a durable token before queue creation; forged token rejects",async()=>{
      const token="22222222-2222-4222-8222-222222222222";
      db.prepare("INSERT INTO state VALUES(?,?)").run(`bootstrap:${token}`,JSON.stringify({token,threadId:null,messageId:null,ready:false}));
      const context=makeMessageDispatchHookContext({thread:makeThreadResponse({id:"thread-prequeue"}),input:{text:`[Murmur bootstrap ${token}]`,blocks:[]}});
      const hook=host.harness.inspection.registrations.hooks["message.dispatch"];
      const held=await hook(context);assert.equal(held.action,"wait");assert.equal(held.sendAt,253402214400000);
      assert.equal(JSON.parse(db.prepare("SELECT value FROM state WHERE key=?").get(`bootstrap:${token}`).value).threadId,"thread-prequeue");
      assert.equal((await hook({...context,thread:makeThreadResponse({id:"thread-other"})})).action,"reject");
      assert.equal((await hook({...context,input:{text:"[Murmur bootstrap 33333333-3333-4333-8333-333333333333]",blocks:[]}})).action,"reject");
    });
    await t.test("historical deliveries never replay, even with unknown pool",async()=>{
      await invoke(["deliver"]);assert.equal(host.harness.inspection.sdk.callsTo("threads.send").length,0);
      assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(old).thread_id,"thread-legacy");
    });
    await t.test("new legacy-bound inbound falls back without unarchive/binding rewrite",async()=>{
      const id=inbound("new");await invoke(["deliver"]);
      assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(id).thread_id,"thread-reserve");
      assert.equal(db.prepare("SELECT thread_id FROM bindings WHERE conversation_id=?").get("dm:agent-local:legacy").thread_id,"thread-legacy");
      assert.equal(host.harness.inspection.sdk.callsTo("threads.unarchive").length,0);
      assert.match(JSON.stringify(host.harness.inspection.sdk.callsTo("threads.send").at(-1)),/thread-legacy/);
    });
    await t.test("missing reserve fails closed and preserves incoming for retry",async()=>{
      fallbackAlive=false;const id=inbound("retry");const result=await invoke(["deliver"]);assert.equal(result.failed,1);
      assert.equal(db.prepare("SELECT status FROM deliveries WHERE rowid_m=?").get(id).status,"failed");fallbackAlive=true;
      await invoke(["deliver"]);assert.equal(db.prepare("SELECT thread_id FROM deliveries WHERE rowid_m=?").get(id).thread_id,"thread-reserve");
    });
    await t.test("three explicit lane migrations only; roles, bootstrap and idempotence",async()=>{
      const sentBefore=host.harness.inspection.sdk.callsTo("threads.send").length;
      const heldUntil=Date.now()+3600000;
      db.prepare("INSERT INTO state VALUES(?,?)").run("paused:project",String(heldUntil));
      for(const lane of lanes){
        const pre=await invoke(["migrate","--lane",lane.id,"--from",lane.thread_id]);assert.equal(pre.ready,true);
        const r=await invoke(["migrate","--lane",lane.id,"--from",lane.thread_id,"--apply"]);assert.match(r.threadId,/^thread-new/);
        assert.equal((await invoke(["migrate","--lane",lane.id,"--from",lane.thread_id,"--apply"])).alreadyMigrated,true);
      }
      assert.equal(host.harness.inspection.sdk.callsTo("threads.send").length,sentBefore);
      const spawned=(await calls()).filter(c=>c.kind==="spawn");assert.equal(spawned.length,3);
      assert.deepEqual(spawned.map(c=>c.args[c.args.indexOf("--reasoning-level")+1]),["high","medium","medium"]);
      for(const c of spawned){assert.equal(c.args[c.args.indexOf("--provider")+1],"codex");assert.match(c.prompt,/Историю не перечитывай/);assert.match(c.prompt,/murmur/);}
      assert.equal((await calls()).filter(c=>c.kind==="release").length,3);assert.equal(beforeReleaseChecks,3);
      assert.equal(Number(db.prepare("SELECT value FROM state WHERE key='paused:project'").get().value),heldUntil,"unknown/manual hold must survive migration");
      const held=(await queue())[0];
      const holdDecision=await host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({thread:makeThreadResponse({id:held.threadId}),input:{text:held.content[0].text,blocks:held.content}}));
      assert.equal(holdDecision.action,"wait");assert.equal(holdDecision.sendAt,heldUntil);
      const q=(await queue())[2];
      const decision=await host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({thread:makeThreadResponse({id:q.threadId}),input:{text:q.content[0].text,blocks:q.content}}));
      assert.equal(decision.action,"proceed","registered bootstrap must be operational");
      const extended=heldUntil+3600000;
      await invoke(["migrate","--lane","project","--from","thread-project","--apply","--preserve-until",new Date(extended).toISOString()]);
      assert.equal(Number(db.prepare("SELECT value FROM state WHERE key='paused:project'").get().value),extended);
      assert.equal(host.harness.inspection.sdk.callsTo("threads.send").length,sentBefore,"hold preservation never replays old mail");
    });
    await t.test("dedicated handoff preserves conversation, existing bindings and outbox",async()=>{
      const r=await invoke(["migrate","--dedicated","--from","thread-dedicated","--apply"]);
      assert.equal(db.prepare("SELECT thread_id FROM bindings WHERE conversation_id=?").get("dm:agent-local:dedicated").thread_id,r.threadId);
      assert.equal(db.prepare("SELECT thread_id FROM bindings WHERE conversation_id=?").get("dm:agent-local:reserved").thread_id,"thread-reserve");
      assert.deepEqual(db.prepare("SELECT * FROM relay_outbox").all(),outboxBefore);
      assert.match((await calls()).filter(c=>c.kind==="spawn").at(-1).prompt,/thread-dedicated/);
      assert.equal(host.harness.inspection.sdk.callsTo("threads.queuedMessages.send").length,0);
      assert.equal(host.harness.inspection.sdk.callsTo("threads.archive").length,0);
    });
    await t.test("new zone session is also registered before its first dispatch",async()=>{
      const r=await invoke(["session","dm:agent-local:zone-fixture","--note","synthetic no outbound","--json"]);
      assert.equal(r.spawned,true);
      const spawn=(await calls()).filter(c=>c.kind==="spawn").at(-1);
      assert.equal(spawn.args[spawn.args.indexOf("--reasoning-level")+1],"high");
      assert.equal((await calls()).at(-1).kind,"release");
      assert.ok(JSON.parse(await readFile(exportPath,"utf8")).lanes.some(x=>x.thread_id===r.threadId));
    });
    await t.test("export failure cancels exact bootstrap and blocks all thread turns",async()=>{
      const saved=await readFile(exportPath);await rm(exportPath);await mkdir(exportPath);
      const r=await host.harness.behavior.runCli(["bind","dm:agent-local:broken","--new"]);assert.equal(r.exitCode,1);
      const latest=(await calls()).filter(c=>c.kind==="spawn").at(-1);assert.ok(!(await queue()).some(q=>q.threadId===latest.threadId));
      const decision=await host.harness.inspection.registrations.hooks["message.dispatch"](makeMessageDispatchHookContext({thread:makeThreadResponse({id:latest.threadId})}));assert.equal(decision.action,"wait");
      await rm(exportPath,{recursive:true});await writeFile(exportPath,saved);
    });
    await t.test("CLI failure after thread creation cancels only its own queued row",async()=>{
      const prior=await queue();await writeFile(`${dir}/spawn-error`,"1");
      const r=await host.harness.behavior.runCli(["bind","dm:agent-local:failure","--new"]);assert.equal(r.exitCode,1);await rm(`${dir}/spawn-error`);
      assert.deepEqual(await queue(),prior);
    });
    await t.test("reload cancels an orphan with durable intent, never arbitrary queued messages",async()=>{
      const token="11111111-1111-4111-8111-111111111111";
      db.prepare("INSERT INTO state VALUES(?,?)").run(`bootstrap:${token}`,JSON.stringify({token,threadId:null,messageId:null,ready:false}));
      const prior=await queue();const unrelated={id:"ordinary",threadId:"thread-external",sendAt:null,content:[{type:"text",text:"ordinary",mentions:[]}]};
      await writeFile(`${dir}/queue.json`,JSON.stringify([...prior,unrelated,{id:"orphan",threadId:"thread-orphan",sendAt:253402214400000,content:[{type:"text",text:`[Murmur bootstrap ${token}]\nfixture`,mentions:[]}]}]));
      host=await host.harness.lifecycle.reload(plugin);
      assert.deepEqual(await queue(),[...prior,unrelated]);
    });
  } finally {await host.harness.lifecycle.dispose();source.close();await rm(dir,{recursive:true,force:true});}
});
