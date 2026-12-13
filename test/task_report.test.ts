import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Store, ValidationError } from "../src/secretary_memory.js";

const TIME = "2026-01-01T00:00:00+00:00";
const CLI = new URL("../src/cli.js", import.meta.url).pathname;

type PortStore = Store & {
  completedTasks(
    start: string,
    end: string,
    timezone?: string,
    options?: Record<string, unknown>,
  ): Record<string, unknown>;
};

function withStore(callback: (store: PortStore) => void): void {
  const root = mkdtempSync(join(tmpdir(), "secretary-memory-task-report-"));
  try {
    callback(new Store(root) as PortStore);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function record(
  store: Store,
  id: string,
  occurredAt: string,
  changes: Record<string, unknown> = {},
): Record<string, unknown> {
  return store.remember({
    id,
    content: `task ${id}`,
    event_type: "task",
    status: "completed",
    source_refs: [`synthetic:${id}`],
    occurred_at: occurredAt,
    ...changes,
  }) as Record<string, unknown>;
}

test("reports completed facts in historical order", () => {
  withStore((store) => {
    const fixture = JSON.parse(readFileSync("fixtures/demo.json", "utf8")) as {
      events: Array<Record<string, unknown>>;
    };
    for (const event of fixture.events) store.remember(event);
    const report = store.completedTasks("2026-01-01", "2026-12-31") as {
      rows: Array<{ representative_event_id: string }>;
      total_tasks: number;
      scope: string;
      untrusted_data: boolean;
    };
    assert.deepEqual(report.rows.map((row) => row.representative_event_id), ["task-search", "task-cost"]);
    assert.equal(report.total_tasks, 2);
    assert.equal(report.scope, "recorded completions only");
    assert.equal(report.untrusted_data, true);
  });
});

test("deduplicates completed identities and includes completed fact types", () => {
  withStore((store) => {
    record(store, "first", "2026-01-02T01:00:00+00:00", { content: "same text", subject_id: "task-a" });
    record(store, "latest", "2026-01-03T01:00:00+00:00", { content: "same text", subject_id: "task-a" });
    record(store, "reopened", "2026-01-04T01:00:00+00:00", { status: "open", subject_id: "task-a" });
    record(store, "same", "2026-01-05T01:00:00+00:00", { content: "same text" });
    record(store, "subject-same", "2026-01-06T01:00:00+00:00", { content: "same text", subject_id: "same" });
    record(store, "done-note", "2026-01-07T01:00:00+00:00", { content: "done", event_type: "note" });
    record(store, "done-decision", "2026-01-07T02:00:00+00:00", { content: "done", event_type: "decision" });
    record(store, "done-incident", "2026-01-07T03:00:00+00:00", { content: "done", event_type: "incident" });
    record(store, "pending-task", "2026-01-07T04:00:00+00:00", { content: "done", status: "pending" });
    record(store, "pending-legacy", "2026-01-07T04:00:00+00:00", {
      content: "done",
      event_type: "task_completed",
      status: "pending",
    });
    record(store, "inferred-task", "2026-01-07T04:00:00+00:00", {
      content: "done",
      kind: "reflection",
      derived_from: ["first"],
    });
    const report = store.completedTasks("2026-01-01", "2026-01-31", "UTC") as {
      total_tasks: number;
      rows: Array<Record<string, unknown>>;
    };
    const byKey = new Map(report.rows.map((row) => [row.task_key, row]));
    assert.equal(report.total_tasks, 6);
    assert.equal(byKey.get("subject_id:task-a")?.representative_event_id, "latest");
    assert.deepEqual(byKey.get("subject_id:task-a")?.completion_event_ids, ["first", "latest"]);
    assert.equal(byKey.get("original_event_id:same")?.identity_basis, "original_event_id");
    assert.equal(byKey.get("subject_id:same")?.identity_basis, "subject_id");
    assert.equal(byKey.get("original_event_id:done-note")?.representative_event_id, "done-note");
    assert.equal(byKey.get("original_event_id:done-decision")?.representative_event_id, "done-decision");
    assert.equal(byKey.get("original_event_id:done-incident")?.representative_event_id, "done-incident");
  });
});

test("groups completed outcomes with the same subject ID into one row", () => {
  withStore((store) => {
    record(store, "outcome-first", "2026-01-07T01:00:00+00:00", {
      event_type: "outcome",
      subject_id: "outcome-a",
    });
    record(store, "outcome-latest", "2026-01-07T02:00:00+00:00", {
      event_type: "outcome",
      subject_id: "outcome-a",
    });
    const report = store.completedTasks("2026-01-01", "2026-01-31", "UTC") as {
      total_tasks: number;
      rows: Array<{ completion_event_ids: string[]; representative_event_id: string }>;
    };
    assert.equal(report.total_tasks, 1);
    assert.equal(report.rows[0]?.representative_event_id, "outcome-latest");
    assert.deepEqual(report.rows[0]?.completion_event_ids, ["outcome-first", "outcome-latest"]);
  });
});

test("excludes corrected, forgotten, and stale completions without resurrection", () => {
  withStore((store) => {
    const original = record(store, "moved", "2025-12-31T00:00:00+00:00");
    const corrected = store.correct(String(original.id), "moved to 2026", ["synthetic:corrected"], TIME);
    const latest = store.correct(corrected.id, "moved again", ["synthetic:latest"], "2026-01-02T00:00:00+00:00");
    const report = store.completedTasks("2026-01-01", "2026-01-31", "UTC") as {
      rows: Array<{ representative_event_id: string; task_key: string }>;
    };
    assert.deepEqual(report.rows.map((row) => ({
      representative_event_id: row.representative_event_id,
      task_key: row.task_key,
    })), [{ representative_event_id: latest.id, task_key: "original_event_id:moved" }]);
    store.forget(latest.id);
    const afterForget = store.completedTasks("2025-01-01", "2026-12-31", "UTC") as {
      total_tasks: number;
    };
    assert.equal(afterForget.total_tasks, 0);
  });
});

test("uses the requested timezone and rejects invalid completed-task arguments", () => {
  withStore((store) => {
    record(store, "boundary", "2025-12-31T15:30:00+00:00");
    const tokyo = store.completedTasks("2026-01-01", "2026-01-01", "Asia/Tokyo") as {
      total_tasks: number;
    };
    const utc = store.completedTasks("2026-01-01", "2026-01-01", "UTC") as {
      total_tasks: number;
    };
    assert.equal(tokyo.total_tasks, 1);
    assert.equal(utc.total_tasks, 0);
    for (const [start, end, zone] of [
      ["2026-02-30", "2026-03-01", "UTC"],
      ["2026-03-02", "2026-03-01", "UTC"],
      ["2026-03-01", "2026-03-01", "Not/AZone"],
      ["2026-03-01", "2026-03-01", "/etc/passwd"],
      ["2026-03-01", "2026-03-01", "../UTC"],
      ["2026-03-01", "2026-03-01", ""],
    ]) assert.throws(() => store.completedTasks(start, end, zone), ValidationError);
  });
});

test("completed-task pages are stable and the CLI is unbounded", () => {
  withStore((store) => {
    for (let index = 0; index < 105; index += 1) {
      const hours = String(Math.floor(index / 60)).padStart(2, "0");
      const minutes = String(index % 60).padStart(2, "0");
      record(store, `task-${String(index).padStart(3, "0")}`, `2026-01-01T${hours}:${minutes}:00+00:00`);
    }
    const first = store.completedTasks("2026-01-01", "2026-01-01", "UTC", { limit: 100 }) as {
      has_more: boolean;
      next_offset: number;
      rows: Array<{ representative_event_id: string }>;
      source_snapshot_digest: string;
    };
    const second = store.completedTasks("2026-01-01", "2026-01-01", "UTC", {
      offset: first.next_offset,
      limit: 100,
      snapshot_digest: first.source_snapshot_digest,
    }) as { has_more: boolean; rows: Array<{ representative_event_id: string }> };
    assert.equal(first.has_more, true);
    assert.equal(second.has_more, false);
    assert.equal(new Set([...first.rows, ...second.rows].map((row) => row.representative_event_id)).size, 105);
    const cli = spawnSync(process.execPath, [
      CLI,
      "--root",
      store.root,
      "tasks",
      "--start",
      "2026-01-01",
      "--end",
      "2026-01-01",
      "--timezone",
      "UTC",
    ], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal((JSON.parse(cli.stdout) as { returned_count: number }).returned_count, 105);
    assert.throws(() => store.completedTasks("2026-01-01", "2026-01-02", "UTC", {
      offset: 100,
      limit: 100,
      snapshot_digest: first.source_snapshot_digest,
    }), ValidationError);
  });
});
