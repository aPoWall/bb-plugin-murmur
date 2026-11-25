#!/usr/bin/env python3
"""Read-only Murmur reply checks shared by BB preflight and the guarded sender."""
import argparse
from contextlib import closing
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import uuid

VAULT = Path("/opt/lifecoach/vault")
MURMUR = Path("/opt/lifecoach/murmur")
TOOL = "mcp__murmur__murmur_send"
SIGNATURES = {"codex": "Agent-Codex", "claude-code": "JARVIS", "acp-gemini-antigravity": "MiniMooM AGY"}
# Отбойники автоответчика (ночной и отпускной) — не ответ по существу. Тот же список — AUTOREPLY_MARKERS в server.ts.
AUTOREPLY_MARKERS = ("вернётся утром", "с вами в Murmur работает JARVIS", "с вами в Murmur работает MiniMooM AGY")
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


def bb_json(*args):
    result = subprocess.run([os.environ.get("BB_CLI") or "bb", *args, "--json"],
                            capture_output=True, text=True, timeout=20, check=True)
    return json.loads(result.stdout)


def checked_envelope(request):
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
    return {"provider": thread["providerId"], "tid": tid, "to": to, "conv": conv,
            "reply_to": reply_to, "msg_id": msg_id, "text": text}


def open_readonly_db():
    db = sqlite3.connect(f"file:{MURMUR}/.data/murmur.db?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    return db


def prior_reply(db, envelope):
    conv, to, reply_to = envelope["conv"], envelope["to"], envelope["reply_to"]
    msg_id, text = envelope["msg_id"], envelope["text"]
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
    return None


# The diagnostic can only execute the reviewed hooks. Shell fragments in
# repository settings can never become new BB host commands.
CHECK_HOOKS = {
    "pre-outbound-claim-guard.sh": "3133fc70186fb8f977c73644bd40e20f68f5e9df5051c96b19e632c6dde5cb18",
    "murmur-reply-consent-guard.sh": "7efbf0e7a2e4088fff69aa434c8c9a3470f469e24b1cc949a4cf074b12877cbb",
    "outbound-signature-guard.sh": "89ed7439fb36e60a2752ee50e954aa7c06bb14693870dc013fed5b70cb769736",
    "skill-reprime-gate.sh pre": "fc8ebde7b34eedf6622488b58b415b2c57156fdb03cffafb63d8c057607c3afd",
}


def reviewed_check_command(command):
    prefix = "/home/claudeworker/.claude/hooks/"
    key = command.removeprefix(prefix)
    if not command.startswith(prefix) or key not in CHECK_HOOKS:
        raise RuntimeError("Unreviewed preflight hook; check requires updating")
    name, *args = key.split()
    path = Path(prefix) / name
    script = path.read_bytes()
    if hashlib.sha256(script).hexdigest() != CHECK_HOOKS[key]:
        raise RuntimeError("Preflight hook changed: " + name)
    return ["/bin/bash", "-c", script.decode(), str(path), *args]


def pre_hooks(envelope, *, diagnostic=False):
    tid, to, conv, text = envelope["tid"], envelope["to"], envelope["conv"], envelope["text"]
    payload = {"session_id": tid, "cwd": str(VAULT), "hook_event_name": "PreToolUse",
               "tool_name": TOOL, "tool_input": {"to": to, "conversationId": conv, "text": text}}
    paths = [Path.home()/".claude/settings.json", VAULT/".claude/settings.json", VAULT/".claude/settings.local.json"]
    for command, timeout in hook_commands("PreToolUse", paths).items():
        if diagnostic:
            argv = reviewed_check_command(command)
            env = {"HOME": "/home/claudeworker", "PATH": "/usr/local/bin:/usr/bin:/bin",
                   "LANG": "C.UTF-8", "BB_CLI": "/home/claudeworker/.local/bin/bb",
                   "BB_THREAD_ID": tid, "MURMUR_COMPOSER_THREAD": tid}
        else:
            argv, env = command, None
        result = subprocess.run(argv, shell=not diagnostic, env=env, input=json.dumps(payload),
                                capture_output=True, text=True, timeout=timeout, cwd=VAULT)
        check_hook(result)
    return payload, paths


def check_only(request):
    if request.get("dryRun") is not True:
        raise ValueError("This endpoint supports preflight only")
    envelope = checked_envelope(request)
    with closing(open_readonly_db()) as db:
        db.execute("BEGIN")
        previous = prior_reply(db, envelope)
    pre_hooks(envelope, diagnostic=True)
    if previous:
        return previous
    return {"msgId": envelope["msg_id"], "status": "validated", "provider": envelope["provider"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(check_only(json.loads(Path(args.request).read_bytes())), ensure_ascii=False))
    except (OSError, ValueError, KeyError, RuntimeError, sqlite3.Error, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
