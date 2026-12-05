import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1] / "scripts"))
import legacy_hold
import relay_preflight as policy

SPEC = importlib.util.spec_from_file_location("sender", Path(__file__).parents[1] / "scripts/guarded-send.py")
sender = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sender)


class Guards(unittest.TestCase):
    def test_stable_id_and_reversed_dm(self):
        a = policy.message_id("dm:agent-peer:agent-local", "984228c1-2f17-46f1-a0f9-2cc0a6b7eb5e")
        self.assertEqual(a, policy.message_id("dm:agent-local:agent-peer", "984228c1-2f17-46f1-a0f9-2cc0a6b7eb5e"))
        self.assertNotEqual(a, policy.message_id("dm:agent-local:agent-peer", "another-inbound"))

    def test_actual_author(self):
        text = policy.signed_text("Reply", "codex")
        self.assertTrue(text.endswith("\n\n🟩 Agent"))
        self.assertEqual(text, policy.signed_text(text, "codex"))
        self.assertTrue(policy.signed_text("Deploy server", "claude-code").endswith("⬛ Agent"))
        self.assertTrue(policy.signed_text("Important: respond by 18:00", "codex").endswith("🟨 Agent"))
        self.assertTrue(policy.signed_text("Reply", "codex", "important").endswith("🟨 Agent"))
        for foreign in ("Reply\nlegacy by RenderVeil", "Reply\n\n🟩 Other", "🟩 Agent\nReply"):
            with self.assertRaises(ValueError):
                policy.signed_text(foreign, "codex")
        with self.assertRaises(ValueError):
            policy.signed_text("x" * 24001, "codex")

    def test_all_negative_hook_results_close_send(self):
        for output, code in [('{"hookSpecificOutput":{"permissionDecision":"deny"}}', 0),
                             ('{"hookSpecificOutput":{"permissionDecision":"ask"}}', 0),
                             ('{"continue":false}', 0), ('{"decision":"block"}', 0),
                             ('not json', 0), ('', 2)]:
            with self.subTest(output=output, code=code), self.assertRaises((RuntimeError, ValueError)):
                policy.check_hook(subprocess.CompletedProcess([], code, output, ""))
        policy.check_hook(subprocess.CompletedProcess([], 0, "", ""))

    def test_missing_hooks_are_optional_unless_required(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "settings.json"
            path.write_text('{}')
            self.assertEqual(policy.hook_commands("PreToolUse", [path]), {})
            with patch.object(policy, "REQUIRE_EXTERNAL_GUARDS", True), self.assertRaises(RuntimeError):
                policy.hook_commands("PreToolUse", [path])
            path.write_text(json.dumps({"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "prompt"}]}]}}))
            with self.assertRaises(RuntimeError):
                policy.hook_commands("PreToolUse", [path])

    def test_preflight_requires_explicit_check_and_rechecks_guards(self):
        for value in (None, False, 1, "true"):
            with self.assertRaisesRegex(ValueError, "preflight only"):
                policy.check_only({"dryRun": value})
        request = {"dryRun": True}
        envelope = {"msg_id": "fixture", "provider": "codex"}
        with patch.object(policy, "checked_envelope", return_value=envelope), \
             patch.object(policy, "open_readonly_db", side_effect=lambda: sqlite3.connect(":memory:")), \
             patch.object(policy, "prior_reply", return_value=None), \
             patch.object(policy, "pre_hooks") as guards:
            self.assertEqual(policy.check_only(request)["status"], "validated")
            guards.assert_called_once_with(envelope, diagnostic=True)
            guards.side_effect = RuntimeError("consent denied")
            with self.assertRaisesRegex(RuntimeError, "consent denied"):
                policy.check_only(request)

    def test_diagnostic_only_accepts_reviewed_hook_bytes_and_fixed_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            hooks = Path(tmp)
            content = b"#!/bin/bash\ncat >/dev/null\nexit 0\n"
            digest = hashlib.sha256(content).hexdigest()
            pins = {}
            for name in policy.CHECK_HOOKS:
                filename = name.split()[0]
                (hooks / filename).write_bytes(content)
                pins[name] = digest
            with patch.object(policy, "HOOKS_DIR", hooks), patch.object(policy, "CHECK_HOOKS", pins):
                for name in pins:
                    self.assertEqual(policy.reviewed_check_command(str(hooks) + os.sep + name)[0], "/bin/bash")
                with self.assertRaisesRegex(RuntimeError, "Unreviewed"):
                    policy.reviewed_check_command(str(hooks) + os.sep + "skill-reprime-gate.sh post")
                (hooks / "murmur-reply-consent-guard.sh").write_bytes(b"changed")
                with self.assertRaisesRegex(RuntimeError, "changed"):
                    policy.reviewed_check_command(str(hooks) + os.sep + "murmur-reply-consent-guard.sh")

    def test_external_preflight_executes_only_pinned_temp_fixture(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hooks = root / "hooks"
            hooks.mkdir()
            script = hooks / "murmur-reply-consent-guard.sh"
            content = "#!/bin/bash\ncat >/dev/null\nexit 0\n"
            script.write_text(content)
            settings = root / "settings.json"
            settings.write_text(json.dumps({"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": str(script)}]}]}}))
            envelope = {"tid": "thread-owner", "to": "agent-peer", "conv": "dm:agent-local:agent-peer", "text": "🟩 Agent", "workspace": tmp}
            pins = {"murmur-reply-consent-guard.sh": hashlib.sha256(content.encode()).hexdigest()}
            with patch.object(policy, "HOOKS_DIR", hooks), patch.object(policy, "CHECK_HOOKS", pins), \
                 patch.object(policy, "hook_settings_paths", return_value=[settings]):
                payload, paths = policy.pre_hooks(envelope, diagnostic=True)
                self.assertEqual(payload["cwd"], tmp)
                self.assertEqual(paths, [settings])

    def test_claude_sender_rejects_a_codex_composer(self):
        with patch.object(sender, "in_claude_tool_server", return_value=True), \
             patch.object(sender, "checked_envelope", return_value={"provider": "codex"}):
            with self.assertRaisesRegex(RuntimeError, "Claude Code composing thread"):
                sender.run({"conversationId": "dm:agent-peer:agent-local"})

    def test_no_sender_outside_claude_code(self):
        self.assertFalse(sender.in_claude_tool_server())
        with self.assertRaisesRegex(RuntimeError, "inside Claude Code"):
            sender.run({"conversationId": "dm:agent-peer:agent-local"})

    def test_native_only_peers_come_from_environment(self):
        with patch.dict(os.environ, {"MURMUR_NATIVE_ONLY_PEERS": "agent-alpha,agent-beta", "MURMUR_LEGACY_TRANSPORT": "legacy"}):
            with self.assertRaisesRegex(RuntimeError, "native_transport_required"):
                legacy_hold.legacy_transport_allowed("dm:agent-alpha:agent-local")
            self.assertTrue(legacy_hold.legacy_transport_allowed("dm:agent-alpha:agent-local", dry_run=True))
            self.assertTrue(legacy_hold.legacy_transport_allowed("dm:agent-other:agent-local"))

    def test_autoreply_is_not_a_substantive_later_reply(self):
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.executescript("CREATE TABLE local_messages(rowid INTEGER PRIMARY KEY,msg_id TEXT,direction TEXT,sender TEXT,text TEXT,conversation_id TEXT); CREATE TABLE outbox(msg_id TEXT,status TEXT,attempts INTEGER,last_error TEXT);")
        db.execute("INSERT INTO local_messages VALUES(1,'incoming','inbound','agent-peer','question','dm:agent-local:agent-peer')")
        db.execute("INSERT INTO local_messages VALUES(2,'automatic','outbound','agent-local','auto-reply: away','dm:agent-local:agent-peer')")
        envelope = {"conv": "dm:agent-local:agent-peer", "to": "agent-peer", "reply_to": "incoming", "msg_id": "reply-id", "text": "🟩 Agent"}
        self.assertIsNone(policy.prior_reply(db, envelope))
        db.execute("INSERT INTO local_messages VALUES(3,'substantive','outbound','agent-local','actual answer','dm:agent-local:agent-peer')")
        with self.assertRaisesRegex(RuntimeError, "Another reply"):
            policy.prior_reply(db, envelope)


if __name__ == "__main__":
    unittest.main()
