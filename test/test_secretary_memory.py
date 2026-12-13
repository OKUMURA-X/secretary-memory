import json
import os
import subprocess
import sys
import threading
import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from pathlib import Path
from tempfile import TemporaryDirectory

from secretary_memory import (ConflictError, LogIntegrityError, ManualViewDriftError,
                              Store, UnsafePathError, ValidationError, _match_candidates, build_mcp_server)


TIME = "2026-09-02T12:00:00+09:00"


def stored_event(event_id, *, operation="remember", **changes):
    event = {
        "schema_version": 1,
        "id": event_id,
        "operation": operation,
        "content": "stored event",
        "event_type": "note",
        "memory_candidate": "episodic",
        "kind": "fact",
        "source_refs": ["synthetic:stored"],
        "occurred_at": TIME,
        "derived_from": [],
        "status": "observed",
        "created_at": TIME,
    }
    if operation == "correct":
        event["supersedes"] = "root"
    elif operation in {"forget", "pin"}:
        event = {"schema_version": 1, "id": event_id, "operation": operation,
                 "target_id": "root", "occurred_at": TIME}
    event.update(changes)
    return event


class FixedDateTime(datetime):
    current = datetime(2026, 9, 1, tzinfo=timezone.utc)

    @classmethod
    def now(cls, tz=None):
        return cls.current.astimezone(tz) if tz else cls.current.replace(tzinfo=None)


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.root = Path(self.temporary.name) / "memory"
        self.store = Store(self.root)

    def tearDown(self):
        self.temporary.cleanup()

    def remember(self, content="Alice called", **changes):
        event = {"content": content, "event_type": "note", "source_refs": ["source-1"], "occurred_at": TIME}
        event.update(changes)
        return self.store.remember(**event)

    def test_persists_across_reloads(self):
        event = self.remember(id="event-1", memory_candidate="working", status="in_progress", subject_id="task-1")
        reloaded = Store(self.root)
        result = reloaded.recall()
        self.assertEqual([event["id"]], [item["id"] for item in result["events"]])
        self.assertIn(event["id"], result["working_memory"])
        self.assertEqual(0o700, self.root.stat().st_mode & 0o777)
        self.assertEqual(0o600, reloaded.events_path.stat().st_mode & 0o777)

    def test_default_root_uses_the_current_home_directory(self):
        with TemporaryDirectory() as temporary:
            home = Path(temporary) / "home"
            environment = {**os.environ, "HOME": str(home)}
            result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_memory.py"), "status"],
                                    env=environment, text=True, capture_output=True, check=True)
            self.assertEqual(str(home / ".secretary-memory"), json.loads(result.stdout)["root"])

    def test_cli_help_does_not_offer_pin(self):
        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_memory.py"), "--help"],
                                text=True, capture_output=True, check=True)

        self.assertNotRegex(result.stdout, r"\bpin\b")

    def test_requires_timezone_aware_time(self):
        with self.assertRaises(ValidationError):
            self.remember(occurred_at="2026-09-02T12:00:00")

    def test_root_replacement_never_redirects_a_write(self):
        original = self.root.with_name("original")
        self.root.rename(original)
        outside = self.root.with_name("outside")
        outside.mkdir()
        self.root.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(UnsafePathError):
            self.remember("must not escape")
        self.assertEqual([], list(outside.iterdir()))

    def test_correction_stales_transitive_dependents_and_excludes_view(self):
        root = self.remember("old fact", id="root")
        observation = self.remember("derived observation", id="observation", kind="observation", derived_from=[root["id"]])
        reflection = self.remember("derived reflection", id="reflection", kind="reflection", derived_from=[observation["id"]])
        corrected = self.store.correct(root["id"], "new fact", ["source-2"], TIME)
        recalled = self.store.recall()
        self.assertEqual([corrected["id"]], [event["id"] for event in recalled["events"]])
        self.assertNotIn("old fact", recalled["working_memory"])
        self.assertNotIn("derived observation", recalled["working_memory"])
        self.assertNotIn("derived reflection", recalled["working_memory"])
        self.assertEqual(2, self.store.status()["stale_event_count"])

    def test_forgetting_root_excludes_derived_events(self):
        root = self.remember(id="root")
        child = self.remember("derived", id="child", kind="observation", derived_from=[root["id"]])
        self.store.forget(root["id"])
        recalled = self.store.recall()
        self.assertEqual([], recalled["events"])
        self.assertNotIn(root["id"], recalled["working_memory"])
        self.assertNotIn(child["id"], recalled["working_memory"])
        self.assertEqual(1, self.store.status()["stale_event_count"])

    def test_identical_id_reuse_is_idempotent_but_conflicts_change(self):
        first = self.remember(id="stable-id")
        again = self.remember(id="stable-id")
        self.assertEqual(first, again)
        with self.assertRaises(ConflictError):
            self.remember("different", id="stable-id")

    def test_concurrent_writers_keep_all_events(self):
        errors = []

        def write(index):
            try:
                Store(self.root).remember(f"entry {index}", "note", source_refs=[f"source-{index}"],
                                          occurred_at=TIME, id=f"event-{index}")
            except Exception as exc:  # pragma: no cover - failure is asserted below
                errors.append(exc)

        threads = [threading.Thread(target=write, args=(index,)) for index in range(12)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual([], errors)
        self.assertEqual(12, Store(self.root).status()["current_event_count"])

    def test_manual_view_drift_requires_explicit_regeneration(self):
        self.remember()
        self.store.memory_path.write_text("manual edit", encoding="utf-8")
        with self.assertRaises(ManualViewDriftError):
            self.remember("not appended", id="blocked")
        self.assertEqual(1, self.store.status()["event_count"])
        self.store.regenerate()
        self.remember("appended", id="allowed")
        self.assertEqual(2, self.store.status()["event_count"])

    def test_invalid_or_truncated_log_is_never_ignored(self):
        self.store.events_path.write_text('{"broken":', encoding="utf-8")
        with self.assertRaises(LogIntegrityError):
            self.store.recall()

    def test_status_retries_when_first_reader_races_with_first_writer(self):
        expected = {"event_count": 0}
        calls = 0

        def status_locked():
            nonlocal calls
            calls += 1
            if calls == 1:
                self.store.lock_path.touch()
                raise LogIntegrityError("simulated concurrent append")
            return expected

        with patch.object(self.store, "_status_locked", side_effect=status_locked):
            self.assertEqual(expected, self.store.status())
        self.assertEqual(2, calls)

    def test_regular_file_at_sources_path_is_rejected(self):
        invalid_root = Path(self.temporary.name) / "invalid-memory"
        invalid_root.mkdir()
        (invalid_root / "sources").write_text("not a directory", encoding="utf-8")

        with self.assertRaises(UnsafePathError):
            Store(invalid_root)

    def test_existing_jsonl_records_with_unicode_line_separators_are_replayed(self):
        original_event = stored_event("unicode-separators", content="before\u2028between\u2029after")
        original = (json.dumps(original_event, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        self.store.events_path.write_bytes(original)

        self.remember("normal following record", id="following")

        payload = self.store.events_path.read_bytes()
        self.assertTrue(payload.startswith(original))
        recalled = Store(self.root).recall()
        self.assertEqual(["unicode-separators", "following"], [event["id"] for event in recalled["events"]])
        self.assertEqual("before\u2028between\u2029after", recalled["events"][0]["content"])

    def test_mcp_builder_is_callable_when_dependency_is_installed(self):
        try:
            server = build_mcp_server(self.root)
        except RuntimeError:
            self.skipTest("mcp package is not installed")
        self.assertIsNotNone(server)

    def test_crash_after_correction_never_returns_stale_view(self):
        event = self.remember("stale secret", id="crash-root", memory_candidate="working", status="in_progress",
                              subject_id="crash-task")
        with patch.object(self.store, "_write_view", side_effect=OSError("simulated crash")):
            with self.assertRaises(OSError):
                self.store.correct(event["id"], "corrected fact", ["new-source"], TIME)
        result = Store(self.root).recall()
        self.assertEqual("stale", result["working_memory_status"])
        self.assertIsNone(result["working_memory"])
        self.assertEqual("corrected fact", result["events"][0]["content"])
        self.store.regenerate()
        self.assertIn("corrected fact", self.store.recall()["working_memory"])

    def test_completed_subject_leaves_working_view(self):
        self.remember("do this", id="start", subject_id="task-a", memory_candidate="working", status="in_progress")
        self.remember("done", id="end", subject_id="task-a", memory_candidate="working", status="completed")
        self.assertNotIn("do this", self.store.recall()["working_memory"])

    def test_observed_update_keeps_latest_non_observed_open_record(self):
        self.remember("working content", id="working", subject_id="task-a", memory_candidate="working", status="in_progress")
        self.remember("observed update", id="observed", subject_id="task-a", memory_candidate="working", status="observed")

        open_events = self.store.open_events(self.store._read_events())
        working_memory = self.store.recall()["working_memory"]

        self.assertEqual(["working"], [event["id"] for event in open_events])
        self.assertIn("working content", working_memory)
        self.assertNotIn("observed update", working_memory)

    def test_completed_then_observed_does_not_reopen_subject(self):
        self.remember("working content", id="working", subject_id="task-a", memory_candidate="working", status="in_progress")
        self.remember("completed content", id="completed", subject_id="task-a", memory_candidate="working", status="completed")
        self.remember("observed update", id="observed", subject_id="task-a", memory_candidate="working", status="observed")

        self.assertEqual([], self.store.open_events(self.store._read_events()))

    def test_observed_only_subject_is_not_open(self):
        self.remember("observed content", id="observed", subject_id="task-a", memory_candidate="working", status="observed")

        self.assertEqual([], self.store.open_events(self.store._read_events()))

    def test_empty_recall_excludes_observations_before_limit(self):
        self.remember("first normal", id="normal-1")
        self.remember("second normal", id="normal-2")
        self.remember("visible observation", event_type="tool_observation", id="observation")
        empty = self.store.recall("", 2)
        self.assertEqual(["normal-1", "normal-2"], [event["id"] for event in empty["events"]])
        self.assertEqual(1, empty["excluded_observations"])
        explicit = self.store.recall("visible", 2)
        self.assertEqual(["observation"], [event["id"] for event in explicit["events"]])
        self.assertEqual(0, explicit["excluded_observations"])

    def test_recall_returns_working_memory_only_for_blank_queries(self):
        self.remember("alpha beta stored content", id="stored", memory_candidate="working", status="in_progress")

        blank = self.store.recall("   ")
        exact = self.store.recall("stored content")
        token = self.store.recall("alpha beta missing")

        self.assertIn("alpha beta stored content", blank["working_memory"])
        self.assertEqual("managed", blank["working_memory_status"])
        self.assertIsNone(exact["working_memory"])
        self.assertEqual("managed", exact["working_memory_status"])
        self.assertIsNone(token["working_memory"])
        self.assertEqual("managed", token["working_memory_status"])

    def test_full_query_match_preserves_existing_order_and_mode(self):
        self.remember("stable exact phrase first", id="first")
        self.remember("stable exact phrase second", id="second")

        result = self.store.recall("exact phrase")

        self.assertEqual(["first", "second"], [event["id"] for event in result["events"]])
        self.assertEqual("exact_ledger", result["retrieval_mode"])
        self.assertNotIn("matched_terms", result["events"][0])

    def test_token_recall_ranks_threshold_matches_and_excludes_observations(self):
        self.remember("alpha beta", id="older")
        self.remember("alpha gamma", id="newer")
        self.remember("alpha beta gamma", id="strongest")
        self.remember("alpha", id="weak")
        self.remember("alpha beta gamma", id="observation", event_type="tool_observation")

        result = self.store.recall("Alpha beta gamma alpha x", 3)

        self.assertEqual("token_ranked_ledger", result["retrieval_mode"])
        self.assertEqual(["strongest", "newer", "older"], [event["id"] for event in result["events"]])
        self.assertEqual(["alpha", "beta", "gamma"], result["events"][0]["matched_terms"])
        self.assertEqual(["alpha", "gamma"], result["events"][1]["matched_terms"])
        self.assertNotIn("weak", [event["id"] for event in result["events"]])
        self.assertNotIn("observation", [event["id"] for event in result["events"]])

    def test_token_matching_casefolds_each_candidate_once(self):
        class CountingHaystack(str):
            calls = 0

            def casefold(self):
                type(self).calls += 1
                return super().casefold()

        candidates = [
            {"id": "first", "haystack": CountingHaystack("alpha beta"), "event_type": "task", "ordinal": 1},
            {"id": "second", "haystack": CountingHaystack("alpha gamma"), "event_type": "task", "ordinal": 2},
        ]

        mode, matched = _match_candidates("alpha beta gamma missing", candidates)

        self.assertEqual("token", mode)
        self.assertEqual(["second", "first"], [candidate["id"] for candidate, _ in matched])
        self.assertEqual(2, CountingHaystack.calls)

    def test_token_recall_returns_only_the_highest_ranked_limit(self):
        self.remember("alpha beta gamma", id="strongest")
        self.remember("alpha beta", id="middle")
        self.remember("alpha gamma", id="newer-middle")
        self.remember("beta gamma", id="newest-middle")

        result = self.store.recall("alpha beta gamma missing", 2)

        self.assertEqual(["strongest", "newest-middle"], [event["id"] for event in result["events"]])

    def test_token_recall_excludes_corrected_and_forgotten_records(self):
        original = self.remember("alpha beta retained", id="original")
        replacement = self.store.correct(original["id"], "alpha beta current", ["source-current"], TIME)
        forgotten = self.remember("alpha beta forgotten", id="forgotten")
        self.store.forget(forgotten["id"])

        result = self.store.recall("alpha beta missing")

        self.assertEqual("token_ranked_ledger", result["retrieval_mode"])
        self.assertEqual([replacement["id"]], [event["id"] for event in result["events"]])

    def test_token_recall_does_not_expand_a_zero_result_query_without_whitespace(self):
        self.remember("alpha beta", id="candidate")

        result = self.store.recall("unmatched")

        self.assertEqual([], result["events"])
        self.assertEqual("exact_ledger", result["retrieval_mode"])

    def test_sentence_query_without_whitespace_falls_back_to_script_tokens(self):
        self.remember("秘書 スキル 本番 切り替え 未確認", id="matching")

        result = self.store.recall("秘書スキルの切り替えで何が未確認だった")

        self.assertEqual("token_ranked_ledger", result["retrieval_mode"])
        self.assertEqual(["matching"], [event["id"] for event in result["events"]])
        self.assertEqual(["秘書", "スキル", "未確認"], result["events"][0]["matched_terms"])

    def test_sentence_query_ranks_records_by_matched_script_tokens(self):
        self.remember("秘書 スキル 未確認", id="fewer")
        self.remember("秘書 スキル 本番 切り替え 未確認", id="more")

        result = self.store.recall("秘書スキルの切り替えで何が未確認だった")

        self.assertEqual(["more", "fewer"], [event["id"] for event in result["events"]])

    def test_sentence_query_full_match_preserves_exact_mode(self):
        self.remember("秘書スキル未確認の記録", id="exact")

        result = self.store.recall("秘書スキル未確認")

        self.assertEqual("exact_ledger", result["retrieval_mode"])
        self.assertEqual(["exact"], [event["id"] for event in result["events"]])
        self.assertNotIn("matched_terms", result["events"][0])

    def test_single_script_or_identifier_query_does_not_expand_without_whitespace(self):
        self.remember("evt-other-record 熟語 テスト", id="candidate")

        for query in ("evt-missing-record", "漢字", "カタカナ"):
            with self.subTest(query=query):
                result = self.store.recall(query)
                self.assertEqual([], result["events"])
                self.assertEqual("exact_ledger", result["retrieval_mode"])

    def test_whitespace_query_does_not_split_terms_by_script(self):
        self.remember("秘書 スキル", id="candidate")

        result = self.store.recall("秘書スキル 確認済み")

        self.assertEqual([], result["events"])
        self.assertEqual("token_ranked_ledger", result["retrieval_mode"])

    def test_projection_keeps_old_open_subjects_and_uses_latest_current_record(self):
        with patch("secretary_memory.datetime", FixedDateTime):
            FixedDateTime.current = datetime(2026, 9, 1, tzinfo=timezone.utc)
            self.remember("old open content", id="old", subject_id="old-subject", memory_candidate="working", status="in_progress")
            FixedDateTime.current = datetime(2026, 9, 8, 12, tzinfo=timezone.utc)
            self.remember("recent open content", id="recent", subject_id="recent-subject", memory_candidate="working", status="in_progress")
            FixedDateTime.current = datetime(2026, 8, 30, tzinfo=timezone.utc)
            self.remember("oldest open content", id="oldest", subject_id="oldest-subject", memory_candidate="working", status="in_progress")
            FixedDateTime.current = datetime(2026, 9, 9, tzinfo=timezone.utc)
            self.remember("completed content", id="completed", subject_id="done-subject", memory_candidate="working", status="completed")
        view = self.store.recall()["working_memory"]
        self.assertIn("old open content", view)
        self.assertIn("recent open content", view)
        self.assertIn("oldest open content", view)
        self.assertIn("subject=recent-subject candidate=working status=in_progress", view)
        self.assertNotIn("completed content", view)
        self.assertLessEqual(len(self.store.memory_path.read_bytes()), 12_000)

    def test_projection_uses_current_subject_status_regardless_of_candidate(self):
        self.remember("working then done", id="working-start", subject_id="done-subject",
                      memory_candidate="working", status="in_progress")
        self.remember("completed elsewhere", id="done-elsewhere", subject_id="done-subject",
                      memory_candidate="episodic", status="completed")
        self.remember("episodic pending", id="episodic-pending", subject_id="pending-subject",
                      memory_candidate="episodic", status="pending")
        self.remember("observed only", id="observed", subject_id="observed-subject",
                      memory_candidate="working", status="observed")
        corrected = self.remember("corrected open", id="corrected-open", subject_id="corrected-subject",
                                  memory_candidate="semantic", status="open")
        replacement = self.store.correct(corrected["id"], "current corrected open", ["source-current"], TIME)
        forgotten = self.remember("forgotten open", id="forgotten-open", subject_id="forgotten-subject",
                                  memory_candidate="working", status="active")
        self.store.forget(forgotten["id"])

        view = self.store.recall()["working_memory"]

        self.assertIn("episodic pending", view)
        self.assertIn("current corrected open", view)
        self.assertNotIn("working then done", view)
        self.assertNotIn("completed elsewhere", view)
        self.assertNotIn("observed only", view)
        self.assertNotIn(f"[{corrected['id']}]", view)
        self.assertNotIn("forgotten open", view)
        self.assertIn(replacement["id"], view)

    def test_projection_reports_open_records_omitted_by_byte_limit(self):
        for index in range(8):
            self.remember("open " + str(index) + " " + "x" * 160, id=f"overflow-{index}",
                          subject_id=f"overflow-subject-{index}", memory_candidate="episodic", status="pending")

        with patch("secretary_memory.MAX_VIEW_BYTES", 700):
            view = self.store._render_view(self.store._read_events())

        self.assertLessEqual(len(view), 700)
        text = view.decode()
        omitted = int(next(line for line in text.splitlines() if "older open working entries are not shown" in line).split()[1])
        displayed = sum(f"[overflow-{index}]" in text for index in range(8))
        self.assertEqual(8 - displayed, omitted)

    def test_projection_omits_evidence_and_keeps_same_day_long_content(self):
        long_content = "同日作業" + "x" * 590
        self.store.remember(long_content, "task", memory_candidate="working", status="in_progress",
                            subject_id="long-subject", source_refs=["source:" + "r" * 500], occurred_at=TIME,
                            id="long-open")
        view = self.store.recall()["working_memory"]
        self.assertIn(long_content, view)
        self.assertNotIn("Evidence:", view)
        self.assertNotIn("r" * 500, view)

    def test_summary_truncation_preserves_metadata_and_marks_ellipsis(self):
        event = self.remember("x" * 100, id="truncate", subject_id="subject")
        summary = self.store._event_summary(event, 100)
        self.assertIn("[truncate]", summary)
        self.assertIn("subject=subject", summary)
        self.assertIn("candidate=episodic status=observed", summary)
        self.assertIn("…", summary)
        self.assertLessEqual(len(summary.encode("utf-8")), 100)

    def test_duplicate_log_id_fails_closed(self):
        self.remember(id="duplicated")
        raw = self.store.events_path.read_text()
        self.store.events_path.write_text(raw + raw)
        with self.assertRaises(LogIntegrityError):
            self.store.recall()

    def test_replay_accepts_a_legacy_pin_without_state_change(self):
        events = [
            stored_event("root"),
            stored_event("child", kind="observation", derived_from=["root"]),
            stored_event("replacement", operation="correct", supersedes="root"),
            stored_event("late-pin", operation="pin", target_id="root"),
            stored_event("forget-replacement", operation="forget", target_id="replacement"),
        ]
        self.store.events_path.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")

        replayed = self.store._read_events()
        state = self.store._state(replayed)

        self.assertEqual(set(), state.current_ids)
        self.assertEqual({"root"}, state.superseded_ids)
        self.assertEqual({"replacement"}, state.forgotten_ids)
        self.assertEqual({"child"}, state.stale_ids)
        self.assertFalse(hasattr(state, "pinned_ids"))

    def test_legacy_pin_is_accepted_but_does_not_change_results_or_projection(self):
        root = stored_event("root", content="open work", memory_candidate="working", status="pending",
                            subject_id="task-open")
        baseline_root = Path(self.temporary.name) / "baseline"
        legacy_root = Path(self.temporary.name) / "legacy"
        baseline = Store(baseline_root)
        legacy = Store(legacy_root)
        baseline.events_path.write_text(json.dumps(root) + "\n", encoding="utf-8")
        legacy.events_path.write_text("".join(json.dumps(event) + "\n" for event in [root, stored_event("legacy-pin", operation="pin", target_id="root")]), encoding="utf-8")
        baseline.regenerate()
        legacy.regenerate()

        baseline_result = baseline.recall("open")
        legacy_result = legacy.recall("open")

        self.assertEqual(baseline_result["events"], legacy_result["events"])
        baseline_status = baseline.status()
        legacy_status = legacy.status()
        for key in ("root", "events_path", "memory_path"):
            baseline_status.pop(key)
            legacy_status.pop(key)
        self.assertEqual(baseline_status, legacy_status)
        self.assertEqual(baseline.memory_path.read_text(), legacy.memory_path.read_text())
        self.assertEqual(baseline.open_events(baseline._read_events()), legacy.open_events(legacy._read_events()))

    def test_replay_rejects_invalid_dependency_correction_and_control_targets(self):
        pin_without_target = stored_event("pin-without-target", operation="pin")
        pin_without_target.pop("target_id")
        malformed_logs = [
            [stored_event("root"), stored_event("replacement", operation="correct", supersedes="root"),
             stored_event("stale-child", kind="observation", derived_from=["root"])],
            [stored_event("root"), stored_event("bad-correction", operation="correct", supersedes="missing")],
            [stored_event("bad-control", operation="forget", target_id="missing")],
            [stored_event("bad-pin", operation="pin", target_id="missing")],
            [pin_without_target],
        ]
        for events in malformed_logs:
            with self.subTest(events=[event["id"] for event in events]):
                self.store.events_path.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
                with self.assertRaises(LogIntegrityError):
                    self.store._read_events()

    def test_read_events_uses_one_pass_for_large_ledger(self):
        events = [stored_event(f"event-{index}") for index in range(3_000)]
        self.store.events_path.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")

        with patch.object(Store, "_state", wraps=Store._state) as state:
            replayed = self.store._read_events()

        self.assertEqual(3_000, len(replayed))
        state.assert_not_called()

    def test_explicit_empty_id_and_invalid_dependencies_rejected(self):
        for changes in ({"id": ""}, {"derived_from": ""}, {"derived_from": False}):
            with self.assertRaises(ValidationError):
                self.remember(**changes)

    def test_symlink_log_is_rejected(self):
        other = Path(self.temporary.name) / "outside.txt"
        other.write_text("untouched")
        self.store.events_path.symlink_to(other)
        with self.assertRaises(Exception):
            self.remember()
        self.assertEqual("untouched", other.read_text())

    def test_cli_status_does_not_create_a_missing_root(self):
        missing = Path(self.temporary.name) / "missing"

        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_memory.py"),
                                 "--root", str(missing), "status"], text=True, capture_output=True, check=True)

        self.assertFalse(missing.exists())
        self.assertEqual({"root": str(missing), "events_path": str(missing / "events.jsonl"),
                          "memory_path": str(missing / "MEMORY.md"), "event_count": 0,
                          "current_event_count": 0, "stale_event_count": 0, "superseded_event_count": 0,
                          "forgotten_event_count": 0, "working_memory_status": "missing",
                          "physical_erase_supported": False}, json.loads(result.stdout))

    def test_cli_status_preserves_an_existing_empty_root(self):
        empty = Path(self.temporary.name) / "empty"
        empty.mkdir(mode=0o755)
        os.chmod(empty, 0o755)

        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_memory.py"),
                                 "--root", str(empty), "status"], text=True, capture_output=True, check=True)

        self.assertEqual(0o755, empty.stat().st_mode & 0o777)
        self.assertEqual([], list(empty.iterdir()))
        self.assertEqual(0, json.loads(result.stdout)["event_count"])

    def test_cli_status_preserves_existing_modes_and_children(self):
        self.remember("initialized ledger", id="initialized")
        marker = self.root / "sources" / "keep.txt"
        marker.write_text("keep", encoding="utf-8")
        os.chmod(self.root, 0o755)
        os.chmod(self.root / "sources", 0o755)
        os.chmod(self.store.lock_path, 0o400)
        before = {str(path.relative_to(self.root)): (path.stat().st_mode & 0o777,
                  path.read_bytes() if path.is_file() else None) for path in self.root.rglob("*")}

        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "secretary_memory.py"),
                                 "--root", str(self.root), "status"], text=True, capture_output=True, check=True)

        after = {str(path.relative_to(self.root)): (path.stat().st_mode & 0o777,
                 path.read_bytes() if path.is_file() else None) for path in self.root.rglob("*")}
        self.assertEqual(0o755, self.root.stat().st_mode & 0o777)
        self.assertEqual(0o755, (self.root / "sources").stat().st_mode & 0o777)
        self.assertEqual(before, after)
        self.assertEqual(1, json.loads(result.stdout)["event_count"])

    def test_store_initialization_preserves_existing_directory_modes(self):
        os.chmod(self.root, 0o755)
        os.chmod(self.root / "sources", 0o755)

        Store(self.root)

        self.assertEqual(0o755, self.root.stat().st_mode & 0o777)
        self.assertEqual(0o755, (self.root / "sources").stat().st_mode & 0o777)


if __name__ == "__main__":
    unittest.main()
