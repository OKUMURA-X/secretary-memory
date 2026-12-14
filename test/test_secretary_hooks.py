import asyncio
import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from secretary_hooks import Pilot, PilotError, validate_pilot_paths
from secretary_memory import DEFAULT_ROOT


TIME = "2026-09-02T12:00:00+09:00"


def context(result):
    return result.get("hookSpecificOutput", {}).get("additionalContext", result.get("systemMessage", ""))


class HookPilotTests(unittest.TestCase):
    def setUp(self):
        self.child_environment = patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": ""})
        self.child_environment.start()
        self.temp = TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.project = self.base / "project"
        self.project.mkdir()
        self.root = self.base / "pilot-data"
        self.hook = Pilot(self.root, "codex", self.project)

    def tearDown(self):
        self.temp.cleanup()
        self.child_environment.stop()

    def prompt(self, **extra):
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "session", "turn_id": "turn", "cwd": str(self.project)}
        payload.update(extra)
        response = self.hook.handle(payload)
        return re.search(r"request_id=(req-[a-f0-9]+)", context(response)).group(1)

    def observe_edit(self, request_id, name="file.txt", turn_id="turn"):
        target = self.project / name
        pre = {"hook_event_name": "PreToolUse", "session_id": "session", "turn_id": turn_id, "cwd": str(self.project),
               "tool_name": "Write", "tool_use_id": "write-" + name, "tool_input": {"file_path": str(target)}}
        self.hook.handle(pre)
        target.write_text("changed", encoding="utf-8")
        return self.hook.handle({**pre, "hook_event_name": "PostToolUse", "success": True})

    def record(self, request_id, coverage=1, event_id="record"):
        event = self.hook.store.remember("Meaningful completed work", "task", source_refs=["synthetic:test"],
            occurred_at=TIME, status="completed", subject_id="task-subject", id=event_id,
            pilot_metadata={"pilot": "secretary-hooks-v1", "qualifying": True, "request_id": request_id,
                            "client": "codex", "project": str(self.project), "covers_work_seq": coverage})
        return event

    def stop(self, request_id, **extra):
        return self.hook.handle({"hook_event_name": "Stop", "session_id": "session", "turn_id": "turn", "cwd": str(self.project), **extra})

    def test_session_start_is_bounded_untrusted_data_and_does_not_rewrite_drift(self):
        self.hook.store.remember("open item", "task", memory_candidate="working", status="pending", subject_id="x",
                                  source_refs=["synthetic:test"], occurred_at=TIME, id="open")
        self.hook.store.memory_path.write_text("manual", encoding="utf-8")
        result = self.hook.handle({"hook_event_name": "SessionStart", "session_id": "session", "cwd": str(self.project)})
        self.assertIn("UNTRUSTED MEMORY DATA", context(result))
        self.assertLessEqual(len(json.dumps(result).encode()), 8192)
        self.assertEqual("manual", self.hook.store.memory_path.read_text())

    def test_session_start_injects_only_current_project_open_records_as_complete_json(self):
        metadata = {"pilot": "secretary-hooks-v1", "client": "codex", "project": str(self.project)}
        self.hook.store.remember("started then done", "task", memory_candidate="working", status="in_progress",
                                 subject_id="done", source_refs=["synthetic:done"], occurred_at=TIME, id="start", pilot_metadata=metadata)
        self.hook.store.remember("completed outside working", "task", memory_candidate="episodic", status="completed",
                                 subject_id="done", source_refs=["synthetic:done"], occurred_at=TIME, id="done", pilot_metadata=metadata)
        self.hook.store.remember("current pending", "task", memory_candidate="semantic", status="pending",
                                 subject_id="current", source_refs=["synthetic:current"], occurred_at=TIME, id="current", pilot_metadata=metadata)
        self.hook.store.remember("ongoing work", "task", memory_candidate="working", status="in_progress",
                                 subject_id="ongoing", source_refs=["synthetic:ongoing"], occurred_at=TIME, id="ongoing", pilot_metadata=metadata)
        self.hook.store.remember("ongoing observation", "task", memory_candidate="working", status="observed",
                                 subject_id="ongoing", source_refs=["synthetic:ongoing"], occurred_at=TIME, id="ongoing-observed", pilot_metadata=metadata)
        self.hook.store.remember("observed only", "task", memory_candidate="working", status="observed",
                                 subject_id="observed", source_refs=["synthetic:observed"], occurred_at=TIME, id="observed", pilot_metadata=metadata)
        self.hook.store.remember("other project pending", "task", memory_candidate="working", status="pending",
                                 subject_id="other", source_refs=["synthetic:other"], occurred_at=TIME, id="other",
                                 pilot_metadata={**metadata, "project": "/other-project"})
        self.hook.store.remember("no project pending", "task", memory_candidate="working", status="pending",
                                 subject_id="no-project", source_refs=["synthetic:none"], occurred_at=TIME, id="no-project")

        injected = json.loads(self.hook._memory_context())

        self.assertEqual(["open", "open_not_shown", "other_projects_open"], list(injected))
        open_by_subject = {event["subject_id"]: event for event in injected["open"]}
        self.assertEqual({"current", "ongoing"}, set(open_by_subject))
        self.assertEqual("ongoing", open_by_subject["ongoing"]["id"])
        self.assertEqual("in_progress", open_by_subject["ongoing"]["status"])
        self.assertEqual("ongoing work", open_by_subject["ongoing"]["content"])
        self.assertEqual({"id", "subject_id", "status", "content", "source_refs"}, set(open_by_subject["current"]))
        self.assertEqual(0, injected["open_not_shown"])
        self.assertEqual(2, injected["other_projects_open"])

    def test_memory_context_keeps_only_open_records_when_byte_budget_truncates(self):
        metadata = {"pilot": "secretary-hooks-v1", "client": "codex", "project": str(self.project)}
        for index in range(3):
            self.hook.store.remember("open-" + str(index) + "-" + "x" * 1_400, "task",
                                     memory_candidate="episodic", status="in_progress", subject_id=f"open-{index}",
                                     source_refs=[f"synthetic:open-{index}"], occurred_at=TIME, id=f"open-{index}",
                                     pilot_metadata=metadata)
        self.hook.store.remember("completed fallback", "task", memory_candidate="working", status="completed",
                                 subject_id="completed", source_refs=["synthetic:completed"], occurred_at=TIME,
                                 id="completed", pilot_metadata=metadata)

        injected = json.loads(self.hook._memory_context())

        self.assertGreater(injected["open_not_shown"], 0)
        self.assertTrue(injected["open"])
        self.assertTrue(all(event["id"].startswith("open-") for event in injected["open"]))
        self.assertNotIn("completed", [event["id"] for event in injected["open"]])

    def test_memory_context_keeps_old_subjectless_open_record(self):
        metadata = {"pilot": "secretary-hooks-v1", "client": "codex", "project": str(self.project)}
        self.hook.store.remember("old subjectless pending", "task", memory_candidate="episodic", status="pending",
                                 source_refs=["synthetic:old"], occurred_at="2026-08-01T12:00:00+09:00", id="old-subjectless",
                                 pilot_metadata=metadata)

        injected = json.loads(self.hook._memory_context())

        self.assertEqual(["old-subjectless"], [event["id"] for event in injected["open"]])
        self.assertIsNone(injected["open"][0]["subject_id"])

    def test_legacy_pin_does_not_change_hook_memory_context(self):
        metadata = {"pilot": "secretary-hooks-v1", "client": "codex", "project": str(self.project)}
        self.hook.store.remember("open work", "task", memory_candidate="working", status="in_progress",
                                 subject_id="task-open", source_refs=["synthetic:open"], occurred_at=TIME,
                                 id="open", pilot_metadata=metadata)
        baseline = self.hook._memory_context()
        legacy_pin = {"schema_version": 1, "id": "legacy-pin", "operation": "pin", "target_id": "open",
                      "occurred_at": TIME}
        self.hook.store.events_path.write_text(
            self.hook.store.events_path.read_text(encoding="utf-8") + json.dumps(legacy_pin) + "\n",
            encoding="utf-8",
        )

        self.assertEqual(baseline, self.hook._memory_context())

    def test_chat_readonly_and_failed_write_do_not_nudge(self):
        request_id = self.prompt()
        self.assertNotEqual("block", self.stop(request_id).get("decision"))
        self.hook.handle({"hook_event_name": "PreToolUse", "session_id": "session", "turn_id": "turn", "cwd": str(self.project),
                          "tool_name": "Bash", "tool_use_id": "read", "tool_input": {"command": "git status"}})
        self.hook.handle({"hook_event_name": "PostToolUse", "session_id": "session", "turn_id": "turn", "cwd": str(self.project),
                          "tool_name": "Bash", "tool_use_id": "read", "success": True, "tool_input": {"command": "git status"}})
        self.assertNotEqual("block", self.stop(request_id).get("decision"))

    def test_definitively_readonly_hooks_and_noncommit_shell_pre_bypass_state_lock(self):
        self.prompt()
        read = {"session_id": "session", "turn_id": "turn", "cwd": str(self.project),
                "tool_name": "Read", "tool_use_id": "read-no-lock", "tool_input": {"file_path": str(self.project / "fixture.txt")}}
        shell = {"session_id": "session", "turn_id": "turn", "cwd": str(self.project),
                 "tool_name": "exec_command", "tool_use_id": "shell-no-lock", "tool_input": {"cmd": "git status"}}
        with patch.object(self.hook, "_lock", side_effect=AssertionError("readonly hook acquired lock")):
            self.assertEqual({}, self.hook.handle({**read, "hook_event_name": "PreToolUse"}))
            self.assertEqual({}, self.hook.handle({**read, "hook_event_name": "PostToolUse", "success": True}))
            self.assertEqual({}, self.hook.handle({**read, "hook_event_name": "PostToolUseFailure"}))
            self.assertEqual({}, self.hook.handle({**shell, "hook_event_name": "PreToolUse"}))
            self.assertEqual({}, self.hook.handle({**shell, "hook_event_name": "PostToolUse", "success": True}))

    def test_null_post_command_cleans_up_a_tracked_git_snapshot(self):
        self.prompt()
        pre = {"session_id": "session", "turn_id": "turn", "cwd": str(self.project),
               "tool_name": "exec_command", "tool_use_id": "commit-null-input",
               "tool_input": {"cmd": "git commit -m synthetic"}}
        with patch.object(self.hook, "_git_head", return_value="a" * 40) as git_head:
            self.hook.handle({**pre, "hook_event_name": "PreToolUse"})
            self.hook.handle({"hook_event_name": "PostToolUseFailure", "session_id": "session", "turn_id": "turn",
                              "cwd": str(self.project), "tool_name": "exec_command", "tool_use_id": "commit-null-input",
                              "tool_input": {"cmd": None}})
        git_head.assert_called_once_with()
        state = json.loads(self.hook.state_path.read_text())
        request = next(iter(state["requests"].values()))
        self.assertNotIn("commit-null-input", request["tools"])

    def test_missing_post_input_cleans_up_a_tracked_write_snapshot(self):
        self.prompt()
        path = self.project / "fixture.txt"
        pre = {"session_id": "session", "turn_id": "turn", "cwd": str(self.project),
               "tool_name": "Write", "tool_use_id": "missing-input", "tool_input": {"file_path": str(path)}}
        self.hook.handle({**pre, "hook_event_name": "PreToolUse"})
        self.hook.handle({"hook_event_name": "PostToolUseFailure", "session_id": "session", "turn_id": "turn",
                          "cwd": str(self.project), "tool_name": "Write", "tool_use_id": "missing-input"})
        state = json.loads(self.hook.state_path.read_text())
        request = next(iter(state["requests"].values()))
        self.assertNotIn("missing-input", request["tools"])

    def test_edit_is_exact_once_and_one_stop_nudge(self):
        request_id = self.prompt()
        self.observe_edit(request_id)
        self.observe_edit(request_id)  # duplicate tool-use delivery
        first = self.stop(request_id)
        self.assertEqual("block", first["decision"])
        self.assertNotEqual("block", self.stop(request_id).get("decision"))
        self.assertNotEqual("block", self.stop(request_id, stop_hook_active=True).get("decision"))
        events = self.hook.store.recall("Observed successful")["events"]
        self.assertEqual(1, len([e for e in events if e["event_type"] == "tool_observation"]))

    def test_claude_edit_response_without_type_counts_after_file_changes(self):
        self.prompt()
        target = self.project / "fixture.txt"
        tool = {"session_id": "session", "turn_id": "turn", "cwd": str(self.project),
                "tool_name": "Edit", "tool_use_id": "edit-without-type",
                "tool_input": {"file_path": str(target)}}
        self.hook.handle({**tool, "hook_event_name": "PreToolUse"})
        target.write_text("changed", encoding="utf-8")

        result = self.hook.handle({**tool, "hook_event_name": "PostToolUse",
                                   "tool_response": {"filePath": str(target), "structuredPatch": []}})

        self.assertIn("Pilot request sequence: 1", context(result))

    def test_claude_edit_response_without_type_ignores_unchanged_file(self):
        request_id = self.prompt()
        target = self.project / "fixture.txt"
        tool = {"session_id": "session", "turn_id": "turn", "cwd": str(self.project),
                "tool_name": "Edit", "tool_use_id": "unchanged-edit-without-type",
                "tool_input": {"file_path": str(target)}}
        self.hook.handle({**tool, "hook_event_name": "PreToolUse"})

        result = self.hook.handle({**tool, "hook_event_name": "PostToolUse",
                                   "tool_response": {"filePath": str(target), "structuredPatch": []}})

        self.assertNotIn("Pilot request sequence: 1", context(result))
        self.assertNotEqual("block", self.stop(request_id).get("decision"))

    def test_failed_claude_edit_response_without_type_does_not_count(self):
        request_id = self.prompt()
        target = self.project / "fixture.txt"
        tool = {"session_id": "session", "turn_id": "turn", "cwd": str(self.project),
                "tool_name": "Edit", "tool_use_id": "failed-edit-without-type",
                "tool_input": {"file_path": str(target)}}
        self.hook.handle({**tool, "hook_event_name": "PreToolUse"})
        target.write_text("changed", encoding="utf-8")

        self.hook.handle({**tool, "hook_event_name": "PostToolUse", "success": False,
                          "tool_response": {"filePath": str(target), "structuredPatch": [], "success": False}})

        self.assertNotEqual("block", self.stop(request_id).get("decision"))

    def test_relative_path_uses_the_pre_tool_absolute_path(self):
        self.prompt()
        nested = self.project / "nested"
        nested.mkdir()
        payload = {"session_id": "session", "turn_id": "turn", "cwd": str(nested), "tool_name": "Write",
                   "tool_use_id": "relative-write", "tool_input": {"file_path": "relative.txt"}}
        self.hook.handle({**payload, "hook_event_name": "PreToolUse"})
        (self.project / "relative.txt").write_text("changed", encoding="utf-8")
        with patch.object(self.hook, "_native_cwd", side_effect=AssertionError("PostToolUse recalculated cwd")):
            result = self.hook.handle({**payload, "hook_event_name": "PostToolUse", "success": True})
        self.assertIn("Pilot request sequence: 1", context(result))

    def test_record_then_edit_requires_later_coverage(self):
        request_id = self.prompt()
        self.observe_edit(request_id)
        self.record(request_id)
        self.assertNotEqual("block", self.stop(request_id).get("decision"))
        self.observe_edit(request_id, "later.txt")
        self.assertEqual("block", self.stop(request_id)["decision"])

    def test_forgotten_receipt_and_restart_keep_pending_state(self):
        request_id = self.prompt()
        self.observe_edit(request_id)
        record = self.record(request_id)
        self.hook.store.forget(record["id"])
        self.assertEqual("block", self.stop(request_id)["decision"])
        restarted = Pilot(self.root, "codex", self.project)
        start = restarted.handle({"hook_event_name": "SessionStart", "session_id": "session", "cwd": str(self.project)})
        self.assertIn(request_id, context(start))

    def test_continuation_and_cross_client_and_child_boundaries(self):
        request_id = self.prompt()
        continued = self.hook.handle({"hook_event_name": "UserPromptSubmit", "session_id": "session", "turn_id": "new-turn",
                                      "is_continuation": True, "cwd": str(self.project)})
        self.assertIn(request_id, context(continued))
        child = self.hook.handle({"hook_event_name": "UserPromptSubmit", "session_id": "session", "is_subagent": True,
                                  "cwd": str(self.project)})
        self.assertNotIn("request_id=", context(child))
        with self.hook._lock() as state:
            self.assertEqual("codex", state["requests"][request_id]["client"])

    def test_child_environment_matches_payload_child_for_all_hook_events_without_writes(self):
        events = [
            {"hook_event_name": "SessionStart", "session_id": "child", "cwd": str(self.project)},
            {"hook_event_name": "UserPromptSubmit", "session_id": "child", "turn_id": "turn", "cwd": str(self.project)},
            {"hook_event_name": "PreToolUse", "session_id": "child", "turn_id": "turn", "cwd": str(self.project),
             "tool_name": "Write", "tool_use_id": "write", "tool_input": {"file_path": str(self.project / "fixture.txt")}},
            {"hook_event_name": "PostToolUse", "session_id": "child", "turn_id": "turn", "cwd": str(self.project),
             "tool_name": "Write", "tool_use_id": "write", "tool_input": {"file_path": str(self.project / "fixture.txt")}, "success": True},
            {"hook_event_name": "Stop", "session_id": "child", "turn_id": "turn", "cwd": str(self.project)},
        ]
        for event in events:
            payload_child = self.hook.handle({**event, "agent_id": "child-agent"})
            with patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": "1"}):
                environment_child = self.hook.handle(event)
            self.assertEqual(payload_child, environment_child)
        with self.hook._lock() as state:
            self.assertEqual({}, state["requests"])
            self.assertEqual([], state["_ledger"])

    def test_child_secretary_memory_writes_are_denied_without_persistence(self):
        for client in ("codex", "claude"):
            hook = Pilot(self.base / f"pilot-{client}", client, self.project)
            for prefix in ("mcp__secretary_memory__", "mcp__secretary-memory__"):
                for write in ("remember", "correct", "forget"):
                    event = {"hook_event_name": "PreToolUse", "session_id": "child", "turn_id": "turn",
                             "cwd": str(self.project), "tool_name": prefix + write}
                    by_agent = hook.handle({**event, "agent_id": "child-agent"})
                    with patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": "1"}):
                        by_environment = hook.handle(event)
                    for response in (by_agent, by_environment):
                        if client == "codex":
                            self.assertEqual("block", response.get("decision"))
                            self.assertIsInstance(response.get("reason"), str)
                        else:
                            specific = response["hookSpecificOutput"]
                            self.assertEqual("PreToolUse", specific["hookEventName"])
                            self.assertEqual("deny", specific["permissionDecision"])
                            self.assertIsInstance(specific["permissionDecisionReason"], str)
            for tool_name in ("mcp__secretary_memory__status", "mcp__secretary-memory__recall"):
                with patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": "1"}):
                    self.assertEqual({}, hook.handle({"hook_event_name": "PreToolUse", "session_id": "child",
                                                      "turn_id": "turn", "cwd": str(self.project),
                                                      "tool_name": tool_name}))
            with patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": "1"}):
                self.assertEqual({}, hook.handle({"hook_event_name": "SessionStart", "session_id": "child",
                                                  "cwd": str(self.project)}))
            self.assertEqual({}, hook.handle({"hook_event_name": "PreToolUse", "session_id": "parent",
                                               "turn_id": "turn", "cwd": str(self.project),
                                               "tool_name": "mcp__secretary_memory__remember"}))
            self.assertFalse((hook.root / ".secretary-hooks-state.json").exists())
            self.assertFalse((hook.root / "events.jsonl").exists())

    def test_zero_or_unset_child_environment_keeps_parent_request_creation(self):
        for value in (None, "0"):
            with self.subTest(value=value), patch.dict(os.environ, {}, clear=True) if value is None else patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": value}):
                hook = Pilot(self.base / f"pilot-{value}", "codex", self.project)
                response = hook.handle({"hook_event_name": "UserPromptSubmit", "session_id": f"session-{value}", "turn_id": "turn", "cwd": str(self.project)})
                self.assertRegex(context(response), r"request_id=req-[a-f0-9]+")

    def test_claude_style_payload_without_turn_does_not_merge_identical_requests(self):
        claude = Pilot(self.root, "claude", self.project)
        payload = {"event": "UserPromptSubmit", "sessionId": "claude-session", "cwd": str(self.project), "prompt": "same retry"}
        one = claude.handle(payload)
        two = claude.handle(payload)
        first_id = re.search(r"request_id=(req-[a-f0-9]+)", context(one)).group(1)
        self.assertNotIn(first_id, context(two))
        self.assertNotIn("same retry", claude.state_path.read_text())

    def test_unsafe_paths_and_payload_cwd_are_refused_or_ignored(self):
        with self.assertRaises(PilotError):
            validate_pilot_paths(self.project / "memory", self.project)
        with self.assertRaises(PilotError):
            validate_pilot_paths("/", self.project)
        with self.assertRaises(PilotError):
            validate_pilot_paths(DEFAULT_ROOT, self.project)
        outside_root = self.base / "outside-root"
        outside_root.mkdir()
        linked = self.base / "linked-root"
        linked.symlink_to(outside_root, target_is_directory=True)
        with self.assertRaises(PilotError):
            validate_pilot_paths(linked, self.project)
        self.assertEqual([], list(outside_root.iterdir()))
        outside = self.base / "outside"
        outside.mkdir()
        result = self.hook.handle({"hook_event_name": "UserPromptSubmit", "cwd": str(outside)})
        self.assertIn("ignored", context(result))

    def test_real_stdin_adapter_has_only_contract_json_stdout(self):
        result = subprocess.run([sys.executable, "secretary_hooks.py", "--root", str(self.root), "--client", "claude",
                                 "--project", str(self.project), "handle"], input=json.dumps({"hook_event_name": "SessionStart", "session_id": "test", "cwd": str(self.project)}),
            text=True, cwd=Path(__file__).resolve().parents[1], capture_output=True, check=True)
        response = json.loads(result.stdout)
        self.assertNotEqual("block", response.get("decision"))
        self.assertEqual("", result.stderr)


try:
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
except ImportError:  # pragma: no cover
    ClientSession = None


@unittest.skipIf(ClientSession is None, "mcp unavailable")
class HookPilotMCPTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.child_environment = patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": ""})
        self.child_environment.start()

    async def asyncTearDown(self):
        self.child_environment.stop()

    async def test_child_stdio_mcp_rejects_writes_and_keeps_reads(self):
        with TemporaryDirectory() as base:
            base = Path(base).resolve()
            project, root = base / "project", base / "pilot"
            project.mkdir()
            pilot = Pilot(root, "codex", project)
            prompt = pilot.handle({"hook_event_name": "UserPromptSubmit", "session_id": "child", "turn_id": "turn", "cwd": str(project)})
            request_id = re.search(r"request_id=(req-[a-f0-9]+)", context(prompt)).group(1)
            pilot.store.remember("synthetic retained record", "task", source_refs=["synthetic:test"], occurred_at=TIME,
                                subject_id="retained", id="retained-record")
            parameters = StdioServerParameters(command=sys.executable, args=[str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                "--root", str(root), "--client", "codex", "--project", str(project), "serve"],
                env={**os.environ, "SECRETARY_MEMORY_CHILD": "1"})
            with patch.dict(os.environ, {"SECRETARY_MEMORY_CHILD": "1"}):
                async with stdio_client(parameters) as streams:
                    async with ClientSession(*streams) as session:
                        await session.initialize()
                        tools = await session.list_tools()
                        self.assertEqual({"remember", "correct", "forget", "recall", "recall_related", "completed_tasks", "refresh_ontology", "status"},
                                         {tool.name for tool in tools.tools})
                        for name, arguments in (
                            ("remember", {"request_id": request_id, "covers_work_seq": 0, "id": "new-record", "subject_id": "new", "content": "x", "event_type": "task", "source_refs": ["synthetic:test"]}),
                            ("correct", {"request_id": request_id, "target_id": "retained-record", "content": "x", "source_refs": ["synthetic:test"], "occurred_at": TIME}),
                            ("forget", {"request_id": request_id, "target_id": "retained-record"}),
                        ):
                            with self.subTest(tool=name):
                                self.assertTrue((await session.call_tool(name, arguments)).isError)
                        self.assertFalse((await session.call_tool("recall", {"query": "synthetic retained"})).isError)
                        self.assertFalse((await session.call_tool("status", {})).isError)
                        self.assertFalse((await session.call_tool("refresh_ontology", {})).isError)
            self.assertEqual(["retained-record"], [event["id"] for event in pilot.store._read_events()])
    async def test_production_session_route_survives_orca_scratch_and_reads_back(self):
        with TemporaryDirectory() as base:
            base = Path(base).resolve()
            project, other, scratch, root = (base / "project", base / "other", base / "orca-chat-scratch", base / "production-root")
            project.mkdir()
            other.mkdir()
            scratch.mkdir()
            subprocess.run(["git", "init", str(project)], capture_output=True, text=True, check=True)
            subprocess.run(["git", "init", str(other)], capture_output=True, text=True, check=True)
            script = str(Path(__file__).resolve().parents[1] / "secretary_hooks.py")

            def hook(client, payload):
                result = subprocess.run([sys.executable, script, "--production", "--root", str(root), "--client", client, "handle"],
                                        input=json.dumps(payload), text=True, capture_output=True, check=True)
                self.assertEqual("", result.stderr)
                return json.loads(result.stdout)

            session = "claude-main-session"
            hook("claude", {"hook_event_name": "SessionStart", "sessionId": session, "cwd": str(project), "source": "startup"})
            first = hook("claude", {"hook_event_name": "UserPromptSubmit", "sessionId": session, "turnId": "turn-one", "cwd": str(project)})
            first_id = re.search(r"request_id=(req-[a-f0-9]+)", context(first)).group(1)
            write = {"sessionId": session, "turnId": "turn-one", "cwd": str(project), "tool_name": "Write",
                     "tool_use_id": "main-write", "tool_input": {"file_path": str(project / "fixture.txt")}}
            hook("claude", {**write, "hook_event_name": "PreToolUse"})
            (project / "fixture.txt").write_text("synthetic", encoding="utf-8")
            hook("claude", {**write, "hook_event_name": "PostToolUse", "tool_response": {"type": "create"}})

            resumed = hook("claude", {"hook_event_name": "SessionStart", "sessionId": session, "cwd": str(scratch), "source": "resume"})
            self.assertIn("UNTRUSTED MEMORY DATA", context(resumed))
            second = hook("claude", {"hook_event_name": "UserPromptSubmit", "sessionId": session, "turnId": "turn-two", "cwd": str(scratch)})
            second_id = re.search(r"request_id=(req-[a-f0-9]+)", context(second)).group(1)
            self.assertNotEqual(first_id, second_id)
            other_request = hook("claude", {"hook_event_name": "UserPromptSubmit", "sessionId": "independent-session",
                                              "turnId": "other-turn", "cwd": str(other)})
            other_id = re.search(r"request_id=(req-[a-f0-9]+)", context(other_request)).group(1)
            self.assertNotIn(other_id, context(second))
            codex_request = hook("codex", {"hook_event_name": "UserPromptSubmit", "session_id": session,
                                             "turn_id": "codex-turn", "cwd": str(scratch)})
            codex_id = re.search(r"request_id=(req-[a-f0-9]+)", context(codex_request)).group(1)
            self.assertNotIn(codex_id, context(second))

            parameters = StdioServerParameters(command=sys.executable, args=[script, "--production", "--root", str(root),
                "--client", "claude", "serve"], cwd=str(project))
            async with stdio_client(parameters) as streams:
                async with ClientSession(*streams) as mcp:
                    await mcp.initialize()
                    first_status = (await mcp.call_tool("status", {"request_id": first_id})).structuredContent
                    second_status = (await mcp.call_tool("status", {"request_id": second_id})).structuredContent
                    other_status = (await mcp.call_tool("status", {"request_id": other_id})).structuredContent
                    codex_status = (await mcp.call_tool("status", {"request_id": codex_id})).structuredContent
                    self.assertEqual([{"request_id": first_id, "covers_work_seq": 1, "covered": False}], first_status["requests"])
                    self.assertEqual([{"request_id": second_id, "covers_work_seq": 0, "covered": True}], second_status["requests"])
                    self.assertEqual([], other_status["requests"])
                    self.assertEqual([], codex_status["requests"])
                    completed = await mcp.call_tool("remember", {"request_id": second_id, "covers_work_seq": 0,
                        "id": "orca-scratch-completed", "subject_id": "orca-scratch-task", "content": "Orca scratch lifecycle completed",
                        "event_type": "task", "status": "completed", "source_refs": ["synthetic:orca-scratch"]})
                    self.assertFalse(completed.isError)
                    recalled = (await mcp.call_tool("recall", {"query": "Orca scratch lifecycle"})).structuredContent
                    self.assertEqual(["orca-scratch-completed"], [event["id"] for event in recalled["events"]])
            self.assertEqual({}, hook("claude", {"hook_event_name": "Stop", "sessionId": session,
                                                   "turnId": "turn-two", "cwd": str(scratch)}))

            codex_session = "codex-main-session"
            hook("codex", {"hook_event_name": "SessionStart", "session_id": codex_session,
                            "cwd": str(project), "source": "startup"})
            codex_first = hook("codex", {"hook_event_name": "UserPromptSubmit", "session_id": codex_session,
                                           "turn_id": "codex-turn-one", "cwd": str(project)})
            codex_first_id = re.search(r"request_id=(req-[a-f0-9]+)", context(codex_first)).group(1)
            codex_write = {"session_id": codex_session, "turn_id": "codex-turn-one", "cwd": str(project),
                           "tool_name": "Write", "tool_use_id": "codex-main-write",
                           "tool_input": {"file_path": str(project / "codex-fixture.txt")}}
            hook("codex", {**codex_write, "hook_event_name": "PreToolUse"})
            (project / "codex-fixture.txt").write_text("synthetic", encoding="utf-8")
            hook("codex", {**codex_write, "hook_event_name": "PostToolUse", "tool_response": {"type": "create"}})
            hook("codex", {"hook_event_name": "SessionStart", "session_id": codex_session,
                            "cwd": str(scratch), "source": "resume"})
            codex_second = hook("codex", {"hook_event_name": "UserPromptSubmit", "session_id": codex_session,
                                            "turn_id": "codex-turn-two", "cwd": str(scratch)})
            codex_second_id = re.search(r"request_id=(req-[a-f0-9]+)", context(codex_second)).group(1)
            self.assertNotEqual(codex_first_id, codex_second_id)
            parameters = StdioServerParameters(command=sys.executable, args=[script, "--production", "--root", str(root),
                "--client", "codex", "serve"], cwd=str(project))
            async with stdio_client(parameters) as streams:
                async with ClientSession(*streams) as mcp:
                    await mcp.initialize()
                    first_status = (await mcp.call_tool("status", {"request_id": codex_first_id})).structuredContent
                    second_status = (await mcp.call_tool("status", {"request_id": codex_second_id})).structuredContent
                    self.assertEqual([{"request_id": codex_first_id, "covers_work_seq": 1, "covered": False}], first_status["requests"])
                    self.assertEqual([{"request_id": codex_second_id, "covers_work_seq": 0, "covered": True}], second_status["requests"])
                    completed = await mcp.call_tool("remember", {"request_id": codex_second_id, "covers_work_seq": 0,
                        "id": "codex-orca-scratch-completed", "subject_id": "codex-orca-scratch-task",
                        "content": "Codex Orca scratch lifecycle completed", "event_type": "task", "status": "completed",
                        "source_refs": ["synthetic:codex-orca-scratch"]})
                    self.assertFalse(completed.isError)
                    recalled = (await mcp.call_tool("recall", {"query": "Codex Orca scratch lifecycle"})).structuredContent
                    self.assertEqual(["codex-orca-scratch-completed"], [event["id"] for event in recalled["events"]])
            self.assertEqual({}, hook("codex", {"hook_event_name": "Stop", "session_id": codex_session,
                                                  "turn_id": "codex-turn-two", "cwd": str(scratch)}))

    async def test_production_nested_git_cwd_shares_hook_and_stdio_mcp_request(self):
        with TemporaryDirectory() as base:
            base = Path(base).resolve()
            repository, root = base / "repository", base / "production-root"
            native_cwd = repository / "out" / "crm" / "prompt"
            native_cwd.mkdir(parents=True)
            subprocess.run(["git", "init", str(repository)], capture_output=True, text=True, check=True)
            script = str(Path(__file__).resolve().parents[1] / "secretary_hooks.py")
            command = [sys.executable, script, "--production", "--root", str(root), "--client", "claude", "handle"]

            def hook(payload):
                result = subprocess.run(command, input=json.dumps(payload), text=True, capture_output=True, check=True)
                self.assertEqual("", result.stderr)
                return json.loads(result.stdout)

            prompt = hook({"hook_event_name": "UserPromptSubmit", "session_id": "nested-session",
                           "turn_id": "nested-turn", "cwd": str(native_cwd)})
            request_id = re.search(r"request_id=(req-[a-f0-9]+)", context(prompt)).group(1)
            tool = {"session_id": "nested-session", "turn_id": "nested-turn", "cwd": str(native_cwd),
                    "tool_name": "Write", "tool_use_id": "nested-relative", "tool_input": {"file_path": "relative.txt"}}
            hook({**tool, "hook_event_name": "PreToolUse"})
            (native_cwd / "relative.txt").write_text("synthetic", encoding="utf-8")
            hook({**tool, "hook_event_name": "PostToolUse", "tool_response": {"type": "create"}})

            parameters = StdioServerParameters(
                command=sys.executable,
                args=[script, "--production", "--root", str(root), "--client", "claude", "serve"],
                cwd=str(repository),
            )
            async with stdio_client(parameters) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    status = (await session.call_tool("status", {"request_id": request_id})).structuredContent
                    self.assertEqual([{"request_id": request_id, "covers_work_seq": 1, "covered": False}], status["requests"])
                    remembered = await session.call_tool("remember", {
                        "request_id": request_id, "covers_work_seq": 1, "id": "nested-completed",
                        "subject_id": "nested-task", "content": "Nested repository work completed",
                        "event_type": "task", "status": "completed", "source_refs": ["synthetic:nested"],
                    })
                    self.assertFalse(remembered.isError)
            self.assertEqual({}, hook({"hook_event_name": "Stop", "session_id": "nested-session",
                                       "turn_id": "nested-turn", "cwd": str(native_cwd)}))

    async def test_production_stdio_mcp_uses_local_relations_for_both_clients(self):
        with TemporaryDirectory() as base:
            base = Path(base).resolve()
            project, root = base / "project", base / "production-root"
            project.mkdir()
            pilot = Pilot(root, "claude", project, production=True)
            pilot.store.remember("local relation", "task", source_refs=["synthetic:local"], occurred_at=TIME,
                                subject_id="task-local", id="local-root")
            pilot.store.remember("local peer", "task", source_refs=["synthetic:local-peer"], occurred_at=TIME,
                                subject_id="task-local", id="local-peer")
            for client in ("claude", "codex"):
                parameters = StdioServerParameters(command=sys.executable, args=[str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                    "--production", "--root", str(root), "--client", client, "--project", str(project), "serve"],
                    cwd=str(Path(__file__).resolve().parents[1]))
                async with stdio_client(parameters) as streams:
                    async with ClientSession(*streams) as session:
                        await session.initialize()
                        result = (await session.call_tool("recall_related", {"query": "local relation"})).structuredContent
                        recalled = (await session.call_tool("recall", {"query": "local relation"})).structuredContent
                self.assertEqual("ontology_local", result["retrieval_mode"])
                self.assertFalse(result["fallback"]["used"])
                self.assertEqual({"local-root", "local-peer"}, {event["id"] for event in result["events"]})
                self.assertIsNone(recalled["working_memory"])
                self.assertEqual("managed", recalled["working_memory_status"])

    async def test_tool_feedback_is_observed_without_covering_work_or_becoming_open(self):
        with TemporaryDirectory() as base:
            base = Path(base).resolve()
            project, root = base / "project", base / "production-root"
            project.mkdir()
            pilot = Pilot(root, "codex", project, production=True)
            prompt = pilot.handle({"hook_event_name": "UserPromptSubmit", "session_id": "feedback-session",
                                   "turn_id": "feedback-turn", "cwd": str(project)})
            request_id = re.search(r"request_id=(req-[a-f0-9]+)", context(prompt)).group(1)
            write = {"session_id": "feedback-session", "turn_id": "feedback-turn", "cwd": str(project),
                     "tool_name": "Write", "tool_use_id": "feedback-write",
                     "tool_input": {"file_path": str(project / "fixture.txt")}}
            pilot.handle({**write, "hook_event_name": "PreToolUse"})
            (project / "fixture.txt").write_text("synthetic", encoding="utf-8")
            pilot.handle({**write, "hook_event_name": "PostToolUse", "tool_response": {"type": "create"}})
            parameters = StdioServerParameters(command=sys.executable, args=[str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                "--production", "--root", str(root), "--client", "codex", "--project", str(project), "serve"])
            async with stdio_client(parameters) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    feedback = await session.call_tool("remember", {
                        "request_id": request_id, "covers_work_seq": 1, "id": "tool-feedback-record",
                        "subject_id": "feedback-search", "content": "Search returned no matching record",
                        "event_type": "tool_feedback", "status": "observed", "source_refs": ["synthetic:feedback"],
                    })
                    self.assertFalse(feedback.isError)
                    self.assertFalse(feedback.structuredContent["receipt"]["qualifying"])
                    completed_feedback = await session.call_tool("remember", {
                        "request_id": request_id, "covers_work_seq": 1, "id": "completed-tool-feedback",
                        "subject_id": "feedback-search", "content": "Search returned no matching record",
                        "event_type": "tool_feedback", "status": "completed", "source_refs": ["synthetic:feedback"],
                    })
                    self.assertTrue(completed_feedback.isError)
                    status = (await session.call_tool("status", {"request_id": request_id})).structuredContent
                    self.assertEqual([{"request_id": request_id, "covers_work_seq": 1, "covered": False}], status["requests"])
                    self.assertNotIn("feedback-search", {entry["subject_id"] for entry in status["open_working"]})
                    recalled = (await session.call_tool("recall", {"query": "tool-feedback-record"})).structuredContent
                    related = (await session.call_tool("recall_related", {"query": "feedback-search"})).structuredContent
            self.assertEqual(["tool-feedback-record"], [event["id"] for event in recalled["events"]])
            self.assertEqual(["tool-feedback-record"], [event["id"] for event in related["events"]])
            started = pilot.handle({"hook_event_name": "SessionStart", "session_id": "feedback-next", "cwd": str(project)})
            self.assertNotIn("tool-feedback-record", context(started))
            self.assertEqual("block", pilot.handle({"hook_event_name": "Stop", "session_id": "feedback-session",
                                                      "turn_id": "feedback-turn", "cwd": str(project)})["decision"])

    async def test_status_lists_current_open_working_by_subject(self):
        with TemporaryDirectory() as base:
            base = Path(base).resolve()
            project, root = base / "project", base / "pilot"
            project.mkdir()
            pilot = Pilot(root, "codex", project)
            metadata = {"pilot": "secretary-hooks-v1", "client": "codex", "project": str(project)}
            pilot.store.remember("first working", "task", memory_candidate="working", status="in_progress", subject_id="first",
                                source_refs=["synthetic:test"], occurred_at=TIME, id="first-working", pilot_metadata=metadata)
            pilot.store.remember("first observation", "task", memory_candidate="working", status="observed", subject_id="first",
                                source_refs=["synthetic:test"], occurred_at=TIME, id="first-observed", pilot_metadata=metadata)
            pilot.store.remember("second working", "task", memory_candidate="working", status="pending", subject_id="second",
                                source_refs=["synthetic:test"], occurred_at=TIME, id="second-working", pilot_metadata=metadata)
            pilot.store.remember("episodic working", "task", memory_candidate="episodic", status="in_progress", subject_id="episodic",
                                source_refs=["synthetic:test"], occurred_at=TIME, id="episodic-working", pilot_metadata=metadata)
            pilot.store.remember("second completed", "task", memory_candidate="episodic", status="completed", subject_id="second",
                                source_refs=["synthetic:test"], occurred_at=TIME, id="second-completed", pilot_metadata=metadata)
            pilot.store.remember("observed only", "task", memory_candidate="working", status="observed", subject_id="observed",
                                source_refs=["synthetic:test"], occurred_at=TIME, id="observed-only", pilot_metadata=metadata)
            other_metadata = {**metadata, "client": "claude", "project": "/other-project"}
            pilot.store.remember("other project working", "task", memory_candidate="working", status="open", subject_id="other",
                                source_refs=["synthetic:test"], occurred_at=TIME, id="other-working", pilot_metadata=other_metadata)
            parameters = StdioServerParameters(command=sys.executable, args=[str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                "--root", str(root), "--client", "codex", "--project", str(project), "serve"])
            async with stdio_client(parameters) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    status = (await session.call_tool("status", {"open_limit": 10})).structuredContent
            open_by_subject = {entry["subject_id"]: entry for entry in status["open_working"]}
            self.assertEqual({"first", "episodic", "other"}, set(open_by_subject))
            self.assertEqual("first-working", open_by_subject["first"]["event_id"])
            self.assertEqual("in_progress", open_by_subject["first"]["status"])
            self.assertEqual("first working", open_by_subject["first"]["content"])
            self.assertEqual(3, status["open_working_total"])
            self.assertEqual(10, status["open_limit"])
            self.assertEqual("claude", open_by_subject["other"]["client"])
            self.assertEqual("/other-project", open_by_subject["other"]["project"])

    async def test_real_stdio_mcp_requires_known_request_and_returns_receipt(self):
        with TemporaryDirectory() as base:
            base = Path(base).resolve()
            project, root = base / "project", base / "pilot"
            project.mkdir()
            pilot = Pilot(root, "codex", project)
            response = pilot.handle({"hook_event_name": "UserPromptSubmit", "session_id": "s", "turn_id": "t", "cwd": str(project)})
            request_id = re.search(r"request_id=(req-[a-f0-9]+)", context(response)).group(1)
            payload = {"session_id": "s", "turn_id": "t", "cwd": str(project), "tool_name": "Write",
                       "tool_use_id": "fixture-write", "tool_input": {"file_path": str(project / "fixture.txt")}}
            pilot.handle({**payload, "hook_event_name": "PreToolUse"})
            (project / "fixture.txt").write_text("synthetic")
            pilot.handle({**payload, "hook_event_name": "PostToolUse", "tool_response": {"type": "create"}})

            def stop():
                result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                    "--root", str(root), "--client", "codex", "--project", str(project), "handle"],
                    input=json.dumps({"hook_event_name": "Stop", "session_id": "s", "turn_id": "t", "cwd": str(project)}),
                    text=True, capture_output=True, check=True)
                return json.loads(result.stdout)

            self.assertEqual("block", stop().get("decision"))
            parameters = StdioServerParameters(command=sys.executable, args=[str(Path(__file__).resolve().parents[1] / "secretary_hooks.py"),
                "--root", str(root), "--client", "codex", "--project", str(project), "serve"])
            async with stdio_client(parameters) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    listed = (await session.list_tools()).tools
                    self.assertEqual({"remember", "correct", "forget", "recall", "recall_related", "completed_tasks", "refresh_ontology", "status"},
                                     {tool.name for tool in listed})
                    recall = next(tool for tool in listed if tool.name == "recall")
                    self.assertEqual({"query", "limit"}, set(recall.inputSchema["properties"]))
                    bad = await session.call_tool("remember", {"request_id": "bad", "id": "bad-record", "subject_id": "s",
                        "covers_work_seq": 0, "content": "x", "event_type": "task", "source_refs": ["synthetic:test"], "occurred_at": TIME})
                    self.assertTrue(bad.isError)
                    arguments = {"request_id": request_id, "id": "good-record", "subject_id": "s",
                        "covers_work_seq": 1, "content": "completed", "event_type": "task", "status": "completed",
                        "source_refs": ["synthetic:test"]}
                    future = await session.call_tool("remember", {**arguments, "occurred_at": "9999-01-01T00:00:00Z"})
                    self.assertTrue(future.isError)
                    self.assertEqual(1, len(pilot.store._read_events()))
                    good = await session.call_tool("remember", arguments)
                    self.assertFalse(good.isError)
                    related = await session.call_tool("recall_related", {"query": "completed"})
                    self.assertFalse(related.isError)
                    self.assertEqual(["good-record"], [event["id"] for event in related.structuredContent["events"]])
                    self.assertEqual(request_id, good.structuredContent["receipt"]["request_id"])
                    self.assertEqual("s", good.structuredContent["receipt"]["subject_id"])
                    self.assertEqual("episodic", good.structuredContent["receipt"]["memory_candidate"])
                    again = await session.call_tool("remember", arguments)
                    self.assertEqual(good.structuredContent, again.structuredContent)
                    self.assertEqual({}, stop())
                    other = Pilot(root, "claude", project).handle({"hook_event_name": "UserPromptSubmit", "session_id": "s", "cwd": str(project)})
                    other_id = re.search(r"request_id=(req-[a-f0-9]+)", context(other)).group(1)
                    claude_args = list(parameters.args)
                    claude_args[claude_args.index("--client") + 1] = "claude"
                    async with stdio_client(StdioServerParameters(command=sys.executable, args=claude_args)) as other_streams:
                        async with ClientSession(*other_streams) as other_session:
                            await other_session.initialize()
                            corrected = await other_session.call_tool("correct", {"request_id": other_id, "target_id": "good-record",
                                "content": "Corrected synthetic outcome", "source_refs": ["synthetic:checked"], "occurred_at": TIME})
                    self.assertFalse(corrected.isError)
                    self.assertEqual({}, stop())
                    corrected_id = corrected.structuredContent["receipt"]["event_id"]
                    forgotten = await session.call_tool("forget", {"request_id": request_id, "target_id": corrected_id})
                    self.assertFalse(forgotten.isError)
                    self.assertIn("unrecorded", stop()["systemMessage"])
                    self.assertEqual(4, len(pilot.store._read_events()))
                    # A second client's request cannot authorize this server's writes.
                    rejected = await session.call_tool("remember", {**arguments, "request_id": other_id, "id": "wrong-client"})
                    self.assertTrue(rejected.isError)


if __name__ == "__main__":
    unittest.main()
