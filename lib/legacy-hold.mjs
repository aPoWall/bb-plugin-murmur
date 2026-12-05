// Optional hold for peers that must use a separately configured native transport.
const configured = (process.env.MURMUR_NATIVE_ONLY_PEERS ?? "")
  .split(",").map(value => value.trim()).filter(Boolean);
export const NATIVE_ONLY = Object.freeze(configured);
const canonical = value => value.startsWith("dm:")
  ? "dm:" + value.slice(3).split(":").sort().join(":")
  : value;

export function legacyTransportAllowed(conversationId, {
  transport = process.env.MURMUR_LEGACY_TRANSPORT ?? "legacy",
  dryRun = false,
} = {}) {
  if (typeof conversationId !== "string" || typeof dryRun !== "boolean" || typeof transport !== "string") {
    throw new Error("invalid_legacy_transport_shape");
  }
  const key = canonical(conversationId);
  const participants = key.startsWith("dm:") ? key.slice(3).split(":") : [];
  const held = NATIVE_ONLY.some(entry => canonical(entry) === key || participants.includes(entry));
  if (!dryRun && transport === (process.env.MURMUR_LEGACY_TRANSPORT ?? "legacy") && held) {
    throw new Error("native_transport_required_legacy_transport_held");
  }
  return true;
}
