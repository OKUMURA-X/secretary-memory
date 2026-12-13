import os
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import secretary_ontology
from secretary_memory import Store


TIME = "2026-01-01T00:00:00Z"

class OntologyTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.store = Store(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def remember(self, event_id, content, **changes):
        event_type = changes.pop("event_type", "task")
        source_refs = changes.pop("source_refs", ["synthetic:" + event_id])
        return self.store.remember(content, event_type, source_refs=source_refs, occurred_at=TIME,
                                   id=event_id, **changes)

    def test_local_relations_cover_more_than_100_events_without_stale_dependents(self):
        for index in range(150):
            self.remember(f"event-{index}", f"item {index} project-{index}", subject_id="task-many")
        result = self.store.recall_related("project-149", 100)
        self.assertEqual("ontology_local", result["retrieval_mode"])
        self.assertEqual(150, result["completeness"]["related_total"])
        self.assertTrue(result["completeness"]["truncated"])
        self.assertIn("item 149 project-149", [event["content"] for event in result["events"]])

        root = self.remember("root", "original", subject_id="task-correct")
        self.remember("derived", "old evidence", kind="observation", derived_from=[root["id"]],
                      subject_id="task-correct")
        replacement = self.store.correct("root", "replacement", ["synthetic:replacement"], TIME)
        corrected = self.store.recall_related("task-correct")
        self.assertEqual([replacement["id"]], [event["id"] for event in corrected["events"]])
        self.store.forget(replacement["id"])
        self.assertEqual([], self.store.recall_related("task-correct")["events"])

    def test_related_lookup_finds_later_decision_for_old_pending_task(self):
        pending = self.remember("old-pending", "payroll scope pending", subject_id="task-payroll-scope",
                                memory_candidate="working", status="pending")
        later_work = self.remember("later-work", "later activity verified the selected route",
                                   subject_id="task-later-activity", derived_from=[pending["id"]],
                                   source_refs=["synthetic:later-evidence"])
        decision = self.remember("final-decision", "select route B because later work verified it",
                                 event_type="decision", subject_id="task-payroll-scope",
                                 memory_candidate="working", status="in_progress",
                                 derived_from=[pending["id"], later_work["id"]],
                                 source_refs=["synthetic:decision-evidence"])
        self.remember("distractor", "select route B because unrelated work verified it",
                      event_type="decision", subject_id="task-unrelated", source_refs=["synthetic:distractor"])

        initial = self.store.recall("payroll scope")
        self.assertEqual([pending["id"]], [event["id"] for event in initial["events"]])
        related = self.store.recall_related(initial["events"][0]["subject_id"])
        events = {event["id"]: event for event in related["events"]}
        self.assertEqual({pending["id"], later_work["id"], decision["id"]}, set(events))
        self.assertNotIn("distractor", events)
        self.assertEqual("in_progress", events[decision["id"]]["status"])
        self.assertEqual(["synthetic:decision-evidence"], events[decision["id"]]["source_refs"])

    def test_related_links_only_connect_returned_events_when_results_are_limited(self):
        root = self.remember("root", "limited relation anchor", subject_id="task-limited")
        self.remember("peer-one", "first peer", subject_id="task-limited")
        latest = self.remember("peer-two", "latest peer", subject_id="task-limited")

        result = self.store.recall_related("limited relation anchor", 2)
        returned_ids = {event["id"] for event in result["events"]}

        self.assertEqual({root["id"], latest["id"]}, returned_ids)
        self.assertTrue(all(link["from_event_id"] in returned_ids and link["to_event_id"] in returned_ids
                            for link in result["related_links"]))
        self.assertIn({"from_event_id": root["id"], "to_event_id": latest["id"], "type": "same_subject"},
                      result["related_links"])

    def test_related_links_are_unchanged_when_all_related_events_fit(self):
        root = self.remember("root", "complete relation anchor", subject_id="task-complete")
        peer = self.remember("peer", "complete peer", subject_id="task-complete")

        result = self.store.recall_related("complete relation anchor", 2)

        self.assertEqual(
            [{"from_event_id": root["id"], "to_event_id": peer["id"], "type": "same_subject"}],
            result["related_links"],
        )

    def test_evidence_identity_scopes_relative_paths_to_the_recorded_project(self):
        project_a = "/workspace/project-a"
        self.remember("relative-root", "relative anchor", source_refs=["README.md"],
                      pilot_metadata={"project": project_a})
        self.remember("relative-peer", "same project", source_refs=["README.md"],
                      pilot_metadata={"project": project_a})
        self.remember("relative-absolute", "absolute form", source_refs=[f"{project_a}/README.md"],
                      pilot_metadata={"project": "/workspace/project-b"})
        self.remember("relative-other", "other project", source_refs=["README.md"],
                      pilot_metadata={"project": "/workspace/project-b"})
        relative = self.store.recall_related("relative anchor")
        self.assertEqual({"relative-root", "relative-peer", "relative-absolute"},
                         {event["id"] for event in relative["events"]})
        self.assertNotIn("relative-other", {event["id"] for event in relative["events"]})

        self.remember("absolute-root", "absolute anchor", source_refs=["/shared/evidence.md"],
                      pilot_metadata={"project": project_a})
        self.remember("absolute-peer", "absolute peer", source_refs=["/shared/evidence.md"],
                      pilot_metadata={"project": "/workspace/project-b"})
        self.assertEqual({"absolute-root", "absolute-peer"},
                         {event["id"] for event in self.store.recall_related("absolute anchor")["events"]})

        self.remember("uri-root", "uri anchor", source_refs=["https://example.test/evidence"],
                      pilot_metadata={"project": project_a})
        self.remember("uri-peer", "uri peer", source_refs=["https://example.test/evidence"],
                      pilot_metadata={"project": "/workspace/project-b"})
        self.assertEqual({"uri-root", "uri-peer"},
                         {event["id"] for event in self.store.recall_related("uri anchor")["events"]})

        self.remember("unknown-root", "unknown anchor", source_refs=["README.md"])
        self.remember("unknown-peer", "unknown peer", source_refs=["README.md"])
        self.assertEqual({"unknown-root"},
                         {event["id"] for event in self.store.recall_related("unknown anchor")["events"]})

    def test_projection_schema_upgrade_rebuilds_evidence_keys(self):
        self.remember("root", "projection upgrade", source_refs=["README.md"],
                      pilot_metadata={"project": "/workspace/project-a"})
        projection = self.store.export_ontology()["projection_path"]
        with sqlite3.connect(projection) as connection:
            self.assertEqual([("README.md", "/workspace/project-a/README.md")],
                             connection.execute("SELECT source_ref, source_key FROM evidence").fetchall())
            connection.execute("UPDATE metadata SET value = '2' WHERE key = 'schema_version'")
            connection.commit()
        result = self.store.recall_related("projection upgrade")
        self.assertEqual("ontology_local", result["retrieval_mode"])
        with sqlite3.connect(projection) as connection:
            self.assertEqual([(secretary_ontology.PROJECTION_SCHEMA_VERSION,)],
                             connection.execute("SELECT value FROM metadata WHERE key = 'schema_version'").fetchall())

    def test_disabled_or_missing_module_falls_back_without_affecting_writes(self):
        self.remember("root", "project alpha", subject_id="task-alpha")
        with patch.dict(os.environ, {"SECRETARY_ONTOLOGY_ENABLED": "0"}):
            disabled = self.store.recall_related("alpha")
        self.assertEqual("exact_ledger_fallback", disabled["retrieval_mode"])
        with patch.dict(sys.modules, {"secretary_ontology": None}):
            missing = self.store.recall_related("alpha")
        self.assertEqual(["root"], [event["id"] for event in missing["events"]])
        self.remember("after", "ledger still writes", subject_id="task-alpha")
        self.assertEqual("after", self.store.recall("writes")["events"][0]["id"])

    def test_token_related_lookup_selects_a_seed_and_traverses_existing_relations(self):
        root = self.remember("root", "alpha beta root", subject_id="task-token")
        peer = self.remember("peer", "same subject peer", subject_id="task-token")
        child = self.remember("child", "derived child", derived_from=[root["id"]])
        self.remember("distractor", "alpha only", subject_id="task-other")

        result = self.store.recall_related("alpha beta gamma")
        events = {event["id"]: event for event in result["events"]}

        self.assertEqual("ontology_local_token_ranked", result["retrieval_mode"])
        self.assertEqual([root["id"]], result["seed_event_ids"])
        self.assertEqual({root["id"], peer["id"], child["id"]}, set(events))
        self.assertEqual(["alpha", "beta"], events[root["id"]]["matched_terms"])
        self.assertNotIn("matched_terms", events[peer["id"]])
        self.assertNotIn("matched_terms", events[child["id"]])

    def test_sentence_query_without_whitespace_selects_a_related_seed(self):
        root = self.remember("root", "秘書 スキル 本番 切り替え 未確認", subject_id="task-sentence")
        peer = self.remember("peer", "same subject peer", subject_id="task-sentence")
        child = self.remember("child", "derived child", derived_from=[root["id"]])

        result = self.store.recall_related("秘書スキルの切り替えで何が未確認だった")
        events = {event["id"]: event for event in result["events"]}

        self.assertEqual("ontology_local_token_ranked", result["retrieval_mode"])
        self.assertEqual([root["id"]], result["seed_event_ids"])
        self.assertEqual({root["id"], peer["id"], child["id"]}, set(events))
        self.assertEqual(["秘書", "スキル", "未確認"], events[root["id"]]["matched_terms"])

    def test_token_related_lookup_keeps_matched_terms_on_seeds_only(self):
        for index in range(51):
            self.remember(f"match-{index}", "alpha beta", subject_id="task-many-token")

        result = self.store.recall_related("alpha beta missing", 100)
        events = {event["id"]: event for event in result["events"]}

        self.assertEqual(50, len(result["seed_event_ids"]))
        self.assertEqual(["alpha", "beta"], events["match-50"]["matched_terms"])
        self.assertIn("match-0", events)
        self.assertNotIn("matched_terms", events["match-0"])

    def test_related_full_query_matches_preserve_order_and_mode(self):
        self.remember("older", "stable exact phrase", subject_id="task-older")
        self.remember("newer", "stable exact phrase", subject_id="task-newer")

        result = self.store.recall_related("exact phrase")

        self.assertEqual("ontology_local", result["retrieval_mode"])
        self.assertEqual(["newer", "older"], result["seed_event_ids"])
        self.assertEqual(["newer", "older"], [event["id"] for event in result["events"]])
        self.assertTrue(all("matched_terms" not in event for event in result["events"]))

    def test_token_related_fallback_identifies_ledger_token_matching(self):
        self.remember("root", "alpha beta fallback", subject_id="task-token-fallback")

        with patch.dict(os.environ, {"SECRETARY_ONTOLOGY_ENABLED": "0"}):
            result = self.store.recall_related("alpha beta gamma")

        self.assertEqual("token_ranked_ledger_fallback", result["retrieval_mode"])
        self.assertEqual("token_ranked_ledger", result["completeness"]["source"])
        self.assertEqual(["root"], result["seed_event_ids"])
        self.assertEqual(["alpha", "beta"], result["events"][0]["matched_terms"])
        self.assertIsNone(result["working_memory"])

    def test_exact_subject_id_recall_returns_only_current_records_when_ontology_is_disabled(self):
        original = self.remember("original", "old field marker", subject_id="task-exact-subject")
        current = self.store.correct(original["id"], "current field marker", ["synthetic:current"], TIME)
        self.assertEqual([current["id"]], [event["id"] for event in self.store.recall("task-exact-subject")["events"]])
        self.assertEqual([current["id"]], [event["id"] for event in self.store.recall("field mark")["events"]])
        with patch.dict(os.environ, {"SECRETARY_ONTOLOGY_ENABLED": "0"}):
            fallback = self.store.recall_related("task-exact-subject")
        self.assertEqual("exact_ledger_fallback", fallback["retrieval_mode"])
        self.assertEqual("exact_ledger", fallback["completeness"]["source"])
        self.assertEqual([current["id"]], [event["id"] for event in fallback["events"]])

    def test_corrupt_projection_is_rebuilt_from_current_ledger(self):
        self.remember("root", "project repair", subject_id="task-repair")
        projection = self.store.refresh_ontology()["projection_path"]
        with open(projection, "wb") as handle:
            handle.write(b"not sqlite")
        result = self.store.recall_related("repair")
        self.assertEqual("ontology_local", result["retrieval_mode"])
        self.assertEqual(["root"], [event["id"] for event in result["events"]])

    def test_concurrent_correction_revalidates_before_returning(self):
        self.remember("root", "old related content", subject_id="task-concurrent")
        original = secretary_ontology._final_events
        changed = False

        def correct_before_final_snapshot(*args):
            nonlocal changed
            if not changed:
                changed = True
                self.store.correct("root", "new related content", ["synthetic:new"], TIME)
            return original(*args)

        with patch.object(secretary_ontology, "_final_events", side_effect=correct_before_final_snapshot):
            result = self.store.recall_related("task-concurrent")
        self.assertEqual("new related content", result["events"][0]["content"])

    def test_optional_module_runtime_failures_fall_back(self):
        self.remember("root", "project alpha", subject_id="task-alpha")
        original_import = __import__

        def failing_import(name, *args, **kwargs):
            if name == "secretary_ontology":
                raise RuntimeError("synthetic addon failure")
            return original_import(name, *args, **kwargs)

        with patch("builtins.__import__", side_effect=failing_import):
            imported = self.store.recall_related("alpha")
        self.assertEqual("exact_ledger_fallback", imported["retrieval_mode"])
        with patch.object(secretary_ontology, "recall_related", side_effect=RuntimeError("synthetic addon failure")):
            runtime = self.store.recall_related("alpha")
        self.assertEqual("exact_ledger_fallback", runtime["retrieval_mode"])



if __name__ == "__main__":
    unittest.main()
