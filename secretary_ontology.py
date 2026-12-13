"""Optional, regenerable relations over current Secretary Memory events.

The SQLite file is a disposable projection, never a second source of truth.
"""

from __future__ import annotations

import hashlib
import os
import sqlite3
import tempfile
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from secretary_memory import _match_candidates


MAX_RELATED_LIMIT = 100
MAX_SEEDS = 50
PROJECTION_SCHEMA_VERSION = "3"


class OntologyError(RuntimeError):
    """An optional projection failed without exposing data."""


class ProjectionStaleError(OntologyError):
    pass


@dataclass(frozen=True)
class _LedgerSnapshot:
    digest: str
    raw_length: int
    event_count: int
    current: tuple[dict[str, Any], ...]


def _enabled() -> bool:
    return os.environ.get("SECRETARY_ONTOLOGY_ENABLED", "1") != "0"


def _paths(store: Any) -> tuple[Path, Path]:
    directory = store.root / ".ontology"
    if directory.exists() and directory.is_symlink():
        raise OntologyError("ontology projection path is unsafe")
    try:
        directory.mkdir(mode=0o700, exist_ok=True)
        os.chmod(directory, 0o700)
    except OSError as exc:
        raise OntologyError("ontology projection path is unavailable") from exc
    store._safe_path(directory)
    path = directory / "current.sqlite"
    store._safe_path(path)
    return directory, path


def _current_locked(store: Any) -> _LedgerSnapshot:
    """Read one validated logical snapshot while the caller holds the writer lock."""
    events = store._read_events()
    state = store._state(events)
    store._safe_path(store.events_path)
    raw = store.events_path.read_bytes() if store.events_path.exists() else b""
    return _LedgerSnapshot(
        digest=hashlib.sha256(raw).hexdigest(), raw_length=len(raw), event_count=len(events),
        current=tuple(dict(event) for event in events
                      if event["operation"] in {"remember", "correct"} and event["id"] in state.current_ids),
    )


def _snapshot(store: Any) -> _LedgerSnapshot:
    """Read one validated logical snapshot without retaining the store lock."""
    with store._writer_lock():
        return _current_locked(store)


def _final_events(store: Any, digest: str, selected: list[str], reasons: dict[str, list[str]]) -> tuple[str, list[dict[str, Any]]]:
    """Use the final locked canonical snapshot as the retrieval linearization point."""
    with store._writer_lock():
        snapshot = _current_locked(store)
        if snapshot.digest != digest or store._ledger_digest() != digest:
            raise ProjectionStaleError("memory changed during related retrieval")
        current_by_id = {event["id"]: event for event in snapshot.current}
        if any(event_id not in current_by_id for event_id in selected):
            raise ProjectionStaleError("memory changed during related retrieval")
        results = []
        for event_id in selected:
            event = dict(current_by_id[event_id])
            event["evidence_ids"] = list(event["source_refs"])
            event["related_reasons"] = sorted(set(reasons[event_id]))
            results.append(event)
        return snapshot.digest, results


def _source_key(event: dict[str, Any], source_ref: str) -> str | None:
    """Return a lexical join key without changing the human-facing source reference."""
    if urllib.parse.urlsplit(source_ref).scheme:
        return source_ref
    if os.path.isabs(source_ref):
        return os.path.normpath(source_ref)
    metadata = event.get("pilot_metadata")
    project = metadata.get("project") if isinstance(metadata, dict) else None
    if isinstance(project, str) and os.path.isabs(project):
        return os.path.normpath(os.path.join(project, source_ref))
    return None


def _write_projection(path: Path, digest: str, events: list[dict[str, Any]]) -> None:
    connection = sqlite3.connect(path)
    try:
        connection.executescript("""
            PRAGMA journal_mode=DELETE;
            CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE events (
                event_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, content TEXT NOT NULL,
                event_type TEXT NOT NULL, status TEXT NOT NULL, subject_id TEXT,
                source_snapshot_digest TEXT NOT NULL
            );
            CREATE TABLE derivations (parent_id TEXT NOT NULL, child_id TEXT NOT NULL,
                PRIMARY KEY (parent_id, child_id));
            CREATE TABLE evidence (event_id TEXT NOT NULL, source_ref TEXT NOT NULL, source_key TEXT,
                PRIMARY KEY (event_id, source_ref));
            CREATE INDEX events_subject_idx ON events(subject_id);
            CREATE INDEX derivations_parent_idx ON derivations(parent_id);
            CREATE INDEX derivations_child_idx ON derivations(child_id);
            CREATE INDEX evidence_source_key_idx ON evidence(source_key);
        """)
        connection.executemany("INSERT INTO metadata VALUES (?, ?)", [
            ("snapshot_digest", digest), ("source_count", str(len(events))), ("schema_version", PROJECTION_SCHEMA_VERSION),
        ])
        for ordinal, event in enumerate(events):
            connection.execute("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)", (
                event["id"], ordinal, event["content"], event["event_type"], event["status"], event.get("subject_id"), digest,
            ))
            connection.executemany("INSERT INTO derivations VALUES (?, ?)",
                                   [(parent, event["id"]) for parent in event["derived_from"]])
            connection.executemany("INSERT INTO evidence VALUES (?, ?, ?)",
                                   [(event["id"], ref, _source_key(event, ref)) for ref in event["source_refs"]])
        connection.commit()
    except (sqlite3.Error, OSError) as exc:
        raise OntologyError("could not build ontology projection") from exc
    finally:
        connection.close()


def refresh_projection(store: Any) -> dict[str, Any]:
    """Atomically publish a projection only when its source ledger is unchanged."""
    if not _enabled():
        raise OntologyError("ontology module is disabled")
    directory, target = _paths(store)
    snapshot = _snapshot(store)
    fd, temporary_name = tempfile.mkstemp(prefix=".ontology-", suffix=".sqlite", dir=directory)
    os.close(fd)
    temporary = Path(temporary_name)
    try:
        os.chmod(temporary, 0o600)
        _write_projection(temporary, snapshot.digest, list(snapshot.current))
        with store._writer_lock():
            if store._ledger_digest() != snapshot.digest:
                raise ProjectionStaleError("memory changed while rebuilding ontology projection")
            os.replace(temporary, target)
            os.chmod(target, 0o600)
            directory_fd = os.open(directory, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        return {"refreshed": True, "projection_path": str(target), "source_snapshot_digest": snapshot.digest,
                "source_count": len(snapshot.current), "regenerable": True}
    except ProjectionStaleError:
        raise
    except (OSError, sqlite3.Error) as exc:
        raise OntologyError("could not publish ontology projection") from exc
    finally:
        if temporary.exists():
            temporary.unlink()


def export_projection(store: Any) -> dict[str, Any]:
    """Refresh and return the local SQLite projection connection value."""
    result = refresh_projection(store)
    result["connection_string"] = f"sqlite:///{result['projection_path']}"
    result["setup"] = "Configure this SQLite file as a read-only connection."
    return result


def _projection_rows(store: Any, digest: str) -> tuple[dict[str, dict[str, Any]], list[tuple[str, str, str | None]], list[tuple[str, str]]]:
    _, path = _paths(store)
    if not path.exists():
        raise ProjectionStaleError("ontology projection is missing")
    try:
        connection = sqlite3.connect(f"file:{urllib.parse.quote(str(path))}?mode=ro", uri=True)
        metadata = dict(connection.execute("SELECT key, value FROM metadata"))
        if metadata.get("schema_version") != PROJECTION_SCHEMA_VERSION or metadata.get("snapshot_digest") != digest:
            raise ProjectionStaleError("ontology projection is stale")
        rows = connection.execute("SELECT event_id, ordinal, content, event_type, status, subject_id FROM events").fetchall()
        evidence = connection.execute("SELECT event_id, source_ref, source_key FROM evidence").fetchall()
        derivations = connection.execute("SELECT parent_id, child_id FROM derivations").fetchall()
    except sqlite3.Error as exc:
        raise ProjectionStaleError("ontology projection is unreadable") from exc
    finally:
        try:
            connection.close()
        except UnboundLocalError:
            pass
    return ({row[0]: {"ordinal": row[1], "content": row[2], "event_type": row[3], "status": row[4],
                      "subject_id": row[5], "evidence": [], "source_keys": {}} for row in rows}, evidence, derivations)


def _exact_fallback(store: Any, query: str, limit: int, reason: str) -> dict[str, Any]:
    result = store.recall(query, min(limit, 100))
    mode = "token_ranked_ledger_fallback" if result["retrieval_mode"] == "token_ranked_ledger" else "exact_ledger_fallback"
    result.update({
        "retrieval_mode": mode, "fallback": {"used": True, "reason": reason},
        "seed_event_ids": [event["id"] for event in result["events"]], "related_links": [],
        "completeness": {"complete": len(result["events"]) < limit, "truncated": len(result["events"]) >= limit,
                           "source": result["retrieval_mode"]},
    })
    return result


def _validate_query(query: str, limit: int) -> None:
    if not isinstance(query, str) or not query.strip() or len(query) > 1_000:
        raise OntologyError("query must be a non-empty string of at most 1000 characters")
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= MAX_RELATED_LIMIT:
        raise OntologyError(f"limit must be between 1 and {MAX_RELATED_LIMIT}")


def _local_related(store: Any, query: str, limit: int) -> dict[str, Any]:
    for attempt in range(3):
        snapshot = _snapshot(store)
        try:
            rows, evidence_rows, derivations = _projection_rows(store, snapshot.digest)
        except ProjectionStaleError:
            refresh_projection(store)
            continue
        evidence: dict[str, list[str]] = {event_id: [] for event_id in rows}
        for event_id, ref, source_key in evidence_rows:
            evidence[event_id].append(ref)
            if source_key is not None:
                rows[event_id]["source_keys"][ref] = source_key
        for event_id, values in evidence.items():
            if event_id in rows:
                rows[event_id]["evidence"] = values
        candidates = [{"id": event_id, "event_type": row["event_type"], "ordinal": row["ordinal"],
                       "haystack": " ".join([event_id, row["content"], row["event_type"],
                                                row["subject_id"] or "", *row["evidence"]])}
                      for event_id, row in rows.items()]
        candidates.sort(key=lambda candidate: candidate["ordinal"], reverse=True)
        match_mode, matched = _match_candidates(query, candidates)
        matching = [candidate["id"] for candidate, _ in matched]
        matched_terms = {candidate["id"]: terms for candidate, terms in matched}
        seeds = matching[:MAX_SEEDS]
        reasons: dict[str, list[str]] = {event_id: ["matched_query"] for event_id in seeds}
        links: list[dict[str, str]] = []
        by_subject: dict[str, list[str]] = {}
        by_evidence: dict[str, list[str]] = {}
        for event_id, row in rows.items():
            if row["subject_id"]:
                by_subject.setdefault(row["subject_id"], []).append(event_id)
            for source_key in row["source_keys"].values():
                by_evidence.setdefault(source_key, []).append(event_id)
        for seed in seeds:
            subject = rows[seed]["subject_id"]
            if subject:
                for related in by_subject[subject]:
                    if related != seed:
                        reasons.setdefault(related, []).append(f"same_subject:{subject}")
                        links.append({"from_event_id": seed, "to_event_id": related, "type": "same_subject"})
            for ref in rows[seed]["evidence"]:
                source_key = rows[seed]["source_keys"].get(ref)
                if source_key is None:
                    continue
                for related in by_evidence[source_key]:
                    if related != seed:
                        reasons.setdefault(related, []).append(f"shared_evidence:{ref}")
                        links.append({"from_event_id": seed, "to_event_id": related, "type": "shared_evidence"})
        for parent, child in derivations:
            if parent in seeds and child in rows:
                reasons.setdefault(child, []).append(f"derived_from:{parent}")
                links.append({"from_event_id": parent, "to_event_id": child, "type": "derived_from"})
            if child in seeds and parent in rows:
                reasons.setdefault(parent, []).append(f"source_for:{child}")
                links.append({"from_event_id": child, "to_event_id": parent, "type": "source_for"})
        ordered = sorted(reasons, key=lambda event_id: (event_id not in seeds, -rows[event_id]["ordinal"]))
        selected = ordered[:limit]
        try:
            final_digest, results = _final_events(store, snapshot.digest, selected, reasons)
        except ProjectionStaleError:
            if attempt < 2:
                refresh_projection(store)
                continue
            raise ProjectionStaleError("memory changed during related retrieval")
        if match_mode == "token":
            for event in results:
                if event["id"] in seeds:
                    event["matched_terms"] = matched_terms[event["id"]]
        result_ids = {event["id"] for event in results}
        related_links = [link for link in links
                         if link["from_event_id"] in result_ids and link["to_event_id"] in result_ids]
        return {"events": results, "seed_event_ids": seeds, "related_links": related_links[:MAX_RELATED_LIMIT * 4],
                "untrusted_data": True, "retrieval_mode": "ontology_local_token_ranked" if match_mode == "token" else "ontology_local", "fallback": {"used": False},
                "source_snapshot_digest": final_digest,
                "completeness": {"complete": len(matching) <= MAX_SEEDS and len(ordered) <= limit,
                                 "truncated": len(matching) > MAX_SEEDS or len(ordered) > limit,
                                 "seed_total": len(matching), "related_total": len(ordered)}}
    raise ProjectionStaleError("memory changed during related retrieval")


def recall_related(store: Any, query: str, limit: int = 20) -> dict[str, Any]:
    _validate_query(query, limit)
    if not _enabled():
        return _exact_fallback(store, query, limit, "ontology_disabled")
    try:
        return _local_related(store, query, limit)
    except OntologyError:
        return _exact_fallback(store, query, limit, "ontology_unavailable_or_stale")
