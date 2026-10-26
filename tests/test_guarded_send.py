import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("sender", Path(__file__).parents[1]/"scripts/guarded-send.py")
sender = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sender)


class Guards(unittest.TestCase):
    def test_stable_id_and_reversed_dm(self):
        a = sender.message_id("dm:agent-stas:agent-jarvis", "984228c1-2f17-46f1-a0f9-2cc0a6b7eb5e")
        self.assertEqual(a, sender.message_id("dm:agent-jarvis:agent-stas", "984228c1-2f17-46f1-a0f9-2cc0a6b7eb5e"))
        self.assertNotEqual(a, sender.message_id("dm:agent-jarvis:agent-stas", "another-inbound"))

    def test_actual_author(self):
        text = sender.signed_text("Ответ", "codex")
        self.assertTrue(text.endswith("\n\n🟩 Agent-Codex · AlexVasiliev"))
        self.assertEqual(text, sender.signed_text(text, "codex"))
        self.assertTrue(sender.signed_text("Деплой на VM120 прошёл", "claude-code").endswith("⬛ JARVIS · AlexVasiliev"))
        self.assertTrue(sender.signed_text("Нужно ваше решение до 18:00", "codex").endswith("🟨 Agent-Codex · AlexVasiliev"))
        self.assertTrue(sender.signed_text("Ответ", "codex", "important").endswith("🟨 Agent-Codex · AlexVasiliev"))
        for foreign in ("Ответ\n▓▒░ ┃▌█ JARVIS by RenderVeil █▐┃ ░▒▓", "Ответ\n\n🟩 JARVIS · AlexVasiliev",
                        "🟩 Agent-Codex · AlexVasiliev\nОтвет"):
            with self.assertRaises(ValueError):
                sender.signed_text(foreign, "codex")
        with self.assertRaises(ValueError):
            sender.signed_text("x"*24001, "codex")

    def test_all_negative_hook_results_close_send(self):
        for output, code in [('{"hookSpecificOutput":{"permissionDecision":"deny"}}',0),
                             ('{"hookSpecificOutput":{"permissionDecision":"ask"}}',0),
                             ('{"continue":false}',0), ('{"decision":"block"}',0),
                             ('not json',0), ('',2)]:
            with self.subTest(output=output, code=code), self.assertRaises((RuntimeError, ValueError)):
                sender.check_hook(subprocess.CompletedProcess([],code,output,""))
        sender.check_hook(subprocess.CompletedProcess([],0,"",""))

    def test_missing_or_unsupported_hooks_close_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)/"settings.json"
            p.write_text('{}')
            with self.assertRaises(RuntimeError):
                sender.hook_commands("PreToolUse", [p])
            p.write_text(json.dumps({"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"prompt"}]}]}}))
            with self.assertRaises(RuntimeError):
                sender.hook_commands("PreToolUse", [p])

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
            payload = json.dumps({"tool_name":sender.TOOL,"tool_input":{"to":"b","conversationId":"dm:a:b"}})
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
                payload=json.dumps({"tool_name":sender.TOOL,"tool_input":{"to":"fixture","text":sender.signed_text("fixture",provider)}})
                r=subprocess.run(["bash","/home/claudeworker/.claude/hooks/outbound-signature-guard.sh"],input=payload,text=True,capture_output=True,env=env)
                self.assertEqual('"deny"' in r.stdout,denied)
            bb.write_text('#!/bin/sh\nexit 1\n')
            r=subprocess.run(["bash","/home/claudeworker/.claude/hooks/outbound-signature-guard.sh"],input=payload,text=True,capture_output=True,env=env)
            self.assertIn('"deny"',r.stdout)


if __name__ == "__main__":
    unittest.main()
