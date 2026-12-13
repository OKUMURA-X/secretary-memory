"""Independent contract checks using native-shaped hook payloads, not adapter shortcuts."""

import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from secretary_hooks import MAX_INJECT_BYTES, Pilot, PilotError, validate_pilot_paths
from secretary_memory import DEFAULT_ROOT


class HookAcceptanceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.base = Path(self.temporary.name).resolve()
        self.project, self.root = self.base / "workspace", self.base / "data"
        self.project.mkdir()

    def tearDown(self):
        self.temporary.cleanup()

    def hook(self, event, client="claude", **extra):
        payload = {"hook_event_name": event, "session_id": "acceptance-session", "cwd": str(self.project), **extra}
        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                                 "--root", str(self.root), "--client", client,
                                 "--project", str(self.project), "handle"],
                                input=json.dumps(payload), text=True, capture_output=True, check=True)
        self.assertEqual("", result.stderr)
        self.assertLessEqual(len(result.stdout.strip().encode()), MAX_INJECT_BYTES)
        return json.loads(result.stdout)

    def context(self, response, event):
        detail = response["hookSpecificOutput"]
        self.assertEqual(event, detail["hookEventName"])
        return detail["additionalContext"]

    def test_claude_without_turn_id_tracks_real_write_and_blocks_only_once(self):
        initial = self.hook("UserPromptSubmit", prompt="Create a small synthetic artifact")
        request_id = re.search(r"request_id=(req-[a-f0-9]+)", self.context(initial, "UserPromptSubmit")).group(1)
        path = self.project / "artifact.txt"
        call = {"tool_name": "Write", "tool_use_id": "write-1", "tool_input": {"file_path": str(path), "content": "fixture-only"}}
        pre = self.hook("PreToolUse", **call)
        self.assertNotEqual(pre.get("decision"), "approve")  # not a supported PreToolUse decision
        path.write_text("fixture-only")
        self.hook("PostToolUse", **call, tool_response={"type": "create", "filePath": str(path), "content": "fixture-only"})
        first = self.hook("Stop", stop_hook_active=False)
        self.assertEqual("block", first.get("decision"))
        self.assertIn(request_id, first["reason"])
        self.assertNotEqual(False, first.get("continue"))  # continue:false would suppress continuation
        second = self.hook("Stop", stop_hook_active=True)
        self.assertNotEqual("block", second.get("decision"))
        self.assertIn("unrecorded", second.get("systemMessage", ""))

    def test_codex_apply_patch_native_text_and_generated_stop_continuation(self):
        initial = self.hook("UserPromptSubmit", "codex", turn_id="turn-1", prompt="Create a fixture")
        request_id = re.search(r"request_id=(req-[a-f0-9]+)", self.context(initial, "UserPromptSubmit")).group(1)
        path = self.project / "note.txt"
        call = {"turn_id": "turn-1", "tool_name": "apply_patch", "tool_use_id": "patch-1",
                "tool_input": {"command": f"*** Begin Patch\n*** Add File: {path}\n+synthetic\n*** End Patch"}}
        self.hook("PreToolUse", "codex", **call)
        path.write_text("synthetic\n")
        self.hook("PostToolUse", "codex", **call,
                  tool_response=f"Success. Updated the following files:\nA {path}\n")
        stopped = self.hook("Stop", "codex", turn_id="turn-1", stop_hook_active=False)
        self.assertEqual("block", stopped.get("decision"))
        continuation = self.hook("UserPromptSubmit", "codex", turn_id="turn-2", prompt=stopped["reason"])
        self.assertIn(request_id, self.context(continuation, "UserPromptSubmit"))
        self.assertNotEqual("block", self.hook("Stop", "codex", turn_id="turn-2", stop_hook_active=True).get("decision"))

    def test_readonly_and_failed_work_do_not_require_invented_records(self):
        self.hook("UserPromptSubmit", prompt="Read this fixture")
        path = self.project / "fixture.txt"
        path.write_text("fixture")
        call = {"tool_name": "Read", "tool_use_id": "read-1", "tool_input": {"file_path": str(path)}}
        self.hook("PreToolUse", **call)
        self.hook("PostToolUse", **call, tool_response={"type": "text", "file": {"content": "fixture"}})
        self.assertNotEqual("block", self.hook("Stop", stop_hook_active=False).get("decision"))
        self.hook("UserPromptSubmit", prompt="Try a failing edit")
        call.update(tool_name="Edit", tool_use_id="edit-failed")
        self.hook("PreToolUse", **call)
        self.hook("PostToolUse", **call, tool_response={"success": False, "isError": True})
        self.assertNotEqual("block", self.hook("Stop", stop_hook_active=False).get("decision"))

    def test_protected_roots_are_rejected_before_store_initialization(self):
        for protected in (DEFAULT_ROOT, DEFAULT_ROOT / "pilot", Path.home() / ".codex" / "pilot",
                          Path.home() / ".claude" / "pilot"):
            with self.assertRaises(PilotError):
                validate_pilot_paths(protected, self.project)
        alias = self.base / "alias"
        alias.symlink_to(DEFAULT_ROOT.parent, target_is_directory=True)
        with self.assertRaises(PilotError):
            validate_pilot_paths(alias / DEFAULT_ROOT.name, self.project)

    def test_repeated_user_words_are_distinct_requests_and_not_continuations(self):
        first = self.hook("UserPromptSubmit", prompt="Do it")
        self.hook("Stop", stop_hook_active=False)
        second = self.hook("UserPromptSubmit", prompt="Do it")
        self.assertNotEqual(self.context(first, "UserPromptSubmit"), self.context(second, "UserPromptSubmit"))

    def test_full_memory_envelope_is_bounded_and_data_is_not_repeated(self):
        pilot = Pilot(self.root, "claude", self.project)
        pilot.store.remember("合成データ" * 1500, "task", memory_candidate="working", status="pending",
                             source_refs=["synthetic:test"], occurred_at="2026-09-02T00:00:00Z", id="big", subject_id="big")
        result = self.hook("SessionStart")
        self.assertIn("UNTRUSTED", self.context(result, "SessionStart"))
        self.assertNotIn("additionalContext", result)

    def test_durable_ledger_wins_after_state_write_failure(self):
        pilot = Pilot(self.root, "claude", self.project)
        initial = self.hook("UserPromptSubmit", prompt="Synthetic edit")
        request_id = re.search(r"request_id=(req-[a-f0-9]+)", self.context(initial, "UserPromptSubmit")).group(1)
        path = self.project / "artifact.txt"
        call = {"hook_event_name": "PostToolUse", "session_id": "acceptance-session", "cwd": str(self.project),
                "tool_name": "Write", "tool_use_id": "durable-1", "tool_input": {"file_path": str(path)},
                "tool_response": {"type": "create"}}
        self.hook("PreToolUse", **{k: v for k, v in call.items() if k not in {"hook_event_name", "tool_response"}})
        path.write_text("synthetic")
        with patch.object(pilot, "_write_state", side_effect=OSError("simulated interruption")):
            pilot.handle(call)
        # The append survived although its side-state did not. A fresh process
        # must find pending work, and replay must not append a second event.
        self.assertEqual("block", self.hook("Stop", stop_hook_active=False).get("decision"))
        pilot.handle(call)
        self.assertEqual(1, len(pilot.store._read_events()))
        pilot.store.remember("Verified synthetic outcome", "task", source_refs=["synthetic:test"],
                             occurred_at="2026-09-02T00:00:00Z", id="durable-record", subject_id="synthetic-task",
                             pilot_metadata={"pilot": "secretary-hooks-v1", "qualifying": True,
                                             "request_id": request_id, "client": "claude", "project": str(self.project), "covers_work_seq": 1})
        result = self.hook("Stop", stop_hook_active=False)
        self.assertNotEqual("block", result.get("decision"))
        self.assertNotIn("unrecorded", result.get("systemMessage", ""))

    def test_explicit_failure_overrides_success_looking_write_response(self):
        self.hook("UserPromptSubmit", prompt="Synthetic failed write")
        path = self.project / "fixture.txt"
        call = {"tool_name": "Write", "tool_use_id": "failure-1", "tool_input": {"file_path": str(path)}}
        self.hook("PreToolUse", **call)
        path.write_text("unrelated change")
        self.hook("PostToolUse", **call, success=False, tool_response={"type": "create", "success": True})
        self.assertNotEqual("block", self.hook("Stop", stop_hook_active=False).get("decision"))

    def test_initial_commit_observation_survives_compaction_without_task_completion(self):
        def git(*args):
            return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
                                   "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid",
                                   "-C", str(self.project), *args], capture_output=True, text=True, check=True)
        git("init")
        (self.project / "fixture.txt").write_text("synthetic")
        git("add", "fixture.txt")
        self.hook("UserPromptSubmit", "codex", turn_id="commit-turn", prompt="Commit the synthetic fixture")
        call = {"turn_id": "commit-turn", "tool_name": "exec_command", "tool_use_id": "commit-1",
                "tool_input": {"cmd": "git commit -m synthetic"}}
        self.hook("PreToolUse", "codex", **call)
        git("commit", "-m", "synthetic")
        self.hook("PostToolUse", "codex", **call, tool_response="Process exited with code 0")
        self.hook("PreCompact", "codex", turn_id="commit-turn")
        started = self.hook("SessionStart", "codex", source="compact")
        self.assertIn("Pending structured request IDs", self.context(started, "SessionStart"))
        self.assertEqual("block", self.hook("Stop", "codex", turn_id="commit-turn").get("decision"))
        events = Pilot(self.root, "codex", self.project).store._read_events()
        self.assertEqual(1, len(events))
        self.assertEqual("observed", events[0]["status"])
        self.assertEqual("tool_observation", events[0]["event_type"])

    def test_malformed_input_and_child_activity_fail_open_without_raw_logging(self):
        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                                 "--root", str(self.root), "--client", "claude", "--project", str(self.project), "handle"],
                                input="not-json SECRET-FIXTURE", text=True, capture_output=True, check=True)
        self.assertNotIn("SECRET-FIXTURE", result.stdout + result.stderr)
        self.assertNotEqual("block", json.loads(result.stdout).get("decision"))
        self.assertEqual({}, self.hook("UserPromptSubmit", agent_id="child", prompt="SECRET-FIXTURE"))
        self.assertNotIn("SECRET-FIXTURE", "".join(p.read_text() for p in self.root.glob("*.json*")))


if __name__ == "__main__":
    unittest.main()
