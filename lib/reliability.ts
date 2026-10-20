import { createHash } from "node:crypto";

export function conversationKey(value: string): string {
  return value.startsWith("dm:") ? `dm:${value.slice(3).split(":").sort().join(":")}` : value;
}

// RFC 4122 UUIDv5, URL namespace; shared with scripts/guarded-send.py.
export function replyId(conversation: string, inbound: string): string {
  const bytes = createHash("sha1")
    .update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex"))
    .update(`bb-murmur-reply:${conversationKey(conversation)}:${inbound}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}

export function rateLimited(error: string | null | undefined): boolean {
  return /rate.?limit|usage limit|quota (?:exceeded|exhausted)|hit your limit/i.test(error ?? "");
}

export function pauseDeadline(resets: (number | null)[], now = Date.now()): number {
  const future = resets.filter((n): n is number => n !== null && Number.isFinite(n) && n > now && n < now + 7 * 86400000);
  return future.length ? Math.max(...future) + 15000 : now + 15 * 60000;
}

// Account Pooler: Claude жив, если есть включённый claude-аккаунт в status=ready, без удержания
// и ниже порога пула по окнам 5 ч и 7 д. Claude-аккаунтов нет или данных нет — null (не решаем).
export type PoolAccount = {
  provider?: string; enabled?: boolean; status?: string; heldUntil?: number | null;
  fiveHourUtilization?: number | null; sevenDayUtilization?: number | null;
};
export function claudeUsable(accounts: PoolAccount[] | null | undefined, now = Date.now(), threshold = 0.98): boolean | null {
  const claude = (accounts ?? []).filter((a) => a.provider === "claude");
  if (!claude.length) return null;
  return claude.some((a) => a.enabled === true && a.status === "ready" && !((a.heldUntil ?? 0) > now)
    && (a.fiveHourUtilization ?? 0) < threshold && (a.sevenDayUtilization ?? 0) < threshold);
}
