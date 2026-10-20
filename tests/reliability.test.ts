import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { replyId, pauseDeadline, rateLimited, claudeUsable } from "../lib/reliability.ts";

test("idempotency matches Python sender and reversed DM", () => {
  const inbound = "984228c1-2f17-46f1-a0f9-2cc0a6b7eb5e";
  const expected = execFileSync("python3", ["-c", `import uuid; print(uuid.uuid5(uuid.NAMESPACE_URL, 'bb-murmur-reply:dm:agent-jarvis:agent-stas:${inbound}'))`], {encoding:"utf8"}).trim();
  assert.equal(replyId("dm:agent-stas:agent-jarvis", inbound), expected);
  assert.equal(replyId("dm:agent-jarvis:agent-stas", inbound), expected);
  assert.notEqual(replyId("dm:agent-jarvis:agent-stas", "next"), expected);
});
test("only rate limits trip circuit, latest applicable reset controls pause", () => {
  assert.equal(rateLimited("Provider rate limit reached"), true);
  assert.equal(rateLimited("tool approval denied"), false);
  assert.equal(rateLimited("permission denied"), false);
  assert.equal(pauseDeadline([null, 2000, 5000], 1000), 20000);
  assert.equal(pauseDeadline([null, 1, NaN], 1000), 901000);
});
test("Claude usable only with a ready, enabled, unheld account below the pool threshold", () => {
  const ok = { provider: "claude", enabled: true, status: "ready", fiveHourUtilization: 0.17, sevenDayUtilization: 0.02 };
  assert.equal(claudeUsable([ok], 1000), true);
  assert.equal(claudeUsable([{ ...ok, sevenDayUtilization: 0.99 }], 1000), false);          // 19.10: недельный лимит
  assert.equal(claudeUsable([{ ...ok, status: "error" }], 1000), false);                     // 20.10: invalid_grant
  assert.equal(claudeUsable([{ ...ok, heldUntil: 5000 }], 1000), false);
  assert.equal(claudeUsable([{ ...ok, enabled: false }, { provider: "codex", enabled: true, status: "ready" }], 1000), false);
  assert.equal(claudeUsable([{ ...ok, status: "error" }, ok], 1000), true);
  assert.equal(claudeUsable([{ provider: "codex", enabled: true, status: "ready" }], 1000), null);
  assert.equal(claudeUsable(null), null);
});
