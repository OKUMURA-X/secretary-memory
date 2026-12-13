from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from secretary_memory import Store, ValidationError, main


class CompletedTaskReportTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.root = Path(self.temporary.name) / "memory"
        self.store = Store(self.root)

    def tearDown(self):
        self.temporary.cleanup()

    def record(self, event_id, occurred_at, *, content=None, event_type="task", status="completed",
               subject_id=None, source_refs=None, kind="fact", derived_from=None):
        return self.store.remember(
            content or f"task {event_id}", event_type, kind=kind, status=status, id=event_id,
            subject_id=subject_id, source_refs=source_refs or [f"synthetic:{event_id}"],
            occurred_at=occurred_at, derived_from=derived_from,
        )

    def test_demo_q1_reports_completed_facts_in_order(self):
        fixture = json.loads((Path(__file__).resolve().parents[1] / "fixtures" / "demo.json").read_text())
        for event in fixture["events"]:
            self.store.remember(**event)
        report = self.store.completed_tasks("2026-01-01", "2026-12-31")
        self.assertEqual(["task-search", "task-cost"], [row["representative_event_id"] for row in report["rows"]])
        self.assertEqual(2, report["total_tasks"])
        self.assertEqual("recorded completions only", report["scope"])
        self.assertTrue(report["untrusted_data"])

    def test_identity_deduplication_and_completed_fact_types_are_historical(self):
        self.record("first", "2026-01-02T01:00:00Z", content="same text", subject_id="task-a",
                    source_refs=["synthetic:first"])
        self.record("latest", "2026-01-03T01:00:00Z", content="same text", subject_id="task-a",
                    source_refs=["synthetic:latest"])
        self.record("reopened", "2026-01-04T01:00:00Z", status="open", subject_id="task-a")
        self.record("same", "2026-01-05T01:00:00Z", content="same text")
        self.record("subject-same", "2026-01-06T01:00:00Z", content="same text", subject_id="same")
        self.record("done-note", "2026-01-07T01:00:00Z", content="done", event_type="note")
        self.record("done-decision", "2026-01-07T02:00:00Z", content="done", event_type="decision")
        self.record("done-incident", "2026-01-07T03:00:00Z", content="done", event_type="incident")
        self.record("pending-task", "2026-01-07T04:00:00Z", content="done", status="pending")
        self.record("pending-legacy", "2026-01-07T04:00:00Z", event_type="task_completed", status="pending")
        self.record("inferred-task", "2026-01-07T04:00:00Z", kind="reflection", derived_from=["first"])
        report = self.store.completed_tasks("2026-01-01", "2026-01-31", "UTC")
        self.assertEqual(6, report["total_tasks"])
        by_key = {row["task_key"]: row for row in report["rows"]}
        task_a = by_key["subject_id:task-a"]
        self.assertEqual("latest", task_a["representative_event_id"])
        self.assertEqual(["first", "latest"], task_a["completion_event_ids"])
        self.assertEqual(["synthetic:first", "synthetic:latest"], task_a["source_refs"])
        self.assertEqual("original_event_id", by_key["original_event_id:same"]["identity_basis"])
        self.assertEqual("subject_id", by_key["subject_id:same"]["identity_basis"])
        self.assertEqual("done-note", by_key["original_event_id:done-note"]["representative_event_id"])
        self.assertEqual("done-decision", by_key["original_event_id:done-decision"]["representative_event_id"])
        self.assertEqual("done-incident", by_key["original_event_id:done-incident"]["representative_event_id"])

    def test_completed_outcomes_share_a_subject_id_row(self):
        self.record("outcome-first", "2026-01-07T01:00:00Z", event_type="outcome", subject_id="outcome-a")
        self.record("outcome-latest", "2026-01-07T02:00:00Z", event_type="outcome", subject_id="outcome-a")
        report = self.store.completed_tasks("2026-01-01", "2026-01-31", "UTC")
        self.assertEqual(1, report["total_tasks"])
        self.assertEqual("outcome-latest", report["rows"][0]["representative_event_id"])
        self.assertEqual(["outcome-first", "outcome-latest"], report["rows"][0]["completion_event_ids"])

    def test_corrections_forgotten_and_stale_events_are_excluded_without_resurrection(self):
        original = self.record("moved", "2025-12-31T00:00:00Z")
        corrected = self.store.correct(original["id"], "moved to 2026", ["synthetic:corrected"], "2026-01-01T00:00:00Z")
        latest = self.store.correct(corrected["id"], "moved again", ["synthetic:latest"], "2026-01-02T00:00:00Z")
        root = self.record("root", "2026-01-02T00:00:00Z", event_type="note", status="observed")
        self.record("dependent", "2026-01-03T00:00:00Z", derived_from=[root["id"]])
        self.store.correct(root["id"], "new root", ["synthetic:new-root"], "2026-01-02T01:00:00Z")
        report = self.store.completed_tasks("2026-01-01", "2026-01-31", "UTC")
        self.assertEqual([latest["id"]], [row["representative_event_id"] for row in report["rows"]])
        self.assertEqual("original_event_id:moved", report["rows"][0]["task_key"])
        self.store.forget(latest["id"])
        self.assertEqual(0, self.store.completed_tasks("2025-01-01", "2026-12-31", "UTC")["total_tasks"])

    def test_local_dates_use_requested_timezone_and_invalid_arguments_fail(self):
        self.record("boundary", "2025-12-31T15:30:00Z")
        self.assertEqual(1, self.store.completed_tasks("2026-01-01", "2026-01-01", "Asia/Tokyo")["total_tasks"])
        self.assertEqual(0, self.store.completed_tasks("2026-01-01", "2026-01-01", "UTC")["total_tasks"])
        for args in (("2026-02-30", "2026-03-01", "UTC"), ("2026-03-02", "2026-03-01", "UTC"),
                     ("2026-03-01", "2026-03-01", "Not/AZone"),
                     ("2026-03-01", "2026-03-01", "/etc/passwd"),
                     ("2026-03-01", "2026-03-01", "../UTC"),
                     ("2026-03-01", "2026-03-01", "")):
            with self.assertRaises(ValidationError):
                self.store.completed_tasks(*args)
        with self.assertRaises(ValidationError):
            self.store.completed_tasks("2026-01-01", "2026-01-01", "UTC", offset=True)

    def test_pages_are_complete_stable_and_cli_is_unbounded(self):
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        for index in range(105):
            self.record(f"task-{index:03d}", (start + timedelta(minutes=index)).isoformat())
        first = self.store.completed_tasks("2026-01-01", "2026-01-01", "UTC", limit=100)
        self.assertEqual(105, first["total_tasks"])
        self.assertTrue(first["has_more"])
        self.assertEqual(100, first["returned_count"])
        second = self.store.completed_tasks("2026-01-01", "2026-01-01", "UTC", offset=first["next_offset"], limit=100,
                                            snapshot_digest=first["source_snapshot_digest"])
        self.assertFalse(second["has_more"])
        all_ids = [row["representative_event_id"] for row in first["rows"] + second["rows"]]
        self.assertEqual(105, len(all_ids))
        self.assertEqual(105, len(set(all_ids)))
        with redirect_stdout(StringIO()) as stdout:
            self.assertEqual(0, main(["--root", str(self.root), "tasks", "--start", "2026-01-01", "--end", "2026-01-01", "--timezone", "UTC"]))
        self.assertEqual(105, json.loads(stdout.getvalue())["returned_count"])
        for start_date, end_date, zone in (("2025-12-31", "2026-01-01", "UTC"),
                                          ("2026-01-01", "2026-01-02", "UTC"),
                                          ("2026-01-01", "2026-01-01", "Asia/Tokyo")):
            with self.assertRaisesRegex(ValidationError, "report parameters changed"):
                self.store.completed_tasks(start_date, end_date, zone, offset=100, limit=100,
                                           snapshot_digest=first["source_snapshot_digest"])
        self.record("changed", "2026-01-01T02:00:00Z")
        with self.assertRaisesRegex(ValidationError, "source snapshot changed"):
            self.store.completed_tasks("2026-01-01", "2026-01-01", "UTC", offset=100, limit=100,
                                       snapshot_digest=first["source_snapshot_digest"])
        with self.assertRaisesRegex(ValidationError, "snapshot_digest is required"):
            self.store.completed_tasks("2026-01-01", "2026-01-01", "UTC", offset=100, limit=100)


if __name__ == "__main__":
    unittest.main()
