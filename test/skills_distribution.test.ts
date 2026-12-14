import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const skill = resolve("skills/secretary-memory");
const runtime = join(skill, "runtime", "src");
const source = resolve("dist/src");
const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { engines: unknown; version: string };

function javascriptFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".js")).sort();
}

test("skills runtime is a tracked, dependency-free copy of the built CLI", () => {
  const skillManifest = JSON.parse(readFileSync(join(skill, "package.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(javascriptFiles(runtime), javascriptFiles(source));
  for (const name of javascriptFiles(source)) {
    assert.equal(readFileSync(join(runtime, name), "utf8"), readFileSync(join(source, name), "utf8"));
  }
  assert.equal(skillManifest.version, manifest.version);
  assert.deepEqual(skillManifest.engines, manifest.engines);
  assert.equal(skillManifest.type, "module");
  assert.equal("dependencies" in skillManifest, false);
  assert.equal("devDependencies" in skillManifest, false);
});

test("an isolated skills copy runs version, setup, MCP, and hook paths", () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "secretary-memory-skill-")));
  const copiedSkill = join(temporary, "secretary-memory");
  const copiedRuntime = join(copiedSkill, "runtime", "src");
  const data = join(temporary, "data");
  const review = join(temporary, "review");
  const project = join(temporary, "project");
  const cli = join(copiedRuntime, "cli.js");
  const hooks = join(copiedRuntime, "hooks_cli.js");
  try {
    cpSync(skill, copiedSkill, { recursive: true });
    assert.equal(execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }), `${manifest.version}\n`);
    execFileSync(process.execPath, [cli, "--root", data, "init"], { encoding: "utf8" });
    execFileSync("git", ["init", project], { encoding: "utf8" });
    execFileSync(process.execPath, [cli, "setup", "--root", data, "--review-dir", review, "--target-project", project], {
      encoding: "utf8",
    });
    const generated = readFileSync(join(review, "codex-config.toml"), "utf8");
    const hookCommand = JSON.parse(readFileSync(join(review, "codex-hooks.json"), "utf8"))
      .hooks.SessionStart[0].hooks[0].command as string;
    assert.match(generated, /runtime\/src\/hooks_cli\.js/);
    assert.match(hookCommand, /runtime\/src\/hooks_cli\.js/);

    const mcp = spawnSync(process.execPath, [cli, "--root", data, "serve"], {
      encoding: "utf8",
      input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`,
    });
    assert.equal(mcp.status, 0, mcp.stderr);
    assert.equal(JSON.parse(mcp.stdout).result.serverInfo.version, manifest.version);

    const hook = spawnSync(process.execPath, [hooks, "--production", "--root", data, "--client", "codex", "--project", project, "handle"], {
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "skill-test", cwd: project }),
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.match(hook.stdout, /UNTRUSTED MEMORY DATA/);
    assert.equal(existsSync(join(copiedSkill, "events.jsonl")), false);
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
});
