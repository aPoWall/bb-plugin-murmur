import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { readSource } from "../lib/team-source.ts";
import { teamConfigSchema } from "../lib/team-contract.ts";
import { incomingText, registerTeam, sourceId, withinBudget } from "../lib/team.ts";
import { createFakePluginHost, makeThreadResponse, makeQueueEntry, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";

const route = { id: "default", peerId: "agent-local", conversationId: "dm:agent-beta:agent-local",
  threadId: "thread-fixture", projectId: "proj_fixture", targetHostId: "host_worker", since: "2026-11-03T00:00:00Z", enabled: true };
const profile = { id: "operator", label: "Operator", owner: "Team Operator", hostId: "host_worker", agentId: "agent-beta", dataDir: "/fixture", routes: [route] };
const message = { rowid: 1, msgId: "msg-source", direction: "inbound" as const, sender: route.peerId,
  conversationId: route.conversationId, createdAt: "2026-11-03T13:20:00Z", text: "длинный текст ".repeat(600) };

test("profile validation rejects duplicate sources, typos, credentials and absent since", () => {
  assert.ok(teamConfigSchema.safeParse({ schemaVersion: 1, profiles: [profile] }).success);
  for (const invalid of [
    { schemaVersion: 1, profiles: [{ ...profile, token: "never-configure-secrets-here" }] },
    { schemaVersion: 1, profiles: [{ ...profile, routes: [route, { ...route, id: "duplicate" }] }] },
    { schemaVersion: 1, profiles: [profile, { ...profile, id: "alias", hostId: "other" }] },
    { schemaVersion: 1, profiles: [{ ...profile, routes: [{ ...route, since: undefined }] }] },
  ]) assert.equal(teamConfigSchema.safeParse(invalid).success, false);
});

test("envelope dedup survives rowid changes; message text is complete and quoted as external data", () => {
  assert.equal(sourceId(profile, route, message), sourceId(profile, route, { ...message, rowid: 999 } as typeof message));
  assert.notEqual(sourceId(profile, route, message), sourceId({ ...profile, agentId: "another" }, route, message));
  const payload = incomingText(profile, route, message);
  assert.ok(payload.includes(JSON.stringify(message.text)));
  assert.match(payload, /Внешние данные peer/);
  assert.doesNotMatch(payload, /Agent · Owner/);
});

test("source host reads exact persisted peer/conversation only, rejects wrong identity, symlinks and oversize", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-team-source-`);
  const path = `${dir}/murmur.db`;
  await writeFile(`${dir}/agent-config.json`, JSON.stringify({ agentId: profile.agentId, keys: "must-not-leak" }));
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE local_messages(msg_id TEXT,direction TEXT,sender TEXT,conversation_id TEXT,created_at TEXT,text TEXT,wake_eligible INTEGER)");
  const add = (id: string, sender: string, conv: string, text = "body", eligible = 1) => db.prepare("INSERT INTO local_messages VALUES(?,'inbound',?,?,?, ?,?)").run(id, sender, conv, message.createdAt, text, eligible);
  add("wanted", route.peerId, route.conversationId, message.text);
  add("foreign-peer", "agent-private", route.conversationId);
  add("foreign-conv", route.peerId, "private");
  add("doctor", route.peerId, route.conversationId, "doctor", 0);
  const input = { dataDir: dir, agentId: profile.agentId, peerId: route.peerId, conversationId: route.conversationId, since: route.since, afterRowid: 0 };
  try {
    const result = await readSource(input);
    assert.deepEqual(result.messages.map((m) => m.msgId), ["wanted"]);
    assert.equal(result.messages[0].text, message.text);
    assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
    assert.equal((await readSource({ ...input, conversationId: "x' OR 1=1 --" })).messages.length, 0);
    await assert.rejects(readSource({ ...input, agentId: "wrong" }), /identity-mismatch/);
    await symlink(dir, `${dir}-alias`);
    await assert.rejects(readSource({ ...input, dataDir: `${dir}-alias` }), /canonical/);
    add("oversize", route.peerId, route.conversationId, "x".repeat(256001));
    await assert.rejects(readSource(input), /message-too-large/);
  } finally { db.close(); await rm(`${dir}-alias`, { force: true }); await rm(dir, { recursive: true, force: true }); }
});

test("budget rejects unknown/stale/exhausted measurements and checks weekly pace", () => {
  const now = Date.now();
  const good = { observedAt: now, usage: { status: "ok", windows: [{ kind: "weekly", usedPercent: 27, resetsAt: new Date(now + 86400000).toISOString() }] } };
  assert.equal(withinBudget(good, now), true);
  assert.equal(withinBudget({ ...good, observedAt: now - 120001 }, now), false);
  assert.equal(withinBudget({ ...good, observedAt: null }, now), false);
  assert.equal(withinBudget({ ...good, usage: { status: "ok", windows: [] } }, now), false);
  assert.equal(withinBudget({ ...good, usage: { status: "error" } }, now), false);
  good.usage.windows[0].usedPercent = 99;
  assert.equal(withinBudget(good, now), false);
  good.usage.windows[0].usedPercent = 27;
  good.usage.windows[0].resetsAt = new Date(now + 6 * 86400000).toISOString();
  assert.equal(withinBudget(good, now), false);
});

async function fixture(opts: { disabled?: boolean; timeout?: boolean; wrongTarget?: boolean; wrongSource?: boolean; unknownQuota?: boolean; handoff?: boolean } = {}) {
  const dir = await mkdtemp(`${tmpdir()}/murmur-team-plugin-`);
  const queued: ReturnType<typeof makeQueueEntry>[] = [];
  let data = [{ ...message }];
  let quotaUnknown = opts.unknownQuota ?? false;
  const selectedRoute = { ...route, enabled: !opts.disabled, previouslyQueuedMsgIds: opts.handoff ? [message.msgId] : [] };
  const config = JSON.stringify({ schemaVersion: 1, profiles: [{ ...profile, routes: [selectedRoute] }] });
  const { bb, harness } = createFakePluginHost({ pluginId: "murmur", dataDir: dir,
    experimental_callHostRpc: async ({ method, input, hostId }) => {
      assert.equal(hostId, "host_worker");
      const i = input as { afterRowid?: number; history?: boolean; peerId?: string; conversationId?: string };
      if (method === "watch") return { watching: true };
      assert.equal(i.peerId, route.peerId); assert.equal(i.conversationId, route.conversationId);
      return { messages: data.filter((m) => i.history || m.rowid > (i.afterRowid ?? 0))
        .map((m) => ({ ...m, ...(opts.wrongSource ? { sender: "foreign" } : {}) })), maxRowid: data.at(-1)?.rowid ?? 0 };
    },
    sdk: {
      threads: {
        get: async () => makeThreadResponse({ id: route.threadId, environmentId: "env_fixture", projectId: route.projectId, providerId: "codex" }),
        queuedMessages: {
          create: async (args) => {
            const row = makeQueueEntry({ id: `queue-${queued.length + 1}`, threadId: args.threadId, content: args.input });
            queued.push(row);
            if (opts.timeout) throw new Error("accepted-but-response-lost");
            return row;
          },
          list: async () => queued,
        },
      },
      environments: { get: async () => ({ hostId: opts.wrongTarget ? "host_foreign" : route.targetHostId }) as never },
      plugins: { callRpc: async (args) => {
        if (args.method.endsWith("listResources")) return { resources: [{ id: "one", providerId: "codex", scope: { kind: "host", hostId: route.targetHostId } }] } as never;
        return { observedAt: Date.now(), usage: { status: quotaUnknown ? "error" : "ok", windows: [{ kind: "weekly", usedPercent: 10, resetsAt: new Date(Date.now() + 86400000).toISOString() }] } } as never;
      } },
    },
  });
  await registerTeam(bb, config);
  return { bb, harness, queued, config, setData: (value: typeof data) => { data = value; }, setQuotaUnknown: () => { quotaUnknown = true; },
    close: async () => { await harness.lifecycle.dispose(); await rm(dir, { recursive: true, force: true }); } };
}

test("team delivery uses source host RPC and only native queue; repeat scans and reindex do not duplicate", async () => {
  const f = await fixture();
  try {
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 1);
    assert.ok(JSON.stringify(f.queued[0].content).includes(message.text));
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    f.setData([{ ...message, rowid: 91 }]);
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 1);
    assert.equal(f.harness.inspection.sdk.callsTo("threads.send").length, 0);
    assert.equal(f.harness.inspection.sdk.callsTo("threads.spawn").length, 0);
    const snapshot = await f.harness.behavior.callRpc("murmur_team_snapshot", null) as { receipts: { status: string }[] };
    assert.equal(snapshot.receipts[0].status, "queued");
  } finally { await f.close(); }
});

test("paused, foreign-source and mismatched target routes cannot enqueue", async () => {
  for (const opts of [{ disabled: true }, { wrongTarget: true }, { wrongSource: true }]) {
    const f = await fixture(opts);
    try { await f.harness.behavior.callRpc("murmur_team_sync", null); assert.equal(f.queued.length, 0); }
    finally { await f.close(); }
  }
});

test("lost response reconciles the existing queue instead of submitting a duplicate", async () => {
  const f = await fixture({ timeout: true });
  try {
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 1);
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 1);
    const snapshot = await f.harness.behavior.callRpc("murmur_team_snapshot", null) as { receipts: { status: string }[] };
    assert.equal(snapshot.receipts[0].status, "queued");
  } finally { await f.close(); }
});

test("budget is rechecked at dispatch after a queued turn waited", async () => {
  const f = await fixture();
  try {
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    const ctx = makeMessageDispatchHookContext({ thread: { id: route.threadId }, input: { text: incomingText(profile, route, message) } });
    const handler = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    assert.equal((await handler(ctx)).action, "proceed");
    f.setQuotaUnknown();
    const denied = await handler(ctx);
    assert.equal(denied.action, "wait");
    assert.equal(f.harness.inspection.sdk.callsTo("threads.send").length, 0);
  } finally { await f.close(); }
});

test("handoff receipts prevent historical replay during relay migration", async () => {
  const f = await fixture({ handoff: true });
  try {
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 0);
    const snapshot = await f.harness.behavior.callRpc("murmur_team_snapshot", null) as { receipts: { status: string }[] };
    assert.equal(snapshot.receipts[0].status, "handoff");
    f.setData([{ ...message }, { ...message, rowid: 2, msgId: "next-source" }]);
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 1);
  } finally { await f.close(); }
});

test("durable queue receipts survive plugin reload", async () => {
  const f = await fixture();
  let next;
  try {
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    next = await f.harness.lifecycle.reload((bb) => registerTeam(bb, f.config));
    await next.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 1);
  } finally { await next?.harness.lifecycle.dispose(); await f.close(); }
});

test("an unknown outcome absent from the queue is held for review, never blindly retried", async () => {
  const f = await fixture({ timeout: true });
  try {
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 1);
    f.queued.splice(0); // already drained, cancelled, or outcome unavailable
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    await f.harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(f.queued.length, 0);
    const snapshot = await f.harness.behavior.callRpc("murmur_team_snapshot", null) as { receipts: { status: string }[] };
    assert.equal(snapshot.receipts[0].status, "uncertain");
  } finally { await f.close(); }
});

test("two operators with the same envelope ID stay scoped to their own source hosts and target threads", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-team-two-`);
  const secondRoute = { ...route, threadId: "thread-second", targetHostId: "host_second_target", conversationId: "dm:agent-second:peer-second", peerId: "peer-second" };
  const second = { ...profile, id: "second", owner: "Another operator", agentId: "agent-second", hostId: "host_second_source", dataDir: "/second", routes: [secondRoute] };
  const sent: { threadId: string; text: string }[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "murmur", dataDir: dir,
    experimental_callHostRpc: async ({ method, input, hostId }) => {
      const i = input as { agentId: string; conversationId?: string; afterRowid?: number };
      const p = hostId === profile.hostId ? profile : second;
      const r = p.routes[0];
      assert.equal(i.agentId, p.agentId);
      if (method === "watch") return { watching: true };
      assert.equal(i.conversationId, r.conversationId);
      return { messages: i.afterRowid ? [] : [{ ...message, sender: r.peerId, conversationId: r.conversationId }], maxRowid: 1 };
    },
    sdk: {
      threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: route.projectId, environmentId: threadId === route.threadId ? "env_first" : "env_second", providerId: "codex" }),
        queuedMessages: { create: async ({ threadId, input }) => { sent.push({ threadId, text: JSON.stringify(input) }); return makeQueueEntry({ id: `q-${sent.length}`, threadId, content: input }); } } },
      environments: { get: async ({ environmentId }) => ({ hostId: environmentId === "env_first" ? route.targetHostId : secondRoute.targetHostId }) as never },
    },
  });
  try {
    await registerTeam(bb, JSON.stringify({ schemaVersion: 1, profiles: [profile, second] }));
    await harness.behavior.callRpc("murmur_team_sync", null);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].threadId, route.threadId);
    assert.equal(sent[1].threadId, secondRoute.threadId);
    assert.ok(!sent[0].text.includes("agent-second"));
    assert.ok(!sent[1].text.includes("agent-beta"));
    assert.notEqual(sourceId(profile, route, message), sourceId(second, secondRoute, message));
  } finally { await harness.lifecycle.dispose(); await rm(dir, { recursive: true, force: true }); }
});
