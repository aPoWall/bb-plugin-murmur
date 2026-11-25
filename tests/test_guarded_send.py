import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parents[1] / "scripts"))
import relay_preflight as policy

SPEC = importlib.util.spec_from_file_location("sender", Path(__file__).parents[1]/"scripts/guarded-send.py")
sender = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sender)


class Guards(unittest.TestCase):
    def test_stable_id_and_reversed_dm(self):
        a = policy.message_id("dm:agent-stas:agent-jarvis", "984228c1-2f17-46f1-a0f9-2cc0a6b7eb5e")
        self.assertEqual(a, policy.message_id("dm:agent-jarvis:agent-stas", "984228c1-2f17-46f1-a0f9-2cc0a6b7eb5e"))
        self.assertNotEqual(a, policy.message_id("dm:agent-jarvis:agent-stas", "another-inbound"))

    def test_actual_author(self):
        text = policy.signed_text("Ответ", "codex")
        self.assertTrue(text.endswith("\n\n🟩 Agent-Codex · AlexVasiliev"))
        self.assertEqual(text, policy.signed_text(text, "codex"))
        self.assertTrue(policy.signed_text("Деплой на VM120 прошёл", "claude-code").endswith("⬛ JARVIS · AlexVasiliev"))
        self.assertTrue(policy.signed_text("Нужно ваше решение до 18:00", "codex").endswith("🟨 Agent-Codex · AlexVasiliev"))
        self.assertTrue(policy.signed_text("Ответ", "codex", "important").endswith("🟨 Agent-Codex · AlexVasiliev"))
        for foreign in ("Ответ\n▓▒░ ┃▌█ JARVIS by RenderVeil █▐┃ ░▒▓", "Ответ\n\n🟩 JARVIS · AlexVasiliev",
                        "🟩 Agent-Codex · AlexVasiliev\nОтвет"):
            with self.assertRaises(ValueError):
                policy.signed_text(foreign, "codex")
        with self.assertRaises(ValueError):
            policy.signed_text("x"*24001, "codex")

    def test_all_negative_hook_results_close_send(self):
        for output, code in [('{"hookSpecificOutput":{"permissionDecision":"deny"}}',0),
                             ('{"hookSpecificOutput":{"permissionDecision":"ask"}}',0),
                             ('{"continue":false}',0), ('{"decision":"block"}',0),
                             ('not json',0), ('',2)]:
            with self.subTest(output=output, code=code), self.assertRaises((RuntimeError, ValueError)):
                policy.check_hook(subprocess.CompletedProcess([],code,output,""))
        policy.check_hook(subprocess.CompletedProcess([],0,"",""))

    def test_missing_or_unsupported_hooks_close_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)/"settings.json"
            p.write_text('{}')
            with self.assertRaises(RuntimeError):
                policy.hook_commands("PreToolUse", [p])
            p.write_text(json.dumps({"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"prompt"}]}]}}))
            with self.assertRaises(RuntimeError):
                policy.hook_commands("PreToolUse", [p])

    def test_preflight_requires_explicit_check_and_rechecks_guards(self):
        for value in (None, False, 1, "true"):
            with self.assertRaisesRegex(ValueError, "preflight only"):
                policy.check_only({"dryRun": value})
        request = {"dryRun": True}
        envelope = {"msg_id":"fixture", "provider":"codex"}
        import sqlite3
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
        prefix = "/home/claudeworker/.claude/hooks/"
        for name in policy.CHECK_HOOKS:
            self.assertEqual(policy.reviewed_check_command(prefix + name)[0], "/bin/bash")
        with self.assertRaisesRegex(RuntimeError, "Unreviewed"):
            policy.reviewed_check_command(prefix + "skill-reprime-gate.sh post")
        with patch.object(Path, "read_bytes", return_value=b"changed"), self.assertRaisesRegex(RuntimeError, "changed"):
            policy.reviewed_check_command(prefix + "murmur-reply-consent-guard.sh")

    def test_claude_sender_rejects_a_codex_composer(self):
        with patch.object(sender, "in_claude_tool_server", return_value=True), \
             patch.object(sender, "checked_envelope", return_value={"provider": "codex"}):
            with self.assertRaisesRegex(RuntimeError, "Claude Code composing thread"):
                sender.run({})

    def test_no_sender_outside_claude_code(self):
        self.assertFalse(sender.in_claude_tool_server())
        with self.assertRaisesRegex(RuntimeError, "inside Claude Code"):
            sender.run({})

    def test_real_consent_hook_blocks_old_lane(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home/".claude").mkdir(); (home/".bb").mkdir()
            (home/".claude/murmur-reply-consent.json").write_text(json.dumps({"conversations":[{"conversation_id":"dm:a:b"}]}))
            (home/".bb/murmur-router-threads.json").write_text(json.dumps({"send_owners":[{"conversation":"dm:b:a","thread_id":"owner","expires_at":9999999999999}]}))
            payload = json.dumps({"tool_name":policy.TOOL,"tool_input":{"to":"b","conversationId":"dm:a:b"}})
            for thread, denied in [("old-lane",True),("owner",False)]:
                r = subprocess.run(["bash","/home/claudeworker/.claude/hooks/murmur-reply-consent-guard.sh"],input=payload,text=True,capture_output=True,env={**os.environ,"HOME":tmp,"BB_THREAD_ID":thread})
                self.assertEqual(r.returncode,0)
                self.assertEqual('"deny"' in r.stdout,denied)

    def test_real_signature_hook_resolves_provider_and_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            bb = Path(tmp)/"bb"
            bb.write_text('#!/bin/sh\nprintf \'%s\\n\' \'{"thread":{"providerId":"codex"}}\'\n')
            bb.chmod(0o700)
            env = {**os.environ,"BB_CLI":str(bb),"BB_THREAD_ID":"owner","MURMUR_COMPOSER_THREAD":"owner"}
            for provider, denied in [("codex",False),("claude-code",True)]:
                payload=json.dumps({"tool_name":policy.TOOL,"tool_input":{"to":"fixture","text":policy.signed_text("fixture",provider)}})
                r=subprocess.run(["bash","/home/claudeworker/.claude/hooks/outbound-signature-guard.sh"],input=payload,text=True,capture_output=True,env=env)
                self.assertEqual('"deny"' in r.stdout,denied)
            bb.write_text('#!/bin/sh\nexit 1\n')
            r=subprocess.run(["bash","/home/claudeworker/.claude/hooks/outbound-signature-guard.sh"],input=payload,text=True,capture_output=True,env=env)
            self.assertIn('"deny"',r.stdout)


if __name__ == "__main__":
    unittest.main()
