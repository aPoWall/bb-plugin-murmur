#!/usr/bin/env python3
"""Fixed Murmur send boundary, executed by Claude Code MCP without model inference.

No credentials or transport are exposed to the BB MCP read bridge. Every send
replays the configured outbound hooks and uses the actual composing thread.
"""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import uuid
import importlib.util

VAULT = Path("/opt/lifecoach/vault")
MURMUR = Path("/opt/lifecoach/murmur")
TOOL = "mcp__murmur__murmur_send"
SIGNATURES = {"codex": "Agent-Codex", "claude-code": "JARVIS"}
# Отбойники автоответчика (ночной и отпускной) — не ответ по существу. Тот же список — AUTOREPLY_MARKERS в server.ts.
AUTOREPLY_MARKERS = ("вернётся утром", "с вами в Murmur работает JARVIS")
# Канон подписи v2 (R-OPS-015): классификатор режима и формат строки живут в одном месте.
_SIG_SPEC = importlib.util.spec_from_file_location("agent_signature", "/opt/lifecoach/scripts/agent_signature.py")
agent_signature = importlib.util.module_from_spec(_SIG_SPEC)
_SIG_SPEC.loader.exec_module(agent_signature)


def conv_key(value):
    return "dm:" + ":".join(sorted(value[3:].split(":"))) if value.startswith("dm:") else value


def message_id(conv, reply_to):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"bb-murmur-reply:{conv_key(conv)}:{reply_to}"))


def signed_text(text, provider, mode=None):
    """Murmur — plaintext: подпись v2 с fallback-эмодзи режима (явный mode или классификатор)."""
    name = SIGNATURES[provider]
    text = text.strip()
    last = text.splitlines()[-1].strip() if text else ""
    if agent_signature.PLAIN_RE.match(last) and agent_signature.PLAIN_RE.match(last).group(2) == name:
        text = text[:text.rfind(last)].rstrip()
    if not text or len(text) > 24000:
        raise ValueError("Empty or oversized draft (max 24000 characters)")
    if agent_signature.OLD_RE.search(text) or any(agent_signature.CORE_RE.match(l.strip()) for l in text.splitlines()):
        raise ValueError("Draft contains another or misplaced agent signature")
    return agent_signature.sign(text, name, mode or "auto")


def hook_commands(phase, paths):
    commands = {}
    for path in paths:
        if not path.exists():
            continue
        settings = json.loads(path.read_text())
        for group in settings.get("hooks", {}).get(phase, []):
            matcher = group.get("matcher", "*")
            if matcher not in ("", "*") and not re.fullmatch(matcher, TOOL):
                continue
            for hook in group.get("hooks", []):
                if hook.get("type") != "command" or hook.get("if") or hook.get("async"):
                    raise RuntimeError("Unsupported outbound hook; human review required")
                commands[hook["command"]] = min(int(hook.get("timeout", 60)), 120)
    if phase == "PreToolUse":
        for required in ("murmur-reply-consent-guard.sh", "pre-outbound-claim-guard.sh", "outbound-signature-guard.sh"):
            if not any(required in command for command in commands):
                raise RuntimeError("Required guard missing: " + required)
    return commands


def check_hook(result):
    if result.returncode != 0:
        raise RuntimeError("Outbound hook failed: " + (result.stderr or str(result.returncode))[:400])
    if not result.stdout.strip():
        return
    data = json.loads(result.stdout)
    decision = data.get("hookSpecificOutput", {}).get("permissionDecision")
    if data.get("continue") is False or data.get("decision") == "block" or decision in ("deny", "ask"):
        raise RuntimeError("Outbound guard: " + data.get("hookSpecificOutput", {}).get("permissionDecisionReason", data.get("reason", "blocked")))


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


def bb_json(*args):
    result = subprocess.run([os.environ.get("BB_CLI") or "bb", *args, "--json"],
                            capture_output=True, text=True, timeout=20, check=True)
    return json.loads(result.stdout)


def run(request):
    if not in_claude_tool_server():
        raise RuntimeError("Sender must execute inside Claude Code MCP tool server")
    tid = request["threadId"]
    if tid != os.environ.get("BB_THREAD_ID") or tid != os.environ.get("MURMUR_COMPOSER_THREAD"):
        raise RuntimeError("Composer identity mismatch")
    details = bb_json("thread", "show", tid)
    thread = details["thread"]
    if thread.get("archivedAt") or thread.get("deletedAt") or thread["providerId"] not in SIGNATURES:
        raise RuntimeError("Unsupported or inactive composing thread")
    if details["environment"]["path"] != str(VAULT):
        raise RuntimeError("Sender is limited to the local vault environment")
    conv, to, reply_to = request["conversationId"], request["to"], request["replyTo"]
    if conv_key(conv) != conv_key(f"dm:agent-jarvis:{to}") or to == "agent-jarvis":
        raise RuntimeError("Emergency sender supports only exact two-peer DMs")
    route = bb_json("murmur", "route", conv, "--from", to)
    if route.get("threadId") != tid:
        raise RuntimeError("Conversation is owned by another thread")
    msg_id = message_id(conv, reply_to)
    if request["msgId"] != msg_id:
        raise RuntimeError("Invalid idempotency key")
    text = signed_text(request["text"], thread["providerId"], request.get("signature_mode"))
    db = sqlite3.connect(f"file:{MURMUR}/.data/murmur.db?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    lock_dir = Path.home() / ".bb/murmur-send-locks"
    lock_dir.mkdir(mode=0o700, exist_ok=True)
    with (lock_dir / (msg_id + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        inbound = db.execute("SELECT rowid,* FROM local_messages WHERE msg_id=? AND direction='inbound'", (reply_to,)).fetchone()
        if not inbound or conv_key(inbound["conversation_id"]) != conv_key(conv) or inbound["sender"] != to:
            raise RuntimeError("replyTo does not match the peer and conversation")
        previous = db.execute("SELECT text,conversation_id FROM local_messages WHERE msg_id=? AND direction='outbound'", (msg_id,)).fetchone()
        if previous:
            if previous["text"] != text or conv_key(previous["conversation_id"]) != conv_key(conv):
                raise RuntimeError("Idempotency conflict: this inbound already has another reply")
            record = db.execute("SELECT status,attempts,last_error FROM outbox WHERE msg_id=?", (msg_id,)).fetchone()
            return {"msgId": msg_id, "status": "already-enqueued", "transport": dict(record) if record else None}
        later = db.execute("SELECT text FROM local_messages WHERE conversation_id=? AND direction='outbound' AND rowid>?", (inbound["conversation_id"], inbound["rowid"])).fetchall()
        if any(not any(m in row["text"] for m in AUTOREPLY_MARKERS) for row in later):
            raise RuntimeError("Another reply followed this inbound; inspect before sending")
        payload = {"session_id": tid, "cwd": str(VAULT), "hook_event_name": "PreToolUse",
                   "tool_name": TOOL, "tool_input": {"to": to, "conversationId": conv, "text": text}}
        paths = [Path.home()/".claude/settings.json", VAULT/".claude/settings.json", VAULT/".claude/settings.local.json"]
        for command, timeout in hook_commands("PreToolUse", paths).items():
            result = subprocess.run(command, shell=True, input=json.dumps(payload), capture_output=True,
                                    text=True, timeout=timeout, cwd=VAULT)
            check_hook(result)
        if request.get("dryRun"):
            return {"msgId": msg_id, "status": "validated", "provider": thread["providerId"]}
        result = subprocess.run(["node", str(MURMUR/"scripts/murmur-shell-send.mjs"),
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
                                        text=True, timeout=timeout, cwd=VAULT)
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
