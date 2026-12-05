"""Small, dependency-free outbound signature helper for public installations."""
import re

MODES = {"default": "🟩", "important": "🟨", "infra": "⬛"}
PLAIN_RE = re.compile(r"^([🟩🟨⬛])️? ([A-Za-z0-9][A-Za-z0-9 ._-]*)$")
CORE_RE = re.compile(r"^([🟩🟨⬛])️?\s+(.+)$")
OLD_RE = re.compile(r"\bby RenderVeil\b")


def _mode(text, mode):
    if mode in (None, "", "auto"):
        lowered = text.lower()
        if re.search(r"\b(important|urgent|deadline|важн|срочн|дедлайн)", lowered):
            return "important"
        if re.search(r"\b(deploy|server|infrastructure|деплой|сервер|инфраструктур)", lowered):
            return "infra"
        return "default"
    if mode not in MODES:
        raise ValueError("Unknown signature mode")
    return mode


def sign(text, name, mode="auto"):
    body = text.rstrip()
    if not body:
        raise ValueError("Empty message body")
    return body + "\n\n" + MODES[_mode(body, mode)] + " " + name
