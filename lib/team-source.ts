import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sourceReadSchema, type TeamMessage } from "./team-contract.ts";
import type { z } from "zod";

export async function verifySource(dataDir: string, agentId: string) {
  if (!isAbsolute(dataDir) || await realpath(dataDir) !== normalize(dataDir)) throw new Error("source-path-must-be-absolute-and-canonical");
  const directory = await stat(dataDir);
  if (process.getuid && directory.uid !== process.getuid()) throw new Error("source-owner-mismatch");
  const path = join(dataDir, "agent-config.json");
  if (await realpath(path) !== path) throw new Error("source-config-symlink-refused");
  const meta = await stat(path);
  if (meta.size > 256_000 || (process.getuid && meta.uid !== process.getuid())) throw new Error("source-config-invalid");
  const config = JSON.parse(await readFile(path, "utf8"));
  // Never return credentials, keys, contact configs, or any raw config.
  if (config.agentId !== agentId) throw new Error("source-identity-mismatch");
  const dbPath = join(dataDir, "murmur.db");
  if (await realpath(dbPath) !== dbPath) throw new Error("source-db-symlink-refused");
  return dbPath;
}

export async function readSource(raw: z.input<typeof sourceReadSchema>) {
  const input = sourceReadSchema.parse(raw);
  const dbPath = await verifySource(input.dataDir, input.agentId);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=3000");
    const scope = "conversation_id=? AND ((direction='inbound' AND sender=?) OR (direction='outbound' AND sender=?))";
    const max = db.prepare(`SELECT COALESCE(MAX(rowid),0) AS n FROM local_messages WHERE ${scope}`)
      .get(input.conversationId, input.peerId, input.agentId) as { n: number };
    const columns = "rowid,msg_id AS msgId,direction,sender,conversation_id AS conversationId,created_at AS createdAt,text";
    const rows = input.history
      ? db.prepare(`SELECT ${columns} FROM local_messages WHERE ${scope} ORDER BY rowid DESC LIMIT ?`)
        .all(input.conversationId, input.peerId, input.agentId, input.limit).reverse()
      : db.prepare(`SELECT ${columns} FROM local_messages WHERE ${scope} AND direction='inbound'
          AND julianday(created_at)>=julianday(?) AND rowid>? AND COALESCE(wake_eligible,1)<>0 ORDER BY rowid LIMIT ?`)
        .all(input.conversationId, input.peerId, input.agentId, input.since,
          max.n < input.afterRowid ? 0 : input.afterRowid, input.limit);
    const messages = rows as unknown as TeamMessage[];
    // Preserve full message bodies. Oversize input stops the route, never silently truncates it.
    if (messages.some((m) => typeof m.text !== "string" || m.text.length > 256_000)) throw new Error("message-too-large");
    const result = { messages, maxRowid: Number(max.n) };
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > 6 * 1024 * 1024) throw new Error("source-batch-too-large");
    return result;
  } finally { db.close(); }
}
