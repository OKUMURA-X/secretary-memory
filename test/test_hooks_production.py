"""Production-only runtime checks using disposable roots and projects."""

import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from secretary_hooks import LOG_NAME, ROUTING_NAME, Pilot, PilotError, _implicit_production_project, validate_production_paths


def context(result):
    return result.get("hookSpecificOutput", {}).get("additionalContext", result.get("systemMessage", ""))


class ProductionHookTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.project = self.base / "project"
        self.project.mkdir()
        self.root = self.base / "runtime-data"
        self.hook = Pilot(self.root, "codex", self.project, production=True)

    def tearDown(self):
        self.temp.cleanup()

    def prompt(self):
        result = self.hook.handle({"hook_event_name": "UserPromptSubmit", "session_id": "native-session",
                                   "turn_id": "native-turn", "cwd": str(self.project)})
        return re.search(r"request_id=(req-[a-f0-9]+)", context(result)).group(1)

    def test_production_scopes_state_and_detects_codex_write_patch_text(self):
        request_id = self.prompt()
        path = self.project / "fixture.txt"
        call = {"session_id": "native-session", "turn_id": "native-turn", "cwd": str(self.project),
                "tool_name": "Write", "tool_use_id": "native-write",
                "tool_input": {"command": "*** Begin Patch\n*** Add File: fixture.txt\n+x\n*** End Patch"}}
        self.hook.handle({**call, "hook_event_name": "PreToolUse"})
        path.write_text("x\n", encoding="utf-8")
        self.hook.handle({**call, "hook_event_name": "PostToolUse", "tool_response": "Process exited with code 0"})
        # Compaction drops transient file details, but replay must consult the
        # durable observation IDs instead of treating this as a new operation.
        self.hook.handle({**call, "hook_event_name": "PreToolUse"})
        self.hook.handle({**call, "hook_event_name": "PostToolUse", "tool_response": "Process exited with code 0"})
        self.assertEqual(1, len(self.hook.store._read_events()))
        self.assertEqual("block", self.hook.handle({"hook_event_name": "Stop", "session_id": "native-session",
                                                      "turn_id": "native-turn", "cwd": str(self.project)})["decision"])
        self.assertTrue(self.hook.state_path.is_file())
        self.assertEqual(".secretary-hooks", self.hook.state_path.parent.name)
        event = self.hook.store.recall("Observed successful")["events"][0]
        self.assertEqual(request_id, event["pilot_metadata"]["request_id"])
        self.assertEqual("observed", event["status"])

    def test_missing_tool_id_does_not_merge_distinct_writes(self):
        self.prompt()
        for name in ("one.txt", "two.txt"):
            path = self.project / name
            payload = {"hook_event_name": "PreToolUse", "session_id": "native-session", "turn_id": "native-turn",
                       "cwd": str(self.project), "tool_name": "Write", "tool_input": {"file_path": str(path)}}
            self.hook.handle(payload)
            path.write_text("x", encoding="utf-8")
            self.hook.handle({**payload, "hook_event_name": "PostToolUse", "tool_response": {"type": "create"}})
        self.assertEqual([], self.hook.store.recall()["events"])

    def test_production_rotates_operational_log_without_touching_ledger(self):
        with patch("secretary_hooks.MAX_LOG_BYTES", 160):
            self.hook._log(client="codex", event="SessionStart", outcome="loaded")
            self.hook._log(client="codex", event="SessionStart", outcome="loaded")
            self.hook._log(client="codex", event="SessionStart", outcome="loaded")
        archives = list(self.root.glob(".secretary-hooks.*.jsonl"))
        self.assertTrue(archives)
        self.assertTrue((self.root / LOG_NAME).is_file())
        self.assertEqual([], self.hook.store.recall()["events"])

    def test_production_does_not_inherit_the_pilot_state_ceiling(self):
        # The production ceiling is separately documented at 16 MiB; changing
        # the retired pilot budget must not disable a production request.
        with patch("secretary_hooks.MAX_STATE_BYTES", 1):
            self.assertTrue(self.prompt().startswith("req-"))

    def test_cli_production_handle_uses_native_payload_cwd_when_project_is_omitted(self):
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "cli-session", "cwd": str(self.project)}
        result = subprocess.run([sys.executable, "secretary_hooks.py", "--production", "--root", str(self.root),
                                 "--client", "claude", "handle"], input=json.dumps(payload), text=True,
                                cwd=Path(__file__).resolve().parents[1], capture_output=True, check=True)
        self.assertEqual("", result.stderr)
        self.assertIn("request_id=", context(json.loads(result.stdout)))

    def test_cli_explicit_project_rejects_lifecycle_cwd_after_move(self):
        scratch = self.base / "orca-chat-scratch"
        scratch.mkdir()
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "explicit-session",
                   "turn_id": "scratch-turn", "cwd": str(scratch)}
        result = subprocess.run([sys.executable, "secretary_hooks.py", "--production", "--root", str(self.root),
                                 "--client", "claude", "--project", str(self.project), "handle"], input=json.dumps(payload),
                                text=True, cwd=Path(__file__).resolve().parents[1], capture_output=True, check=True)
        self.assertIn("ignored event outside registered project", context(json.loads(result.stdout)))

    def test_cli_implicit_claude_route_uses_native_launch_project_from_scratch(self):
        repository = self.base / "repository"
        scratch = self.base / "orca-chat-scratch"
        repository.mkdir()
        scratch.mkdir()
        subprocess.run(["git", "init", str(repository)], capture_output=True, text=True, check=True)
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "claude-native-session",
                   "turn_id": "first-scratch-turn", "cwd": str(scratch)}
        env = {key: value for key, value in os.environ.items() if key != "CLAUDE_PROJECT_DIR"}
        result = subprocess.run([sys.executable, "secretary_hooks.py", "--production", "--root", str(self.root),
                                 "--client", "claude", "handle"], input=json.dumps(payload), text=True,
                                cwd=Path(__file__).resolve().parents[1], capture_output=True, check=True,
                                env={**env, "CLAUDE_PROJECT_DIR": str(repository)})
        request_id = re.search(r"request_id=(req-[a-f0-9]+)", context(json.loads(result.stdout))).group(1)
        native = Pilot(self.root, "claude", repository, production=True)
        with native._lock() as state:
            self.assertIn(request_id, state["requests"])
        routes = json.loads((self.root / ".secretary-hooks" / ROUTING_NAME).read_text(encoding="utf-8"))
        self.assertEqual(str(repository), routes["routes"]["claude:claude-native-session"])

    def test_child_hook_does_not_seed_implicit_route(self):
        scratch = self.base / "orca-chat-scratch"
        scratch.mkdir()
        child = {"hook_event_name": "UserPromptSubmit", "session_id": "child-first-session",
                 "turn_id": "child-turn", "cwd": str(scratch), "is_subagent": True}
        env = {key: value for key, value in os.environ.items() if key != "CLAUDE_PROJECT_DIR"}
        command = [sys.executable, "secretary_hooks.py", "--production", "--root", str(self.root),
                   "--client", "claude", "handle"]
        result = subprocess.run(command, input=json.dumps(child), text=True, cwd=Path(__file__).resolve().parents[1],
                                capture_output=True, check=True, env={**env, "CLAUDE_PROJECT_DIR": str(self.project)})
        self.assertEqual({}, json.loads(result.stdout))
        route_path = self.root / ".secretary-hooks" / ROUTING_NAME
        self.assertFalse(route_path.exists())
        main = {**child, "is_subagent": False, "turn_id": "main-turn"}
        subprocess.run(command, input=json.dumps(main), text=True, cwd=Path(__file__).resolve().parents[1],
                       capture_output=True, check=True, env=env)
        routes = json.loads(route_path.read_text(encoding="utf-8"))
        self.assertEqual(str(scratch), routes["routes"]["claude:child-first-session"])

    def test_implicit_production_project_uses_git_root_and_non_git_cwd(self):
        repository = self.base / "repository"
        nested = repository / "out" / "crm" / "prompt"
        nested.mkdir(parents=True)
        subprocess.run(["git", "init", str(repository)], capture_output=True, text=True, check=True)
        self.assertEqual(repository, _implicit_production_project(nested))
        standalone = self.base / "standalone"
        standalone.mkdir()
        self.assertEqual(standalone, _implicit_production_project(standalone))

    def test_implicit_production_project_rejects_alias_cwd_and_ignores_git_override(self):
        repository = self.base / "repository"
        nested = repository / "out" / "crm"
        other = self.base / "other"
        nested.mkdir(parents=True)
        other.mkdir()
        subprocess.run(["git", "init", str(repository)], capture_output=True, text=True, check=True)
        subprocess.run(["git", "init", str(other)], capture_output=True, text=True, check=True)
        alias = self.base / "repository-alias"
        alias.symlink_to(repository, target_is_directory=True)
        with self.assertRaises(PilotError):
            _implicit_production_project(alias / "out" / "crm")
        with patch.dict("os.environ", {"GIT_DIR": str(other / ".git")}, clear=False):
            self.assertEqual(repository, _implicit_production_project(nested))

    def test_cli_implicit_production_project_rejects_alias_cwd(self):
        repository = self.base / "repository"
        repository.mkdir()
        subprocess.run(["git", "init", str(repository)], capture_output=True, text=True, check=True)
        alias = self.base / "repository-alias"
        alias.symlink_to(repository, target_is_directory=True)
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "alias-session", "cwd": str(alias)}
        result = subprocess.run([sys.executable, "secretary_hooks.py", "--production", "--root", str(self.root),
                                 "--client", "claude", "handle"], input=json.dumps(payload), text=True,
                                cwd=Path(__file__).resolve().parents[1], capture_output=True, check=True)
        self.assertEqual("", result.stderr)
        self.assertNotIn("request_id=", context(json.loads(result.stdout)))

    def test_production_rejects_client_settings_and_aliases(self):
        with self.assertRaises(PilotError):
            validate_production_paths(Path.home() / ".codex" / "memory", self.project)
        alias = self.base / "alias"
        alias.symlink_to(self.root.parent, target_is_directory=True)
        with self.assertRaises(PilotError):
            validate_production_paths(alias / "runtime-data", self.project)

    def test_readonly_tools_do_not_fill_pending_snapshot_budget(self):
        self.prompt()
        for index in range(140):
            result = self.hook.handle({"hook_event_name": "PreToolUse", "session_id": "native-session",
                "turn_id": "native-turn", "cwd": str(self.project), "tool_name": "Read", "tool_use_id": str(index),
                "tool_input": {"file_path": str(self.project / "file.txt")}})
            self.assertEqual({}, result)
        state = json.loads(self.hook.state_path.read_text())
        self.assertEqual({}, next(iter(state["requests"].values()))["tools"])


if __name__ == "__main__":
    unittest.main()
