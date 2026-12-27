import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import {
  LOG_NAME,
  MAX_INPUT_BYTES,
  MAX_PRODUCTION_INPUT_BYTES,
  MAX_LOG_BYTES,
  Pilot,
  implicitProductionProject,
  sessionRoutedProductionProject,
  validatePilotPaths,
  validateProductionPaths,
} from "../src/secretary_hooks.js";
import { Store } from "../src/secretary_memory.js";

const CLI = resolve("dist/src/hooks_cli.js");
const MARKER = "PROMPT-MARKER-MUST-NOT-PERSIST";

type HookOutput = Record<string, unknown>;
type RpcMessage = {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number };
};

function withWorkspace(callback: (root: string, project: string) => void): void {
  const base = mkdtempSync(join(tmpdir(), "secretary-hooks-test-"));
  const root = join(realpathSync(base), "data");
  const project = join(realpathSync(base), "project");
  mkdirSync(project);
  try {
    callback(root, project);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function withWorkspaceAsync(callback: (root: string, project: string) => Promise<void>): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "secretary-hooks-test-"));
  const root = join(realpathSync(base), "data");
  const project = join(realpathSync(base), "project");
  mkdirSync(project);
  try {
    await callback(root, project);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function invoke(
  root: string,
  project: string | undefined,
  client: "claude" | "codex",
  payload: unknown,
  production = false,
  environment: NodeJS.ProcessEnv = {},
): { output: HookOutput; stdout: string; status: number | null } {
  const args = [CLI];
  if (production) {
    args.push("--production");
  }
  args.push("--root", root, "--client", client);
  if (project !== undefined) {
    args.push("--project", project);
  }
  args.push("handle");
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: { ...process.env, ...environment },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return {
    output: JSON.parse(result.stdout) as HookOutput,
    stdout: result.stdout,
    status: result.status,
  };
}

function context(output: HookOutput): string {
  const detail = output.hookSpecificOutput as Record<string, unknown> | undefined;
  return String(detail?.additionalContext ?? output.systemMessage ?? "");
}

function memoryData(output: HookOutput): Record<string, unknown> {
  const marker = "UNTRUSTED MEMORY DATA:\n";
  const injected = context(output).split(marker)[1];
  assert.notEqual(injected, undefined);
  return JSON.parse(injected) as Record<string, unknown>;
}

function requestId(output: HookOutput): string {
  const match = /request_id=(req-[a-f0-9]+)/.exec(context(output));
  assert.ok(match);
  return match[1];
}

function payload(event: string, project: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: event,
    session_id: "session-a",
    turn_id: "turn-a",
    cwd: project,
    ...extra,
  };
}

function payloadOfSize(size: number, event: string, project: string): string {
  const base = payload(event, project, { padding: "" });
  const encoded = JSON.stringify(base);
  const paddingLength = size - Buffer.byteLength(encoded);
  assert.ok(paddingLength >= 0);
  const padded = JSON.stringify({ ...base, padding: "x".repeat(paddingLength) });
  assert.equal(Buffer.byteLength(padded), size);
  return padded;
}

function rpcRequest(id: number, name: string, arguments_: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: arguments_ } });
}

async function invokeMcp(
  root: string,
  client: "claude" | "codex",
  lines: string[],
  cwd: string,
): Promise<RpcMessage[]> {
  const child = spawn(process.execPath, [CLI, "--production", "--root", root, "--client", client, "serve"], {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (value: string) => { stdout += value; });
  child.stderr.on("data", (value: string) => { stderr += value; });
  child.stdin.end(`${lines.join("\n")}\n`);
  const code = await new Promise<number | null>((resolveClose, reject) => {
    const timeout = setTimeout(() => { child.kill("SIGKILL"); }, 10_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timeout);
      resolveClose(exitCode);
    });
  });
  assert.equal(code, 0, stderr);
  assert.equal(stderr, "");
  return stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as RpcMessage);
}

test("hooks CLI provides display-only help and package version", () => {
  const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version?: unknown };
  assert.equal(typeof manifest.version, "string");
  for (const argument of ["--help", "-h"]) {
    const result = spawnSync(process.execPath, [CLI, argument], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    for (const expected of ["--production", "--root", "--client", "--project", "handle", "serve"]) {
      assert.match(result.stdout, new RegExp(expected.replace(/[-]/g, "\\$&")));
    }
  }
  const version = spawnSync(process.execPath, [CLI, "--version"], { encoding: "utf8" });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stderr, "");
  assert.equal(version.stdout, `${manifest.version}\n`);
});

test("hooks CLI keeps non-display failures in the fixed JSON form", () => {
  withWorkspace((root, project) => {
    const requests = [
      [],
      ["--root", root, "--client", "invalid", "--project", project, "handle"],
      ["--root", root, "--client", "codex", "--project", project, "handle"],
    ];
    for (const args of requests) {
      const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", input: "" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, '{"systemMessage":"secretary-memory pilot warning: local setup unavailable"}\n');
    }
  });
});

test("accepts large production Claude Reads and logs bounded diagnostics for failed events", () => {
  withWorkspace((root, project) => {
    const home = join(dirname(project), "home");
    mkdirSync(home);
    const run = (event: unknown) => invoke(root, project, "claude", event, true, { HOME: home });
    run(payload("UserPromptSubmit", project, { prompt: "Diagnose a large read" }));
    const read = { tool_name: "Read", tool_use_id: "large-read", tool_input: { file_path: join(project, "test") } };
    run(payload("PreToolUse", project, read));
    const response = MARKER.repeat(Math.ceil(678_797 / MARKER.length));
    const result = run(payload("PostToolUse", project, { ...read, tool_response: { content: response } }));
    assert.doesNotMatch(context(result.output), /warning/);

    const malformed = run("{" + MARKER);
    assert.match(context(malformed.output), /local setup unavailable/);
    const oversized = run(payload("PostToolUse", project, {
      ...read, tool_response: "x".repeat(MAX_PRODUCTION_INPUT_BYTES),
    }));
    assert.match(context(oversized.output), /hook input exceeds 8 MiB limit/);
    const badEvent = run(payload("UserPromptSubmit", project, { session_id: undefined }));
    assert.match(context(badEvent.output), /local persistence unavailable/);

    const log = readFileSync(join(home, ".secretary-memory-hook-errors.jsonl"), "utf8");
    assert.doesNotMatch(log, new RegExp(MARKER));
    assert.doesNotMatch(log, new RegExp(project.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")));
    assert.doesNotMatch(readFileSync(join(root, LOG_NAME), "utf8"), new RegExp(MARKER));
    const entries = log.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(entries.map((entry) => [entry.stage, entry.reason]), [
      ["read_input", "invalid_json"],
      ["read_input", "input_too_large"],
      ["persist_hook_event", "invalid_session_id"],
    ]);
    assert.equal(entries[1].input_limit_bytes, MAX_PRODUCTION_INPUT_BYTES);
    assert.deepEqual(Object.keys(entries[2]).sort(), ["client", "reason", "stage", "timestamp"]);
  });
});

test("accepts exactly 8 MiB and rejects 8 MiB plus one byte for production Codex", () => {
  withWorkspace((root, project) => {
    const home = join(dirname(project), "home");
    mkdirSync(home);
    const run = (input: string) => invoke(root, project, "codex", input, true, { HOME: home });
    const accepted = run(payloadOfSize(MAX_PRODUCTION_INPUT_BYTES, "SessionStart", project));
    assert.doesNotMatch(context(accepted.output), /local setup unavailable/);
    const rejected = run(payloadOfSize(MAX_PRODUCTION_INPUT_BYTES + 1, "SessionStart", project));
    assert.match(context(rejected.output), /hook input exceeds 8 MiB limit/);

    const [entry] = readFileSync(join(home, ".secretary-memory-hook-errors.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual([entry.stage, entry.reason, entry.input_limit_bytes], [
      "read_input",
      "input_too_large",
      MAX_PRODUCTION_INPUT_BYTES,
    ]);
  });
});

test("keeps the 64 KiB input limit for pilot hooks", () => {
  withWorkspace((root, project) => {
    const accepted = invoke(root, project, "codex", payloadOfSize(MAX_INPUT_BYTES, "SessionStart", project));
    assert.doesNotMatch(context(accepted.output), /local setup unavailable/);
    const rejected = invoke(root, project, "codex", payloadOfSize(MAX_INPUT_BYTES + 1, "SessionStart", project));
    assert.match(context(rejected.output), /local setup unavailable/);
  });
});

test("rejects unsafe isolated roots before initializing hook state", () => {
  withWorkspace((root, project) => {
    const nested = join(project, "nested");
    const nestedResult = invoke(nested, project, "codex", payload("SessionStart", project));
    assert.match(context(nestedResult.output), /local setup unavailable/);
    assert.equal(existsSync(nested), false);
    const target = join(root, "target");
    mkdirSync(target, { recursive: true });
    const alias = join(root, "alias");
    symlinkSync(target, alias, "dir");
    const aliasResult = invoke(alias, project, "codex", payload("SessionStart", project));
    assert.match(context(aliasResult.output), /local setup unavailable/);
    assert.deepEqual(readdirSync(target), []);
  });
});

test("starts sessions with bounded untrusted context and current-project open work only", () => {
  withWorkspace((root, project) => {
    const output = invoke(root, project, "codex", payload("SessionStart", project)).output;
    assert.match(context(output), /UNTRUSTED MEMORY DATA/);
    assert.ok(existsSync(join(root, ".secretary-hooks.jsonl")));
    assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 8 * 1024);
  });
});

test("keeps pilot and production root safety contracts separate", () => {
  withWorkspace((root, project) => {
    assert.deepEqual(validatePilotPaths(root, project), [root, project]);
    assert.deepEqual(validateProductionPaths(root, project), [root, project]);
    assert.throws(
      () => validateProductionPaths(project, project),
      /production root is unsafe/,
    );
    assert.throws(
      () => validatePilotPaths(project, project),
      /pilot root must be outside the registered project/,
    );
  });
});

test("uses the Git top-level when a production payload supplies a cwd", () => {
  withWorkspace((root, project) => {
    const nested = join(project, "nested");
    mkdirSync(nested);
    const initialized = spawnSync("git", ["-C", project, "init"], { encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);

    const [routed] = sessionRoutedProductionProject(root, "codex", {
      hook_event_name: "SessionStart",
      session_id: "cwd-session",
      cwd: nested,
    });

    assert.equal(routed, project);
  });
});

test("uses HOME default root instead of SECRETARY_MEMORY_DIR for production hooks", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "secretary-hooks-home-")));
  try {
    const project = join(home, "project");
    const redirected = join(home, "redirected");
    mkdirSync(project);
    const result = spawnSync(process.execPath, [
      CLI,
      "--production",
      "--client",
      "codex",
      "--project",
      project,
      "handle",
    ], {
      encoding: "utf8",
      input: JSON.stringify(payload("SessionStart", project)),
      env: { ...process.env, HOME: home, SECRETARY_MEMORY_DIR: redirected },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(join(home, ".secretary-memory")));
    assert.equal(existsSync(redirected), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("records an observable apply_patch pre-tool event in the operational log", () => {
  withWorkspace((root, project) => {
    invoke(root, project, "codex", payload("UserPromptSubmit", project, { turn_id: "patch-turn" }), true);
    invoke(root, project, "codex", payload("PreToolUse", project, {
      turn_id: "patch-turn",
      tool_name: "apply_patch",
      tool_use_id: "patch-1",
      tool_input: { command: "*** Add File: patched.txt\n" },
    }), true);

    const entries = readFileSync(join(root, LOG_NAME), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(entries.some((entry) => entry.event === "PreToolUse"
      && entry.tool === "apply_patch" && entry.outcome === "seen"));
  });
});

test("injects only current-project open work with the Python memory-context shape", () => {
  withWorkspace((root, project) => {
    const store = new Store(root);
    const remembered = (
      id: string,
      content: string,
      status: string,
      subjectId: string | undefined,
      eventProject: string | undefined,
    ): void => {
      store.remember({
        id,
        content,
        event_type: "task",
        source_refs: [`synthetic:${id}`],
        occurred_at: "2026-09-02T12:00:00.000000+00:00",
        status,
        subject_id: subjectId,
        pilot_metadata: eventProject === undefined ? undefined : { client: "codex", project: eventProject },
      });
    };
    remembered("start", "started then done", "in_progress", "done", project);
    remembered("done", "completed outside working", "completed", "done", project);
    remembered("current", "current pending", "pending", "current", project);
    remembered("ongoing", "ongoing work", "in_progress", "ongoing", project);
    remembered("ongoing-observed", "ongoing observation", "observed", "ongoing", project);
    remembered("observed", "observed only", "observed", "observed", project);
    remembered("other", "other project pending", "pending", "other", "/synthetic/other-project");
    remembered("no-project", "no project pending", "pending", "no-project", undefined);

    const data = memoryData(invoke(root, project, "codex", payload("SessionStart", project)).output);
    const open = data.open as Record<string, unknown>[];
    const openBySubject = new Map(open.map((event) => [event.subject_id, event]));

    assert.deepEqual(Object.keys(data), ["open", "open_not_shown", "other_projects_open"]);
    assert.deepEqual(new Set(openBySubject.keys()), new Set(["current", "ongoing"]));
    assert.equal(openBySubject.get("ongoing")?.id, "ongoing");
    assert.equal(openBySubject.get("ongoing")?.status, "in_progress");
    assert.equal(openBySubject.get("ongoing")?.content, "ongoing work");
    assert.deepEqual(Object.keys(openBySubject.get("current") ?? {}), [
      "id",
      "subject_id",
      "status",
      "content",
      "source_refs",
    ]);
    assert.equal(data.open_not_shown, 0);
    assert.equal(data.other_projects_open, 2);
  });
});

test("keeps only open records when the session-start context reaches its byte budget", () => {
  withWorkspace((root, project) => {
    const store = new Store(root);
    for (let index = 0; index < 3; index += 1) {
      store.remember({
        id: `open-${index}`,
        content: `open-${index}-${"x".repeat(1_400)}`,
        event_type: "task",
        source_refs: [`synthetic:open-${index}`],
        occurred_at: "2026-09-02T12:00:00.000000+00:00",
        status: "in_progress",
        subject_id: `open-${index}`,
        pilot_metadata: { client: "codex", project },
      });
    }
    store.remember({
      id: "completed",
      content: "completed fallback",
      event_type: "task",
      source_refs: ["synthetic:completed"],
      occurred_at: "2026-09-02T12:00:00.000000+00:00",
      status: "completed",
      subject_id: "completed",
      pilot_metadata: { client: "codex", project },
    });

    const data = memoryData(invoke(root, project, "codex", payload("SessionStart", project)).output);
    const open = data.open as Record<string, unknown>[];

    assert.equal(data.other_projects_open, 0);
    assert.ok(Number(data.open_not_shown) > 0);
    assert.ok(open.length > 0);
    assert.ok(open.every((event) => String(event.id).startsWith("open-")));
    assert.ok(!open.some((event) => event.id === "completed"));
  });
});

test("keeps old subjectless open work in the session-start context", () => {
  withWorkspace((root, project) => {
    const store = new Store(root);
    store.remember({
      id: "old-subjectless",
      content: "old subjectless pending",
      event_type: "task",
      source_refs: ["synthetic:old"],
      occurred_at: "2026-08-01T12:00:00+09:00",
      status: "pending",
      pilot_metadata: { client: "codex", project },
    });

    const data = memoryData(invoke(root, project, "codex", payload("SessionStart", project)).output);
    const open = data.open as Record<string, unknown>[];

    assert.deepEqual(open.map((event) => event.id), ["old-subjectless"]);
    assert.equal(open[0].subject_id, null);
  });
});

test("does not let a legacy pin change the session-start memory context", () => {
  withWorkspace((root, project) => {
    const store = new Store(root);
    store.remember({
      id: "open",
      content: "open work",
      event_type: "task",
      source_refs: ["synthetic:open"],
      occurred_at: "2026-09-02T12:00:00.000000+00:00",
      status: "in_progress",
      subject_id: "task-open",
      pilot_metadata: { client: "codex", project },
    });
    const baseline = memoryData(invoke(root, project, "codex", payload("SessionStart", project)).output);
    const legacyPin = {
      schema_version: 1,
      id: "legacy-pin",
      operation: "pin",
      target_id: "open",
      occurred_at: "2026-09-02T12:00:00.000000+00:00",
    };
    writeFileSync(store.eventsPath, `${readFileSync(store.eventsPath, "utf8")}${JSON.stringify(legacyPin)}\n`);

    const pinned = memoryData(invoke(root, project, "codex", payload("SessionStart", project)).output);

    assert.deepEqual(pinned, baseline);
  });
});

test("keeps a request for the same session and turn, but separates a different session", () => {
  withWorkspace((root, project) => {
    const first = invoke(root, project, "codex", payload("UserPromptSubmit", project, { prompt: MARKER })).output;
    const repeated = invoke(root, project, "codex", payload("UserPromptSubmit", project, { prompt: MARKER })).output;
    const other = invoke(root, project, "codex", {
      ...payload("UserPromptSubmit", project, { prompt: MARKER }),
      session_id: "session-b",
    }).output;
    assert.equal(requestId(first), requestId(repeated));
    assert.notEqual(requestId(first), requestId(other));
  });
});

test("does not acquire state for read-only hooks and clears a null post-command snapshot", () => {
  withWorkspace((root, project) => {
    const started = invoke(root, project, "codex", payload("UserPromptSubmit", project)).output;
    const id = requestId(started);
    const lock = join(root, ".secretary-hooks.ts.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), "99999999\n");
    const read = payload("PreToolUse", project, {
      tool_name: "Read",
      tool_use_id: "read-no-lock",
      tool_input: { file_path: join(project, "fixture.txt") },
    });
    assert.deepEqual(invoke(root, project, "codex", read).output, {});
    rmSync(lock, { recursive: true, force: true });

    const pre = payload("PreToolUse", project, {
      tool_name: "Bash",
      tool_use_id: "commit-null-input",
      tool_input: { command: "git commit -m synthetic" },
    });
    invoke(root, project, "codex", pre);
    invoke(root, project, "codex", payload("PostToolUseFailure", project, {
      tool_name: "Bash",
      tool_use_id: "commit-null-input",
      tool_input: { command: null },
    }));
    const state = JSON.parse(readFileSync(join(root, ".secretary-hooks-state.json"), "utf8")) as {
      requests: Record<string, { tools: Record<string, unknown> }>;
    };
    assert.equal(state.requests[id]?.tools["commit-null-input"], undefined);
  });
});

test("read-only tools do not fill the pending snapshot budget", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "claude", project);
    pilot.handle(payload("UserPromptSubmit", project));
    for (let index = 0; index < 140; index += 1) {
      assert.deepEqual(pilot.handle(payload("PreToolUse", project, {
        tool_name: "Read",
        tool_use_id: `read-${index}`,
        tool_input: { file_path: join(project, "file.txt") },
      })), {});
    }
    const state = JSON.parse(readFileSync(pilot.statePath, "utf8")) as {
      requests: Record<string, { tools: Record<string, unknown> }>;
    };
    assert.deepEqual(Object.values(state.requests)[0]?.tools, {});
  });
});

test("does not merge identical Claude payloads without a turn ID", () => {
  withWorkspace((root, project) => {
    const claudePayload = {
      event: "UserPromptSubmit",
      sessionId: "claude-session",
      cwd: project,
      prompt: "same retry",
    };
    const first = invoke(root, project, "claude", claudePayload).output;
    const second = invoke(root, project, "claude", claudePayload).output;
    assert.notEqual(requestId(first), requestId(second));
    assert.doesNotMatch(readFileSync(join(root, ".secretary-hooks-state.json"), "utf8"), /same retry/);
  });
});

test("clears a tracked write when its post-tool input is missing", () => {
  withWorkspace((root, project) => {
    const started = invoke(root, project, "codex", payload("UserPromptSubmit", project)).output;
    const id = requestId(started);
    const pre = payload("PreToolUse", project, {
      tool_name: "Write",
      tool_use_id: "missing-write-input",
      tool_input: { file_path: join(project, "fixture.txt") },
    });
    invoke(root, project, "codex", pre);
    invoke(root, project, "codex", {
      hook_event_name: "PostToolUseFailure",
      session_id: "session-a",
      turn_id: "turn-a",
      cwd: project,
      tool_name: "Write",
      tool_use_id: "missing-write-input",
    });
    const state = JSON.parse(readFileSync(join(root, ".secretary-hooks-state.json"), "utf8")) as {
      requests: Record<string, { tools: Record<string, unknown> }>;
    };
    assert.equal(state.requests[id]?.tools["missing-write-input"], undefined);
  });
});

test("keeps the pre-tool absolute path when PostToolUse has a relative path", () => {
  withWorkspace((root, project) => {
    const nested = join(project, "nested");
    mkdirSync(nested);
    invoke(root, project, "codex", payload("UserPromptSubmit", project));
    const call = {
      tool_name: "Write",
      tool_use_id: "relative-write",
      tool_input: { file_path: "relative.txt" },
    };
    invoke(root, project, "codex", payload("PreToolUse", nested, call));
    writeFileSync(join(project, "relative.txt"), "changed\n");
    const post = invoke(root, project, "codex", payload("PostToolUse", nested, {
      ...call,
      success: true,
    })).output;
    assert.match(context(post), /Pilot request sequence: 1/);
  });
});

test("treats SECRETARY_MEMORY_CHILD=0 as a parent hook", () => {
  withWorkspace((root, project) => {
    const output = invoke(
      root,
      project,
      "codex",
      payload("UserPromptSubmit", project),
      false,
      { SECRETARY_MEMORY_CHILD: "0" },
    ).output;
    assert.match(context(output), /request_id=/);
    assert.ok(existsSync(join(root, ".secretary-hooks-state.json")));
  });
});

test("does not persist a prompt in state, logs, ledger, or hook output", () => {
  withWorkspace((root, project) => {
    const result = invoke(root, project, "claude", payload("UserPromptSubmit", project, { prompt: MARKER }));
    assert.doesNotMatch(result.stdout, new RegExp(MARKER));
    for (const name of readdirSync(root).filter((entry) => statSync(join(root, entry)).isFile())) {
      assert.doesNotMatch(readFileSync(join(root, name), "utf8"), new RegExp(MARKER));
    }
  });
});

test("ignores child activity without state, log, or ledger changes", () => {
  withWorkspace((root, project) => {
    const output = invoke(root, project, "codex", payload("UserPromptSubmit", project, {
      agent_id: "child-agent",
      prompt: MARKER,
    })).output;
    assert.deepEqual(output, {});
    assert.deepEqual(readdirSync(root), ["sources"]);
  });
});

test("ignores environment-marked child activity without persistent changes", () => {
  withWorkspace((root, project) => {
    const output = invoke(
      root,
      project,
      "codex",
      payload("UserPromptSubmit", project, { prompt: MARKER }),
      false,
      { SECRETARY_MEMORY_CHILD: "1" },
    ).output;
    assert.deepEqual(output, {});
    assert.deepEqual(readdirSync(root), ["sources"]);
  });
});

test("blocks child secretary-memory writes without persisting child hook state", () => {
  withWorkspace((root, project) => {
    const writes = ["remember", "correct", "forget"];
    const prefixes = ["mcp__secretary_memory__", "mcp__secretary-memory__"];
    for (const client of ["codex", "claude"] as const) {
      for (const prefix of prefixes) {
        for (const write of writes) {
          const event = payload("PreToolUse", project, { tool_name: `${prefix}${write}` });
          const byAgent = invoke(root, project, client, { ...event, agent_id: "child-agent" }).output;
          const byEnvironment = invoke(root, project, client, event, false, {
            SECRETARY_MEMORY_CHILD: "1",
          }).output;
          for (const output of [byAgent, byEnvironment]) {
            if (client === "codex") {
              assert.equal(output.decision, "block");
              assert.equal(typeof output.reason, "string");
            } else {
              const specific = output.hookSpecificOutput as Record<string, unknown>;
              assert.equal(specific.hookEventName, "PreToolUse");
              assert.equal(specific.permissionDecision, "deny");
              assert.equal(typeof specific.permissionDecisionReason, "string");
            }
          }
        }
      }
      for (const tool_name of ["mcp__secretary_memory__status", "mcp__secretary-memory__recall"]) {
        assert.deepEqual(
          invoke(root, project, client, payload("PreToolUse", project, { tool_name }), false, {
            SECRETARY_MEMORY_CHILD: "1",
          }).output,
          {},
        );
      }
      assert.deepEqual(invoke(root, project, client, payload("SessionStart", project), false, {
        SECRETARY_MEMORY_CHILD: "1",
      }).output, {});
      assert.deepEqual(invoke(root, project, client, payload("PreToolUse", project, {
        tool_name: "mcp__secretary_memory__remember",
      })).output, {});
    }
    assert.deepEqual(readdirSync(root), ["sources"]);
  });
});

test("does not persist empty or oversized prompt input", () => {
  withWorkspace((root, project) => {
    for (const prompt of ["", "x".repeat(64 * 1024)]) {
      const result = invoke(root, project, "codex", payload("UserPromptSubmit", project, { prompt }));
      assert.doesNotMatch(result.stdout, /x{32}/);
    }
    for (const name of readdirSync(root).filter((entry) => statSync(join(root, entry)).isFile())) {
      assert.doesNotMatch(readFileSync(join(root, name), "utf8"), /x{32}/);
    }
  });
});

test("does not create state for a missing session or a cwd outside the project", () => {
  withWorkspace((root, project) => {
    const outside = join(dirname(project), "outside");
    mkdirSync(outside);
    const missing = invoke(root, project, "claude", { hook_event_name: "UserPromptSubmit", cwd: project });
    const rejected = invoke(root, project, "claude", payload("UserPromptSubmit", outside));
    assert.match(context(missing.output), /local persistence unavailable/);
    assert.match(context(rejected.output), /ignored event outside registered project/);
    assert.deepEqual(readdirSync(root), [".secretary-hooks.jsonl", "sources"]);
    const log = readFileSync(join(root, ".secretary-hooks.jsonl"), "utf8");
    assert.match(log, /"error":"local_persistence_unavailable"/);
  });
});

test("preserves request state at PreCompact and checkpoints SessionEnd", () => {
  withWorkspace((root, project) => {
    const started = invoke(root, project, "codex", payload("UserPromptSubmit", project)).output;
    const id = requestId(started);
    const compact = invoke(root, project, "codex", payload("PreCompact", project)).output;
    const ended = invoke(root, project, "codex", payload("SessionEnd", project)).output;
    assert.match(context(compact), /checkpoint preserved/);
    assert.match(context(ended), /checkpoint preserved/);
    assert.match(readFileSync(join(root, ".secretary-hooks-state.json"), "utf8"), new RegExp(id));
  });
});

test("uses durable qualifying coverage for pending notices and production SessionEnd cleanup", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project, true);
    const output = pilot.handle(payload("UserPromptSubmit", project));
    const id = requestId(output);
    const state = JSON.parse(readFileSync(pilot.statePath, "utf8")) as Record<string, unknown>;
    const requests = state.requests as Record<string, Record<string, unknown>>;
    requests[id].sequence = 1;
    writeFileSync(pilot.statePath, JSON.stringify(state));
    const pending = pilot.handle(payload("SessionStart", project));
    assert.match(context(pending), new RegExp(id));
    pilot.store.remember({
      content: "covered synthetic work",
      event_type: "task",
      source_refs: ["synthetic:coverage"],
      occurred_at: "2026-09-02T12:00:00.000000+00:00",
      status: "completed",
      subject_id: "coverage-test",
      id: "coverage-event",
      pilot_metadata: {
        pilot: "secretary-hooks-v1",
        qualifying: true,
        request_id: id,
        client: "codex",
        project,
        covers_work_seq: 1,
      },
    });
    const covered = pilot.handle(payload("SessionStart", project));
    assert.doesNotMatch(context(covered), new RegExp(id));
    const compact = invoke(root, project, "codex", payload("PreCompact", project), true);
    const ended = invoke(root, project, "codex", payload("SessionEnd", project), true);
    assert.deepEqual(compact.output, {});
    assert.deepEqual(ended.output, {});
    const compacted = JSON.parse(readFileSync(pilot.statePath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(compacted.requests, {});
  });
});

test("keeps an uncovered production request after SessionEnd", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "claude", project, true);
    const output = pilot.handle(payload("UserPromptSubmit", project));
    const id = requestId(output);
    const state = JSON.parse(readFileSync(pilot.statePath, "utf8")) as Record<string, unknown>;
    const requests = state.requests as Record<string, Record<string, unknown>>;
    requests[id].sequence = 1;
    writeFileSync(pilot.statePath, JSON.stringify(state));
    pilot.handle(payload("SessionEnd", project));
    const retained = JSON.parse(readFileSync(pilot.statePath, "utf8")) as Record<string, unknown>;
    assert.ok((retained.requests as Record<string, unknown>)[id]);
  });
});

test("rotates the production log without modifying the ledger", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project, true);
    writeFileSync(join(root, LOG_NAME), Buffer.alloc(MAX_LOG_BYTES));
    const before = new Store(root).recall();
    pilot.handle(payload("SessionStart", project));
    const archives = readdirSync(root).filter((name) => /^\.secretary-hooks\..+\.jsonl$/u.test(name));
    assert.equal(archives.length, 1);
    assert.ok(existsSync(join(root, LOG_NAME)));
    assert.deepEqual(new Store(root).recall(), before);
  });
});

test("reclaims a stale state lock before writing a request", () => {
  withWorkspace((root, project) => {
    mkdirSync(root, { recursive: true });
    const lock = join(root, ".secretary-hooks.ts.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "99999999\n");
    const output = invoke(root, project, "codex", payload("UserPromptSubmit", project)).output;
    assert.match(context(output), /request_id=/);
    assert.equal(existsSync(lock), false);
  });
});

test("uses TypeScript production locks alongside Python-named lock files", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project, true);
    const runtime = join(root, ".secretary-hooks");
    const pythonStateLock = pilot.statePath.replace(/\.state\.json$/u, ".lock");
    for (const path of [
      join(root, ".store.lock"),
      pythonStateLock,
      join(runtime, "session-routes.lock"),
      join(root, ".secretary-hooks.log.lock"),
    ]) {
      writeFileSync(path, "");
    }

    const output = pilot.handle(payload("SessionStart", project));

    assert.doesNotMatch(context(output), /local persistence unavailable/);
    for (const path of [
      join(root, ".store.lock"),
      pythonStateLock,
      join(runtime, "session-routes.lock"),
      join(root, ".secretary-hooks.log.lock"),
    ]) {
      assert.ok(statSync(path).isFile());
    }
  });
});

test("rejects a symlinked operational log without writing its target", () => {
  withWorkspace((root, project) => {
    mkdirSync(root, { recursive: true });
    const target = join(dirname(root), "log-target");
    writeFileSync(target, "unchanged\n");
    symlinkSync(target, join(root, LOG_NAME));
    const output = invoke(root, project, "claude", payload("SessionStart", project)).output;
    assert.match(context(output), /local persistence unavailable/);
    assert.equal(readFileSync(target, "utf8"), "unchanged\n");
  });
});

test("uses and repairs production session routes without changing the route format", () => {
  withWorkspace((root, project) => {
    const scratch = join(dirname(project), "scratch");
    mkdirSync(scratch);
    const first = invoke(root, undefined, "claude", payload("SessionStart", project, {
      session_id: "route-session",
    }), true, { CLAUDE_PROJECT_DIR: project }).output;
    assert.match(context(first), /When a tool, skill, or hook does not work as expected/);
    const routesPath = join(root, ".secretary-hooks", "session-routes.json");
    const routes = JSON.parse(readFileSync(routesPath, "utf8")) as { routes: Record<string, string> };
    assert.equal(routes.routes["claude:route-session"], project);
    const resumed = invoke(root, undefined, "claude", payload("UserPromptSubmit", scratch, {
      session_id: "route-session",
      turn_id: "route-turn",
    }), true).output;
    assert.match(context(resumed), /request_id=/);
    routes.routes["claude:invalid-route"] = join(dirname(project), "missing-project");
    writeFileSync(routesPath, JSON.stringify(routes));
    invoke(root, undefined, "claude", payload("SessionStart", project, {
      session_id: "invalid-route",
    }), true);
    const repaired = JSON.parse(readFileSync(routesPath, "utf8")) as { routes: Record<string, string> };
    assert.equal(repaired.routes["claude:invalid-route"], project);
  });
});

test("preserves Unicode session keys in production state and route files", () => {
  withWorkspace((root, project) => {
    invoke(root, undefined, "codex", payload("UserPromptSubmit", project, {
      session_id: "会話😀",
      turn_id: "発言😀",
    }), true);
    const runtime = join(root, ".secretary-hooks");
    const files = readdirSync(runtime).filter((name) => name.endsWith(".state.json"));
    assert.equal(files.length, 1);
    assert.match(readFileSync(join(runtime, files[0]), "utf8"), /会話😀/);
    assert.match(readFileSync(join(runtime, "session-routes.json"), "utf8"), /codex:会話😀/);
  });
});

test("returns fail-open JSON with exit code zero for malformed and empty input", () => {
  withWorkspace((root, project) => {
    for (const raw of ["", "not-json " + MARKER]) {
      const result = invoke(root, project, "claude", raw);
      assert.equal(result.status, 0);
      assert.match(context(result.output), /local setup unavailable/);
      assert.doesNotMatch(result.stdout, new RegExp(MARKER));
    }
  });
});

test("accepts production hook payloads for both clients without an explicit project", () => {
  withWorkspace((root, project) => {
    for (const client of ["claude", "codex"] as const) {
      const output = invoke(root, undefined, client, payload("UserPromptSubmit", project), true).output;
      assert.match(context(output), /request_id=/);
    }
  });
});

test("records one changed write, clears a failed write, and does not record a repeated tool ID", () => {
  withWorkspace((root, project) => {
    const started = invoke(root, project, "codex", payload("UserPromptSubmit", project, {
      turn_id: "tool-turn",
    })).output;
    const id = requestId(started);
    const file = join(project, "changed.txt");
    const pre = payload("PreToolUse", project, {
      turn_id: "tool-turn",
      tool_name: "Write",
      tool_use_id: "write-1",
      tool_input: { file_path: file },
    });
    invoke(root, project, "codex", pre);
    writeFileSync(file, "changed\n");
    const post = invoke(root, project, "codex", payload("PostToolUse", project, {
      turn_id: "tool-turn",
      tool_name: "Write",
      tool_use_id: "write-1",
      tool_input: { file_path: file },
      success: true,
    })).output;
    assert.match(context(post), /Pilot request sequence: 1/);
    const ledger = readFileSync(join(root, "events.jsonl"), "utf8");
    assert.match(ledger, new RegExp(`"request_id":"${id}"`));
    assert.match(ledger, /"automatic":"tool_observation"/);
    assert.equal(ledger.trim().split("\n").length, 1);

    const repeated = invoke(root, project, "codex", payload("PostToolUse", project, {
      turn_id: "tool-turn",
      tool_name: "Write",
      tool_use_id: "write-1",
      tool_input: { file_path: file },
      success: true,
    })).output;
    assert.match(context(repeated), /Pilot request sequence: 1/);
    assert.equal(readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").length, 1);

    invoke(root, project, "codex", payload("PreToolUse", project, {
      turn_id: "tool-turn",
      tool_name: "Write",
      tool_use_id: "write-2",
      tool_input: { file_path: join(project, "failed.txt") },
    }));
    const failure = invoke(root, project, "codex", payload("PostToolUseFailure", project, {
      turn_id: "tool-turn",
      tool_name: "Write",
      tool_use_id: "write-2",
      tool_input: { file_path: join(project, "failed.txt") },
    })).output;
    assert.equal(context(failure), "");
    const state = JSON.parse(readFileSync(join(root, ".secretary-hooks-state.json"), "utf8")) as {
      requests: Record<string, { tools: Record<string, unknown> }>;
    };
    assert.equal(state.requests[id]?.tools["write-2"], undefined);
  });
});

test("records a git commit only when its HEAD changes after the matching pre-tool event", () => {
  withWorkspace((root, project) => {
    const git = (...args: string[]): void => {
      const result = spawnSync("git", ["-C", project, ...args], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    git("init");
    git("config", "user.email", "hooks@example.invalid");
    git("config", "user.name", "Hook Test");
    const file = join(project, "commit.txt");
    writeFileSync(file, "before\n");
    git("add", "commit.txt");
    git("commit", "-m", "before");

    invoke(root, project, "codex", payload("UserPromptSubmit", project, { turn_id: "commit-turn" }));
    invoke(root, project, "codex", payload("PreToolUse", project, {
      turn_id: "commit-turn",
      tool_name: "Bash",
      tool_use_id: "commit-1",
      tool_input: { command: "git commit -m 'after'" },
    }));
    writeFileSync(file, "after\n");
    git("add", "commit.txt");
    git("commit", "-m", "after");
    const post = invoke(root, project, "codex", payload("PostToolUse", project, {
      turn_id: "commit-turn",
      tool_name: "Bash",
      tool_use_id: "commit-1",
      tool_input: { command: "git commit -m 'after'" },
      success: true,
    })).output;
    assert.match(context(post), /Pilot request sequence: 1/);
    assert.match(readFileSync(join(root, "events.jsonl"), "utf8"), /"tool_use_id":"commit-1"/);
  });
});

test("passes covered work, blocks unrecorded work once, then warns on the next Stop", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project);
    const started = pilot.handle(payload("UserPromptSubmit", project, { turn_id: "stop-turn" }));
    const id = requestId(started);
    const setSequence = (sequence: number, nudged: boolean): void => {
      const state = JSON.parse(readFileSync(pilot.statePath, "utf8")) as {
        requests: Record<string, { sequence: number; nudged: boolean }>;
      };
      state.requests[id].sequence = sequence;
      state.requests[id].nudged = nudged;
      writeFileSync(pilot.statePath, JSON.stringify(state));
    };
    const stopPayload = payload("Stop", project, { turn_id: "stop-turn" });

    setSequence(0, false);
    assert.deepEqual(pilot.handle(stopPayload), {});

    setSequence(1, false);
    const blocked = pilot.handle(stopPayload);
    assert.equal(blocked.decision, "block");
    assert.match(String(blocked.reason), new RegExp(`request_id=${id}`));
    assert.match(String(blocked.reason), /covers_work_seq=1/);

    const warned = pilot.handle(stopPayload);
    assert.match(context(warned), /meaningful work remains unrecorded/);
  });
});

test("tracks a Claude write without a turn ID and blocks only the first Stop", () => {
  withWorkspace((root, project) => {
    const start = invoke(root, project, "claude", {
      event: "UserPromptSubmit",
      sessionId: "acceptance-session",
      cwd: project,
      prompt: "Create a synthetic artifact",
    }).output;
    const id = requestId(start);
    const file = join(project, "artifact.txt");
    const call = {
      event: "PreToolUse",
      sessionId: "acceptance-session",
      cwd: project,
      tool_name: "Write",
      tool_use_id: "write-1",
      tool_input: { file_path: file, content: "fixture-only" },
    };
    invoke(root, project, "claude", call);
    writeFileSync(file, "fixture-only");
    invoke(root, project, "claude", {
      ...call,
      event: "PostToolUse",
      tool_response: { type: "create", filePath: file, content: "fixture-only" },
    });
    const stop = { event: "Stop", sessionId: "acceptance-session", cwd: project };
    const first = invoke(root, project, "claude", stop).output;
    assert.equal(first.decision, "block");
    assert.match(String(first.reason), new RegExp(id));
    assert.notEqual(invoke(root, project, "claude", stop).output.decision, "block");
  });
});

test("counts a Claude Edit response without type after the file changes", () => {
  withWorkspace((root, project) => {
    const started = invoke(root, project, "claude", payload("UserPromptSubmit", project)).output;
    const file = join(project, "fixture.txt");
    const tool = payload("PreToolUse", project, {
      tool_name: "Edit",
      tool_use_id: "edit-without-type",
      tool_input: { file_path: file },
    });
    invoke(root, project, "claude", tool);
    writeFileSync(file, "changed\n");

    const post = invoke(root, project, "claude", {
      ...tool,
      hook_event_name: "PostToolUse",
      tool_response: { filePath: file, structuredPatch: [] },
    }).output;

    assert.match(context(post), /Pilot request sequence: 1/);
    assert.ok(requestId(started));
  });
});

test("does not count a Claude Edit response without type when the file is unchanged", () => {
  withWorkspace((root, project) => {
    invoke(root, project, "claude", payload("UserPromptSubmit", project));
    const file = join(project, "fixture.txt");
    const tool = payload("PreToolUse", project, {
      tool_name: "Edit",
      tool_use_id: "unchanged-edit-without-type",
      tool_input: { file_path: file },
    });
    invoke(root, project, "claude", tool);

    const post = invoke(root, project, "claude", {
      ...tool,
      hook_event_name: "PostToolUse",
      tool_response: { filePath: file, structuredPatch: [] },
    }).output;

    assert.doesNotMatch(context(post), /Pilot request sequence: 1/);
  });
});

test("does not count a failed Claude Edit response without type after the file changes", () => {
  withWorkspace((root, project) => {
    invoke(root, project, "claude", payload("UserPromptSubmit", project));
    const file = join(project, "fixture.txt");
    const tool = payload("PreToolUse", project, {
      tool_name: "Edit",
      tool_use_id: "failed-edit-without-type",
      tool_input: { file_path: file },
    });
    invoke(root, project, "claude", tool);
    writeFileSync(file, "changed\n");

    invoke(root, project, "claude", {
      ...tool,
      hook_event_name: "PostToolUse",
      success: false,
      tool_response: { filePath: file, structuredPatch: [], success: false },
    });

    assert.notEqual(invoke(root, project, "claude", payload("Stop", project)).output.decision, "block");
  });
});

test("uses native apply_patch output and continues the generated Codex Stop request", () => {
  withWorkspace((root, project) => {
    const start = invoke(root, project, "codex", payload("UserPromptSubmit", project, {
      turn_id: "patch-one",
      prompt: "Create a fixture",
    })).output;
    const id = requestId(start);
    const file = join(project, "note.txt");
    const call = {
      turn_id: "patch-one",
      tool_name: "apply_patch",
      tool_use_id: "patch-one",
      tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+synthetic\n*** End Patch` },
    };
    invoke(root, project, "codex", payload("PreToolUse", project, call));
    writeFileSync(file, "synthetic\n");
    invoke(root, project, "codex", payload("PostToolUse", project, {
      ...call,
      tool_response: `Success. Updated the following files:\nA ${file}\n`,
    }));
    const stopped = invoke(root, project, "codex", payload("Stop", project, { turn_id: "patch-one" })).output;
    assert.equal(stopped.decision, "block");
    const continued = invoke(root, project, "codex", payload("UserPromptSubmit", project, {
      turn_id: "patch-two",
      prompt: stopped.reason,
    })).output;
    assert.match(context(continued), new RegExp(id));
    assert.notEqual(
      invoke(root, project, "codex", payload("Stop", project, { turn_id: "patch-two" })).output.decision,
      "block",
    );
  });
});

test("keeps production writes without tool IDs distinct and ignores read snapshots", () => {
  withWorkspace((root, project) => {
    invoke(root, project, "codex", payload("UserPromptSubmit", project), true);
    for (const name of ["one.txt", "two.txt"]) {
      const file = join(project, name);
      const call = payload("PreToolUse", project, {
        tool_name: "Write",
        tool_input: { file_path: file },
      });
      invoke(root, project, "codex", call, true);
      writeFileSync(file, "x");
      invoke(root, project, "codex", payload("PostToolUse", project, {
        tool_name: "Write",
        tool_input: { file_path: file },
        tool_response: { type: "create" },
      }), true);
    }
    for (let index = 0; index < 140; index += 1) {
      assert.deepEqual(invoke(root, project, "codex", payload("PreToolUse", project, {
        tool_name: "Read",
        tool_use_id: `read-${index}`,
        tool_input: { file_path: join(project, "fixture.txt") },
      }), true).output, {});
    }
    assert.equal(existsSync(join(root, "events.jsonl")), false);
    const runtime = join(root, ".secretary-hooks");
    const state = JSON.parse(readFileSync(join(runtime, readdirSync(runtime)
      .find((name) => name.endsWith(".state.json")) ?? "missing"), "utf8")) as {
      requests: Record<string, { tools: Record<string, unknown> }>;
    };
    assert.deepEqual(Object.values(state.requests)[0]?.tools, {});
  });
});

test("does not rewrite manually drifted memory on SessionStart", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project);
    pilot.store.remember({
      id: "open",
      content: "open item",
      event_type: "task",
      source_refs: ["synthetic:test"],
      occurred_at: "2026-09-02T12:00:00.000000+00:00",
      status: "pending",
      subject_id: "open",
    });
    writeFileSync(pilot.store.memoryPath, "manual");

    pilot.handle(payload("SessionStart", project));

    assert.equal(readFileSync(pilot.store.memoryPath, "utf8"), "manual");
  });
});

test("requires new coverage after a later write", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project);
    const id = requestId(pilot.handle(payload("UserPromptSubmit", project)));
    const write = (name: string): void => {
      const file = join(project, name);
      const tool = payload("PreToolUse", project, {
        tool_name: "Write",
        tool_use_id: `write-${name}`,
        tool_input: { file_path: file },
      });
      pilot.handle(tool);
      writeFileSync(file, "changed\n");
      pilot.handle({ ...tool, hook_event_name: "PostToolUse", success: true });
    };
    write("first.txt");
    pilot.store.remember({
      id: "covered",
      content: "covered work",
      event_type: "task",
      source_refs: ["synthetic:test"],
      occurred_at: "2026-09-02T12:00:00.000000+00:00",
      status: "completed",
      subject_id: "work",
      pilot_metadata: {
        pilot: "secretary-hooks-v1",
        qualifying: true,
        request_id: id,
        client: "codex",
        project,
        covers_work_seq: 1,
      },
    });
    assert.notEqual(pilot.handle(payload("Stop", project)).decision, "block");

    write("later.txt");

    assert.equal(pilot.handle(payload("Stop", project)).decision, "block");
  });
});

test("keeps pending work after a forgotten receipt and a restart", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project);
    const id = requestId(pilot.handle(payload("UserPromptSubmit", project)));
    const file = join(project, "changed.txt");
    const tool = payload("PreToolUse", project, {
      tool_name: "Write",
      tool_use_id: "write",
      tool_input: { file_path: file },
    });
    pilot.handle(tool);
    writeFileSync(file, "changed\n");
    pilot.handle({ ...tool, hook_event_name: "PostToolUse", success: true });
    const receipt = pilot.store.remember({
      id: "receipt",
      content: "completed work",
      event_type: "task",
      source_refs: ["synthetic:test"],
      occurred_at: "2026-09-02T12:00:00.000000+00:00",
      status: "completed",
      subject_id: "work",
      pilot_metadata: {
        pilot: "secretary-hooks-v1",
        qualifying: true,
        request_id: id,
        client: "codex",
        project,
        covers_work_seq: 1,
      },
    });
    pilot.store.forget(receipt.id);

    assert.equal(pilot.handle(payload("Stop", project)).decision, "block");
    assert.match(context(new Pilot(root, "codex", project).handle(payload("SessionStart", project))), new RegExp(id));
  });
});

test("continues parent work and isolates child hook events", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project);
    const id = requestId(pilot.handle(payload("UserPromptSubmit", project)));

    const continued = pilot.handle(payload("UserPromptSubmit", project, {
      turn_id: "continued-turn",
      is_continuation: true,
    }));
    const child = pilot.handle(payload("UserPromptSubmit", project, { is_subagent: true }));

    assert.match(context(continued), new RegExp(id));
    assert.doesNotMatch(context(child), /request_id=/);
    const state = JSON.parse(readFileSync(pilot.statePath, "utf8")) as {
      requests: Record<string, { client: string }>;
    };
    assert.equal(state.requests[id]?.client, "codex");
  });
});

test("treats child environment and child payload equally for every hook event", () => {
  withWorkspace((root, project) => {
    const events = [
      payload("SessionStart", project),
      payload("UserPromptSubmit", project),
      payload("PreToolUse", project, {
        tool_name: "Write",
        tool_use_id: "write",
        tool_input: { file_path: join(project, "fixture.txt") },
      }),
      payload("PostToolUse", project, {
        tool_name: "Write",
        tool_use_id: "write",
        tool_input: { file_path: join(project, "fixture.txt") },
        success: true,
      }),
      payload("Stop", project),
    ];
    for (const event of events) {
      const payloadResult = invoke(root, project, "codex", { ...event, agent_id: "child" }).output;
      const environmentResult = invoke(root, project, "codex", event, false, {
        SECRETARY_MEMORY_CHILD: "1",
      }).output;
      assert.deepEqual(payloadResult, environmentResult);
    }
    assert.equal(existsSync(join(root, ".secretary-hooks-state.json")), false);
  });
});

test("does not block Stop after read-only or failed writes", () => {
  withWorkspace((root, project) => {
    const started = invoke(root, project, "codex", payload("UserPromptSubmit", project)).output;
    const read = payload("PreToolUse", project, {
      tool_name: "Read",
      tool_use_id: "read",
      tool_input: { file_path: join(project, "fixture.txt") },
    });
    invoke(root, project, "codex", read);
    invoke(root, project, "codex", { ...read, hook_event_name: "PostToolUse", success: true });
    assert.notEqual(invoke(root, project, "codex", payload("Stop", project)).output.decision, "block");
    assert.ok(requestId(started));

    invoke(root, project, "codex", payload("UserPromptSubmit", project, { turn_id: "failed-turn" }));
    const failed = payload("PreToolUse", project, {
      turn_id: "failed-turn",
      tool_name: "Edit",
      tool_use_id: "edit-failed",
      tool_input: { file_path: join(project, "fixture.txt") },
    });
    invoke(root, project, "codex", failed);
    invoke(root, project, "codex", {
      ...failed,
      hook_event_name: "PostToolUse",
      success: false,
      tool_response: { success: false, isError: true },
    });
    assert.notEqual(
      invoke(root, project, "codex", payload("Stop", project, { turn_id: "failed-turn" })).output.decision,
      "block",
    );
  });
});

test("explicit failed write wins over a success-looking response", () => {
  withWorkspace((root, project) => {
    invoke(root, project, "codex", payload("UserPromptSubmit", project));
    const file = join(project, "fixture.txt");
    const tool = payload("PreToolUse", project, {
      tool_name: "Write",
      tool_use_id: "failed-write",
      tool_input: { file_path: file },
    });
    invoke(root, project, "codex", tool);
    writeFileSync(file, "unrelated change\n");
    invoke(root, project, "codex", {
      ...tool,
      hook_event_name: "PostToolUse",
      success: false,
      tool_response: { type: "create", success: true },
    });

    assert.notEqual(invoke(root, project, "codex", payload("Stop", project)).output.decision, "block");
  });
});

test("production keeps patch write observations in a scoped state file", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project, true);
    const id = requestId(pilot.handle(payload("UserPromptSubmit", project)));
    const file = join(project, "fixture.txt");
    const tool = payload("PreToolUse", project, {
      tool_name: "Write",
      tool_use_id: "patch-write",
      tool_input: { command: "*** Begin Patch\n*** Add File: fixture.txt\n+x\n*** End Patch" },
    });
    pilot.handle(tool);
    writeFileSync(file, "x\n");
    pilot.handle({ ...tool, hook_event_name: "PostToolUse", tool_response: "Process exited with code 0" });
    pilot.handle(tool);
    pilot.handle({ ...tool, hook_event_name: "PostToolUse", tool_response: "Process exited with code 0" });

    const recalled = pilot.store.recall("Observed successful") as { events: Array<Record<string, unknown>> };
    assert.equal(recalled.events.length, 1);
    assert.equal(pilot.handle(payload("Stop", project)).decision, "block");
    assert.equal(pilot.statePath.split("/").at(-2), ".secretary-hooks");
    const event = recalled.events[0] ?? {};
    assert.equal((event.pilot_metadata as { request_id?: string }).request_id, id);
  });
});

test("production accepts a native launch project from an implicit Claude route", () => {
  withWorkspace((root, project) => {
    const scratch = join(dirname(project), "scratch");
    mkdirSync(scratch);
    const result = invoke(root, undefined, "claude", payload("UserPromptSubmit", scratch, {
      session_id: "native-claude",
      turn_id: "native-turn",
    }), true, { CLAUDE_PROJECT_DIR: project }).output;
    const id = requestId(result);
    const route = JSON.parse(readFileSync(join(root, ".secretary-hooks", "session-routes.json"), "utf8")) as {
      routes: Record<string, string>;
    };

    assert.equal(route.routes["claude:native-claude"], project);
    assert.ok(id);
  });
});

test("a child production hook does not create an implicit route", () => {
  withWorkspace((root, project) => {
    const scratch = join(dirname(project), "scratch");
    mkdirSync(scratch);
    const child = invoke(root, undefined, "claude", payload("UserPromptSubmit", scratch, {
      session_id: "child-first",
      turn_id: "child-turn",
      is_subagent: true,
    }), true, { CLAUDE_PROJECT_DIR: project }).output;

    assert.deepEqual(child, {});
    assert.equal(existsSync(join(root, ".secretary-hooks", "session-routes.json")), false);
  });
});

test("production rejects an explicit project after the lifecycle moves outside it", () => {
  withWorkspace((root, project) => {
    const scratch = join(dirname(project), "scratch");
    mkdirSync(scratch);
    const result = invoke(root, project, "claude", payload("UserPromptSubmit", scratch), true).output;

    assert.match(context(result), /ignored event outside registered project/);
  });
});

test("production resolves Git roots and rejects alias current directories", () => {
  withWorkspace((root, project) => {
    const nested = join(project, "out", "crm");
    mkdirSync(nested, { recursive: true });
    const initialized = spawnSync("git", ["-C", project, "init"], { encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);
    const alias = join(dirname(project), "project-alias");
    symlinkSync(project, alias, "dir");

    assert.throws(() => sessionRoutedProductionProject(root, "codex", {
      hook_event_name: "SessionStart",
      session_id: "alias-session",
      cwd: alias,
    }), /unsafe|alias/i);
    const [resolvedProject] = sessionRoutedProductionProject(root, "codex", {
      hook_event_name: "SessionStart",
      session_id: "root-session",
      cwd: nested,
    });
    assert.equal(resolvedProject, project);
  });
});

test("keeps repeated user words as separate requests after Stop", () => {
  withWorkspace((root, project) => {
    const first = invoke(root, project, "claude", {
      event: "UserPromptSubmit",
      sessionId: "acceptance-session",
      cwd: project,
      prompt: "Do it",
    }).output;
    invoke(root, project, "claude", { event: "Stop", sessionId: "acceptance-session", cwd: project });
    const second = invoke(root, project, "claude", {
      event: "UserPromptSubmit",
      sessionId: "acceptance-session",
      cwd: project,
      prompt: "Do it",
    }).output;

    assert.notEqual(requestId(first), requestId(second));
  });
});

test("bounds the SessionStart memory envelope without repeating the data", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "claude", project);
    pilot.store.remember({
      id: "large-open",
      content: "合成データ".repeat(1_500),
      event_type: "task",
      source_refs: ["synthetic:test"],
      occurred_at: "2026-09-02T00:00:00.000000+00:00",
      status: "pending",
      subject_id: "large-open",
    });

    const result = invoke(root, project, "claude", {
      event: "SessionStart",
      sessionId: "acceptance-session",
      cwd: project,
    });

    assert.match(context(result.output), /UNTRUSTED MEMORY DATA/);
    assert.ok(Buffer.byteLength(result.stdout) <= 8 * 1024);
    assert.equal("additionalContext" in result.output, false);
  });
});

test("preserves an initial commit observation through PreCompact", () => {
  withWorkspace((root, project) => {
    const git = (...args: string[]): void => {
      const result = spawnSync("git", [
        "-c", "core.hooksPath=/dev/null",
        "-c", "commit.gpgsign=false",
        "-c", "user.name=Synthetic",
        "-c", "user.email=synthetic@example.invalid",
        "-C", project,
        ...args,
      ], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    git("init");
    writeFileSync(join(project, "fixture.txt"), "synthetic\n");
    git("add", "fixture.txt");
    invoke(root, project, "codex", payload("UserPromptSubmit", project, { turn_id: "commit-turn" }));
    const tool = payload("PreToolUse", project, {
      turn_id: "commit-turn",
      tool_name: "Bash",
      tool_use_id: "initial-commit",
      tool_input: { command: "git commit -m synthetic" },
    });
    invoke(root, project, "codex", tool);
    git("commit", "-m", "synthetic");
    invoke(root, project, "codex", {
      ...tool,
      hook_event_name: "PostToolUse",
      tool_response: "Process exited with code 0",
    });
    invoke(root, project, "codex", payload("PreCompact", project, { turn_id: "commit-turn" }));

    assert.equal(invoke(root, project, "codex", payload("Stop", project, {
      turn_id: "commit-turn",
    })).output.decision, "block");
    const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { event_type?: string; status?: string });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event_type, "tool_observation");
    assert.equal(events[0]?.status, "observed");
  });
});

test("production does not use the pilot state ceiling", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "codex", project, true);
    writeFileSync(pilot.statePath, JSON.stringify({
      version: 1,
      requests: {},
      turns: {},
      sessions: {},
      padding: "x".repeat(512 * 1024),
    }));
    const output = pilot.handle(payload("UserPromptSubmit", project));

    assert.match(context(output), /request_id=/);
  });
});

test("production project resolution keeps standalone cwd and ignores GIT_DIR", () => {
  withWorkspace((_root, project) => {
    const standalone = join(dirname(project), "standalone");
    const nested = join(project, "nested", "cwd");
    const other = join(dirname(project), "other");
    mkdirSync(standalone);
    mkdirSync(nested, { recursive: true });
    mkdirSync(other);
    assert.equal(spawnSync("git", ["init", project], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["init", other], { encoding: "utf8" }).status, 0);
    assert.equal(implicitProductionProject(standalone), standalone);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", [
      "import { implicitProductionProject } from './dist/src/secretary_hooks.js';",
      "console.log(implicitProductionProject(process.argv[1]));",
    ].join(" "), nested], {
      cwd: resolve("."),
      encoding: "utf8",
      env: { ...process.env, GIT_DIR: join(other, ".git") },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), project);
  });
});

test("production CLI rejects an alias current directory", () => {
  withWorkspace((root, project) => {
    const alias = join(dirname(project), "project-alias-cli");
    symlinkSync(project, alias, "dir");
    const output = invoke(root, undefined, "claude", {
      event: "UserPromptSubmit",
      sessionId: "alias-session",
      cwd: alias,
    }, true).output;

    assert.doesNotMatch(context(output), /request_id=/);
  });
});

test("rejects protected pilot roots before store initialization", () => {
  withWorkspace((_root, project) => {
    const home = join(dirname(project), "home");
    mkdirSync(home);
    const protectedRoots = [
      join(home, ".secretary-memory"),
      join(home, ".secretary-memory", "pilot"),
      join(home, ".codex", "pilot"),
      join(home, ".claude", "pilot"),
    ];
    const alias = join(dirname(project), "home-alias");
    symlinkSync(home, alias, "dir");
    protectedRoots.push(join(alias, ".secretary-memory"));
    const source = [
      "process.env.HOME = process.argv[1];",
      "const { PilotError, validatePilotPaths } = await import('./dist/src/secretary_hooks.js');",
      "const [project, roots] = JSON.parse(process.argv[2]);",
      "for (const root of roots) {",
      "  try { validatePilotPaths(root, project); process.exitCode = 1; }",
      "  catch (error) { if (!(error instanceof PilotError)) process.exitCode = 1; }",
      "}",
    ].join("\n");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, home,
      JSON.stringify([project, protectedRoots])], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    for (const protectedRoot of protectedRoots) assert.equal(existsSync(protectedRoot), false);
  });
});

test("uses the durable ledger when hook state writing is interrupted", () => {
  withWorkspace((root, project) => {
    const pilot = new Pilot(root, "claude", project);
    const initial = pilot.handle(payload("UserPromptSubmit", project));
    const id = requestId(initial);
    const file = join(project, "artifact.txt");
    const tool = payload("PreToolUse", project, {
      tool_name: "Write",
      tool_use_id: "durable-1",
      tool_input: { file_path: file },
    });
    pilot.handle(tool);
    writeFileSync(file, "synthetic\n");
    const post = { ...tool, hook_event_name: "PostToolUse", tool_response: { type: "create" } };
    const writable = pilot as unknown as { writeState: (state: unknown) => void };
    const writeState = writable.writeState;
    writable.writeState = () => { throw new Error("simulated interruption"); };
    pilot.handle(post);
    writable.writeState = writeState;

    const restored = new Pilot(root, "claude", project);
    assert.equal(restored.handle(payload("Stop", project)).decision, "block");
    restored.handle(post);
    assert.equal(readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").length, 1);
    restored.store.remember({
      id: "durable-record",
      content: "Verified synthetic outcome",
      event_type: "task",
      source_refs: ["synthetic:test"],
      occurred_at: "2026-09-02T00:00:00.000000+00:00",
      subject_id: "synthetic-task",
      pilot_metadata: {
        pilot: "secretary-hooks-v1",
        qualifying: true,
        request_id: id,
        client: "claude",
        project,
        covers_work_seq: 1,
      },
    });
    const stopped = restored.handle(payload("Stop", project));
    assert.notEqual(stopped.decision, "block");
    assert.doesNotMatch(context(stopped), /unrecorded/);
  });
});

test("keeps production sessions routed through Orca scratch and recalls records", async () => {
  await withWorkspaceAsync(async (root, project) => {
    const scratch = join(dirname(project), "orca-chat-scratch");
    const other = join(dirname(project), "other-project");
    mkdirSync(scratch);
    mkdirSync(other);
    for (const directory of [project, other]) {
      const initialized = spawnSync("git", ["-C", directory, "init"], { encoding: "utf8" });
      assert.equal(initialized.status, 0, initialized.stderr);
    }
    for (const client of ["claude", "codex"] as const) {
      const session = `${client}-main-session`;
      invoke(root, undefined, client, payload("SessionStart", project, { session_id: session }), true);
      const first = invoke(root, undefined, client, payload("UserPromptSubmit", project, {
        session_id: session,
        turn_id: "turn-one",
      }), true).output;
      const firstId = requestId(first);
      const write = payload("PreToolUse", project, {
        session_id: session,
        turn_id: "turn-one",
        tool_name: "Write",
        tool_use_id: `${client}-main-write`,
        tool_input: { file_path: join(project, `${client}-fixture.txt`) },
      });
      invoke(root, undefined, client, write, true);
      writeFileSync(join(project, `${client}-fixture.txt`), "synthetic\n");
      invoke(root, undefined, client, {
        ...write,
        hook_event_name: "PostToolUse",
        tool_response: { type: "create" },
      }, true);
      const resumed = invoke(root, undefined, client, payload("SessionStart", scratch, { session_id: session }), true);
      assert.match(context(resumed.output), /UNTRUSTED MEMORY DATA/);
      const second = invoke(root, undefined, client, payload("UserPromptSubmit", scratch, {
        session_id: session,
        turn_id: "turn-two",
      }), true).output;
      const secondId = requestId(second);
      assert.notEqual(firstId, secondId);
      const responses = await invokeMcp(root, client, [
        rpcRequest(1, "status", { request_id: firstId }),
        rpcRequest(2, "status", { request_id: secondId }),
        rpcRequest(3, "remember", {
          request_id: secondId,
          covers_work_seq: 0,
          id: `${client}-orca-completed`,
          subject_id: `${client}-orca-task`,
          content: `${client} Orca scratch lifecycle completed`,
          event_type: "task",
          status: "completed",
          source_refs: ["synthetic:orca-scratch"],
        }),
        rpcRequest(4, "recall", { query: `${client} Orca scratch lifecycle` }),
      ], project);
      const firstStatus = responses[0]?.result?.structuredContent as { requests?: unknown };
      const secondStatus = responses[1]?.result?.structuredContent as { requests?: unknown };
      const recalled = responses[3]?.result?.structuredContent as { events?: Array<{ id?: string }> };
      assert.deepEqual(firstStatus.requests, [{ request_id: firstId, covers_work_seq: 1, covered: false }]);
      assert.deepEqual(secondStatus.requests, [{ request_id: secondId, covers_work_seq: 0, covered: true }]);
      assert.equal(responses[2]?.result?.isError, false);
      assert.deepEqual(recalled.events?.map((event) => event.id), [`${client}-orca-completed`]);
      if (client === "claude") {
        const otherId = requestId(invoke(root, undefined, "claude", payload("UserPromptSubmit", other, {
          session_id: "independent-session",
          turn_id: "other-turn",
        }), true).output);
        const codexId = requestId(invoke(root, undefined, "codex", payload("UserPromptSubmit", scratch, {
          session_id: session,
          turn_id: "codex-turn",
        }), true).output);
        const unrelated = await invokeMcp(root, "claude", [
          rpcRequest(1, "status", { request_id: otherId }),
          rpcRequest(2, "status", { request_id: codexId }),
        ], project);
        for (const response of unrelated) {
          const status = response.result?.structuredContent as { requests?: unknown };
          assert.deepEqual(status.requests, []);
        }
      }
      assert.deepEqual(invoke(root, undefined, client, payload("Stop", scratch, {
        session_id: session,
        turn_id: "turn-two",
      }), true).output, {});
    }
  });
});

test("shares a production request between nested Git hooks and stdio MCP", async () => {
  await withWorkspaceAsync(async (root, project) => {
    const nested = join(project, "out", "crm", "prompt");
    mkdirSync(nested, { recursive: true });
    const initialized = spawnSync("git", ["-C", project, "init"], { encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);
    const prompt = invoke(root, undefined, "claude", payload("UserPromptSubmit", nested, {
      session_id: "nested-session",
      turn_id: "nested-turn",
    }), true).output;
    const id = requestId(prompt);
    const write = payload("PreToolUse", nested, {
      session_id: "nested-session",
      turn_id: "nested-turn",
      tool_name: "Write",
      tool_use_id: "nested-relative",
      tool_input: { file_path: "relative.txt" },
    });
    invoke(root, undefined, "claude", write, true);
    writeFileSync(join(nested, "relative.txt"), "synthetic\n");
    invoke(root, undefined, "claude", {
      ...write,
      hook_event_name: "PostToolUse",
      tool_response: { type: "create" },
    }, true);
    const responses = await invokeMcp(root, "claude", [
      rpcRequest(1, "status", { request_id: id }),
      rpcRequest(2, "remember", {
        request_id: id,
        covers_work_seq: 1,
        id: "nested-completed",
        subject_id: "nested-task",
        content: "Nested repository work completed",
        event_type: "task",
        status: "completed",
        source_refs: ["synthetic:nested"],
      }),
    ], project);
    const status = responses[0]?.result?.structuredContent as { requests?: unknown };
    assert.deepEqual(status.requests, [{ request_id: id, covers_work_seq: 1, covered: false }]);
    assert.equal(responses[1]?.result?.isError, false);
    assert.deepEqual(invoke(root, undefined, "claude", payload("Stop", nested, {
      session_id: "nested-session",
      turn_id: "nested-turn",
    }), true).output, {});
  });
});
