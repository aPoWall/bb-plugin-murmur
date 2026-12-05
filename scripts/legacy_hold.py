"""Optional native-only peer hold; never emits text or enqueues a message."""
import os


def _configured_peers():
    return frozenset(value.strip() for value in os.environ.get("MURMUR_NATIVE_ONLY_PEERS", "").split(",") if value.strip())


def _canonical(value):
    return "dm:" + ":".join(sorted(value[3:].split(":"))) if value.startswith("dm:") else value


def legacy_transport_allowed(conversation_id, *, transport=None, dry_run=False):
    legacy_transport = os.environ.get("MURMUR_LEGACY_TRANSPORT", "legacy")
    transport = legacy_transport if transport is None else transport
    if not isinstance(conversation_id, str) or type(dry_run) is not bool or not isinstance(transport, str):
        raise ValueError("invalid_legacy_transport_shape")
    key = _canonical(conversation_id)
    participants = key[3:].split(":") if key.startswith("dm:") else []
    held = any(_canonical(entry) == key or entry in participants for entry in _configured_peers())
    if not dry_run and transport == legacy_transport and held:
        raise RuntimeError("native_transport_required_legacy_transport_held")
    return True
