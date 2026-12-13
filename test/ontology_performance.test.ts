import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Store } from "../src/secretary_memory.js";

const EVENT_COUNT = 5_000;
const TIME = "2026-12-12T00:00:00+00:00";

function events(): string {
  return Array.from({ length: EVENT_COUNT }, (_value, index) => {
    return JSON.stringify({
      schema_version: 1,
      id: `performance-${index}`,
      operation: "remember",
      content: `performance event ${index}`,
      event_type: "note",
      memory_candidate: "episodic",
      kind: "fact",
      source_refs: ["fixture:performance"],
      occurred_at: TIME,
      derived_from: [],
      status: "observed",
      created_at: TIME,
    });
  }).join("\n") + "\n";
}

test("refreshes a 5000-event ontology projection within five seconds", () => {
  const root = mkdtempSync(join(tmpdir(), "secretary-memory-ontology-performance-"));
  try {
    const store = new Store(root);
    writeFileSync(store.eventsPath, events(), "utf8");

    const status = store.status();
    assert.equal(status.event_count, EVENT_COUNT);
    assert.equal(status.current_event_count, EVENT_COUNT);

    const startedAt = performance.now();
    const result = store.refreshOntology();
    const elapsedMilliseconds = performance.now() - startedAt;

    assert.equal(result.source_count, EVENT_COUNT);
    assert.equal(result.refreshed, true);
    assert.ok(elapsedMilliseconds < 5_000, `ontology refresh took ${elapsedMilliseconds}ms`);
    assert.ok(existsSync(join(root, ".ontology", "current.sqlite")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
