import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  ConflictError,
  LogIntegrityError,
  ManualViewDriftError,
  Store,
  UnsafePathError,
  ValidationError,
  withDirectoryLock,
} from "../src/secretary_memory.js";

const TIME = "2026-09-02T12:00:00+00:00";
const CLI = resolve("dist/src/cli.js");
type Event = Record<string, unknown> & { id: string; derived_from?: string[] };
type PortStore = Store & {
  correct(targetId: string, content: string, sourceRefs: string[], occurredAt: string): Event;
  forget(targetId: string): Event;
  recall(query?: string, limit?: number): Record<string, unknown>;
  completedTasks(
    start: string,
    end: string,
    timezone?: string,
    options?: Record<string, unknown>,
  ): Record<string, unknown>;
};

function portStore(store: Store): PortStore {
  return store as PortStore;
}

function withRoot(callback: (root: string, store: Store) => void): void {
  const root = mkdtempSync(join(tmpdir(), "secretary-memory-test-"));
  try {
    callback(root, new Store(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function remember(store: Store, changes: Record<string, unknown> = {}): Event {
  return store.remember({
    content: "Alice called",
    event_type: "note",
    source_refs: ["source-1"],
    occurred_at: TIME,
    ...changes,
  }) as Event;
}

test("persists a remembered event across reloads with a managed projection", () => {
  withRoot((root, store) => {
    const event = remember(store, {
      id: "event-1",
      memory_candidate: "working",
      status: "in_progress",
      subject_id: "task-1",
    });
    const status = new Store(root).status();
    const view = readFileSync(join(root, "MEMORY.md"), "utf8");

    assert.equal(status.event_count, 1);
    assert.equal(status.current_event_count, 1);
    assert.equal(status.working_memory_status, "managed");
    assert.match(view, new RegExp(String(event.id)));
    assert.match(view, /^<!-- secretary-memory projection sha256:[0-9a-f]{64} -->$/m);
  });
});

test("rejects timezone-less times, invalid IDs, oversized Unicode content, refs, and statuses", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    const source = remember(store, { id: "validation-source" });
    assert.throws(() => remember(store, { occurred_at: "2026-09-02T12:00:00" }), ValidationError);
    assert.throws(() => remember(store, { id: "invalid id" }), ValidationError);
    assert.throws(() => remember(store, { content: "" }), ValidationError);
    assert.throws(() => remember(store, { event_type: "" }), ValidationError);
    assert.throws(() => remember(store, { source_refs: [""] }), ValidationError);
    assert.throws(() => port.correct(source.id, "", ["source-2"], TIME), ValidationError);
    assert.throws(() => port.correct(source.id, "corrected", [""], TIME), ValidationError);
    assert.throws(() => remember(store, { content: "あ".repeat(8_000) + "😀" }), ValidationError);
    assert.throws(() => remember(store, { source_refs: Array.from({ length: 33 }, () => "source") }), ValidationError);
    assert.throws(() => remember(store, { status: "unknown" }), ValidationError);
  });
});

test("rejects empty IDs and invalid dependency values", () => {
  withRoot((_root, store) => {
    assert.throws(() => remember(store, { id: "" }), ValidationError);
    assert.throws(() => remember(store, { derived_from: "" }), ValidationError);
    assert.throws(() => remember(store, { derived_from: false }), ValidationError);
  });
});

test("requires provenance for observation and reflection records", () => {
  withRoot((_root, store) => {
    assert.throws(() => remember(store, { kind: "observation" }), ValidationError);
    assert.throws(() => remember(store, { kind: "reflection" }), ValidationError);

    const source = remember(store, { id: "source" });
    const observed = remember(store, {
      id: "observed",
      kind: "observation",
      derived_from: [source.id],
    });
    assert.equal(observed.derived_from?.[0], "source");
  });
});

test("rejects an unknown derived source without changing the ledger or projection", () => {
  withRoot((_root, store) => {
    assert.throws(() => remember(store, {
      id: "unknown-derived-source",
      derived_from: ["missing-source"],
    }), ValidationError);
    assert.equal(store.status().event_count, 0);
    assert.equal(store.status().working_memory_status, "missing");
  });
});

test("keeps a non-observed open record until a completion closes its subject", () => {
  withRoot((_root, store) => {
    remember(store, { id: "working", subject_id: "task-a", status: "in_progress" });
    remember(store, { id: "observed", subject_id: "task-a", status: "observed" });
    assert.match(readFileSync(store.memoryPath, "utf8"), /Alice called/);

    remember(store, { id: "completed", subject_id: "task-a", status: "completed" });
    assert.doesNotMatch(readFileSync(store.memoryPath, "utf8"), /Alice called/);
  });
});

test("does not reopen completed work when a later observed event has the same subject", () => {
  withRoot((_root, store) => {
    remember(store, { id: "working-order", subject_id: "task-order", status: "in_progress" });
    remember(store, { id: "completed-order", subject_id: "task-order", status: "completed" });
    remember(store, { id: "observed-order", subject_id: "task-order", status: "observed" });
    const readable = store as unknown as { readEvents(): Parameters<typeof store.openEvents>[0] };
    assert.deepEqual(store.openEvents(readable.readEvents()), []);
  });
});

test("recovers a correction after its projection write fails", () => {
  withRoot((root, store) => {
    const source = remember(store, {
      id: "projection-source",
      content: "old working content",
      memory_candidate: "working",
      status: "in_progress",
    });
    const writable = store as unknown as { writeView(events: Event[]): void };
    const writeView = writable.writeView.bind(store);
    writable.writeView = () => {
      throw new Error("synthetic projection failure");
    };
    assert.throws(() => portStore(store).correct(source.id, "new working content", ["source-2"], TIME));
    const reopened = new Store(root).recall() as { events: Event[]; working_memory: unknown; working_memory_status: string };
    assert.equal(reopened.working_memory_status, "stale");
    assert.equal(reopened.working_memory, null);
    assert.equal(reopened.events[0]?.content, "new working content");
    const recovered = new Store(root);
    const recoveredWritable = recovered as unknown as { writeView(events: Event[]): void };
    recoveredWritable.writeView = writeView;
    recovered.regenerate();
    assert.match(String(recovered.recall().working_memory), /new working content/);
  });
});

test("is idempotent for the same remember event and rejects a changed duplicate", () => {
  withRoot((_root, store) => {
    const first = remember(store, { id: "stable-id" });
    assert.deepEqual(remember(store, { id: "stable-id" }), first);
    assert.throws(() => remember(store, { id: "stable-id", content: "different" }), ConflictError);
  });
});

test("does not append when the generated projection was manually changed until regeneration", () => {
  withRoot((_root, store) => {
    remember(store, { id: "first" });
    writeFileSync(store.memoryPath, "manual edit", "utf8");
    assert.throws(() => remember(store, { id: "blocked" }), ManualViewDriftError);
    assert.equal(store.status().event_count, 1);
    assert.deepEqual(store.regenerate(), { regenerated: true, view_path: store.memoryPath });
    remember(store, { id: "allowed" });
    assert.equal(store.status().event_count, 2);
  });
});

test("fails closed for a truncated ledger", () => {
  withRoot((_root, store) => {
    writeFileSync(store.eventsPath, '{"broken":', "utf8");
    assert.throws(() => store.status(), LogIntegrityError);
  });
});

test("treats an existing empty events log as an empty ledger", () => {
  withRoot((_root, store) => {
    writeFileSync(store.eventsPath, "");
    assert.equal(store.status().event_count, 0);
  });
});

test("reports a managed projection changed outside the ledger as stale", () => {
  withRoot((_root, store) => {
    remember(store, { id: "status-stale" });
    const managed = readFileSync(store.memoryPath);
    const body = Buffer.concat([managed.subarray(managed.indexOf(10) + 1), Buffer.from("changed\n")]);
    const digest = createHash("sha256").update(body).digest("hex");
    writeFileSync(store.memoryPath, `<!-- secretary-memory projection sha256:${digest} -->\n`);
    writeFileSync(store.memoryPath, body, { flag: "a" });

    assert.equal(store.status().working_memory_status, "stale");
  });
});

test("reads status without creating a lock in a read-only existing root", () => {
  const root = mkdtempSync(join(tmpdir(), "secretary-memory-readonly-status-"));
  try {
    const store = new Store(root);
    remember(store, { id: "readonly-status" });
    const before = readdirSync(root).sort();
    chmodSync(root, 0o500);

    assert.equal(new Store(root).status().event_count, 1);
    assert.deepEqual(readdirSync(root).sort(), before);
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("retries status once when a writer lock appears after a successful read", () => {
  withRoot((root, store) => {
    const originalPath = store.lockPath;
    const appearedPath = join(root, ".appeared.lock");
    mkdirSync(appearedPath);
    let pathReads = 0;
    let statusReads = 0;
    const originalStatusLocked = (store as unknown as { statusLocked(): Record<string, unknown> }).statusLocked;
    Object.defineProperty(store, "lockPath", {
      configurable: true,
      get: () => {
        pathReads += 1;
        return pathReads === 2 ? appearedPath : originalPath;
      },
    });
    (store as unknown as { statusLocked(): Record<string, unknown> }).statusLocked = () => {
      statusReads += 1;
      return originalStatusLocked.call(store);
    };
    try {
      assert.equal(store.status().event_count, 0);
      assert.equal(statusReads, 2);
    } finally {
      Object.defineProperty(store, "lockPath", { configurable: true, value: originalPath });
    }
  });
});

test("rejects invalid UTF-8 bytes in the events log before JSON replay", () => {
  for (const bytes of [Buffer.from([0xff, 10]), Buffer.from([0xe3, 0x81, 10]), Buffer.from([0xed, 0xa0, 0x80, 10])]) {
    withRoot((_root, store) => {
      writeFileSync(store.eventsPath, bytes);
      assert.throws(
        () => store.status(),
        (error: unknown) => error instanceof LogIntegrityError && error.message === "events log is not valid UTF-8",
      );
    });
  }
});

test("does not redirect a write after the root is replaced", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-replaced-root-"));
  try {
    const root = join(parent, "root");
    const store = new Store(root);
    const original = join(parent, "original");
    const outside = join(parent, "outside");
    mkdirSync(outside);
    rmSync(root, { recursive: true });
    mkdirSync(original);
    symlinkSync(outside, root, "dir");
    assert.throws(() => remember(store, { id: "must-not-escape" }), UnsafePathError);
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("rejects a symlink root without writing to its target", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-symlink-"));
  try {
    const target = join(parent, "target");
    const link = join(parent, "link");
    mkdirSync(target);
    symlinkSync(target, link, "dir");
    assert.throws(() => new Store(link), UnsafePathError);
    assert.deepEqual(readdirSync(target), []);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("does not follow an events log symlink when appending", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-events-link-"));
  try {
    const root = join(parent, "root");
    const target = join(parent, "target.jsonl");
    const store = new Store(root);
    writeFileSync(target, "outside\n");
    symlinkSync(target, store.eventsPath);
    assert.throws(() => remember(store, { id: "must-not-follow-events-link" }), UnsafePathError);
    assert.equal(readFileSync(target, "utf8"), "outside\n");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("status CLI does not create a missing root", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-"));
  try {
    const root = join(parent, "missing");
    const output = execFileSync(process.execPath, [CLI, "--root", root, "status"], { encoding: "utf8" });
    const status = JSON.parse(output) as Record<string, unknown>;
    assert.equal(status.root, root);
    assert.equal(status.event_count, 0);
    assert.equal(status.working_memory_status, "missing");
    assert.throws(() => readFileSync(root));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("CLI rejects extra arguments before init, status, and ontology operations", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-extra-"));
  try {
    for (const args of [
      ["init", "--regenerate", "extra"],
      ["status", "extra"],
      ["ontology-refresh", "extra"],
      ["ontology-export", "extra"],
    ]) {
      const root = join(parent, args[0] as string);
      const result = spawnSync(process.execPath, [CLI, "--root", root, ...args], { encoding: "utf8" });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /ValidationError/);
      assert.equal(existsSync(root), false);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("CLI help lists the supported commands, their arguments, and shared settings", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-help-"));
  try {
    const root = join(parent, "root");
    const expected = new Map<string, string[]>([
      ["init", ["--regenerate"]],
      ["status", []],
      ["remember", ["--file"]],
      ["correct", ["--file"]],
      ["forget", ["target_id"]],
      ["recall", ["--limit", "query"]],
      ["recall-related", ["--limit", "query"]],
      ["ontology-refresh", []],
      ["ontology-export", []],
      ["tasks", ["--start", "--end", "--timezone"]],
      ["serve", []],
      ["setup", ["--review-dir", "--target-project", "--existing-claude-settings", "--existing-codex-hooks"]],
      ["pilot", ["--destination"]],
    ]);
    for (const args of [[], ["--help"], ["-h"]]) {
      const result = spawnSync(process.execPath, [CLI, "--root", root, ...args], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      for (const [command, argumentsValue] of expected) {
        assert.match(result.stdout, new RegExp(`\\b${command}\\b`));
        for (const argument of argumentsValue) {
          assert.match(result.stdout, new RegExp(argument.replace(/[-]/g, "\\$&")));
        }
      }
      assert.match(result.stdout, /--root/);
      assert.match(result.stdout, /SECRETARY_MEMORY_DIR/);
      assert.match(result.stdout, /SECRETARY_ONTOLOGY_ENABLED/);
      assert.match(result.stdout, /SECRETARY_MEMORY_CHILD/);
      assert.match(result.stdout, /Built-in children need no setting/);
      assert.match(result.stdout, /Set to 1 for external child conversations/);
      assert.match(result.stdout, /If hooks are disabled, built-in children are not blocked/);
      assert.match(result.stdout, /SECRETARY_MEMORY_DEBUG/);
    }
    for (const command of expected.keys()) {
      const result = spawnSync(process.execPath, [CLI, "--root", root, command, "--help"], { encoding: "utf8" });
      assert.equal(result.status, 0, `${command}: ${result.stderr}`);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /SECRETARY_MEMORY_DIR/);
    }
    const query = spawnSync(process.execPath, [CLI, "--root", root, "recall", "--", "--help"], {
      encoding: "utf8",
    });
    assert.equal(query.status, 0, query.stderr);
    assert.equal(query.stderr, "");
    assert.doesNotMatch(query.stdout, /SECRETARY_MEMORY_DIR/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("CLI version reads the package version and unknown commands explain how to get help", () => {
  const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version?: unknown };
  assert.equal(typeof manifest.version, "string");
  const version = spawnSync(process.execPath, [CLI, "--version"], { encoding: "utf8" });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stderr, "");
  assert.equal(version.stdout, `${manifest.version}\n`);

  const unknown = spawnSync(process.execPath, [CLI, "not-a-command"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /not-a-command/);
  assert.match(unknown.stderr, /secretary-memory --help/);
  assert.doesNotMatch(unknown.stderr, /TypeScript migration/);
});

test("CLI formats unexpected write errors without an installed path", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-unexpected-error-"));
  try {
    const root = join(parent, "root");
    const input = "{\"target_id\":\"x\"}";
    const result = spawnSync(process.execPath, [CLI, "--root", root, "correct"], {
      encoding: "utf8",
      input,
    });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.split("\n").filter(Boolean).length, 1);
    assert.deepEqual(JSON.parse(result.stderr), {
      error: "Error",
      message: "missing write input key: content",
    });
    assert.doesNotMatch(result.stderr, /^(at |file:\/\/)/mu);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("CLI identifies missing and unexpected write input keys", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-write-keys-"));
  try {
    const root = join(parent, "root");
    const cases = [
      ["correct", { target_id: "x", source_refs: ["test"], occurred_at: TIME }, "missing write input key: content"],
      ["correct", {
        target_id: "x",
        content: "replacement",
        source_refs: ["test"],
        occurred_at: TIME,
        unknown: true,
      }, "unexpected write input key: unknown"],
      ["remember", { content: "event", event_type: "note", occurred_at: TIME }, "missing write input key: source_refs"],
      ["remember", {
        content: "event",
        event_type: "note",
        source_refs: ["test"],
        occurred_at: TIME,
        unknown: true,
      }, "unexpected write input key: unknown"],
    ] as const;
    for (const [command, input, message] of cases) {
      const result = spawnSync(process.execPath, [CLI, "--root", root, command], {
        encoding: "utf8",
        input: JSON.stringify(input),
      });
      assert.equal(result.status, 1, result.stderr);
      assert.deepEqual(JSON.parse(result.stderr), { error: "Error", message });
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("CLI emits a stack trace only when debug is enabled", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-debug-"));
  try {
    const result = spawnSync(process.execPath, [CLI, "--root", join(parent, "root"), "correct"], {
      encoding: "utf8",
      input: "{\"target_id\":\"x\"}",
      env: { ...process.env, SECRETARY_MEMORY_DEBUG: "1" },
    });
    const lines = result.stderr.split("\n").filter(Boolean);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(lines[0] as string), {
      error: "Error",
      message: "missing write input key: content",
    });
    assert.ok(lines.slice(1).some((line) => line.startsWith("Error: missing write input key: content")));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("remember CLI consumes JSON from --file and leaves one compact JSONL event", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-"));
  try {
    const root = join(parent, "root");
    const input = join(parent, "event.json");
    writeFileSync(input, JSON.stringify({
      content: "CLI event",
      event_type: "note",
      source_refs: ["fixture"],
      occurred_at: TIME,
      id: "cli-event",
    }));
    const output = execFileSync(
      process.execPath,
      [CLI, "--root", root, "remember", "--file", input],
      { encoding: "utf8" },
    );
    assert.equal((JSON.parse(output) as Record<string, unknown>).id, "cli-event");
    assert.equal(readFileSync(join(root, "events.jsonl"), "utf8")
      .replace(/"created_at":"[^"]+"/, '"created_at":"<generated>"'),
      [
        '{"content":"CLI event","created_at":"<generated>","derived_from":[],',
        '"event_type":"note","id":"cli-event","kind":"fact",',
        '"memory_candidate":"episodic","occurred_at":"2026-09-02T12:00:00+00:00",',
        '"operation":"remember","schema_version":1,"source_refs":["fixture"],',
        '"status":"observed"}\n',
      ].join(""),
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("sets the events log permissions to 0600 when appending", () => {
  withRoot((_root, store) => {
    remember(store, { id: "before-permission-event" });
    chmodSync(store.eventsPath, 0o644);
    remember(store, { id: "permission-event" });
    assert.equal(statSync(store.eventsPath).mode & 0o777, 0o600);
  });
});

test("store initialization preserves existing directory modes", () => {
  const root = mkdtempSync(join(tmpdir(), "secretary-memory-existing-modes-"));
  try {
    mkdirSync(join(root, "sources"));
    chmodSync(root, 0o755);
    chmodSync(join(root, "sources"), 0o755);
    remember(new Store(root), { id: "mode-preserved" });
    assert.equal(statSync(root).mode & 0o777, 0o755);
    assert.equal(statSync(join(root, "sources")).mode & 0o777, 0o755);
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent CLI writers preserve each distinct event", async () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-lock-"));
  try {
    const root = join(parent, "root");
    const inputs = Array.from({ length: 8 }, (_, index) => {
      const input = join(parent, `event-${index}.json`);
      writeFileSync(input, JSON.stringify({
        content: `entry ${index}`,
        event_type: "note",
        source_refs: [`source-${index}`],
        occurred_at: TIME,
        id: `event-${index}`,
      }));
      return input;
    });
    const results = await Promise.all(inputs.map((input) => {
      return new Promise<{ code: number; stderr: string }>((done) => {
        const child = spawn(process.execPath, [CLI, "--root", root, "remember", "--file", input]);
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on("exit", (code) => done({ code: code ?? 1, stderr }));
      });
    }));
    assert.deepEqual(results.map((result) => result.code), Array.from({ length: 8 }, () => 0),
      results.map((result) => result.stderr).filter(Boolean).join("\n"));
    const ledger = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n");
    assert.equal(ledger.length, 8);
    assert.equal(new Store(root).status().current_event_count, 8);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("reclaims a lock directory whose recorded owner no longer exists", () => {
  withRoot((_root, store) => {
    mkdirSync(store.lockPath);
    writeFileSync(join(store.lockPath, "pid"), "99999999\n", "utf8");
    const startedAt = Date.now();
    remember(store, { id: "after-stale-lock" });
    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(store.status().event_count, 1);
    assert.equal(existsSync(store.lockPath), false);
  });
});

test("reclaims an old lock with an empty pid", () => {
  withRoot((_root, store) => {
    mkdirSync(store.lockPath);
    writeFileSync(join(store.lockPath, "pid"), "", "utf8");
    utimesSync(store.lockPath, new Date(0), new Date(0));
    const startedAt = Date.now();
    const result = withDirectoryLock(store.lockPath, () => new Error("timed out"), () => "acquired");
    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(result, "acquired");
    assert.equal(existsSync(store.lockPath), false);
  });
});

test("reclaims an old lock without a pid file", () => {
  withRoot((_root, store) => {
    mkdirSync(store.lockPath);
    utimesSync(store.lockPath, new Date(0), new Date(0));
    const startedAt = Date.now();
    const result = withDirectoryLock(store.lockPath, () => new Error("timed out"), () => "acquired");
    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(result, "acquired");
    assert.equal(existsSync(store.lockPath), false);
  });
});

test("waits before reclaiming a new lock with an empty pid", () => {
  withRoot((_root, store) => {
    mkdirSync(store.lockPath);
    writeFileSync(join(store.lockPath, "pid"), "", "utf8");
    const startedAt = Date.now();
    const result = withDirectoryLock(store.lockPath, () => new Error("timed out"), () => "acquired");
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 1_500);
    assert.ok(elapsed < 10_000);
    assert.equal(result, "acquired");
    assert.equal(existsSync(store.lockPath), false);
  });
});

test("concurrent CLI writers reclaim one dead owner lock without losing events", async () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-stale-lock-"));
  try {
    const root = join(parent, "root");
    const store = new Store(root);
    mkdirSync(store.lockPath);
    writeFileSync(join(store.lockPath, "pid"), "99999999\n", "utf8");
    const inputs = Array.from({ length: 8 }, (_, index) => {
      const input = join(parent, `stale-event-${index}.json`);
      writeFileSync(input, JSON.stringify({
        content: `stale entry ${index}`,
        event_type: "note",
        source_refs: [`stale-source-${index}`],
        occurred_at: TIME,
        id: `stale-event-${index}`,
      }));
      return input;
    });
    const results = await Promise.all(inputs.map((input) => new Promise<{ code: number; stderr: string }>((done) => {
      const child = spawn(process.execPath, [CLI, "--root", root, "remember", "--file", input]);
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("exit", (code) => done({ code: code ?? 1, stderr }));
    })));
    assert.deepEqual(results.map((result) => result.code), Array.from({ length: 8 }, () => 0),
      results.map((result) => result.stderr).filter(Boolean).join("\n"));
    assert.equal(readFileSync(store.eventsPath, "utf8").trim().split("\n").length, 8);
    assert.equal(new Store(root).status().current_event_count, 8);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("rejects stored records with an unknown dependency", () => {
  withRoot((_root, store) => {
    const event = {
      schema_version: 1,
      id: "derived",
      operation: "remember",
      content: "x",
      event_type: "note",
      memory_candidate: "episodic",
      kind: "observation",
      source_refs: ["x"],
      occurred_at: TIME,
      derived_from: ["missing"],
      status: "observed",
      created_at: TIME,
    };
    writeFileSync(store.eventsPath, `${JSON.stringify(event)}\n`);
    assert.throws(() => store.status(), LogIntegrityError);
  });
});

test("validates metadata and truncates the generated projection", () => {
  withRoot((_root, store) => {
    assert.throws(() => remember(store, { pilot_metadata: [] }), ValidationError);
    assert.throws(() => remember(store, { pilot_metadata: { text: "あ".repeat(667) } }), ValidationError);
    for (let index = 0; index < 20; index += 1) {
      remember(store, {
        id: `long-${index}`,
        subject_id: `subject-${index}`,
        status: "open",
        content: "あ".repeat(2_000),
      });
    }
    const view = readFileSync(store.memoryPath);
    assert.ok(view.length <= 12_000);
    assert.match(view.toString("utf8"), /older open working entries are not shown/);
  });
});

test("returns only current source events", () => {
  withRoot((_root, store) => {
    const event = remember(store, { id: "source" });
    assert.equal(store.currentEvent(event.id)?.id, event.id);
    assert.equal(store.currentEvent("missing"), undefined);
  });
});

test("correction and forgetting invalidate dependent records without rewriting the ledger", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    const root = remember(store, { id: "root", content: "old fact" });
    remember(store, {
      id: "child",
      content: "derived fact",
      kind: "observation",
      derived_from: [root.id],
    });
    const corrected = port.correct(root.id, "new fact", ["source-2"], TIME);
    const recalled = port.recall() as { events: Event[]; working_memory: string };

    assert.equal(corrected.operation, "correct");
    assert.equal(corrected.supersedes, root.id);
    assert.deepEqual(recalled.events.map((event) => event.id), [corrected.id]);
    assert.doesNotMatch(recalled.working_memory, /old fact|derived fact/);
    assert.equal(store.status().stale_event_count, 1);

    const forgotten = remember(store, { id: "forgotten", content: "forget me" });
    const control = port.forget(forgotten.id);
    assert.equal(control.operation, "forget");
    assert.deepEqual((port.recall("forget me") as { events: Event[] }).events, []);
  });
});

test("rejects stale correction targets but records repeated forget controls", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    const source = remember(store, { id: "source" });
    const replacement = port.correct(source.id, "replacement", ["source-2"], TIME);

    assert.throws(() => port.correct(source.id, "again", ["source-3"], TIME), ValidationError);
    assert.throws(() => port.forget("missing"), ValidationError);
    assert.equal(port.forget(replacement.id).operation, "forget");
    assert.equal(port.forget(replacement.id).operation, "forget");
  });
});

test("recall keeps exact matching separate from ranked tokens and hides observations only for blank queries", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    remember(store, {
      id: "first",
      content: "stable exact phrase first",
      memory_candidate: "working",
      status: "in_progress",
    });
    remember(store, { id: "second", content: "stable exact phrase second" });
    remember(store, { id: "observation", content: "visible observation", event_type: "tool_observation" });
    remember(store, { id: "japanese", content: "秘書 スキル 本番 切り替え 未確認" });

    const exact = port.recall("exact phrase") as { events: Event[]; retrieval_mode: string };
    const blank = port.recall() as { events: Event[]; excluded_observations: number; working_memory: string };
    const script = port.recall("秘書スキルの切り替えで何が未確認だった") as {
      events: Array<Event & { matched_terms?: string[] }>;
      retrieval_mode: string;
    };

    assert.deepEqual(exact.events.map((event) => event.id), ["first", "second"]);
    assert.equal(exact.retrieval_mode, "exact_ledger");
    assert.equal(blank.excluded_observations, 1);
    assert.ok(blank.working_memory.includes("stable exact phrase first"));
    assert.equal(script.retrieval_mode, "token_ranked_ledger");
    assert.deepEqual(script.events[0]?.matched_terms, ["秘書", "スキル", "未確認"]);
  });
});

test("recall keeps a full script query in exact mode", () => {
  withRoot((_root, store) => {
    remember(store, { id: "exact-script", content: "秘書スキル未確認の記録" });

    const exact = store.recall("秘書スキル未確認") as { events: Event[]; retrieval_mode: string };

    assert.equal(exact.retrieval_mode, "exact_ledger");
    assert.deepEqual(exact.events.map((event) => event.id), ["exact-script"]);
    assert.equal("matched_terms" in exact.events[0]!, false);
  });
});

test("recall does not split whitespace query terms by script", () => {
  withRoot((_root, store) => {
    remember(store, { id: "separate-script", content: "秘書 スキル" });

    const ranked = store.recall("秘書スキル 確認済み") as { events: Event[]; retrieval_mode: string };

    assert.equal(ranked.retrieval_mode, "token_ranked_ledger");
    assert.deepEqual(ranked.events, []);
  });
});

test("projection uses the current subject status regardless of the record candidate", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    remember(store, {
      id: "working-start",
      content: "working then done",
      subject_id: "done-subject",
      memory_candidate: "working",
      status: "in_progress",
    });
    remember(store, {
      id: "done-elsewhere",
      content: "completed elsewhere",
      subject_id: "done-subject",
      memory_candidate: "episodic",
      status: "completed",
    });
    const corrected = remember(store, {
      id: "corrected-open",
      content: "corrected open",
      subject_id: "corrected-subject",
      memory_candidate: "semantic",
      status: "open",
    });
    const replacement = port.correct(corrected.id, "current corrected open", ["source-current"], TIME);
    const forgotten = remember(store, {
      id: "forgotten-open",
      content: "forgotten open",
      subject_id: "forgotten-subject",
      memory_candidate: "working",
      status: "active",
    });
    port.forget(forgotten.id);

    const view = String((store.recall() as { working_memory: string }).working_memory);
    assert.doesNotMatch(view, /working then done|completed elsewhere|forgotten open/);
    assert.match(view, /current corrected open/);
    assert.match(view, new RegExp(replacement.id));
    assert.doesNotMatch(view, new RegExp(corrected.id));
  });
});

test("legacy pins do not change replayed recall status or projection", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-legacy-pin-"));
  try {
    const baselineRoot = join(parent, "baseline");
    const legacyRoot = join(parent, "legacy");
    const baseline = new Store(baselineRoot);
    const legacy = new Store(legacyRoot);
    const event = {
      id: "open",
      content: "open work",
      event_type: "task",
      memory_candidate: "working",
      status: "pending",
      subject_id: "task-open",
      source_refs: ["synthetic:legacy"],
      occurred_at: TIME,
    };
    baseline.remember(event);
    writeFileSync(legacy.eventsPath, `${readFileSync(baseline.eventsPath, "utf8")}${JSON.stringify({
      schema_version: 1,
      id: "legacy-pin",
      operation: "pin",
      target_id: "open",
      occurred_at: TIME,
    })}\n`);
    baseline.regenerate();
    legacy.regenerate();

    const baselineStatus = baseline.status();
    const legacyStatus = legacy.status();
    assert.deepEqual(baseline.recall("open"), legacy.recall("open"));
    assert.equal(baselineStatus.event_count, legacyStatus.event_count);
    assert.equal(baselineStatus.current_event_count, legacyStatus.current_event_count);
    assert.equal(readFileSync(baseline.memoryPath, "utf8"), readFileSync(legacy.memoryPath, "utf8"));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("replay accepts a legacy pin without changing replacement and forget state", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    const root = remember(store, { id: "root" });
    remember(store, {
      id: "child",
      kind: "observation",
      derived_from: [root.id],
    });
    const replacement = port.correct(root.id, "replacement", ["source-2"], TIME);
    writeFileSync(store.eventsPath, `${readFileSync(store.eventsPath, "utf8")}${JSON.stringify({
      schema_version: 1,
      id: "legacy-pin",
      operation: "pin",
      target_id: root.id,
      occurred_at: TIME,
    })}\n`);
    port.forget(replacement.id);

    const internal = store as unknown as {
      readEvents(): Event[];
      state(events: Event[]): {
        currentIds: Set<string>;
        supersededIds: Set<string>;
        forgottenIds: Set<string>;
        staleIds: Set<string>;
      };
    };
    const state = internal.state(internal.readEvents());
    assert.deepEqual(state.currentIds, new Set());
    assert.deepEqual(state.supersededIds, new Set([root.id]));
    assert.deepEqual(state.forgottenIds, new Set([replacement.id]));
    assert.deepEqual(state.staleIds, new Set(["child"]));
  });
});

test("replay rejects invalid dependencies and control targets in stored events", () => {
  withRoot((_root, store) => {
    const event = (id: string, changes: Record<string, unknown> = {}): Record<string, unknown> => ({
      schema_version: 1,
      id,
      operation: "remember",
      content: "stored event",
      event_type: "note",
      memory_candidate: "episodic",
      kind: "fact",
      source_refs: ["synthetic:replay"],
      derived_from: [],
      occurred_at: TIME,
      created_at: TIME,
      status: "observed",
      ...changes,
    });
    const cases = [
      [
        event("root"),
        event("replacement", { operation: "correct", supersedes: "root" }),
        event("stale-child", { kind: "observation", derived_from: ["root"] }),
      ],
      [event("root"), event("bad-correction", { operation: "correct", supersedes: "missing" })],
      [{ schema_version: 1, id: "bad-forget", operation: "forget", target_id: "missing", occurred_at: TIME }],
      [{ schema_version: 1, id: "bad-pin", operation: "pin", target_id: "missing", occurred_at: TIME }],
      [{ schema_version: 1, id: "pin-without-target", operation: "pin", occurred_at: TIME }],
    ];
    for (const events of cases) {
      writeFileSync(store.eventsPath, `${events.map((item) => JSON.stringify(item)).join("\n")}\n`);
      assert.throws(() => store.status(), LogIntegrityError);
    }
  });
});

test("recall rejects invalid limits without changing the ledger", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    remember(store, { id: "source" });
    for (const limit of [0, 101, -1, "one"] as const) {
      assert.throws(() => port.recall("source", limit as never), ValidationError);
    }
    assert.equal(store.status().event_count, 1);
  });
});

test("completed tasks use the requested timezone and reject stale pagination snapshots", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    remember(store, {
      id: "utc-boundary",
      content: "UTC boundary",
      event_type: "task_completed",
      status: "observed",
      occurred_at: "2026-03-07T15:30:00+00:00",
      subject_id: "boundary-task",
    });
    remember(store, {
      id: "new-york-boundary",
      content: "New York boundary",
      event_type: "task",
      status: "completed",
      occurred_at: "2026-03-08T05:30:00+00:00",
      subject_id: "new-york-task",
    });

    const utc = port.completedTasks("2026-03-08", "2026-03-08", "UTC") as { total_tasks: number };
    const tokyo = port.completedTasks("2026-03-08", "2026-03-08", "Asia/Tokyo") as { total_tasks: number };
    const first = port.completedTasks("2026-03-08", "2026-03-08", "Asia/Tokyo", { limit: 1 }) as {
      source_snapshot_digest: string;
      has_more: boolean;
    };

    assert.equal(utc.total_tasks, 1);
    assert.equal(tokyo.total_tasks, 2);
    assert.equal(first.has_more, true);
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-08", "Asia/Tokyo", {
      offset: 1,
      snapshot_digest: "0".repeat(64),
    }), ValidationError);
  });
});

test("completed tasks paginate 101 current completions and validate direct-call arguments", () => {
  withRoot((_root, store) => {
    const port = portStore(store);
    for (let index = 0; index < 101; index += 1) {
      remember(store, {
        id: `page-${index}`,
        content: `completion ${index}`,
        event_type: "task",
        status: "completed",
        occurred_at: "2026-03-08T12:00:00+00:00",
        subject_id: `subject-${index}`,
      });
    }

    const first = port.completedTasks("2026-03-08", "2026-03-08", "UTC", { limit: 100 }) as {
      has_more: boolean;
      returned_count: number;
      rows: Event[];
      source_snapshot_digest: string;
    };
    const second = port.completedTasks("2026-03-08", "2026-03-08", "UTC", {
      offset: 100,
      limit: 100,
      snapshot_digest: first.source_snapshot_digest,
    }) as { has_more: boolean; returned_count: number; rows: Event[] };

    assert.equal(first.returned_count, 100);
    assert.equal(first.has_more, true);
    assert.equal(second.returned_count, 1);
    assert.equal(second.has_more, false);
    assert.equal(new Set([...first.rows, ...second.rows].map((row) => row.task_key)).size, 101);
    remember(store, {
      id: "changed-snapshot",
      content: "changed snapshot",
      event_type: "task",
      status: "completed",
      occurred_at: "2026-03-08T12:00:00+00:00",
      subject_id: "changed-snapshot",
    });
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-08", "UTC", {
      offset: 100,
      limit: 100,
      snapshot_digest: first.source_snapshot_digest,
    }), ValidationError);
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-08", "UTC", { offset: 1 }), ValidationError);
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-08", "UTC", { limit: 0 }), ValidationError);
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-08", "UTC", { limit: 101 }), ValidationError);
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-08", "UTC", { offset: -1 }), ValidationError);
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-07", "UTC"), ValidationError);
    assert.throws(() => port.completedTasks("2026-03-08", "2026-03-08", "Unknown/Zone"), ValidationError);
  });
});

test("CLI returns exit code one for malformed remember input and leaves no ledger", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-cli-invalid-input-"));
  try {
    const root = join(parent, "root");
    const input = JSON.stringify({
      content: "missing source refs",
      event_type: "note",
      occurred_at: TIME,
      id: "missing-source-refs",
    });
    const result = spawnSync(process.execPath, [CLI, "--root", root, "remember", "--file", "-"], {
      encoding: "utf8",
      input,
    });

    assert.equal(result.status, 1);
    assert.equal(existsSync(join(root, "events.jsonl")), false);
    assert.equal(existsSync(join(root, "MEMORY.md")), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("correction preserves inherited metadata unless replacement metadata is supplied", () => {
  withRoot((_root, store) => {
    const port = portStore(store) as PortStore & {
      correct(
        targetId: string,
        content: string,
        sourceRefs: string[],
        occurredAt: string,
        pilotMetadata?: Record<string, unknown>,
      ): Event;
    };
    const source = remember(store, {
      id: "metadata-source",
      pilot_metadata: { client: "fixture", qualifying: true },
    });
    const inherited = port.correct(source.id, "inherited", ["source-2"], TIME);
    const replaced = port.correct(inherited.id, "replaced", ["source-3"], TIME, { client: "replacement" });

    assert.deepEqual(inherited.pilot_metadata, { client: "fixture", qualifying: true });
    assert.deepEqual(replaced.pilot_metadata, { client: "replacement" });
  });
});

test("uses HOME for the default root and rejects a file at sources", () => {
  const home = mkdtempSync(join(tmpdir(), "secretary-memory-home-"));
  const invalid = mkdtempSync(join(tmpdir(), "secretary-memory-invalid-sources-"));
  try {
    const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete environment.SECRETARY_MEMORY_DIR;
    const result = spawnSync(process.execPath, [CLI, "status"], {
      encoding: "utf8",
      env: environment,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).root, join(home, ".secretary-memory"));
    writeFileSync(join(invalid, "sources"), "not a directory", "utf8");
    assert.throws(() => new Store(invalid), UnsafePathError);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(invalid, { recursive: true, force: true });
  }
});

test("replays Unicode line separators and fails closed for duplicate log IDs", () => {
  withRoot((_root, store) => {
    const original = remember(store, {
      id: "unicode-separators",
      content: "before\u2028between\u2029after",
    });
    remember(store, { id: "following", content: "normal following record" });
    assert.deepEqual(
      (new Store(store.root).recall().events as Event[]).map((event) => event.id),
      ["unicode-separators", "following"],
    );
    assert.equal(original.content, "before\u2028between\u2029after");
    const raw = readFileSync(store.eventsPath, "utf8");
    writeFileSync(store.eventsPath, `${raw}${raw}`, "utf8");
    assert.throws(() => new Store(store.root).recall(), LogIntegrityError);
  });
});

test("correction stales transitive dependents and forgetting excludes derived events", () => {
  withRoot((_root, store) => {
    const root = remember(store, { id: "root", content: "old fact" });
    const observation = remember(store, {
      id: "observation",
      content: "derived observation",
      kind: "observation",
      derived_from: [root.id],
    });
    remember(store, {
      id: "reflection",
      content: "derived reflection",
      kind: "reflection",
      derived_from: [observation.id],
    });
    const corrected = portStore(store).correct(root.id, "new fact", ["source-2"], TIME);
    const recalled = store.recall() as { events: Event[]; working_memory: string };
    assert.deepEqual(recalled.events.map((event) => event.id), [corrected.id]);
    assert.doesNotMatch(recalled.working_memory, /old fact|derived observation|derived reflection/);
    assert.equal(store.status().stale_event_count, 2);

    const forgotten = remember(store, { id: "forgotten-root" });
    remember(store, {
      id: "forgotten-child",
      content: "derived child",
      kind: "observation",
      derived_from: [forgotten.id],
    });
    portStore(store).forget(forgotten.id);
    assert.doesNotMatch((store.recall() as { working_memory: string }).working_memory, /derived child/);
    assert.equal(store.status().stale_event_count, 3);
  });
});

test("ranks token and script-token recalls, excluding corrected and forgotten records", () => {
  withRoot((_root, store) => {
    const original = remember(store, { id: "original", content: "alpha beta retained" });
    const replacement = portStore(store).correct(original.id, "alpha beta current", ["source-current"], TIME);
    const forgotten = remember(store, { id: "forgotten", content: "alpha beta forgotten" });
    portStore(store).forget(forgotten.id);
    remember(store, { id: "fewer", content: "秘書 スキル 未確認" });
    remember(store, { id: "more", content: "秘書 スキル 本番 切り替え 未確認" });
    const token = store.recall("alpha beta missing") as { events: Event[]; retrieval_mode: string };
    const script = store.recall("秘書スキルの切り替えで何が未確認だった") as { events: Event[] };
    assert.equal(token.retrieval_mode, "token_ranked_ledger");
    assert.deepEqual(token.events.map((event) => event.id), [replacement.id]);
    assert.deepEqual(script.events.map((event) => event.id), ["more", "fewer"]);
  });
});

test("summary truncation preserves metadata and emits an ellipsis", () => {
  withRoot((_root, store) => {
    const event = remember(store, { id: "truncate", content: "x".repeat(100), subject_id: "subject" });
    const summary = (store as unknown as { eventSummary(event: Event, limit: number): string })
      .eventSummary(event, 100);
    assert.match(summary, /\[truncate\].*subject=subject.*candidate=episodic status=observed.*…/);
    assert.ok(Buffer.byteLength(summary, "utf8") <= 100);
  });
});

test("status preserves an existing empty root, modes, and child files", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-status-modes-"));
  const root = join(parent, "root");
  try {
    mkdirSync(root, { mode: 0o755 });
    chmodSync(root, 0o755);
    const empty = spawnSync(process.execPath, [CLI, "--root", root, "status"], { encoding: "utf8" });
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(statSync(root).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(root), []);
    const store = new Store(root);
    remember(store, { id: "initialized" });
    writeFileSync(join(root, "sources", "keep.txt"), "keep", "utf8");
    chmodSync(root, 0o755);
    chmodSync(join(root, "sources"), 0o755);
    const before = readFileSync(join(root, "sources", "keep.txt"), "utf8");
    const status = spawnSync(process.execPath, [CLI, "--root", root, "status"], { encoding: "utf8" });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(statSync(root).mode & 0o777, 0o755);
    assert.equal(statSync(join(root, "sources")).mode & 0o777, 0o755);
    assert.equal(readFileSync(join(root, "sources", "keep.txt"), "utf8"), before);
  } finally {
    chmodSync(root, 0o700);
    rmSync(parent, { recursive: true, force: true });
  }
});

test("rejects posixrules and Factory timezones instead of treating them as UTC", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-zone-rejection-"));
  try {
    for (const timezone of ["posixrules", "Factory"]) {
      const result = spawnSync(process.execPath, [
        CLI,
        "--root",
        join(parent, timezone),
        "tasks",
        "--start",
        "2026-09-02",
        "--end",
        "2026-09-02",
        "--timezone",
        timezone,
      ], { encoding: "utf8" });
      assert.equal(result.status, 2, timezone);
      assert.match(result.stderr, /timezone must be a valid IANA timezone/);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("source lines do not exceed 120 characters", () => {
  for (const name of readdirSync("src")) {
    if (!name.endsWith(".ts")) continue;
    const path = join("src", name);
    const lines = readFileSync(path, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      assert.ok(line.length <= 120, `${path}:${index + 1} is ${line.length} characters`);
    }
  }
});
