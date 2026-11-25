// Exact migration scope; no configuration/env switch can release this hold.
export const NATIVE_ONLY = Object.freeze(['dm:agent-ilya:agent-jarvis','dm:agent-jarvis:agent-sasha']);
export function legacyTransportAllowed(conversationId, {transport='agent-jarvis',dryRun=false}={}) {
  if(typeof conversationId!=='string' || typeof dryRun!=='boolean' || typeof transport!=='string') throw new Error('invalid_legacy_transport_shape');
  const key=conversationId.startsWith('dm:')?'dm:'+conversationId.slice(3).split(':').sort().join(':'):conversationId;
  if(!dryRun && transport==='agent-jarvis' && NATIVE_ONLY.includes(key)) throw new Error('native_codex_required_legacy_transport_held');
  return true;
}
