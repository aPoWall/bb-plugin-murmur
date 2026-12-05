import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

test("owner-transfer grants use a protected configurable user file", async () => {
  const dir = await mkdtemp(`${tmpdir()}/murmur-owner-config-`);
  const file = `${dir}/grants.json`;
  process.env.MURMUR_OWNER_TRANSFER_FILE = file;
  process.env.MURMUR_OWNER_TRANSFER_REQUIRE_ROOT = "0";
  await writeFile(file, JSON.stringify({ version: 1, grants: [
    { authorizationId: "grant-ok", conversationId: "dm:agent-alpha:agent-local" },
    { authorizationId: "grant-revoked", revoked: true },
  ] }), { mode: 0o600 });
  await chmod(dir, 0o700);
  const { GRANTS_PATH, readProtectedGrant } = await import("../lib/owner-transfer-api.mjs");
  try {
    assert.equal(GRANTS_PATH, file);
    assert.equal((await readProtectedGrant("grant-ok")).conversationId, "dm:agent-alpha:agent-local");
    await assert.rejects(readProtectedGrant("grant-revoked"), /unknown_or_revoked/);
    await assert.rejects(readProtectedGrant("missing"), /unknown_or_revoked/);
  } finally {
    delete process.env.MURMUR_OWNER_TRANSFER_FILE;
    delete process.env.MURMUR_OWNER_TRANSFER_REQUIRE_ROOT;
    await rm(dir, { recursive: true, force: true });
  }
});
