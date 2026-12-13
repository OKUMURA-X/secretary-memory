import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { Pilot } from "../src/secretary_hooks.js";
import { codexServer, server } from "../src/autonomous_config.js";
import { pythonAvailable, pythonUnavailableReason } from "./python_available.js";

const CORE = resolve("dist/src/cli.js");
const HOOKS = resolve("dist/src/hooks_cli.js");
const PYTHON_CORE = resolve("secretary_memory.py");
const PYTHON_HOOKS = resolve("secretary_hooks.py");
const PACKAGE_VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;

type RpcMessage = { id?: number; result?: Record<string, unknown>; error?: { code?: number } };

function temporaryRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function request(id: number, method: string, params?: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
}

async function runServer(
  executable: string,
  args: string[],
  lines: string[],
  environment: NodeJS.ProcessEnv = {},
  timeoutMs = 10_000,
  cwd?: string,
): Promise<{ code: number | null; stderr: string; messages: RpcMessage[] }> {
  const child = spawn(executable, args, {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...process.env, ...environment, UV_CACHE_DIR: resolve(".takt/uv-cache") },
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
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
      forceKill = setTimeout(() => { child.kill("SIGKILL"); }, 50);
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      if (timedOut) reject(new Error(`server process did not exit within ${timeoutMs}ms`));
      else resolveClose(exitCode);
    });
  });
  return {
    code,
    stderr,
    messages: stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as RpcMessage),
  };
}

function toolList(message: RpcMessage): unknown {
  return message.result?.tools;
}

test("core MCP server continues after malformed input and honors JSON-RPC responses", async () => {
  const root = temporaryRoot("secretary-memory-mcp-");
  try {
    const result = await runServer(process.execPath, [CORE, "--root", root, "serve"], [
      "not json",
      request(1, "initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      request(2, "ping"),
      request(3, "missing/method"),
      request(4, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: {} }),
    ]);
    assert.equal(result.code, 0, result.stderr);
    const responses = new Map(result.messages.filter((message) => message.id !== undefined)
      .map((message) => [message.id as number, message]));
    assert.equal(responses.get(1)?.result?.protocolVersion, "2025-11-25");
    assert.equal((responses.get(1)?.result?.serverInfo as { version?: string } | undefined)?.version, PACKAGE_VERSION);
    assert.deepEqual(responses.get(2)?.result, {});
    assert.equal(responses.get(3)?.error?.code, -32601);
    assert.equal(responses.get(4)?.result?.protocolVersion, "2024-11-05");
    assert.equal(responses.size, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("MCP test runner terminates a server that ignores stdin closure", async () => {
  await assert.rejects(
    runServer(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000)"], [], {}, 50),
    /did not exit within 50ms/,
  );
});

test("core and pilot global-bin paths return the package version", async () => {
  const parent = temporaryRoot("secretary-memory-mcp-bin-");
  const root = join(parent, "memory");
  const project = join(parent, "project");
  const coreBin = join(parent, "secretary-memory");
  const hooksBin = join(parent, "secretary-hooks");
  mkdirSync(project);
  symlinkSync(CORE, coreBin);
  symlinkSync(HOOKS, hooksBin);
  const input = [request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} })];
  try {
    const core = await runServer(process.execPath, [coreBin, "--root", root, "serve"], input);
    const pilot = await runServer(process.execPath, [hooksBin, "--root", root, "--client", "codex", "--project", project, "serve"], input);
    for (const result of [core, pilot]) {
      assert.equal(result.code, 0, result.stderr);
      assert.equal((result.messages[0]?.result?.serverInfo as { version?: string }).version, PACKAGE_VERSION);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("generated client servers start the production adapter", async () => {
  const parent = realpathSync(temporaryRoot("secretary-memory-mcp-generated-"));
  const root = join(parent, "memory");
  const workspace = join(parent, "workspace");
  mkdirSync(workspace);
  const initialized = spawnSync("git", ["init", workspace], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const input = [
    request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }),
    request(2, "tools/call", { name: "status", arguments: {} }),
  ];
  try {
    for (const launch of [server("claude", root), codexServer(root) as { command: string; args: string[] }]) {
      const result = await runServer(launch.command, launch.args, input, {}, 10_000, workspace);
      assert.equal(result.code, 0, result.stderr);
      const status = result.messages[1]?.result?.structuredContent as { root?: string; current_time?: unknown };
      assert.equal(status.root, root);
      assert.notEqual(status.current_time, undefined);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
test("core and pilot MCP tool lists match the Python servers", {
  skip: pythonAvailable ? false : pythonUnavailableReason,
}, async () => {
  const parent = temporaryRoot("secretary-memory-mcp-list-");
  const root = join(parent, "memory");
  const project = join(parent, "project");
  mkdirSync(project);
  const input = [
    request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    request(2, "tools/list"),
  ];
  try {
    const pythonCore = await runServer("uv", ["run", "--offline", "--python", "3.14.9", "python", PYTHON_CORE, "--root", root, "serve"], input);
    const typescriptCore = await runServer(process.execPath, [CORE, "--root", root, "serve"], input);
    assert.equal(typescriptCore.code, 0, typescriptCore.stderr);
    assert.equal((typescriptCore.messages[0]?.result?.serverInfo as { version?: string } | undefined)?.version, PACKAGE_VERSION);
    assert.deepEqual(toolList(typescriptCore.messages[1] as RpcMessage), toolList(pythonCore.messages[1] as RpcMessage));
    const pythonPilot = await runServer("uv", ["run", "--offline", "--python", "3.14.9", "python", PYTHON_HOOKS, "--root", root, "--client", "codex", "--project", project, "serve"], input);
    const typescriptPilot = await runServer(process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "serve"], input);
    assert.equal(typescriptPilot.code, 0, typescriptPilot.stderr);
    assert.equal((typescriptPilot.messages[0]?.result?.serverInfo as { version?: string } | undefined)?.version, PACKAGE_VERSION);
    assert.deepEqual(toolList(typescriptPilot.messages[1] as RpcMessage), toolList(pythonPilot.messages[1] as RpcMessage));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("pilot status publishes and enforces its open limit", {
  skip: pythonAvailable ? false : pythonUnavailableReason,
}, async () => {
  const parent = temporaryRoot("secretary-memory-mcp-status-limit-");
  const root = join(parent, "memory");
  const project = join(parent, "project");
  mkdirSync(project);
  const initialize = [
    request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  ];
  try {
    const launches: Array<[string, string[]]> = [
      ["uv", ["run", "--offline", "--python", "3.14.9", "python", PYTHON_HOOKS, "--root", root, "--client", "codex", "--project", project, "serve"]],
      [process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "serve"]],
    ];
    const errors: Array<Map<number, unknown>> = [];
    for (const [executable, args] of launches) {
      const errorsByLimit = new Map<number, unknown>();
      const listed = await runServer(executable, args, [...initialize, request(2, "tools/list")]);
      assert.equal(listed.code, 0, listed.stderr);
      const tools = toolList(listed.messages.find((message) => message.id === 2) as RpcMessage) as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
      const status = tools.find((tool) => tool.name === "status");
      assert.deepEqual(status?.inputSchema.properties.open_limit, {
        default: 50,
        maximum: 200,
        minimum: 1,
        title: "Open Limit",
        type: "integer",
      });
      for (const [arguments_, expected] of [
        [{ open_limit: 0 }, undefined],
        [{ open_limit: 1 }, 1],
        [{ open_limit: 200 }, 200],
        [{ open_limit: 201 }, undefined],
        [{}, 50],
      ] as const) {
        const result = await runServer(executable, args, [
          ...initialize,
          request(2, "tools/call", { name: "status", arguments: arguments_ }),
        ]);
        assert.equal(result.code, 0, result.stderr);
        const response = result.messages.find((message) => message.id === 2);
        if (expected === undefined) {
          assert.ok(response?.result?.isError || response?.error);
          errorsByLimit.set(arguments_.open_limit, response?.result ?? response?.error);
        } else {
          const content = response?.result?.structuredContent as { open_limit: number };
          assert.equal(content.open_limit, expected);
        }
      }
      errors.push(errorsByLimit);
    }
    assert.deepEqual(errors[0], errors[1]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("pilot MCP writes coverage and child sessions reject writes", async () => {
  const parent = temporaryRoot("secretary-memory-mcp-pilot-");
  const root = join(parent, "memory");
  const project = join(parent, "project");
  mkdirSync(project);
  try {
    const started = spawnSync(process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "handle"], {
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "session", turn_id: "turn", cwd: project }),
    });
    assert.equal(started.status, 0, started.stderr);
    const requestId = /request_id=(req-[a-f0-9]+)/.exec(started.stdout)?.[1];
    assert.ok(requestId);
    const changed = join(project, "changed.txt");
    const tool = {
      session_id: "session",
      turn_id: "turn",
      cwd: project,
      tool_name: "Write",
      tool_use_id: "write-1",
      tool_input: { file_path: changed },
    };
    spawnSync(process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "handle"], {
      encoding: "utf8",
      input: JSON.stringify({ ...tool, hook_event_name: "PreToolUse" }),
    });
    writeFileSync(changed, "changed\n");
    const post = spawnSync(process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "handle"], {
      encoding: "utf8",
      input: JSON.stringify({ ...tool, hook_event_name: "PostToolUse", success: true }),
    });
    assert.equal(post.status, 0, post.stderr);
    const normal = await runServer(process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "serve"], [
      request(1, "tools/call", { name: "status", arguments: { request_id: requestId } }),
      request(2, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: "1",
        id: "mcp-covered-event",
        subject_id: "mcp-subject",
        content: "MCP coverage record",
        event_type: "task",
        source_refs: ["test:mcp"],
      } }),
      request(3, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: 1,
        id: "invalid-derived-event",
        subject_id: "mcp-subject",
        content: "invalid MCP record",
        event_type: "task",
        source_refs: ["test:mcp"],
        derived_from: [1],
      } }),
      request(4, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: "",
        id: "empty-sequence-event",
        subject_id: "mcp-subject",
        content: "invalid MCP record",
        event_type: "task",
        source_refs: ["test:mcp"],
      } }),
      request(5, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: " 1",
        id: "space-sequence-event",
        subject_id: "mcp-subject",
        content: "invalid MCP record",
        event_type: "task",
        source_refs: ["test:mcp"],
      } }),
      request(6, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: "1.0",
        id: "decimal-sequence-event",
        subject_id: "mcp-subject",
        content: "invalid MCP record",
        event_type: "task",
        source_refs: ["test:mcp"],
      } }),
      request(7, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: "1e0",
        id: "exponent-sequence-event",
        subject_id: "mcp-subject",
        content: "invalid MCP record",
        event_type: "task",
        source_refs: ["test:mcp"],
      } }),
      request(8, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: null,
        id: "null-sequence-event",
        subject_id: "mcp-subject",
        content: "invalid MCP record",
        event_type: "task",
        source_refs: ["test:mcp"],
      } }),
      request(9, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: 1,
        id: "object-source-event",
        subject_id: "mcp-subject",
        content: "invalid MCP record",
        event_type: "task",
        source_refs: {},
      } }),
      request(10, "tools/call", { name: "correct", arguments: {
        request_id: requestId,
        target_id: "mcp-covered-event",
        content: "corrected MCP coverage record",
        source_refs: ["test:mcp"],
        occurred_at: "2026-01-01T00:00:00+00:00",
      } }),
    ]);
    assert.equal(normal.code, 0, normal.stderr);
    const status = normal.messages[0]?.result?.structuredContent as { requests?: Array<{ covers_work_seq?: number }> };
    assert.equal(status.requests?.[0]?.covers_work_seq, 1);
    assert.equal(normal.messages[1]?.result?.isError, false, JSON.stringify(normal.messages));
    for (const index of [2, 3, 4, 5, 6, 7, 8]) {
      assert.equal(normal.messages[index]?.result?.isError, true);
    }
    assert.equal(normal.messages[9]?.result?.isError, false);
    const stopped = spawnSync(process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "handle"], {
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "Stop", session_id: "session", turn_id: "turn", cwd: project }),
    });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.doesNotMatch(stopped.stdout, /"decision":"block"/);
    const child = await runServer(process.execPath, [HOOKS, "--root", root, "--client", "codex", "--project", project, "serve"], [
      request(1, "tools/call", { name: "remember", arguments: {
        request_id: requestId,
        covers_work_seq: 0,
        id: "child-write",
        subject_id: "child-subject",
        content: "must not persist",
        event_type: "task",
        source_refs: ["test:child"],
      } }),
      request(2, "tools/call", { name: "correct", arguments: {
        request_id: requestId,
        target_id: "mcp-covered-event",
        content: "must not correct",
        source_refs: ["test:child"],
        occurred_at: "2026-01-01T00:00:00+00:00",
      } }),
      request(3, "tools/call", { name: "forget", arguments: {
        request_id: requestId,
        target_id: "mcp-covered-event",
      } }),
      request(4, "tools/call", { name: "recall", arguments: { query: "" } }),
    ], { SECRETARY_MEMORY_CHILD: "1" });
    assert.equal(child.code, 0, child.stderr);
    for (const index of [0, 1, 2]) {
      assert.equal(child.messages[index]?.result?.isError, true);
      const content = child.messages[index]?.result?.content as Array<{ text?: string }> | undefined;
      assert.match(content?.[0]?.text ?? "", /Child sessions cannot write; the parent records results\./);
    }
    assert.equal(child.messages[3]?.result?.isError, false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("pilot MCP rejects unknown and future records and returns an idempotent receipt", async () => {
  const parent = temporaryRoot("secretary-memory-mcp-receipt-");
  const root = join(parent, "memory");
  const project = join(parent, "project");
  mkdirSync(project);
  try {
    const started = spawnSync(process.execPath, [
      HOOKS,
      "--root",
      root,
      "--client",
      "codex",
      "--project",
      project,
      "handle",
    ], {
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "receipt-session",
        turn_id: "receipt-turn",
        cwd: project,
      }),
    });
    assert.equal(started.status, 0, started.stderr);
    const requestId = /request_id=(req-[a-f0-9]+)/.exec(started.stdout)?.[1];
    assert.ok(requestId);
    const file = join(project, "changed.txt");
    const tool = {
      session_id: "receipt-session",
      turn_id: "receipt-turn",
      cwd: project,
      tool_name: "Write",
      tool_use_id: "receipt-write",
      tool_input: { file_path: file },
    };
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      if (event === "PostToolUse") writeFileSync(file, "changed\n");
      const result = spawnSync(process.execPath, [
        HOOKS,
        "--root",
        root,
        "--client",
        "codex",
        "--project",
        project,
        "handle",
      ], {
        encoding: "utf8",
        input: JSON.stringify({ ...tool, hook_event_name: event, success: true }),
      });
      assert.equal(result.status, 0, result.stderr);
    }
    const initialStop = spawnSync(process.execPath, [
      HOOKS,
      "--root",
      root,
      "--client",
      "codex",
      "--project",
      project,
      "handle",
    ], {
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "Stop",
        session_id: "receipt-session",
        turn_id: "receipt-turn",
        cwd: project,
      }),
    });
    assert.equal(initialStop.status, 0, initialStop.stderr);
    assert.match(initialStop.stdout, /"decision":"block"/);
    const argumentsFor = (id: string, occurredAt?: string): Record<string, unknown> => ({
      request_id: id,
      covers_work_seq: 1,
      id: "receipt-event",
      subject_id: "receipt-subject",
      content: "completed receipt work",
      event_type: "task",
      status: "completed",
      source_refs: ["test:mcp"],
      ...(occurredAt === undefined ? {} : { occurred_at: occurredAt }),
    });
    const result = await runServer(process.execPath, [
      HOOKS,
      "--root",
      root,
      "--client",
      "codex",
      "--project",
      project,
      "serve",
    ], [
      request(1, "tools/call", { name: "remember", arguments: argumentsFor("unknown") }),
      request(2, "tools/call", { name: "remember", arguments: argumentsFor(requestId, "9999-01-01T00:00:00Z") }),
      request(3, "tools/call", { name: "remember", arguments: argumentsFor(requestId) }),
      request(4, "tools/call", { name: "remember", arguments: argumentsFor(requestId) }),
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.messages[0]?.result?.isError, true);
    assert.equal(result.messages[1]?.result?.isError, true);
    assert.equal(result.messages[2]?.result?.isError, false);
    assert.deepEqual(result.messages[2]?.result?.structuredContent, result.messages[3]?.result?.structuredContent);
    const claudePrompt = new Pilot(root, "claude", project).handle({
      hook_event_name: "UserPromptSubmit",
      session_id: "claude-receipt-session",
      turn_id: "claude-receipt-turn",
      cwd: project,
    });
    const claudeRequest = /request_id=(req-[a-f0-9]+)/.exec(String((claudePrompt.hookSpecificOutput as {
      additionalContext?: string;
    }).additionalContext))?.[1];
    assert.ok(claudeRequest);
    const corrected = await runServer(process.execPath, [
      HOOKS,
      "--root",
      root,
      "--client",
      "claude",
      "--project",
      project,
      "serve",
    ], [request(5, "tools/call", {
      name: "correct",
      arguments: {
        request_id: claudeRequest,
        target_id: "receipt-event",
        content: "corrected receipt work",
        source_refs: ["test:mcp-correct"],
        occurred_at: "2026-01-01T00:00:00+00:00",
      },
    })]);
    assert.equal(corrected.code, 0, corrected.stderr);
    assert.equal(corrected.messages[0]?.result?.isError, false);
    const correctedId = (corrected.messages[0]?.result?.structuredContent as {
      receipt: { event_id: string };
    }).receipt.event_id;
    const forgotten = await runServer(process.execPath, [
      HOOKS,
      "--root",
      root,
      "--client",
      "codex",
      "--project",
      project,
      "serve",
    ], [
      request(6, "tools/call", {
        name: "forget",
        arguments: { request_id: requestId, target_id: correctedId },
      }),
      request(7, "tools/call", { name: "remember", arguments: argumentsFor(claudeRequest) }),
    ]);
    assert.equal(forgotten.code, 0, forgotten.stderr);
    assert.equal(forgotten.messages[0]?.result?.isError, false);
    assert.equal(forgotten.messages[1]?.result?.isError, true);
    const stopped = spawnSync(process.execPath, [
      HOOKS,
      "--root",
      root,
      "--client",
      "codex",
      "--project",
      project,
      "handle",
    ], {
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "Stop",
        session_id: "receipt-session",
        turn_id: "receipt-turn",
        cwd: project,
      }),
    });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(stopped.stdout, /unrecorded/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("core MCP tools persist correction and forget across server restarts", async () => {
  const root = temporaryRoot("secretary-memory-mcp-tools-");
  try {
    const first = await runServer(process.execPath, [CORE, "--root", root, "serve"], [
      request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }),
      request(2, "tools/call", { name: "remember", arguments: {
        id: "fact",
        content: "Old fact",
        event_type: "note",
        memory_candidate: "working",
        status: "in_progress",
        occurred_at: "2026-01-01T00:00:00+00:00",
        source_refs: ["synthetic:test"],
      } }),
      request(3, "tools/call", { name: "recall", arguments: { query: "Old fact" } }),
      request(4, "tools/call", { name: "recall", arguments: { query: "   " } }),
      request(5, "tools/call", { name: "correct", arguments: {
        target_id: "fact",
        content: "New fact",
        occurred_at: "2026-01-01T00:00:00+00:00",
        source_refs: ["synthetic:correction"],
      } }),
    ]);
    assert.equal(first.code, 0, first.stderr);
    const queried = first.messages[2]?.result?.structuredContent as { working_memory?: unknown };
    const blank = first.messages[3]?.result?.structuredContent as { working_memory?: string };
    const corrected = first.messages[4]?.result?.structuredContent as { id: string };
    assert.equal(queried.working_memory, null);
    assert.match(blank.working_memory ?? "", /Old fact/);
    assert.ok(corrected.id);

    const second = await runServer(process.execPath, [CORE, "--root", root, "serve"], [
      request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }),
      request(2, "tools/call", { name: "recall", arguments: {} }),
      request(3, "tools/call", { name: "status", arguments: {} }),
      request(4, "tools/call", { name: "forget", arguments: { target_id: corrected.id } }),
      request(5, "tools/call", { name: "recall", arguments: {} }),
    ]);
    assert.equal(second.code, 0, second.stderr);
    const recalled = second.messages[1]?.result?.structuredContent as { events: Array<{ id: string }> };
    const status = second.messages[2]?.result?.structuredContent as { stale_event_count: number };
    const forgotten = second.messages[4]?.result?.structuredContent as { events: unknown[] };
    assert.deepEqual(recalled.events.map((event) => event.id), [corrected.id]);
    assert.equal(status.stale_event_count, 0);
    assert.deepEqual(forgotten.events, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("core MCP recall-related and completed-tasks use the stdio server", async () => {
  const root = temporaryRoot("secretary-memory-mcp-report-");
  try {
    const result = await runServer(process.execPath, [CORE, "--root", root, "serve"], [
      request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }),
      request(2, "tools/call", { name: "remember", arguments: {
        id: "completed-one",
        content: "completed project report",
        event_type: "task",
        status: "completed",
        subject_id: "task-report",
        occurred_at: "2026-01-01T00:00:00+00:00",
        source_refs: ["synthetic:completed-one"],
      } }),
      request(3, "tools/call", { name: "remember", arguments: {
        id: "completed-two",
        content: "completed project report two",
        event_type: "task",
        status: "completed",
        subject_id: "task-report-two",
        occurred_at: "2026-01-01T01:00:00+00:00",
        source_refs: ["synthetic:completed-two"],
      } }),
      request(4, "tools/call", { name: "recall_related", arguments: { query: "task-report" } }),
      request(5, "tools/call", { name: "completed_tasks", arguments: {
        start: "2026-01-01",
        end: "2026-01-01",
        timezone: "UTC",
        limit: 1,
      } }),
    ]);
    assert.equal(result.code, 0, result.stderr);
    const related = result.messages[3]?.result?.structuredContent as { events: Array<{ id: string }> };
    const tasks = result.messages[4]?.result?.structuredContent as {
      total_tasks: number;
      rows: Array<{ representative_event_id: string }>;
      next_offset: number;
      source_snapshot_digest: string;
    };
    assert.deepEqual(related.events.map((event) => event.id), ["completed-two", "completed-one"]);
    assert.equal(tasks.total_tasks, 2);
    assert.deepEqual(tasks.rows.map((row) => row.representative_event_id), ["completed-one"]);
    const pages = await runServer(process.execPath, [CORE, "--root", root, "serve"], [
      request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} }),
      request(2, "tools/call", { name: "completed_tasks", arguments: {
        start: "2026-01-01", end: "2026-01-01", timezone: "UTC", limit: 1,
        offset: tasks.next_offset, snapshot_digest: tasks.source_snapshot_digest,
      } }),
      request(3, "tools/call", { name: "completed_tasks", arguments: {
        start: "2026-01-01", end: "2026-01-01", timezone: "UTC", limit: 1, offset: 1,
      } }),
    ]);
    assert.equal(pages.code, 0, pages.stderr);
    const second = pages.messages[1]?.result?.structuredContent as { rows: Array<{ representative_event_id: string }> };
    assert.deepEqual(second.rows.map((row) => row.representative_event_id), ["completed-two"]);
    assert.equal(pages.messages[2]?.result?.isError, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("production hook MCP recalls local relations for both clients", async () => {
  const parent = realpathSync(temporaryRoot("secretary-memory-mcp-relations-"));
  const root = join(parent, "memory");
  const project = join(parent, "project");
  mkdirSync(project);
  try {
    const store = new Pilot(root, "claude", project, true).store;
    store.remember({
      id: "local-root",
      content: "local relation",
      event_type: "task",
      subject_id: "local-task",
      occurred_at: "2026-01-01T00:00:00+00:00",
      source_refs: ["synthetic:local"],
    });
    store.remember({
      id: "local-peer",
      content: "local peer",
      event_type: "task",
      subject_id: "local-task",
      occurred_at: "2026-01-01T00:00:01+00:00",
      source_refs: ["synthetic:local-peer"],
    });
    for (const client of ["claude", "codex"]) {
      const result = await runServer(process.execPath, [
        HOOKS,
        "--production",
        "--root",
        root,
        "--client",
        client,
        "--project",
        project,
        "serve",
      ], [request(1, "tools/call", { name: "recall_related", arguments: { query: "local relation" } })]);
      assert.equal(result.code, 0, result.stderr);
      const related = result.messages[0]?.result?.structuredContent as {
        events: Array<{ id: string }>;
        fallback: { used: boolean };
        retrieval_mode: string;
      };
      assert.equal(related.retrieval_mode, "ontology_local");
      assert.equal(related.fallback.used, false);
      assert.deepEqual(new Set(related.events.map((event) => event.id)), new Set(["local-root", "local-peer"]));
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("pilot MCP keeps tool feedback observed and scopes open work by subject", async () => {
  const parent = temporaryRoot("secretary-memory-mcp-status-");
  const root = join(parent, "memory");
  const project = join(parent, "project");
  mkdirSync(project);
  try {
    const pilot = new Pilot(root, "codex", project);
    const prompt = pilot.handle({
      hook_event_name: "UserPromptSubmit",
      session_id: "status-session",
      turn_id: "status-turn",
      cwd: project,
    });
    const requestId = /request_id=(req-[a-f0-9]+)/.exec(String((prompt.hookSpecificOutput as {
      additionalContext?: string;
    }).additionalContext))?.[1];
    assert.ok(requestId);
    const file = join(project, "fixture.txt");
    const tool = {
      session_id: "status-session",
      turn_id: "status-turn",
      cwd: project,
      tool_name: "Write",
      tool_use_id: "status-write",
      tool_input: { file_path: file },
    };
    pilot.handle({ ...tool, hook_event_name: "PreToolUse" });
    writeFileSync(file, "changed\n");
    pilot.handle({ ...tool, hook_event_name: "PostToolUse", tool_response: { type: "create" } });
    pilot.store.remember({
      id: "first-working",
      content: "first working",
      event_type: "task",
      memory_candidate: "working",
      status: "in_progress",
      subject_id: "first",
      occurred_at: "2026-01-01T00:00:00+00:00",
      source_refs: ["synthetic:first"],
      pilot_metadata: { pilot: "secretary-hooks-v1", client: "codex", project },
    });
    pilot.store.remember({
      id: "first-observed",
      content: "first observed",
      event_type: "task",
      memory_candidate: "working",
      status: "observed",
      subject_id: "first",
      occurred_at: "2026-01-01T00:00:01+00:00",
      source_refs: ["synthetic:first"],
      pilot_metadata: { pilot: "secretary-hooks-v1", client: "codex", project },
    });
    const result = await runServer(process.execPath, [
      HOOKS,
      "--root",
      root,
      "--client",
      "codex",
      "--project",
      project,
      "serve",
    ], [
      request(1, "tools/call", {
        name: "remember",
        arguments: {
          request_id: requestId,
          covers_work_seq: 1,
          id: "tool-feedback-record",
          subject_id: "feedback-search",
          content: "Search returned no matching record",
          event_type: "tool_feedback",
          status: "observed",
          source_refs: ["synthetic:feedback"],
        },
      }),
      request(2, "tools/call", {
        name: "remember",
        arguments: {
          request_id: requestId,
          covers_work_seq: 1,
          id: "completed-tool-feedback",
          subject_id: "feedback-search",
          content: "Search returned no matching record",
          event_type: "tool_feedback",
          status: "completed",
          source_refs: ["synthetic:feedback"],
        },
      }),
      request(3, "tools/call", { name: "status", arguments: { open_limit: 10 } }),
      request(4, "tools/call", { name: "recall", arguments: { query: "tool-feedback-record" } }),
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.messages[0]?.result?.isError, false);
    assert.equal(result.messages[1]?.result?.isError, true);
    const receipt = result.messages[0]?.result?.structuredContent as {
      receipt: { qualifying: boolean };
    };
    assert.equal(receipt.receipt.qualifying, false);
    const status = result.messages[2]?.result?.structuredContent as {
      open_working: Array<{ subject_id: string; event_id: string; status: string }>;
      open_working_total: number;
      open_limit: number;
    };
    assert.equal(status.open_working.length, 1);
    assert.equal(status.open_working[0]?.subject_id, "first");
    assert.equal(status.open_working[0]?.event_id, "first-working");
    assert.equal(status.open_working[0]?.status, "in_progress");
    assert.equal(status.open_working_total, 1);
    assert.equal(status.open_limit, 10);
    const recalled = result.messages[3]?.result?.structuredContent as { events: Array<{ id: string }> };
    assert.deepEqual(recalled.events.map((event) => event.id), ["tool-feedback-record"]);
    const stopped = pilot.handle({ ...tool, hook_event_name: "Stop" });
    assert.equal(stopped.decision, "block");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
