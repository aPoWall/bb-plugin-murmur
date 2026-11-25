"""Exact native-only reply migration. Never emits text or enqueues a message."""
NATIVE_ONLY=frozenset({'dm:agent-ilya:agent-jarvis','dm:agent-jarvis:agent-sasha'})

def legacy_transport_allowed(conversation_id, *, transport='agent-jarvis', dry_run=False):
    if not isinstance(conversation_id,str) or type(dry_run) is not bool or not isinstance(transport,str):
        raise ValueError('invalid_legacy_transport_shape')
    key='dm:'+':'.join(sorted(conversation_id[3:].split(':'))) if conversation_id.startswith('dm:') else conversation_id
    if not dry_run and transport=='agent-jarvis' and key in NATIVE_ONLY:
        raise RuntimeError('native_codex_required_legacy_transport_held')
    return True
