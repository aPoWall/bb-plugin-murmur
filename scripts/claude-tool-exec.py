#!/usr/bin/env python3
"""Execute the fixed guarded sender through Claude Code's model-free MCP server."""
import json
import os
from pathlib import Path
import selectors
import shlex
import subprocess
import sys
import time


def execute(request_file, timeout=100):
    runner = Path(__file__).resolve().with_name("guarded-send.py")
    request = json.loads(Path(request_file).read_text())
    env = {**os.environ, "BB_THREAD_ID": request["threadId"],
           "MURMUR_COMPOSER_THREAD": request["threadId"]}
    process = subprocess.Popen([os.environ.get("MURMUR_CLAUDE_CLI", "claude"), "mcp", "serve"], stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               cwd=os.environ.get("MURMUR_WORKSPACE", os.getcwd()), env=env)
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    pending = b""
    deadline = time.monotonic() + timeout

    def send(value):
        process.stdin.write((json.dumps(value) + "\n").encode())
        process.stdin.flush()

    def receive(wanted):
        nonlocal pending
        while time.monotonic() < deadline:
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                value = json.loads(line)
                if value.get("id") == wanted:
                    if "error" in value:
                        raise RuntimeError(str(value["error"])[:500])
                    return value["result"]
            if selector.select(min(1, max(0, deadline - time.monotonic()))):
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk:
                    raise RuntimeError("Claude Code MCP closed without a result")
                pending += chunk
                if len(pending) > 2_000_000:
                    raise RuntimeError("Claude Code MCP response too large")
        raise TimeoutError("Claude Code tool execution timed out; reconcile msgId before retry")

    try:
        send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2024-11-05", "capabilities": {},
            "clientInfo": {"name": "bb-murmur-guarded-relay", "version": "1"}}})
        receive(1)
        send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        command = shlex.join(["python3", str(runner), "--request", str(Path(request_file).resolve())])
        send({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {
            "name": "Bash", "arguments": {"command": command, "timeout": 90000,
            "description": "Murmur: consent, author, claim guards and idempotent enqueue"}}})
        result = receive(2)
        if result.get("isError"):
            raise RuntimeError(json.dumps(result, ensure_ascii=False)[:1500])
        content = "\n".join(x.get("text", "") for x in result.get("content", []))
        # Bash can wrap stdout in its JSON result; accept only our explicit marker.
        for candidate in [content] + [x.get("text", "") for x in result.get("content", [])]:
            try:
                obj = json.loads(candidate)
                if isinstance(obj, dict):
                    candidate = obj.get("stdout", candidate)
            except ValueError:
                pass
            for line in candidate.splitlines():
                if line.startswith("MURMUR_RESULT="):
                    return json.loads(line.removeprefix("MURMUR_RESULT="))
        raise RuntimeError("No verified sender result: " + content[:1500])
    finally:
        selector.close()
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


if __name__ == "__main__":
    try:
        print(json.dumps(execute(sys.argv[1]), ensure_ascii=False))
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
