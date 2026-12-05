#!/usr/bin/env python3
"""Murmur enqueue boundary for the Claude Code tool server."""
import argparse
from legacy_hold import legacy_transport_allowed
from contextlib import closing
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess

from relay_preflight import (
    MURMUR, WORKSPACE, checked_envelope, hook_commands, open_readonly_db, pre_hooks, prior_reply,
)


def in_claude_tool_server():
    pid = os.getppid()
    for _ in range(10):
        if pid <= 1:
            return False
        try:
            args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
            if b"mcp" in args and b"serve" in args and any(b"claude" in a for a in args[:2]):
                return True
            status = Path(f"/proc/{pid}/status").read_text()
            pid = int(re.search(r"^PPid:\s+(\d+)", status, re.M)[1])
        except (OSError, TypeError):
            return False
    return False


def run(request):
    legacy_transport_allowed(request.get("conversationId"), dry_run=request.get("dryRun", False))
    if not in_claude_tool_server():
        raise RuntimeError("Sender must execute inside Claude Code MCP tool server")
    envelope = checked_envelope(request)
    if envelope["provider"] != "claude-code":
        raise RuntimeError("The Claude Code sender requires a Claude Code composing thread")
    msg_id, to, conv, text = envelope["msg_id"], envelope["to"], envelope["conv"], envelope["text"]
    lock_dir = Path(os.environ.get("MURMUR_LOCK_DIR", Path.home() / ".config/murmur/send-locks")).expanduser()
    lock_dir.mkdir(mode=0o700, exist_ok=True)
    with closing(open_readonly_db()) as db, (lock_dir / (msg_id + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = prior_reply(db, envelope)
        if previous:
            return previous
        payload, paths = pre_hooks(envelope)
        if request.get("dryRun"):
            return {"msgId": msg_id, "status": "validated", "provider": envelope["provider"]}
        sender = Path(os.environ.get("MURMUR_SHELL_SENDER", MURMUR / "scripts/murmur-shell-send.mjs")).expanduser()
        result = subprocess.run(["node", str(sender),
                                 "--to", to, "--conv", conv, "--stdin", "--msg-id", msg_id],
                                input=text, capture_output=True, text=True, timeout=30,
                                env={**os.environ, "DATA_DIR": str(MURMUR/".data")}, check=True)
        response = json.loads(result.stdout)
        persisted = db.execute("SELECT text FROM local_messages WHERE msg_id=? AND direction='outbound'", (msg_id,)).fetchone()
        outbox = db.execute("SELECT status,attempts,last_error FROM outbox WHERE msg_id=?", (msg_id,)).fetchone()
        if response.get("msgId") != msg_id or not persisted or persisted["text"] != text or not outbox:
            raise RuntimeError("Enqueue result ambiguous; inspect msgId before retry")
        payload.update(hook_event_name="PostToolUse", tool_response={"isError": False, **response})
        warnings = []
        for command, timeout in hook_commands("PostToolUse", paths).items():
            try:
                result = subprocess.run(command, shell=True, input=json.dumps(payload), capture_output=True,
                                        text=True, timeout=timeout, cwd=envelope.get("workspace", str(WORKSPACE)))
                if result.returncode:
                    warnings.append(Path(command.split()[-1]).name)
            except subprocess.TimeoutExpired:
                warnings.append("post-hook timeout")
        return {"msgId": msg_id, "status": "enqueued", "transport": dict(outbox), "postHookWarnings": warnings}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    args = parser.parse_args()
    result = run(json.loads(Path(args.request).read_text()))
    print("MURMUR_RESULT=" + json.dumps(result, ensure_ascii=False))
