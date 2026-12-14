import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import nodeTest from "node:test";

import { failed, Pilot, success } from "../src/secretary_hooks.js";
import { sourceKey } from "../src/secretary_ontology.js";
import { createPilot } from "../src/pilot_config.js";
import { pythonAvailable, pythonUnavailableReason } from "./python_available.js";

const PYTHON = resolve("secretary_memory.py");
const TYPESCRIPT = resolve("dist/src/cli.js");
const PYTHON_HOOKS = resolve("secretary_hooks.py");
const TYPESCRIPT_HOOKS = resolve("dist/src/hooks_cli.js");
const TIME = "2026-09-02T12:00:00+00:00";

function test(name: string, callback: () => void | Promise<void>): void {
  nodeTest(name, { skip: pythonAvailable ? false : pythonUnavailableReason }, callback);
}

type Operation = {
  args: string[];
  input?: Record<string, unknown>;
  compareOutput?: boolean;
};

const MAX_CONTENT = "あ".repeat(7_999) + "😀";

const timeValues = [
  "2026-12-11T07:18:19Z",
  "2026-12-11T07:18:19.0Z",
  "2026-12-11T07:18:19.1Z",
  "2026-12-11T07:18:19.12Z",
  "2026-12-11T07:18:19.123Z",
  "2026-12-11T07:18:19.1234Z",
  "2026-12-11T07:18:19.12345Z",
  "2026-12-11T07:18:19.123456Z",
  "2026-12-11T07:18:19.1234567Z",
  "2026-12-11T07:18:19.12345678Z",
  "2026-12-11T07:18:19.123456789Z",
  "2026-12-11T07:18:19+09:00",
  "2026-12-11T07:18:19+0900",
  "2026-12-11T07:18:19+09",
  "2026-12-11T07:18:19-00:00",
  "2026-12-11T07:18:19+09:30:45",
  "2026-12-11T07:18:19+09:30:45.5",
  "2026-12-11T07:18:19+09:30:00.5",
  "2026-12-11T07:18:19+09:30:45.123456789",
  "2026-12-11T07:18:19-00:00:00.5",
  "2026-12-11 07:18:19+09:00",
  "2026-12-11X07:18:19+09:00",
  "2026-12-11T07:18+09:00",
  "20261211T071819+0900",
  "2026-12-11",
  "2026-12-11T07:18:19",
  "2026-02-30T07:18:19+00:00",
  "2026-12-11T24:00:00+00:00",
  "2026-12-11T07:60:00+00:00",
  "2026-12-11T07:18:60+00:00",
  "",
  " 2026-12-11T07:18:19+00:00",
  "2026-12-11T07:18:19+00:00 ",
  "２０２６-１２-１１T０７:１８:１９+０９:００",
  "2026-12-11t07:18:19+00:00",
  "2026-12-11T07:18:19z",
  "2026-12-11T07:18:19+00:00:00",
  "2026-W50-5T07:18:19+00:00",
  "2026-345T07:18:19+00:00",
  "2026-12-11T07:18:19,5+00:00",
  "2026-12-11T07:18:19.123456789+09:00",
  "2026-12-11T07:18:19.5+00:00",
  "2026-12-11T07:18:19.000000+00:00",
  "2026-12-11T07:18:19.000000000+00:00",
  "2026-12-11T07:18:19+00",
  "2026-12-11T07:18:19-0330",
];

const timeOperations: Operation[] = timeValues.map((occurred_at, index) => ({
  args: ["remember", "--file", "-"],
  input: {
    content: `time case ${index}`,
    event_type: "note",
    source_refs: ["fixture:time"],
    occurred_at,
    id: `time-case-${index}`,
  },
}));

const edgeOperations: Operation[] = [
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "",
      event_type: "note",
      source_refs: ["fixture:empty-content"],
      occurred_at: TIME,
      id: "empty-content",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "empty event type",
      event_type: "",
      source_refs: ["fixture:empty-event-type"],
      occurred_at: TIME,
      id: "empty-event-type",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "empty source reference",
      event_type: "note",
      source_refs: [""],
      occurred_at: TIME,
      id: "empty-source-reference",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "unknown derived source",
      event_type: "note",
      source_refs: ["fixture:unknown-derived"],
      occurred_at: TIME,
      id: "unknown-derived",
      derived_from: ["missing-source"],
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: 1,
      event_type: "note",
      source_refs: "fixture:wrong-refs",
      occurred_at: TIME,
      id: "wrong-types",
      kind: null,
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "null candidate",
      event_type: "note",
      source_refs: ["fixture:null-candidate"],
      occurred_at: TIME,
      id: "null-candidate",
      memory_candidate: null,
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "null status",
      event_type: "note",
      source_refs: ["fixture:null-status"],
      occurred_at: TIME,
      id: "null-status",
      status: null,
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "null subject",
      event_type: "note",
      source_refs: ["fixture:null-subject"],
      occurred_at: TIME,
      id: "null-subject",
      subject_id: null,
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "null metadata",
      event_type: "note",
      source_refs: ["fixture:null-metadata"],
      occurred_at: TIME,
      id: "null-metadata",
      pilot_metadata: null,
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "edge",
      event_type: "note",
      source_refs: [],
      occurred_at: TIME,
      id: "empty-refs",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "\uFEFF",
      event_type: "note",
      source_refs: ["fixture:bom"],
      occurred_at: TIME,
      id: "bom-content",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "\u001C",
      event_type: "note",
      source_refs: ["fixture:control"],
      occurred_at: TIME,
      id: "control-content",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "　",
      event_type: "note",
      source_refs: ["fixture:full-width-space"],
      occurred_at: TIME,
      id: "full-width-space",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "metadata order",
      event_type: "note",
      source_refs: ["fixture:metadata"],
      occurred_at: TIME,
      id: "metadata-order",
      pilot_metadata: { "\u{1F600}": 1, "\uFF00": 2, a: 3 },
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "metadata order",
      event_type: "note",
      source_refs: ["fixture:metadata"],
      occurred_at: TIME,
      id: "metadata-order",
      pilot_metadata: { a: 3, "\uFF00": 2, "\u{1F600}": 1 },
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "metadata too large",
      event_type: "note",
      source_refs: ["fixture:metadata-size"],
      occurred_at: TIME,
      id: "metadata-too-large",
      pilot_metadata: { text: "あ".repeat(667) },
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "unknown key",
      event_type: "note",
      source_refs: ["fixture:unknown-key"],
      occurred_at: TIME,
      id: "unknown-key",
      bogus: 1,
    },
    compareOutput: false,
  },
];

const operations: Operation[] = [
  { args: ["status"] },
  { args: ["init"] },
  { args: ["status"] },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "open work",
      event_type: "note",
      source_refs: ["fixture:open"],
      occurred_at: TIME,
      id: "open-work",
      subject_id: "task-a",
      status: "in_progress",
    },
  },
  ...["a", "B"].map((id): Operation => ({
    args: ["remember", "--file", "-"],
    input: {
      content: `same time ${id}`,
      event_type: "note",
      source_refs: ["fixture:same-time"],
      occurred_at: TIME,
      id,
      subject_id: `same-time-${id}`,
      status: "open",
    },
  })),
  ...["active", "pending", "closed", "archived"].map((status): Operation => ({
    args: ["remember", "--file", "-"],
    input: {
      content: `${status} work`,
      event_type: "note",
      source_refs: [`fixture:${status}`],
      occurred_at: TIME,
      id: `${status}-work`,
      subject_id: `${status}-task`,
      status,
    },
  })),
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "derived observation",
      event_type: "note",
      source_refs: ["fixture:observation"],
      occurred_at: TIME,
      id: "observed-work",
      kind: "observation",
      derived_from: ["open-work"],
      subject_id: "task-a",
      status: "observed",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "derived reflection",
      event_type: "note",
      source_refs: ["fixture:reflection"],
      occurred_at: TIME,
      id: "reflection-work",
      kind: "reflection",
      derived_from: ["open-work"],
      status: "observed",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "closed work",
      event_type: "note",
      source_refs: ["fixture:closed"],
      occurred_at: TIME,
      id: "closed-work",
      subject_id: "task-a",
      status: "completed",
      pilot_metadata: { client: "test", qualifying: true },
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "closed work",
      event_type: "note",
      source_refs: ["fixture:closed"],
      occurred_at: TIME,
      id: "closed-work",
      subject_id: "task-a",
      status: "completed",
      pilot_metadata: { client: "test", qualifying: true },
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "conflicting record",
      event_type: "note",
      source_refs: ["fixture:conflict"],
      occurred_at: TIME,
      id: "closed-work",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "invalid time",
      event_type: "note",
      source_refs: ["fixture:invalid"],
      occurred_at: "2026-09-02T12:00:00",
      id: "invalid-time",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "invalid ID",
      event_type: "note",
      source_refs: ["fixture:invalid-id"],
      occurred_at: TIME,
      id: "invalid id",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: MAX_CONTENT,
      event_type: "note",
      source_refs: ["fixture:max-content"],
      occurred_at: TIME,
      id: "max-content",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: `${MAX_CONTENT}😀`,
      event_type: "note",
      source_refs: ["fixture:too-long-content"],
      occurred_at: TIME,
      id: "too-long-content",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "invalid refs",
      event_type: "note",
      source_refs: Array.from({ length: 33 }, () => "fixture"),
      occurred_at: TIME,
      id: "invalid-refs",
    },
  },
  {
    args: ["remember", "--file", "-"],
    input: {
      content: "invalid status",
      event_type: "note",
      source_refs: ["fixture:status"],
      occurred_at: TIME,
      id: "invalid-status",
      status: "unknown",
    },
  },
  ...timeOperations,
  ...edgeOperations,
];

function normalize(value: string): string {
  return value.replaceAll(/"created_at"\s*:\s*"[^"]+"/g, '"created_at":"<generated>"')
    .replaceAll(/"id"\s*:\s*"[0-9a-f-]{36}"/g, '"id":"<generated>"')
    .replaceAll(/"[0-9a-f-]{36}"/g, '"<generated>"')
    .replaceAll(/"occurred_at"\s*:\s*"20[^"\\]+\+00:00"/g, '"occurred_at":"<generated>"')
    .replaceAll(/"source_snapshot_digest"\s*:\s*"[0-9a-f]{64}"/g, '"source_snapshot_digest":"<generated>"')
    .replaceAll(/secretary-memory-parity-[^/]+\/(python|typescript)/g, "<root>");
}

function normalizeHook(value: string): string {
  return normalize(value)
    .replaceAll(/"at":"[^"]+"/g, '"at":"<generated>"')
    .replaceAll(/req-[a-f0-9]{24}/g, "req-<generated>")
    .replaceAll(/secretary-hooks-parity-[^/]+\/(python|typescript)/g, "<root>");
}

function hookFiles(root: string): Record<string, string> {
  if (!existsSync(root)) {
    return {};
  }
  const paths: Record<string, string> = {};
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith(".lock") || entry.name.includes(".lock.")) {
          continue;
        }
        visit(path, relative);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".lock")) {
          continue;
        }
        paths[relative] = normalizeHook(readFileSync(path, "utf8"));
      }
    }
  };
  visit(root, "");
  return paths;
}

function runHook(
  command: string,
  root: string,
  project: string | undefined,
  client: "claude" | "codex",
  input: string,
  production: boolean,
  environment: NodeJS.ProcessEnv = {},
): { code: number; output: string } {
  const args = command === PYTHON_HOOKS
    ? [PYTHON_HOOKS]
    : [TYPESCRIPT_HOOKS];
  if (production) {
    args.push("--production");
  }
  args.push("--root", root, "--client", client);
  if (project !== undefined) {
    args.push("--project", project);
  }
  args.push("handle");
  try {
    const output = execFileSync(command === PYTHON_HOOKS ? "uv" : process.execPath,
      command === PYTHON_HOOKS ? ["run", "--offline", "--python", "3.14.9", "python", ...args] : args,
      {
        encoding: "utf8",
        env: { ...process.env, ...environment, UV_CACHE_DIR: resolve(".takt/uv-cache") },
        input,
        stdio: ["pipe", "pipe", "pipe"],
      });
    return { code: 0, output };
  } catch (error: unknown) {
    const result = error as { status?: number; stdout?: string; stderr?: string };
    return { code: result.status ?? 1, output: result.stderr ?? result.stdout ?? "" };
  }
}

type HookEvent = Record<string, unknown> | string;

function compareHookSequence(
  name: string,
  events: HookEvent[],
  options: {
    client?: "claude" | "codex";
    production?: boolean;
    explicitProject?: boolean;
    environment?: NodeJS.ProcessEnv;
    setup?: (pythonRoot: string, typescriptRoot: string, project: string) => void;
  } = {},
): void {
  const parent = mkdtempSync(join(tmpdir(), "secretary-hooks-targeted-parity-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const project = join(parent, "project");
    mkdirSync(project);
    options.setup?.(pythonRoot, typescriptRoot, project);
    for (const [index, event] of events.entries()) {
      const payload = typeof event === "string" ? event : JSON.stringify({ cwd: project, ...event });
      const python = runHook(
        PYTHON_HOOKS,
        pythonRoot,
        options.explicitProject === false ? undefined : project,
        options.client ?? "codex",
        payload,
        options.production ?? false,
        options.environment,
      );
      const typescript = runHook(
        TYPESCRIPT_HOOKS,
        typescriptRoot,
        options.explicitProject === false ? undefined : project,
        options.client ?? "codex",
        payload,
        options.production ?? false,
        options.environment,
      );
      assert.equal(typescript.code, python.code, `${name} event ${index} exit code`);
      assert.equal(
        normalizeHook(typescript.output),
        normalizeHook(python.output),
        `${name} event ${index} output`,
      );
      assert.deepEqual(
        hookFiles(typescriptRoot),
        hookFiles(pythonRoot),
        `${name} event ${index} files`,
      );
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

function run(command: string, root: string, operation: Operation): { code: number; output: string } {
  const input = operation.input === undefined ? undefined : JSON.stringify(operation.input);
  try {
    const args = command === PYTHON
      ? [PYTHON, "--root", root, ...operation.args]
      : [TYPESCRIPT, "--root", root, ...operation.args];
    const output = execFileSync(command === PYTHON ? "uv" : process.execPath,
      command === PYTHON ? ["run", "--offline", "--python", "3.14.9", "python", ...args] : args,
      {
        encoding: "utf8",
        env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
        input,
        stdio: ["pipe", "pipe", "pipe"],
      });
    return { code: 0, output };
  } catch (error: unknown) {
    const result = error as { status?: number; stdout?: string; stderr?: string };
    return {
      code: result.status ?? 1,
      output: result.stderr ?? result.stdout ?? "",
    };
  }
}

function runWithEnvironment(
  command: string,
  root: string,
  operation: Operation,
  environment: NodeJS.ProcessEnv,
): { code: number; output: string } {
  const input = operation.input === undefined ? undefined : JSON.stringify(operation.input);
  try {
    const args = command === PYTHON
      ? [PYTHON, "--root", root, ...operation.args]
      : [TYPESCRIPT, "--root", root, ...operation.args];
    const output = execFileSync(command === PYTHON ? "uv" : process.execPath,
      command === PYTHON ? ["run", "--offline", "--python", "3.14.9", "python", ...args] : args,
      {
        encoding: "utf8",
        env: { ...process.env, ...environment, UV_CACHE_DIR: resolve(".takt/uv-cache") },
        input,
        stdio: ["pipe", "pipe", "pipe"],
      });
    return { code: 0, output };
  } catch (error: unknown) {
    const result = error as { status?: number; stdout?: string; stderr?: string };
    return {
      code: result.status ?? 1,
      output: result.stderr ?? result.stdout ?? "",
    };
  }
}

function markProjectionStale(root: string): void {
  const program = [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "connection.execute(\"UPDATE metadata SET value = '2' WHERE key = 'schema_version'\")",
    "connection.commit()",
    "connection.close()",
  ].join("\n");
  execFileSync("uv", [
    "run", "--offline", "--python", "3.14.9", "python", "-c", program,
    join(root, ".ontology", "current.sqlite"),
  ], {
    env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
  });
}

function contents(root: string, name: string): string | null {
  const path = join(root, name);
  return existsSync(path) ? normalize(readFileSync(path, "utf8")) : null;
}

test("Python and TypeScript agree after every supported operation", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    for (const [index, operation] of operations.entries()) {
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code, `operation ${index} exit code`);
      if (operation.compareOutput !== false) {
        assert.equal(normalize(typescript.output), normalize(python.output), `operation ${index} output`);
      }
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"),
        `operation ${index} events.jsonl`);
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"),
        `operation ${index} MEMORY.md`);
      if (index === 0) {
        assert.equal(existsSync(pythonRoot), false, "Python status must not create its root");
        assert.equal(existsSync(typescriptRoot), false, "TypeScript status must not create its root");
      }
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for regeneration, symlinks, projections, and handoff", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-extra-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const remember = (id: string, content = "work"): Operation => ({
      args: ["remember", "--file", "-"],
      input: {
        id,
        content,
        event_type: "note",
        source_refs: ["fixture"],
        occurred_at: TIME,
        subject_id: id,
        status: "open",
      },
    });
    for (const operation of [remember("seed"), { args: ["init", "--regenerate"] }]) {
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code);
      assert.equal(normalize(typescript.output), normalize(python.output));
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"));
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"));
    }
    for (const sourceRef of ["http://[::1", "http://]"]) {
      const badUrl: Operation = {
        args: ["remember", "--file", "-"],
        input: {
          id: `invalid-url-${sourceRef.endsWith("]") ? "closing" : "opening"}`,
          content: "invalid URL projection",
          event_type: "task",
          source_refs: [sourceRef],
          occurred_at: TIME,
        },
      };
      for (const operation of [badUrl, { args: ["ontology-refresh"] }, {
        args: ["recall-related", "invalid URL projection"],
      }]) {
        const python = run(PYTHON, pythonRoot, operation);
        const typescript = run(TYPESCRIPT, typescriptRoot, operation);
        assert.equal(typescript.code, python.code, `invalid URL ${sourceRef} exit code`);
        if (operation.args[0] === "recall-related") {
          assert.equal(normalize(typescript.output), normalize(python.output), `invalid URL ${sourceRef} output`);
        }
      }
    }
    for (let index = 0; index < 51; index += 1) {
      const operation: Operation = {
        args: ["remember", "--file", "-"],
        input: {
          id: `related-limit-${index}`,
          content: `related limit anchor ${index}`,
          event_type: "task",
          source_refs: [`fixture:related-limit-${index}`],
          occurred_at: TIME,
        },
      };
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code, `limit fixture ${index} exit code`);
    }
    const limited = { args: ["recall-related", "related limit anchor", "--limit", "100"] };
    const pythonLimited = run(PYTHON, pythonRoot, limited);
    const typescriptLimited = run(TYPESCRIPT, typescriptRoot, limited);
    assert.equal(typescriptLimited.code, pythonLimited.code, "limited related lookup exit code");
    assert.equal(normalize(typescriptLimited.output), normalize(pythonLimited.output), "limited related lookup output");
    writeFileSync(join(pythonRoot, "MEMORY.md"), "manual");
    writeFileSync(join(typescriptRoot, "MEMORY.md"), "manual");
    for (const operation of [remember("blocked"), { args: ["init", "--regenerate"] }, remember("restored")]) {
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code);
      assert.equal(normalize(typescript.output), normalize(python.output));
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"));
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"));
    }
    const target = join(parent, "target");
    writeFileSync(target, "target");
    const pythonLink = join(parent, "python-link");
    const typescriptLink = join(parent, "typescript-link");
    symlinkSync(target, pythonLink);
    symlinkSync(target, typescriptLink);
    const operation = remember("link");
    const python = run(PYTHON, pythonLink, operation);
    const typescript = run(TYPESCRIPT, typescriptLink, operation);
    assert.equal(typescript.code, python.code);
    assert.equal(normalize(typescript.output), normalize(python.output));
    assert.equal(contents(typescriptLink, "events.jsonl"), contents(pythonLink, "events.jsonl"));
    assert.equal(contents(typescriptLink, "MEMORY.md"), contents(pythonLink, "MEMORY.md"));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for source-key normalization", () => {
  const cases = [
    { event: {}, sourceRef: "/" },
    { event: {}, sourceRef: "//" },
    { event: {}, sourceRef: "///" },
    { event: {}, sourceRef: "//a/.." },
    { event: {}, sourceRef: "/.." },
    { event: {}, sourceRef: "/../a" },
    { event: {}, sourceRef: "//..//a" },
    { event: {}, sourceRef: "/a/../.." },
    { event: { pilot_metadata: { project: "/workspace/project-a" } }, sourceRef: "README.md" },
    { event: { pilot_metadata: { project: "//proj" } }, sourceRef: "a" },
    { event: { pilot_metadata: { project: "/workspace/project-a" } }, sourceRef: "//shared/evidence.md" },
    { event: { pilot_metadata: { project: "/workspace/project-a" } }, sourceRef: "///shared/evidence.md" },
    { event: { pilot_metadata: { project: "/workspace/project-a" } }, sourceRef: "https://example.test/evidence" },
    { event: {}, sourceRef: " https://example.test/evidence" },
    { event: { pilot_metadata: { project: "relative-project" } }, sourceRef: "README.md" },
  ];
  const pythonProgram = [
    "import json, sys",
    "from secretary_ontology import _source_key",
    "cases = json.loads(sys.argv[1])",
    "print(json.dumps([_source_key(case['event'], case['sourceRef']) for case in cases], ensure_ascii=False))",
  ].join("\n");
  for (const item of cases) {
    const python = execFileSync("uv", [
      "run", "--offline", "--python", "3.14.9", "python", "-c", pythonProgram,
      JSON.stringify([item]),
    ], {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    });
    assert.deepEqual(sourceKey(item.event, item.sourceRef) ?? null, JSON.parse(python)[0]);
  }
  for (const sourceRef of ["http://[::1]/x", "//[::1]/x", "//[v1.x]", "http://user@example/x", "a:["]) {
    const python = execFileSync("uv", [
      "run", "--offline", "--python", "3.14.9", "python", "-c", pythonProgram,
      JSON.stringify([{ event: {}, sourceRef }]),
    ], {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    });
    assert.deepEqual(sourceKey({}, sourceRef) ?? null, JSON.parse(python)[0]);
  }
  for (const sourceRef of ["//.[/http/:", "http://[::1", "//[", " //[", "\t//[", "//[x]", "http://[x]", "//[::zzz]", "http://user[foo]@example/x"]) {
    assert.throws(() => execFileSync("uv", [
      "run", "--offline", "--python", "3.14.9", "python", "-c", pythonProgram,
      JSON.stringify([{ event: {}, sourceRef }]),
    ], {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    }));
    assert.throws(() => sourceKey({}, sourceRef));
  }
});

test("Python and TypeScript agree for projected omissions and cross-runtime appends", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-cross-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const input = (id: string, content = "x"): Operation => ({
      args: ["remember", "--file", "-"],
      input: {
        id,
        content,
        event_type: "note",
        source_refs: ["fixture"],
        occurred_at: TIME,
        subject_id: id,
        status: "open",
      },
    });
    for (let index = 0; index < 20; index += 1) {
      const operation = input(`long-${index}`, "あ".repeat(2_000));
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code);
      assert.equal(normalize(typescript.output), normalize(python.output));
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"));
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"));
    }
    for (const root of [pythonRoot, typescriptRoot]) {
      const view = readFileSync(join(root, "MEMORY.md"), "utf8");
      assert.match(view, /older open working entries are not shown/);
      assert.ok(Buffer.byteLength(view, "utf8") <= 12_000);
    }
    for (const [first, second] of [[PYTHON, TYPESCRIPT], [TYPESCRIPT, PYTHON]] as const) {
      const root = join(parent, `${first === PYTHON ? "pt" : "tp"}-root`);
      const expected = join(parent, `${first === PYTHON ? "pt" : "tp"}-expected`);
      const actualFirst = run(first, root, input("first"));
      const expectedFirst = run(second, expected, input("first"));
      assert.equal(actualFirst.code, expectedFirst.code);
      assert.equal(normalize(actualFirst.output), normalize(expectedFirst.output));
      assert.equal(contents(root, "events.jsonl"), contents(expected, "events.jsonl"));
      assert.equal(contents(root, "MEMORY.md"), contents(expected, "MEMORY.md"));
      const actualSecond = run(second, root, input("second"));
      const expectedSecond = run(first, expected, input("second"));
      assert.equal(actualSecond.code, expectedSecond.code);
      assert.equal(normalize(actualSecond.output), normalize(expectedSecond.output));
      assert.equal(contents(root, "events.jsonl"), contents(expected, "events.jsonl"));
      assert.equal(contents(root, "MEMORY.md"), contents(expected, "MEMORY.md"));
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript reject a stale derived source without changing the ledger", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-stale-derived-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const createdAt = "2026-09-02T12:00:00.000000+00:00";
    const fixture = [
      {
        content: "source",
        created_at: createdAt,
        derived_from: [],
        event_type: "note",
        id: "stale-source",
        kind: "fact",
        memory_candidate: "episodic",
        occurred_at: TIME,
        operation: "remember",
        schema_version: 1,
        source_refs: ["fixture:stale"],
        status: "observed",
      },
      {
        id: "forget-source",
        occurred_at: TIME,
        operation: "forget",
        schema_version: 1,
        target_id: "stale-source",
      },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n";
    for (const root of [pythonRoot, typescriptRoot]) {
      mkdirSync(root);
      writeFileSync(join(root, "events.jsonl"), fixture);
    }
    const operation: Operation = {
      args: ["remember", "--file", "-"],
      input: {
        content: "derived from stale source",
        event_type: "note",
        source_refs: ["fixture:stale-child"],
        occurred_at: TIME,
        id: "stale-child",
        derived_from: ["stale-source"],
      },
    };
    const python = run(PYTHON, pythonRoot, operation);
    const typescript = run(TYPESCRIPT, typescriptRoot, operation);
    assert.equal(typescript.code, python.code);
    assert.equal(normalize(typescript.output), normalize(python.output));
    assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"));
    assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript reject a blank ledger line at the same line number", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-blank-line-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    for (const root of [pythonRoot, typescriptRoot]) {
      mkdirSync(root);
      writeFileSync(join(root, "events.jsonl"), "\n");
    }
    const operation: Operation = { args: ["status"] };
    const python = run(PYTHON, pythonRoot, operation);
    const typescript = run(TYPESCRIPT, typescriptRoot, operation);
    assert.equal(typescript.code, python.code);
    assert.equal(normalize(typescript.output), normalize(python.output));
    assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"));
    assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript order same-created-at events by ID", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-tie-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const createdAt = "2026-09-02T12:00:00.000000+00:00";
    const fixture = [
      {
        content: "same time a",
        created_at: createdAt,
        derived_from: [],
        event_type: "note",
        id: "a",
        kind: "fact",
        memory_candidate: "episodic",
        occurred_at: TIME,
        operation: "remember",
        schema_version: 1,
        source_refs: ["fixture:same-time"],
        status: "open",
        subject_id: "same-time-a",
      },
      {
        content: "same time B",
        created_at: createdAt,
        derived_from: [],
        event_type: "note",
        id: "B",
        kind: "fact",
        memory_candidate: "episodic",
        occurred_at: TIME,
        operation: "remember",
        schema_version: 1,
        source_refs: ["fixture:same-time"],
        status: "open",
        subject_id: "same-time-B",
      },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n";
    for (const root of [pythonRoot, typescriptRoot]) {
      mkdirSync(root);
      writeFileSync(join(root, "events.jsonl"), fixture);
    }
    const operation = { args: ["init", "--regenerate"] };
    const python = run(PYTHON, pythonRoot, operation);
    const typescript = run(TYPESCRIPT, typescriptRoot, operation);
    assert.equal(typescript.code, python.code);
    assert.equal(normalize(typescript.output), normalize(python.output));
    assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"));
    assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"));
    const view = readFileSync(join(typescriptRoot, "MEMORY.md"), "utf8");
    assert.ok(view.indexOf("same time a") < view.indexOf("same time B"));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for corrections, forgets, and thirty-one search records", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-search-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const compare = (operation: Operation, name: string): void => {
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code, `${name} exit code`);
      if (operation.compareOutput !== false) {
        assert.equal(normalize(typescript.output), normalize(python.output), `${name} output`);
      }
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"), `${name} events`);
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"), `${name} memory`);
    };
    const records = [
      "Alpha beta deployment", "ALPHA gamma", "東京　全角空白", "秘書 スキル 未確認",
      "tool observation visible", "emoji 😀 note", "id source ref", "alpha.beta@example.com",
      "kana カタカナ", "漢字 記録", "task subject-10", "slash/path:token", "hash#token",
      "dash-token", "under_score", "colon:token", "at@token", "number 12345", "edge [brackets]",
      "regex .* + ?", "leading space", "trailing space", "mixed CASE", "full match phrase",
      "another exact phrase", "observation candidate", "forgotten search value", "corrected search old",
      "corrected search new", "thirty record", "thirty one record",
    ];
    records.forEach((content, index) => {
      compare({
        args: ["remember", "--file", "-"],
        input: {
          content,
          event_type: index === 4 || index === 25 ? "tool_observation" : "note",
          source_refs: [`fixture:search-${index}`],
          occurred_at: TIME,
          id: `search-${index}`,
          subject_id: index === 10 ? "subject-10" : undefined,
        },
      }, `seed ${index}`);
    });
    compare({
      args: ["correct", "--file", "-"],
      compareOutput: false,
      input: {
        target_id: "search-27",
        content: "corrected search replacement",
        source_refs: ["fixture:corrected"],
        occurred_at: TIME,
      },
    }, "correct");
    compare({ args: ["forget", "search-26"] }, "forget");
    compare({ args: ["forget", "search-26"] }, "forget already forgotten");
    compare({ args: ["forget", "missing-target"] }, "forget missing target");
    compare({
      args: ["correct", "--file", "-"],
      input: {
        target_id: "search-27",
        content: "stale replacement",
        source_refs: ["fixture:stale-correction"],
        occurred_at: TIME,
      },
    }, "correct stale target");
    compare({
      args: ["correct", "--file", "-"],
      compareOutput: false,
      input: {
        target_id: "search-1",
        content: "missing source refs",
        occurred_at: TIME,
      },
    }, "correct missing source refs");
    compare({
      args: ["correct", "--file", "-"],
      input: {
        target_id: "search-1",
        content: "invalid source refs",
        source_refs: "fixture:not-an-array",
        occurred_at: TIME,
      },
    }, "correct invalid source refs");
    compare({
      args: ["correct", "--file", "-"],
      input: {
        target_id: "search-1",
        content: "",
        source_refs: ["fixture:empty-correct-content"],
        occurred_at: TIME,
      },
    }, "correct empty content");
    compare({
      args: ["correct", "--file", "-"],
      input: {
        target_id: "search-1",
        content: "empty correct source reference",
        source_refs: [""],
        occurred_at: TIME,
      },
    }, "correct empty source reference");
    compare({
      args: ["correct", "--file", "-"],
      input: {
        target_id: "search-1",
        content: "invalid time",
        source_refs: ["fixture:invalid-time"],
        occurred_at: "2026-09-02T12:00:00",
      },
    }, "correct invalid time");
    const queries = [
      "Alpha", "alpha beta", "ALPHA gamma", "東京", "東京　全角空白", "秘書スキルの未確認", "😀",
      "source", "subject-10", "alpha.beta@example.com", "kana", "カタカナ", "漢字", "slash/path:token",
      "hash#token", "dash-token", "under_score", "colon:token", "at@token", "12345", "[brackets]",
      ".* + ?", " leading", "trailing ", "mixed case", "full match phrase", "another exact phrase",
      "tool observation", "forgotten search", "corrected search", "replacement", "thirty", "不存在", "   ", "　",
      "a".repeat(1_000), "alpha beta missing", "秘書 スキル", "search-1", "fixture:search-1",
    ];
    for (const query of queries) {
      compare({ args: ["recall", query] }, `recall ${JSON.stringify(query)}`);
    }
    for (const limit of ["0", "1", "20", "100", "101", "-1", "not-a-number"]) {
      compare({
        args: ["recall", "alpha", "--limit", limit],
        compareOutput: limit !== "not-a-number",
      }, `recall limit ${limit}`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for supported hook lifecycle inputs", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-hooks-parity-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const project = join(parent, "project");
    mkdirSync(project);
    const compare = (
      name: string,
      client: "claude" | "codex",
      event: Record<string, unknown> | string,
      production = false,
      explicitProject = true,
      environment: NodeJS.ProcessEnv = {},
      setup: ((root: string) => void) | undefined = undefined,
    ): void => {
      const pythonPayload = typeof event === "string"
        ? event
        : JSON.stringify({ cwd: project, ...event });
      const typescriptPayload = typeof event === "string"
        ? event
        : JSON.stringify({ cwd: project, ...event });
      if (setup) {
        setup(pythonRoot);
        setup(typescriptRoot);
      }
      const python = runHook(
        PYTHON_HOOKS,
        pythonRoot,
        explicitProject ? project : undefined,
        client,
        pythonPayload,
        production,
        environment,
      );
      const typescript = runHook(
        TYPESCRIPT_HOOKS,
        typescriptRoot,
        explicitProject ? project : undefined,
        client,
        typescriptPayload,
        production,
        environment,
      );
      assert.equal(typescript.code, python.code, `${name} exit code`);
      assert.equal(normalizeHook(typescript.output), normalizeHook(python.output), `${name} output`);
      assert.deepEqual(hookFiles(typescriptRoot), hookFiles(pythonRoot), `${name} files`);
    };
    for (const client of ["claude", "codex"] as const) {
      compare(`${client} SessionStart`, client, { hook_event_name: "SessionStart", session_id: "s1" });
      compare(`${client} first prompt`, client, {
        hook_event_name: "UserPromptSubmit",
        session_id: "s1",
        turn_id: "t1",
        prompt: "PROMPT-MARKER-MUST-NOT-PERSIST",
      });
      compare(`${client} repeated prompt`, client, {
        hook_event_name: "UserPromptSubmit",
        session_id: "s1",
        turn_id: "t1",
        prompt: "PROMPT-MARKER-MUST-NOT-PERSIST",
      });
      compare(`${client} child prompt`, client, {
        hook_event_name: "UserPromptSubmit",
        session_id: "child",
        agent_id: "child",
        prompt: "PROMPT-MARKER-MUST-NOT-PERSIST",
      });
      compare(`${client} environment child prompt`, client, {
        hook_event_name: "UserPromptSubmit",
        session_id: "environment-child",
        prompt: "PROMPT-MARKER-MUST-NOT-PERSIST",
      }, false, true, { SECRETARY_MEMORY_CHILD: "1" });
      for (const prefix of ["mcp__secretary_memory__", "mcp__secretary-memory__"]) {
        for (const write of ["remember", "correct", "forget"]) {
          compare(`${client} agent child ${prefix}${write}`, client, {
            hook_event_name: "PreToolUse",
            session_id: "child-write",
            agent_id: "child",
            tool_name: `${prefix}${write}`,
          });
          compare(`${client} environment child ${prefix}${write}`, client, {
            hook_event_name: "PreToolUse",
            session_id: "environment-child-write",
            tool_name: `${prefix}${write}`,
          }, false, true, { SECRETARY_MEMORY_CHILD: "1" });
        }
      }
      compare(`${client} PreCompact`, client, { hook_event_name: "PreCompact", session_id: "s1", turn_id: "t1" });
      compare(`${client} SessionEnd`, client, { hook_event_name: "SessionEnd", session_id: "s1", turn_id: "t1" });
      compare(`${client} unknown event`, client, { hook_event_name: "Unknown", session_id: "s1" });
      compare(`${client} malformed input`, client, "not-json PROMPT-MARKER-MUST-NOT-PERSIST");
      compare(`${client} empty input`, client, "");
      compare(`${client} production prompt`, client, {
        hook_event_name: "UserPromptSubmit",
        session_id: "production-session",
        turn_id: "production-turn",
      }, true, false);
      compare(`${client} production SessionStart`, client, {
        hook_event_name: "SessionStart",
        session_id: "production-session",
      }, true, false);
    }
    compare("stale lock", "codex", {
      hook_event_name: "UserPromptSubmit",
      session_id: "stale-lock",
      turn_id: "stale-lock-turn",
    }, false, true, {}, (root) => {
      mkdirSync(`${root}/.secretary-hooks.ts.lock`, { recursive: true });
      writeFileSync(`${root}/.secretary-hooks.ts.lock/pid`, "99999999\n");
    });
    compare("symlinked log", "claude", {
      hook_event_name: "SessionStart",
      session_id: "symlink-log",
    }, false, true, {}, (root) => {
      mkdirSync(root, { recursive: true });
      const target = `${root}-log-target`;
      writeFileSync(target, "unchanged\n");
      rmSync(`${root}/.secretary-hooks.jsonl`, { force: true });
      symlinkSync(target, `${root}/.secretary-hooks.jsonl`);
    });
    compare("production Unicode route", "claude", {
      hook_event_name: "SessionStart",
      session_id: "会話😀",
    }, true, false);
    const scratch = join(parent, "scratch");
    mkdirSync(scratch);
    compare("routed production cwd", "claude", {
      hook_event_name: "UserPromptSubmit",
      session_id: "会話😀",
      turn_id: "route-turn",
      cwd: scratch,
    }, true, false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript continue each other's hook state", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-hooks-handoff-"));
  try {
    const project = join(parent, "project");
    mkdirSync(project);
    const input = JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: "handoff-session",
      turn_id: "handoff-turn",
      cwd: project,
      prompt: "PROMPT-MARKER-MUST-NOT-PERSIST",
    });
    const pythonFirst = join(parent, "python-first");
    const typescriptFirst = join(parent, "typescript-first");
    const pythonThenTypeScript = runHook(PYTHON_HOOKS, pythonFirst, project, "codex", input, false);
    const typeScriptAfterPython = runHook(TYPESCRIPT_HOOKS, pythonFirst, project, "codex", input, false);
    const typeScriptThenPython = runHook(TYPESCRIPT_HOOKS, typescriptFirst, project, "codex", input, false);
    const pythonAfterTypeScript = runHook(PYTHON_HOOKS, typescriptFirst, project, "codex", input, false);
    assert.equal(typeScriptAfterPython.code, pythonThenTypeScript.code);
    assert.equal(normalizeHook(typeScriptAfterPython.output), normalizeHook(pythonThenTypeScript.output));
    assert.equal(pythonAfterTypeScript.code, typeScriptThenPython.code);
    assert.equal(normalizeHook(pythonAfterTypeScript.output), normalizeHook(typeScriptThenPython.output));
    assert.deepEqual(hookFiles(pythonFirst), hookFiles(typescriptFirst));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("TypeScript production hooks continue Python state without lock-name collision", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "secretary-hooks-production-handoff-")));
  try {
    const root = join(parent, "memory");
    const project = join(parent, "project");
    const session = "production-handoff-session";
    const turn = "production-handoff-turn";
    const changed = join(project, "changed.txt");
    mkdirSync(project);
    const invoke = (command: string, event: Record<string, unknown>): { code: number; output: string } => {
      const startedAt = Date.now();
      const result = runHook(command, root, project, "claude", JSON.stringify({ cwd: project, ...event }), true);
      assert.ok(Date.now() - startedAt < 3_000, `${String(event.hook_event_name)} exceeded three seconds`);
      assert.equal(result.code, 0, result.output);
      return result;
    };

    invoke(PYTHON_HOOKS, { hook_event_name: "SessionStart", session_id: session });
    const submitted = invoke(PYTHON_HOOKS, {
      hook_event_name: "UserPromptSubmit",
      session_id: session,
      turn_id: turn,
      prompt: "production handoff prompt",
    });
    const requestId = /request_id=(req-[a-f0-9]+)/u.exec(submitted.output)?.[1];
    assert.ok(requestId);

    const tool = {
      session_id: session,
      turn_id: turn,
      tool_name: "Write",
      tool_use_id: "production-handoff-write",
      tool_input: { file_path: changed },
    };
    invoke(TYPESCRIPT_HOOKS, { hook_event_name: "PreToolUse", ...tool });
    writeFileSync(changed, "changed\n");
    invoke(TYPESCRIPT_HOOKS, { hook_event_name: "PostToolUse", ...tool, success: true });
    invoke(TYPESCRIPT_HOOKS, { hook_event_name: "Stop", session_id: session, turn_id: turn });

    const statePaths = readdirSync(join(root, ".secretary-hooks"))
      .filter((name) => name.endsWith(".state.json"));
    assert.equal(statePaths.length, 1);
    assert.match(readFileSync(join(root, ".secretary-hooks", statePaths[0]), "utf8"), new RegExp(requestId));

    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: {},
      } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
        name: "status",
        arguments: { request_id: requestId },
      } }),
    ].join("\n");
    const startedAt = Date.now();
    const server = spawnSync(process.execPath, [
      TYPESCRIPT_HOOKS,
      "--production",
      "--root",
      root,
      "--client",
      "claude",
      "--project",
      project,
      "serve",
    ], { encoding: "utf8", input: `${input}\n`, timeout: 3_000 });
    assert.ok(Date.now() - startedAt < 3_000, "MCP status exceeded three seconds");
    assert.equal(server.status, 0, server.stderr);
    const response = server.stdout.split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((message) => message.id === 2) as { result?: Record<string, unknown> } | undefined;
    assert.equal(response?.result?.isError, false, server.stdout);
    const structured = response?.result?.structuredContent as { requests?: Array<{ request_id?: string }> };
    assert.ok(structured.requests?.some((request) => request.request_id === requestId));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for production hook guidance order", () => {
  compareHookSequence(
    "production hook guidance",
    [
      { hook_event_name: "SessionStart", session_id: "guidance-session" },
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "guidance-session",
        turn_id: "guidance-turn",
        prompt: "guidance prompt",
      },
    ],
    { production: true, explicitProject: false },
  );
});

test("Python and TypeScript agree for hook operational logs", () => {
  compareHookSequence(
    "hook operational logs",
    [
      { hook_event_name: "SessionStart", session_id: "ログ😀" },
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "ログ😀",
        turn_id: "log-turn",
        prompt: "あ".repeat(129) + "😀",
      },
      { hook_event_name: "PreCompact", session_id: "ログ😀", turn_id: "missing-turn" },
    ],
  );
});

test("Python and TypeScript agree for continuation without a prior request", () => {
  compareHookSequence(
    "continuation without a request",
    [
      {
        hook_event_name: "UserPromptSubmit",
        sessionId: "s2",
        prompt_id: "t3",
        continuation: true,
      },
      {
        hook_event_name: "UserPromptSubmit",
        sessionId: "s3",
        prompt_id: "t4",
        is_continuation: true,
      },
    ],
  );
});

test("Python and TypeScript agree for production state cleanup", () => {
  compareHookSequence(
    "production state cleanup",
    [
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "state-session",
        turn_id: "state-turn",
        prompt: "state prompt",
      },
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "state-session",
        turn_id: "state-turn-2",
        prompt: "state prompt 2",
      },
      {
        hook_event_name: "SessionEnd",
        session_id: "state-session",
        turn_id: "state-turn-2",
      },
    ],
    { production: true, explicitProject: false },
  );
});

test("Python and TypeScript agree when production routing rejects an unsafe project", () => {
  compareHookSequence(
    "production routing validation",
    [{ hook_event_name: "SessionStart", session_id: "unsafe-project", cwd: "/" }],
    { production: true, explicitProject: false },
  );
});

test("Python and TypeScript agree for task reports across date and timezone boundaries", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-tasks-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const compare = (operation: Operation, name: string): void => {
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code, `${name} exit code`);
      assert.equal(normalize(typescript.output), normalize(python.output), `${name} output`);
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"), `${name} events`);
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"), `${name} memory`);
    };
    const completions = [
      ["utc-boundary", "2026-03-07T15:30:00+00:00", "subject-utc"],
      ["new-york-before", "2026-03-08T06:30:00+00:00", "subject-new-york"],
      ["new-york-after", "2026-03-08T07:30:00+00:00", "subject-new-york"],
      ["observed-completion", "2026-03-08T04:30:00+00:00", "subject-observed"],
      ["forgotten-completion", "2026-03-08T12:00:00+00:00", "subject-forgotten"],
      ["outcome-completion", "2026-03-08T10:00:00+00:00", "subject-outcome"],
    ] as const;
    for (const [id, occurredAt, subjectId] of completions) {
      compare({
        args: ["remember", "--file", "-"],
        input: {
          content: `completion ${id}`,
          event_type: id === "observed-completion"
            ? "task_completed"
            : id === "outcome-completion" ? "outcome" : "task",
          status: id === "observed-completion" ? "observed" : "completed",
          source_refs: [`fixture:${id}`],
          occurred_at: occurredAt,
          id,
          subject_id: subjectId,
        },
      }, `seed ${id}`);
    }
    compare({ args: ["forget", "forgotten-completion"] }, "forget completed task");
    for (const [start, end, timezone] of [
      ["2026-03-08", "2026-03-08", "UTC"],
      ["2026-03-08", "2026-03-08", "Asia/Tokyo"],
      ["2026-03-08", "2026-03-08", "America/New_York"],
      ["2026-03-09", "2026-03-09", "UTC"],
      ["bad-date", "2026-03-08", "UTC"],
      ["2026-03-09", "2026-03-08", "UTC"],
      ["2026-03-08", "2026-03-08", "Unknown/Zone"],
    ] as const) {
      compare({ args: ["tasks", "--start", start, "--end", end, "--timezone", timezone] }, `${start} ${timezone}`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree on accepted IANA timezone names", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-zone-parity-"));
  try {
    for (const timezone of ["Asia/Tokyo", "UTC", "Etc/UTC", "GMT", "US/Pacific", "Japan", "EST",
      "America/Argentina/Buenos_Aires", "asia/tokyo", "+09:00", "-0800", "UTC+9", "Z", "../UTC",
      "/etc/passwd", "Asia/Nowhere", "", " UTC", "localtime"]) {
      const operation = { args: ["tasks", "--start", "2026-09-02", "--end", "2026-09-02", "--timezone", timezone] };
      const python = run(PYTHON, join(parent, "python"), operation);
      const typescript = run(TYPESCRIPT, join(parent, "typescript"), operation);
      assert.equal(typescript.code, python.code, timezone);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("TypeScript rejects posixrules and Factory timezones instead of treating them as UTC", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-zone-rejection-"));
  try {
    for (const timezone of ["posixrules", "Factory"]) {
      const result = run(TYPESCRIPT, join(parent, timezone), {
        args: ["tasks", "--start", "2026-09-02", "--end", "2026-09-02", "--timezone", timezone],
      });
      assert.equal(result.code, 2, timezone);
      assert.match(result.output, /timezone must be a valid IANA timezone/);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript stores agree on direct completed-task pagination", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-direct-tasks-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const pythonProgram = [
      "import json, sys",
      "from secretary_memory import Store, ValidationError",
      "store = Store(sys.argv[1])",
      "for index in range(101):",
      "    store.remember("
        + "content=f'completion {index}', event_type='task', "
        + "source_refs=[f'fixture:{index}'], "
        + "occurred_at='2026-03-08T12:00:00+00:00', "
        + "id=f'page-{index}', subject_id=f'subject-{index}', status='completed')",
      "first = store.completed_tasks('2026-03-08', '2026-03-08', 'UTC', limit=100)",
      "second = store.completed_tasks("
        + "'2026-03-08', '2026-03-08', 'UTC', offset=100, limit=100, "
        + "snapshot_digest=first['source_snapshot_digest'])",
      "store.remember("
        + "content='changed', event_type='task', source_refs=['fixture:changed'], "
        + "occurred_at='2026-03-08T12:00:00+00:00', id='changed', "
        + "subject_id='changed', status='completed')",
      "try:",
      "    store.completed_tasks("
        + "'2026-03-08', '2026-03-08', 'UTC', offset=100, limit=100, "
        + "snapshot_digest=first['source_snapshot_digest'])",
      "except ValidationError as error:",
      "    stale = {'name': type(error).__name__, 'message': str(error)}",
      "print(json.dumps([first, second, stale], sort_keys=True))",
    ].join("\n");
    const typescriptProgram = [
      "import { Store } from './dist/src/secretary_memory.js';",
      "const store = new Store(process.argv[1]);",
      "for (let index = 0; index < 101; index += 1) {",
      "  store.remember({ "
        + "content: `completion ${index}`, event_type: 'task', "
        + "source_refs: [`fixture:${index}`], "
        + "occurred_at: '2026-03-08T12:00:00+00:00', id: `page-${index}`, "
        + "subject_id: `subject-${index}`, status: 'completed' });",
      "}",
      "const first = store.completedTasks('2026-03-08', '2026-03-08', 'UTC', { limit: 100 });",
      "const second = store.completedTasks("
        + "'2026-03-08', '2026-03-08', 'UTC', { offset: 100, limit: 100, "
        + "snapshot_digest: first.source_snapshot_digest });",
      "store.remember({ "
        + "content: 'changed', event_type: 'task', source_refs: ['fixture:changed'], "
        + "occurred_at: '2026-03-08T12:00:00+00:00', id: 'changed', "
        + "subject_id: 'changed', status: 'completed' });",
      "let stale;",
      "try {",
      "  store.completedTasks("
        + "'2026-03-08', '2026-03-08', 'UTC', { offset: 100, limit: 100, "
        + "snapshot_digest: first.source_snapshot_digest });",
      "} catch (error) {",
      "  stale = { name: error.constructor.name, message: error.message };",
      "}",
      "console.log(JSON.stringify([first, second, stale]));",
    ].join("\n");
    const python = execFileSync("uv", [
      "run", "--offline", "--python", "3.14.9", "python", "-c", pythonProgram, pythonRoot,
    ], {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    });
    const typescript = execFileSync(process.execPath, [
      "--input-type=module", "-e", typescriptProgram, typescriptRoot,
    ], {
      encoding: "utf8",
    });

    assert.deepEqual(JSON.parse(normalize(typescript)), JSON.parse(normalize(python)));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for casefold, CLI grammar, and correction chains", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-boundaries-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const compare = (operation: Operation, name: string): { python: string; typescript: string } => {
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code, `${name} exit code`);
      if (operation.compareOutput !== false) {
        assert.equal(normalize(typescript.output), normalize(python.output), `${name} output`);
      }
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"), `${name} events`);
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"), `${name} memory`);
      return { python: python.output, typescript: typescript.output };
    };
    compare({
      args: ["remember", "--file=-"],
      input: {
        content: "ﬃ beta completed",
        event_type: "task",
        source_refs: ["fixture:ligature"],
        occurred_at: TIME,
        id: "ligature-task",
        status: "completed",
      },
    }, "ligature seed");
    compare({ args: ["recall", "ffi"] }, "ligature exact");
    compare({ args: ["recall", "ffi beta missing", "--limit=1"] }, "ligature token");
    const first = compare({
      args: ["correct", "--file=-"],
      input: {
        target_id: "ligature-task",
        content: "ﬃ beta corrected",
        source_refs: ["fixture:first-correction"],
        occurred_at: TIME,
      },
    }, "first correction");
    const pythonId = (JSON.parse(first.python) as { id: string }).id;
    const typescriptId = (JSON.parse(first.typescript) as { id: string }).id;
    const secondPython = run(PYTHON, pythonRoot, {
      args: ["correct", "--file=-"],
      input: {
        target_id: pythonId,
        content: "ﬃ beta twice corrected",
        source_refs: ["fixture:second-correction"],
        occurred_at: TIME,
      },
    });
    const secondTypeScript = run(TYPESCRIPT, typescriptRoot, {
      args: ["correct", "--file=-"],
      input: {
        target_id: typescriptId,
        content: "ﬃ beta twice corrected",
        source_refs: ["fixture:second-correction"],
        occurred_at: TIME,
      },
    });
    assert.equal(secondTypeScript.code, secondPython.code, "second correction exit code");
    assert.equal(normalize(secondTypeScript.output), normalize(secondPython.output), "second correction output");
    assert.equal(
      contents(typescriptRoot, "events.jsonl"),
      contents(pythonRoot, "events.jsonl"),
      "second correction events",
    );
    assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"), "second correction memory");
    compare({ args: ["tasks", "--start=2026-09-02", "--end=2026-09-02", "--timezone=UTC"] }, "corrected completion");
    compare({ args: ["tasks", "--start=0000-01-01", "--end=0000-01-01" ] }, "year zero");
    compare({ args: ["recall", "--", "--limit"] }, "double dash query");
    compare({ args: ["recall", "ffi", "--unknown"], compareOutput: false }, "unknown option");
    compare({ args: ["forget", "ligature-task", "extra"], compareOutput: false }, "extra forget argument");
    compare({
      args: ["correct", "--file=-"],
      compareOutput: false,
      input: {
        target_id: typescriptId,
        content: "unexpected key",
        source_refs: ["fixture:unexpected"],
        occurred_at: TIME,
        unexpected: true,
      },
    }, "unexpected correct key");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript stores reject invalid completed-task arguments", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-invalid-tasks-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const pythonProgram = [
      "import json, sys",
      "from secretary_memory import Store",
      "store = Store(sys.argv[1])",
      "def run(**kwargs):",
      "    try:",
      "        store.completed_tasks('2026-03-08', '2026-03-08', 'UTC', **kwargs)",
      "    except Exception as error:",
      "        return {'name': type(error).__name__, 'message': str(error)}",
      "print(json.dumps([run(offset=-1), run(limit=0), run(limit=101), run(snapshot_digest='bad')], sort_keys=True))",
    ].join("\n");
    const typescriptProgram = [
      "import { Store } from './dist/src/secretary_memory.js';",
      "const store = new Store(process.argv[1]);",
      "const run = (options) => {",
      "  try {",
      "    store.completedTasks('2026-03-08', '2026-03-08', 'UTC', options);",
      "  } catch (error) {",
      "    return { name: error.constructor.name, message: error.message };",
      "  }",
      "};",
      "console.log(JSON.stringify([",
      "  run({ offset: -1 }),",
      "  run({ limit: 0 }),",
      "  run({ limit: 101 }),",
      "  run({ snapshot_digest: 'bad' }),",
      "]));",
    ].join("\n");
    const python = execFileSync("uv", [
      "run", "--offline", "--python", "3.14.9", "python", "-c", pythonProgram, pythonRoot,
    ], {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    });
    const typescript = execFileSync(process.execPath, [
      "--input-type=module", "-e", typescriptProgram, typescriptRoot,
    ], {
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(typescript), JSON.parse(python));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for tool-event input tables", () => {
  const gitCommitCommands = [
    "git commit -m 'quoted message'",
    "git\\ commit -m message",
    "git commit -m 'unterminated",
    "git\tcommit -m message",
    "git　commit -m message",
    "git commit -m message; pwd",
    "git commit -m message && pwd",
    "git commit -m message\npwd",
    "git status",
    "x".repeat(4_097),
  ];
  const failurePayloads: Record<string, unknown>[] = [
    { exit_code: true },
    { exit_code: false },
    { exit_code: 1.0 },
    { exit_code: "1" },
    { success: false },
    { tool_response: "exited with code -1" },
    { tool_response: "exit_code: 0" },
  ];
  const workPathPayloads = [
    { tool_name: "Write", tool_input: { file_path: "one.txt" } },
    { tool_name: "Apply_Patch", tool_input: { command: "*** Add File: two.txt\n" } },
    { tool_name: "Apply_Patch", tool_input: { command: "*** Add File: three.txt\r\n" } },
    { tool_name: "Apply_Patch", tool_input: { command: "*** Update File: four.txt\n".repeat(101) } },
  ];
  const events: HookEvent[] = [
    { hook_event_name: "UserPromptSubmit", session_id: "table-session", turn_id: "table-turn" },
    ...gitCommitCommands.map((command, index) => ({
      hook_event_name: "PreToolUse",
      session_id: "table-session",
      turn_id: "table-turn",
      tool_name: "Bash",
      tool_use_id: `git-${index}`,
      tool_input: { command },
    })),
    ...failurePayloads.map((failure, index) => ({
      hook_event_name: "PostToolUseFailure",
      session_id: "table-session",
      turn_id: "table-turn",
      tool_name: "Write",
      tool_use_id: `failure-${index}`,
      tool_input: { file_path: `failure-${index}.txt` },
      ...failure,
    })),
    ...workPathPayloads.map((entry, index) => ({
      hook_event_name: "PreToolUse",
      session_id: "table-session",
      turn_id: "table-turn",
      tool_use_id: `path-${index}`,
      ...entry,
    })),
  ];
  compareHookSequence("tool-event input tables", events);
});

test("Python and TypeScript agree for direct git and outcome classifiers", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-hooks-classifier-parity-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const project = join(parent, "project");
    mkdirSync(project);
    const commands = [
      "git commit -m 'quoted message'",
      "git commit -m 'unterminated",
      "git commit -m x;",
      "git\x0bcommit -m message",
      "git\x0ccommit -m message",
    ];
    const payloads: Record<string, unknown>[] = [
      { exit_code: true },
      { exit_code: false },
      { exit_code: "1" },
      { exit_code: null, exitCode: 1 },
      { tool_response: "exit code ١" },
      { tool_response: "exit code ०" },
      { tool_response: "exit code 𞥑" },
    ];
    const pairs: Array<[string, Record<string, unknown>]> = commands.flatMap((command) => {
      return payloads.map((payload): [string, Record<string, unknown>] => [command, payload]);
    });
    const pythonProgram = [
      "import json, sys",
      "from pathlib import Path",
      "from secretary_hooks import Pilot, _failed, _success",
      "root, project, pairs = sys.argv[1:]",
      "Path(root).mkdir(exist_ok=True)",
      "pilot = Pilot(root, 'codex', project)",
      "print(json.dumps([{'git_commit': pilot._is_git_commit({'command': command}), 'failed': _failed(payload), 'success': _success(payload)} for command, payload in json.loads(pairs)], sort_keys=True))",
    ].join("\n");
    const expected = JSON.parse(execFileSync("uv", [
      "run", "--offline", "--python", "3.14.9", "python", "-c", pythonProgram,
      pythonRoot, project, JSON.stringify(pairs),
    ], {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    })) as Array<{ git_commit: boolean; failed: boolean; success: boolean }>;
    const privatePilot = new Pilot(typescriptRoot, "codex", project) as unknown as {
      isGitCommit(input: Record<string, unknown>): boolean;
    };
    assert.deepEqual(pairs.map(([command, payload]) => ({
      git_commit: privatePilot.isGitCommit({ command }),
      failed: failed(payload),
      success: success(payload),
    })), expected);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript agree for related lookup and ontology CLI commands", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-memory-parity-"));
  try {
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    const operations: Operation[] = [
      {
        args: ["remember", "--file", "-"],
        input: {
          id: "related-root",
          content: "related anchor alpha beta",
          event_type: "task",
          source_refs: ["README.md"],
          occurred_at: TIME,
          subject_id: "task-related",
          pilot_metadata: { project: "/workspace/project-a" },
        },
      },
      {
        args: ["remember", "--file", "-"],
        input: {
          id: "related-peer",
          content: "same subject peer",
          event_type: "observation",
          source_refs: ["/workspace/project-a/README.md"],
          occurred_at: TIME,
          subject_id: "task-related",
        },
      },
      {
        args: ["remember", "--file", "-"],
        input: {
          id: "related-child",
          content: "derived child",
          event_type: "observation",
          source_refs: ["fixture:child"],
          occurred_at: TIME,
          derived_from: ["related-root"],
        },
      },
      { args: ["ontology-refresh"] },
      { args: ["recall-related", "alpha", "--limit", "2"] },
      { args: ["ontology-export"] },
    ];
    for (const [index, operation] of operations.entries()) {
      const python = run(PYTHON, pythonRoot, operation);
      const typescript = run(TYPESCRIPT, typescriptRoot, operation);
      assert.equal(typescript.code, python.code, `operation ${index} exit code`);
      assert.equal(normalize(typescript.output), normalize(python.output), `operation ${index} output`);
      assert.equal(contents(typescriptRoot, "events.jsonl"), contents(pythonRoot, "events.jsonl"));
      assert.equal(contents(typescriptRoot, "MEMORY.md"), contents(pythonRoot, "MEMORY.md"));
    }
    for (const [name, root, expectedCommand, actualCommand] of [
      ["Python projection", pythonRoot, PYTHON, TYPESCRIPT],
      ["TypeScript projection", typescriptRoot, TYPESCRIPT, PYTHON],
    ] as const) {
      const operation = { args: ["recall-related", "alpha", "--limit", "2"] };
      const expected = run(expectedCommand, root, operation);
      const actual = run(actualCommand, root, operation);
      assert.equal(actual.code, expected.code, `${name} cross-runtime read exit code`);
      assert.equal(normalize(actual.output), normalize(expected.output), `${name} cross-runtime read output`);
      assert.equal(JSON.parse(actual.output).retrieval_mode, "ontology_local", `${name} must not fall back`);
    }
    writeFileSync(join(pythonRoot, ".ontology", "current.sqlite"), "not sqlite");
    writeFileSync(join(typescriptRoot, ".ontology", "current.sqlite"), "not sqlite");
    const corrupted = { args: ["recall-related", "alpha beta missing"] };
    const python = run(PYTHON, pythonRoot, corrupted);
    const typescript = run(TYPESCRIPT, typescriptRoot, corrupted);
    assert.equal(typescript.code, python.code, "corrupt projection exit code");
    assert.equal(normalize(typescript.output), normalize(python.output), "corrupt projection output");
    markProjectionStale(pythonRoot);
    markProjectionStale(typescriptRoot);
    const stale = { args: ["recall-related", "alpha"] };
    const pythonStale = run(PYTHON, pythonRoot, stale);
    const typescriptStale = run(TYPESCRIPT, typescriptRoot, stale);
    assert.equal(typescriptStale.code, pythonStale.code, "stale projection exit code");
    assert.equal(normalize(typescriptStale.output), normalize(pythonStale.output), "stale projection output");
    const disabled = { args: ["recall-related", "alpha beta missing"] };
    const pythonDisabled = runWithEnvironment(
      PYTHON,
      pythonRoot,
      disabled,
      { SECRETARY_ONTOLOGY_ENABLED: "0" },
    );
    const typescriptDisabled = runWithEnvironment(
      TYPESCRIPT,
      typescriptRoot,
      disabled,
      { SECRETARY_ONTOLOGY_ENABLED: "0" },
    );
    assert.equal(typescriptDisabled.code, pythonDisabled.code, "disabled ontology exit code");
    assert.equal(normalize(typescriptDisabled.output), normalize(pythonDisabled.output), "disabled ontology output");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

function pythonConfig(existing: Record<string, unknown>, root: string): Record<string, unknown> {
  const hooksCli = resolve("dist/src/hooks_cli.js");
  const program = [
    "import autonomous_config as config, json, sys",
    "from pathlib import Path",
    "node, hooks_cli, root = sys.argv[1:]",
    "config.server = lambda client, value: {'command': node, 'args': [hooks_cli, '--production', '--root', str(value), '--client', client, 'serve']}",
    "existing = json.load(sys.stdin)",
    "print(json.dumps({'server': config.server('codex', Path(root)), 'hooks': config.hooks(existing, 'codex', Path(root)), 'claude': config.claude_settings(existing, Path(root)), 'codex': config.codex_server(Path(root)), 'rules': config.memory_rules('before\\n\\n## Secretary Memory\\nold\\n\\n# after\\n')}, ensure_ascii=False))",
  ].join("\n");
  const output = execFileSync(
    "uv",
    ["run", "--offline", "--python", "3.14.9", "python", "-c", program, process.execPath, hooksCli, root],
    {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
      input: JSON.stringify(existing),
    },
  );
  return JSON.parse(output) as Record<string, unknown>;
}

test("Python and TypeScript agree for generated autonomous configuration", async () => {
  const root = "/synthetic/data with spaces";
  const existing = {
    SessionStart: [
      { hooks: [{ type: "command", command: "keep" }] },
      { matcher: "other", hooks: [{ type: "command", command: "keep" }] },
      "preserve",
    ],
    PostToolUse: [{ hooks: ["preserve"] }],
    permissions: { allow: ["existing"] },
    enabledPlugins: "preserve",
  };
  const config = await import(pathToFileURL(resolve("dist/src/autonomous_config.js")).href);
  const actual = {
    server: config.server("codex", root),
    hooks: config.hooks(existing, "codex", root),
    claude: config.claudeSettings(existing, root),
    codex: config.codexServer(root),
    rules: config.memoryRules("before\n\n## Secretary Memory\nold\n\n# after\n"),
  };
  assert.deepEqual(actual, pythonConfig(existing, root));
});

function pythonMemoryRules(existing: string): string {
  const program = [
    "from autonomous_config import memory_rules",
    "import sys",
    "print(memory_rules(sys.stdin.read()), end='')",
  ].join("\n");
  return execFileSync(
    "uv",
    ["run", "--offline", "--python", "3.14.9", "python", "-c", program],
    {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
      input: existing,
    },
  );
}

test("Python and TypeScript replace Secretary Memory sections through the end of the file", async () => {
  const config = await import(pathToFileURL(resolve("dist/src/autonomous_config.js")).href);
  for (const existing of [
    "## Secretary Memory\n\nold\n",
    "## Secretary Memory\n",
    "# A\n\n## Secretary Memory\n\nold\n",
    "# A\n\n## Secretary Memory\n\nold",
    "## Secretary Memory\n\nold\n### Sub\n\nmore\n",
  ]) {
    assert.equal(config.memoryRules(existing), pythonMemoryRules(existing), existing);
  }
});

function normalizeTomlLaunch(content: string): string {
  return content
    .replace(/^command = .*$/gmu, "command = <launch>")
    .replace(/^args = \[[^\n]*\]$|^args = \[[\s\S]*?^\]$/gmu, "args = <launch>");
}

function pythonJson(value: unknown): string {
  return execFileSync(
    "uv",
    [
      "run", "--offline", "--python", "3.14.9", "python", "-c",
      "import json, sys; print(json.dumps(json.load(sys.stdin)))",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
      input: JSON.stringify(value),
    },
  ).trimEnd();
}

function assertTomlLaunchSerialization(content: string): void {
  const args = content.split("\n").find((line) => line.startsWith("args = "));
  assert.ok(args, "args line");
  const value = JSON.parse(args.slice("args = ".length)) as unknown;
  assert.equal(args, `args = ${pythonJson(value)}`);
}

function pythonCodexToml(root: string): string {
  const program = [
    "from autonomous_config import codex_server",
    "from pathlib import Path",
    "import json, sys",
    "server = codex_server(Path(sys.argv[1]))",
    "print('[mcp_servers.secretary-memory]')",
    "print(f\"command = {json.dumps(server['command'])}\")",
    "print(f\"args = {json.dumps(server['args'])}\")",
    "print(f\"env_vars = {json.dumps(server['env_vars'])}\")",
  ].join("\n");
  return execFileSync(
    "uv",
    ["run", "--offline", "--python", "3.14.9", "python", "-c", program, root],
    {
      encoding: "utf8",
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    },
  );
}

test("setup writes a Python-compatible single-line Codex TOML launch configuration", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "secretary-setup-parity-")));
  const root = join(parent, "data-😀");
  const review = join(parent, "review");
  try {
    mkdirSync(root, { mode: 0o700 });
    execFileSync(process.execPath, [TYPESCRIPT, "setup", "--root", root, "--review-dir", review]);
    const actual = readFileSync(join(review, "codex-config.toml"), "utf8");
    assert.equal(normalizeTomlLaunch(actual), normalizeTomlLaunch(pythonCodexToml(root)));
    assertTomlLaunchSerialization(actual);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("TypeScript source lines do not exceed 120 characters", () => {
  for (const name of readdirSync("src")) {
    if (!name.endsWith(".ts")) continue;
    const path = join("src", name);
    const lines = readFileSync(path, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      assert.ok(line.length <= 120, `${path}:${index + 1} is ${line.length} characters`);
    }
  }
});

function pilotEntries(root: string): Record<string, { mode: number; content: string }> {
  const entries: Record<string, { mode: number; content: string }> = {};
  const visit = (directory: string, relative: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path, name);
      else entries[name] = { mode: statSync(path).mode & 0o777, content: readFileSync(path, "utf8") };
    }
  };
  visit(root, "");
  return entries;
}

function normalizePilot(value: unknown, root: string): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizePilot(item, root));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const launch = typeof record.command === "string"
      && Array.isArray(record.args)
      && record.args.some((item) => typeof item === "string" && item.includes(root));
    return Object.fromEntries(Object.entries(record).map(([key, item]) => {
      if (launch && (key === "command" || key === "args")) return [key, "<launch>"];
      if (key === "command" && typeof item === "string" && item.includes(root)) {
        return [key, "<launch>"];
      }
      if (key === "args" && Array.isArray(item) && item.includes(root)) {
        return [key, "<launch>"];
      }
      return [key, normalizePilot(item, root)];
    }));
  }
  return typeof value === "string" ? value.replaceAll(root, "<pilot>") : value;
}

test("Python and TypeScript pilot bundles agree after normalizing the launch command", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "secretary-pilot-parity-")));
  const python = join(parent, "python");
  const typescript = join(parent, "typescript");
  try {
    execFileSync("uv", ["run", "--offline", "--python", "3.14.9", "python", "-c", "from pathlib import Path; from pilot_config import create_pilot; import sys; create_pilot(Path(sys.argv[1]))", python], {
      env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
    });
    createPilot(typescript);
    const pythonEntries = pilotEntries(python);
    const typescriptEntries = pilotEntries(typescript);
    assert.deepEqual(Object.keys(typescriptEntries), Object.keys(pythonEntries));
    for (const name of Object.keys(pythonEntries)) {
      const expected = pythonEntries[name] as { mode: number; content: string };
      const actual = typescriptEntries[name] as { mode: number; content: string };
      assert.equal(actual.mode, expected.mode, `${name} mode`);
      if (name.endsWith(".json")) {
        assert.deepEqual(
          normalizePilot(JSON.parse(actual.content), typescript),
          normalizePilot(JSON.parse(expected.content), python),
          name,
        );
      } else if (name.endsWith(".toml")) {
        assert.equal(
          normalizeTomlLaunch(actual.content),
          normalizeTomlLaunch(expected.content),
          name,
        );
        assertTomlLaunchSerialization(actual.content);
      } else {
        assert.equal(actual.content, expected.content, name);
      }
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript path validation agree for the requested path matrix", () => {
  const output = execFileSync(
    "uv",
    ["run", "--offline", "--python", "3.14.9", "python", "test/pathcheck.py", resolve(".")],
    { encoding: "utf8", env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") } },
  );
  assert.match(output, /cases=1696 mismatched=0/);
});

test("Python and TypeScript reject invalid UTF-8 ledgers for status recall and remember", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-invalid-utf8-parity-"));
  try {
    for (const bytes of [Buffer.from([0xff, 10]), Buffer.from([0xe3, 0x81, 10]), Buffer.from([0xed, 0xa0, 0x80, 10])]) {
      for (const operation of [
        { args: ["status"] },
        { args: ["recall", "query"] },
        { args: ["remember", "--file", "-"], input: { content: "x", event_type: "note", source_refs: ["x"], occurred_at: TIME } },
      ]) {
        const pythonRoot = mkdtempSync(join(parent, "python-"));
        const typescriptRoot = mkdtempSync(join(parent, "typescript-"));
        writeFileSync(join(pythonRoot, "events.jsonl"), bytes);
        writeFileSync(join(typescriptRoot, "events.jsonl"), bytes);
        const python = run(PYTHON, pythonRoot, operation);
        const typescript = run(TYPESCRIPT, typescriptRoot, operation);
        assert.equal(typescript.code, python.code);
        assert.equal(normalize(typescript.output), normalize(python.output));
      }
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("pilot protects HOME default root instead of SECRETARY_MEMORY_DIR", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "secretary-pilot-default-root-")));
  const home = join(parent, "home");
  const environmentRoot = join(parent, "environment");
  const oldHome = process.env.HOME;
  const oldRoot = process.env.SECRETARY_MEMORY_DIR;
  try {
    mkdirSync(home);
    mkdirSync(environmentRoot);
    process.env.HOME = home;
    process.env.SECRETARY_MEMORY_DIR = environmentRoot;
    assert.throws(() => createPilot(join(home, ".secretary-memory", "pilot")));
    assert.doesNotThrow(() => createPilot(join(environmentRoot, "pilot")));
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldRoot === undefined) delete process.env.SECRETARY_MEMORY_DIR;
    else process.env.SECRETARY_MEMORY_DIR = oldRoot;
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Python and TypeScript use the process cwd for production SessionStart without payload cwd", () => {
  const parent = mkdtempSync(join(tmpdir(), "secretary-implicit-cwd-parity-"));
  try {
    const project = join(parent, "project");
    const nested = join(project, "nested");
    const pythonRoot = join(parent, "python");
    const typescriptRoot = join(parent, "typescript");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: project });
    const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1" });
    const execute = (command: string, root: string): { code: number; output: string } => {
      const args = command === PYTHON_HOOKS
        ? ["run", "--offline", "--python", "3.14.9", "python", command, "--production", "--root", root, "--client", "codex", "handle"]
        : [command, "--production", "--root", root, "--client", "codex", "handle"];
      try {
        return {
          code: 0,
          output: execFileSync(command === PYTHON_HOOKS ? "uv" : process.execPath, args, {
            cwd: nested,
            encoding: "utf8",
            env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") },
            input: payload,
            stdio: ["pipe", "pipe", "pipe"],
          }),
        };
      } catch (error: unknown) {
        const result = error as { status?: number; stdout?: string; stderr?: string };
        return { code: result.status ?? 1, output: result.stderr ?? result.stdout ?? "" };
      }
    };
    const python = execute(PYTHON_HOOKS, pythonRoot);
    const typescript = execute(TYPESCRIPT_HOOKS, typescriptRoot);
    assert.equal(typescript.code, python.code);
    assert.equal(normalizeHook(typescript.output), normalizeHook(python.output));
    assert.deepEqual(hookFiles(typescriptRoot), hookFiles(pythonRoot));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
