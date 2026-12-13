import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Store } from "../src/secretary_memory.js";

const TIME = "2026-01-01T00:00:00+00:00";

type Event = Record<string, unknown> & { id: string };

function withStore(callback: (store: Store) => void): void {
  const root = mkdtempSync(join(tmpdir(), "secretary-memory-ontology-"));
  try {
    callback(new Store(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function remember(store: Store, id: string, content: string, changes: Record<string, unknown> = {}): Event {
  return store.remember({
    id,
    content,
    event_type: "task",
    source_refs: [`synthetic:${id}`],
    occurred_at: TIME,
    ...changes,
  }) as Event;
}

test("recall related includes more than one hundred same-subject records and excludes stale dependents", () => {
  withStore((store) => {
    for (let index = 0; index < 150; index += 1) {
      remember(store, `event-${index}`, `item ${index} project-${index}`, { subject_id: "task-many" });
    }
    const many = store.recallRelated("project-149", 100) as {
      retrieval_mode: string;
      completeness: { related_total: number; truncated: boolean };
      events: Array<Event>;
    };
    assert.equal(many.retrieval_mode, "ontology_local");
    assert.equal(many.completeness.related_total, 150);
    assert.equal(many.completeness.truncated, true);
    assert.ok(many.events.some((event) => event.content === "item 149 project-149"));

    const root = remember(store, "root", "original", { subject_id: "task-correct" });
    remember(store, "derived", "old evidence", {
      kind: "observation",
      derived_from: [root.id],
      subject_id: "task-correct",
    });
    const replacement = store.correct(root.id, "replacement", ["synthetic:replacement"], TIME) as Event;
    const corrected = store.recallRelated("task-correct") as { events: Event[] };
    assert.deepEqual(corrected.events.map((event) => event.id), [replacement.id]);
    store.forget(replacement.id);
    assert.deepEqual((store.recallRelated("task-correct") as { events: Event[] }).events, []);
  });
});

test("related lookup follows pending subject evidence but does not include unrelated decisions", () => {
  withStore((store) => {
    const pending = remember(store, "old-pending", "payroll scope pending", {
      subject_id: "task-payroll-scope",
      memory_candidate: "working",
      status: "pending",
    });
    const later = remember(store, "later-work", "later activity verified the selected route", {
      subject_id: "task-later-activity",
      derived_from: [pending.id],
    });
    const decision = remember(store, "final-decision", "select route B because later work verified it", {
      event_type: "decision",
      subject_id: "task-payroll-scope",
      memory_candidate: "working",
      status: "in_progress",
      derived_from: [pending.id, later.id],
    });
    remember(store, "distractor", "select route B because unrelated work verified it", {
      event_type: "decision",
      subject_id: "task-unrelated",
    });
    const related = store.recallRelated("task-payroll-scope") as { events: Event[] };
    const events = new Map(related.events.map((event) => [event.id, event]));
    assert.deepEqual(new Set(events.keys()), new Set([pending.id, later.id, decision.id]));
    assert.equal(events.get(decision.id)?.status, "in_progress");
    assert.equal(events.has("distractor"), false);
  });
});

test("ontology-disabled related lookup falls back without preventing ledger writes", () => {
  withStore((store) => {
    remember(store, "root", "project alpha", { subject_id: "task-alpha" });
    const previous = process.env.SECRETARY_ONTOLOGY_ENABLED;
    process.env.SECRETARY_ONTOLOGY_ENABLED = "0";
    try {
      const disabled = store.recallRelated("alpha") as { retrieval_mode: string };
      assert.equal(disabled.retrieval_mode, "exact_ledger_fallback");
    } finally {
      if (previous === undefined) delete process.env.SECRETARY_ONTOLOGY_ENABLED;
      else process.env.SECRETARY_ONTOLOGY_ENABLED = previous;
    }
    remember(store, "after", "ledger still writes", { subject_id: "task-alpha" });
    assert.equal((store.recall("writes") as { events: Event[] }).events[0]?.id, "after");
  });
});

test("related lookup scopes relative evidence to its recorded project", () => {
  withStore((store) => {
    const projectA = "/workspace/project-a";
    remember(store, "relative-root", "relative anchor", {
      source_refs: ["README.md"],
      pilot_metadata: { project: projectA },
    });
    remember(store, "relative-peer", "same project", {
      source_refs: ["README.md"],
      pilot_metadata: { project: projectA },
    });
    remember(store, "relative-absolute", "absolute form", {
      source_refs: [`${projectA}/README.md`],
      pilot_metadata: { project: "/workspace/project-b" },
    });
    remember(store, "relative-other", "other project", {
      source_refs: ["README.md"],
      pilot_metadata: { project: "/workspace/project-b" },
    });
    const related = store.recallRelated("relative anchor") as { events: Event[] };
    assert.deepEqual(
      new Set(related.events.map((event) => event.id)),
      new Set(["relative-root", "relative-peer", "relative-absolute"]),
    );
  });
});

test("token and sentence related lookups mark only matching seeds", () => {
  withStore((store) => {
    const root = remember(store, "root", "alpha beta root", { subject_id: "task-token" });
    remember(store, "peer", "same subject peer", { subject_id: "task-token" });
    remember(store, "child", "derived child", { derived_from: [root.id] });
    remember(store, "distractor", "alpha only", { subject_id: "task-other" });
    const token = store.recallRelated("alpha beta gamma") as {
      events: Array<Event & { matched_terms?: string[] }>;
      retrieval_mode: string;
      seed_event_ids: string[];
    };
    const tokenEvents = new Map(token.events.map((event) => [event.id, event]));
    assert.equal(token.retrieval_mode, "ontology_local_token_ranked");
    assert.deepEqual(token.seed_event_ids, [root.id]);
    assert.deepEqual(tokenEvents.get(root.id)?.matched_terms, ["alpha", "beta"]);
    assert.equal(tokenEvents.get("peer")?.matched_terms, undefined);

    const sentenceRoot = remember(store, "sentence-root", "秘書 スキル 本番 切り替え 未確認", {
      subject_id: "task-sentence",
    });
    remember(store, "sentence-peer", "same subject peer", { subject_id: "task-sentence" });
    const sentence = store.recallRelated("秘書スキルの切り替えで何が未確認だった") as {
      events: Array<Event & { matched_terms?: string[] }>;
      seed_event_ids: string[];
    };
    const sentenceEvents = new Map(sentence.events.map((event) => [event.id, event]));
    assert.deepEqual(sentence.seed_event_ids, [sentenceRoot.id]);
    assert.deepEqual(sentenceEvents.get(sentenceRoot.id)?.matched_terms, ["秘書", "スキル", "未確認"]);
    assert.equal(sentenceEvents.get("sentence-peer")?.matched_terms, undefined);
  });
});

test("ontology-disabled exact subjects return only the current correction", () => {
  withStore((store) => {
    const original = remember(store, "original", "old field marker", { subject_id: "task-exact-subject" });
    const current = store.correct(original.id, "current field marker", ["synthetic:current"], TIME) as Event;
    const previous = process.env.SECRETARY_ONTOLOGY_ENABLED;
    process.env.SECRETARY_ONTOLOGY_ENABLED = "0";
    try {
      const fallback = store.recallRelated("task-exact-subject") as {
        events: Event[];
        retrieval_mode: string;
        completeness: { source: string };
      };
      assert.equal(fallback.retrieval_mode, "exact_ledger_fallback");
      assert.equal(fallback.completeness.source, "exact_ledger");
      assert.deepEqual(fallback.events.map((event) => event.id), [current.id]);
    } finally {
      if (previous === undefined) delete process.env.SECRETARY_ONTOLOGY_ENABLED;
      else process.env.SECRETARY_ONTOLOGY_ENABLED = previous;
    }
  });
});

test("related lookup retries when a correction changes the final snapshot", () => {
  withStore((store) => {
    remember(store, "root", "old related content", { subject_id: "task-concurrent" });
    const original = store.finalOntologyEvents.bind(store);
    let corrected = false;
    store.finalOntologyEvents = (digest, selected, reasons) => {
      if (!corrected) {
        corrected = true;
        store.correct("root", "new related content", ["synthetic:new"], TIME);
      }
      return original(digest, selected, reasons);
    };
    const result = store.recallRelated("task-concurrent") as { events: Event[] };
    assert.equal(result.events[0]?.content, "new related content");
  });
});
