import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

type ConfigModule = {
  hooks(existing: Record<string, unknown>, client: string, root: string): Record<string, unknown>;
  server(client: string, root: string): { command: string; args: string[] };
  claudeSettings(existing: Record<string, unknown>, root: string): Record<string, unknown>;
  memoryRules(existing: string): string;
};

async function configModule(): Promise<ConfigModule> {
  const file = pathToFileURL(resolve("dist/src/autonomous_config.js")).href;
  return await import(file) as ConfigModule;
}

function command(root: string, client: string, terminal = "handle"): string {
  return [
    "/usr/bin/uv",
    "run",
    "--frozen",
    "--project",
    "/old/package",
    "python",
    "/old/package/secretary_hooks.py",
    "--production",
    "--root",
    root,
    "--client",
    client,
    terminal,
  ].join(" ");
}

test("hooks replaces only matching legacy Python handlers for the selected client", async () => {
  const config = await configModule();
  const oldPython = command("/old/data", "codex");
  const wrongClient = command("/old/data", "claude");
  const wrongTerminal = command("/old/data", "codex", "serve");
  const tooShort = "/usr/bin/uv run --frozen --project /old/package python /old/package/secretary_hooks.py";
  const existing = {
    Stop: [{ hooks: [
      { command: oldPython },
      { command: wrongClient },
      { command: wrongTerminal },
      { command: tooShort },
      { command: "notify" },
    ] }],
  };

  const generated = config.hooks(existing, "codex", "/new/data");
  const handlers = ((generated.Stop as Array<Record<string, unknown>>)[0]?.hooks as Array<Record<string, unknown>>)
    .map((handler) => handler.command);

  assert.equal(handlers.includes(oldPython), false);
  assert.equal(handlers.includes(wrongClient), true);
  assert.equal(handlers.includes(wrongTerminal), true);
  assert.equal(handlers.includes(tooShort), true);
  assert.equal(handlers.includes("notify"), true);
  assert.equal(handlers.filter((value) => String(value).includes("/new/data")).length, 1);
  assert.deepEqual(existing.Stop[0].hooks[0], { command: oldPython });
});

test("hooks replaces a prior Node handler only from this package", async () => {
  const config = await configModule();
  const prior = config.server("codex", "/old/data");
  const oldCommand = [prior.command, ...prior.args.slice(0, -1), "handle"].join(" ");
  const otherCommand = [process.execPath, "/other/hooks_cli.js", "--production", "--root", "/old/data", "--client", "codex", "handle"].join(" ");
  const generated = config.hooks({ Stop: [{ hooks: [{ command: oldCommand }, { command: otherCommand }] }] }, "codex", "/new/data");
  const commands = ((generated.Stop as Array<Record<string, unknown>>)[0]?.hooks as Array<Record<string, unknown>>).map((handler) => String(handler.command));
  assert.equal(commands.includes(oldCommand), false);
  assert.equal(commands.includes(otherCommand), true);
  assert.equal(commands.filter((value) => value.includes("/new/data")).length, 1);
});

test("hooks replaces an installed handler after Node and package paths change", async () => {
  const config = await configModule();
  const oldNpmCommand = [
    "/old/node/bin/node",
    "/old/node_modules/secretary-memory/dist/src/hooks_cli.js",
    "--production",
    "--root",
    "/old/data",
    "--client",
    "codex",
    "handle",
  ].join(" ");
  const oldSkillsCommand = oldNpmCommand.replace(
    "/old/node_modules/secretary-memory/dist/src/hooks_cli.js",
    "/old/.codex/skills/secretary-memory/runtime/src/hooks_cli.js",
  );
  const otherClient = oldNpmCommand.replace("--client codex", "--client claude");
  const otherEntrypoint = oldNpmCommand.replace(
    "/old/node_modules/secretary-memory/dist/src/hooks_cli.js",
    "/other/hooks_cli.js",
  );
  const wrongTerminal = oldNpmCommand.replace(/ handle$/u, " serve");
  const existing = { Stop: [{ hooks: [
    { command: oldNpmCommand },
    { command: oldSkillsCommand },
    { command: otherClient },
    { command: otherEntrypoint },
    { command: wrongTerminal },
  ] }] };

  const first = config.hooks(existing, "codex", "/new/data") as Record<string, Array<Record<string, unknown>>>;
  const second = config.hooks(first, "codex", "/new/data");
  const commands = (first.Stop[0]?.hooks as Array<{ command: string }>).map((handler) => handler.command);

  assert.equal(commands.includes(oldNpmCommand), false);
  assert.equal(commands.includes(oldSkillsCommand), false);
  assert.equal(commands.includes(otherClient), true);
  assert.equal(commands.includes(otherEntrypoint), true);
  assert.equal(commands.includes(wrongTerminal), true);
  assert.equal(commands.filter((value) => value.includes("--root /new/data")).length, 1);
  assert.deepEqual(second, first);
});

test("hooks retains malformed commands and removes an emptied matched group", async () => {
  const config = await configModule();
  const prior = config.server("codex", "/old/data");
  const oldCommand = [prior.command, ...prior.args.slice(0, -1), "handle"].join(" ");
  const existing = {
    Stop: [{ matcher: "Bash", hooks: [{ command: oldCommand }] }],
    PreToolUse: [{ hooks: [{ command: "unterminated ' command" }, { command: "echo secretary_hooks.py" }] }],
  };
  const generated = config.hooks(existing, "codex", "/new/data") as Record<string, Array<Record<string, unknown>>>;
  assert.equal(generated.Stop.some((group) => group.matcher === "Bash"), false);
  const pre = generated.PreToolUse[0]?.hooks as Array<{ command: string }>;
  assert.deepEqual(pre.slice(0, 2), existing.PreToolUse[0].hooks);
});

test("hooks retains matcher groups while replacing only owned handlers", async () => {
  const config = await configModule();
  const prior = config.server("codex", "/old/data");
  const owned = [prior.command, ...prior.args.slice(0, -1), "handle"].join(" ");
  const existing = {
    Stop: [
      { matcher: "Bash", hooks: [{ command: owned }, { command: "notify" }] },
      { hooks: [{ command: owned }, { command: "unmatched-notify" }] },
    ],
    PreToolUse: [{ matcher: "Write|Edit", hooks: [{ command: "secret-guard" }] }],
  };
  const generated = config.hooks(existing, "codex", "/new/data") as Record<string, Array<Record<string, unknown>>>;
  assert.deepEqual((generated.Stop[0]?.hooks as Array<{ command: string }>).map((handler) => handler.command), ["notify"]);
  assert.equal(generated.Stop[0]?.matcher, "Bash");
  const unmatched = generated.Stop[1]?.hooks as Array<{ command: string }>;
  assert.equal(unmatched[0]?.command, "unmatched-notify");
  assert.match(unmatched[1]?.command ?? "", /--root \/new\/data/);
  assert.equal(generated.PreToolUse[0]?.matcher, "Write|Edit");
  assert.deepEqual((generated.PreToolUse[0]?.hooks as Array<{ command: string }>).map((handler) => handler.command), ["secret-guard"]);
  assert.deepEqual(config.hooks(generated, "codex", "/new/data"), generated);
});

test("Claude settings preserve unrelated values and generated memory rules are idempotent", async () => {
  const config = await configModule();
  const settings = config.claudeSettings({
    permissions: { deny: ["Bash(rm *)"] },
    enabledPlugins: { other: true },
  }, "/synthetic/data") as Record<string, Record<string, unknown>>;
  assert.deepEqual((settings.permissions as { deny: string[] }).deny, ["Bash(rm *)"]);
  assert.equal((settings.enabledPlugins as Record<string, boolean>).other, true);
  const source = "# Rules\n\n## 記憶\nold recorder\n\n# Communication Rules\nkeep me\n";
  const rules = config.memoryRules(source);
  assert.match(rules, /## 記憶\nold recorder/);
  assert.match(rules, /# Communication Rules\nkeep me/);
  assert.equal((rules.match(/^## Secretary Memory$/gmu) ?? []).length, 1);
  assert.equal(config.memoryRules(rules), rules);
});

test("server uses the running Node binary and a resolved installed hooks entrypoint", async () => {
  const config = await configModule();
  const generated = config.server("codex", "/synthetic/data");

  assert.equal(generated.command, process.execPath);
  assert.deepEqual(generated.args.slice(1), [
    "--production",
    "--root",
    "/synthetic/data",
    "--client",
    "codex",
    "serve",
  ]);
  assert.match(String(generated.args[0]), /dist\/src\/hooks_cli\.js$/);
});

test("setup writes only review artifacts and pilot creates an isolated bundle", () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "secretary-memory-config-cli-")));
  const root = join(temporary, "data");
  const review = join(temporary, "review");
  const pilot = join(temporary, "pilot");
  const cli = resolve("dist/src/cli.js");
  try {
    const setup = execFileSync(process.execPath, [
      cli,
      "setup",
      "--root",
      root,
      "--review-dir",
      review,
    ], { encoding: "utf8" });
    assert.equal(JSON.parse(setup).installed, false);
    for (const name of [
      "codex-config.toml",
      "codex-hooks.json",
      "claude-settings.json",
      "claude-mcp.json",
      "memory-rules.md",
    ]) {
      assert.equal(existsSync(join(review, name)), true);
      assert.equal(statSync(join(review, name)).mode & 0o777, 0o600);
    }
    assert.equal(statSync(review).mode & 0o777, 0o700);
    assert.throws(() => execFileSync(process.execPath, [
      cli,
      "setup",
      "--root",
      root,
      "--review-dir",
      review,
    ], { encoding: "utf8", stdio: "pipe" }));
    const claude = JSON.parse(readFileSync(join(review, "claude-settings.json"), "utf8"));
    const hook = claude.hooks.SessionStart[0].hooks[0].command as string;
    assert.match(hook, /dist\/src\/hooks_cli\.js/);
    assert.equal(hook.includes(root), true);
    assert.match(
      readFileSync(join(review, "codex-config.toml"), "utf8"),
      /^env_vars = \["SECRETARY_MEMORY_CHILD"\]$/mu,
    );

    const created = JSON.parse(execFileSync(process.execPath, [
      cli,
      "pilot",
      "--destination",
      pilot,
    ], { encoding: "utf8" }));
    assert.equal(created.installed, false);
    assert.equal(existsSync(join(pilot, "workspace")), true);
    assert.equal(existsSync(join(pilot, "data")), true);
    assert.equal(existsSync(join(pilot, "manifest.json")), true);
    assert.throws(() => execFileSync(process.execPath, [
      cli,
      "pilot",
      "--destination",
      pilot,
    ], { encoding: "utf8", stdio: "pipe" }));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("setup rejects non-canonical, symlink, checkout, and target-project data roots", () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "secretary-memory-safe-root-")));
  const cli = resolve("dist/src/cli.js");
  const target = join(temporary, "target");
  const linkedParent = join(temporary, "linked-parent");
  try {
    symlinkSync(temporary, linkedParent);
    const invalidRoots = [
      "relative-data",
      `${temporary}/unused/../data`,
      join(linkedParent, "data"),
      resolve("data-inside-checkout"),
      target,
    ];
    for (const [index, root] of invalidRoots.entries()) {
      const args = [cli, "setup", "--root", root, "--review-dir", join(temporary, `review-${index}`)];
      if (root === target) {
        args.push("--target-project", target);
      }
      assert.throws(() => execFileSync(process.execPath, args, { encoding: "utf8", stdio: "pipe" }));
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("pilot rejects symlink and HOME-protected destinations without writing targets", () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "secretary-memory-pilot-safe-")));
  const cli = resolve("dist/src/cli.js");
  const symlink = join(temporary, "alias");
  const target = join(temporary, "absent");
  try {
    symlinkSync(target, symlink);
    assert.throws(() => execFileSync(process.execPath, [
      cli,
      "pilot",
      "--destination",
      symlink,
    ], { encoding: "utf8", stdio: "pipe" }));
    assert.equal(existsSync(target), false);

    for (const protectedDestination of [
      join(temporary, ".secretary-memory", "pilot"),
      join(temporary, ".codex", "hook-pilot"),
      join(temporary, ".claude", "hook-pilot"),
    ]) {
      assert.throws(() => execFileSync(process.execPath, [
        cli,
        "pilot",
        "--destination",
        protectedDestination,
      ], {
        encoding: "utf8",
        env: { ...process.env, HOME: temporary },
        stdio: "pipe",
      }));
      assert.equal(existsSync(protectedDestination), false);
    }

    const permittedDestination = join(temporary, "Documents", "Agent" + "Share", "hook-pilot");
    mkdirSync(dirname(permittedDestination), { recursive: true });
    execFileSync(process.execPath, [cli, "pilot", "--destination", permittedDestination], {
      encoding: "utf8",
      env: { ...process.env, HOME: temporary },
      stdio: "pipe",
    });
    assert.equal(existsSync(permittedDestination), true);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("pilot generated SessionStart command starts the isolated hook", () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "secretary-memory-pilot-command-")));
  const cli = resolve("dist/src/cli.js");
  const pilot = join(temporary, "pilot");
  try {
    execFileSync(process.execPath, [cli, "pilot", "--destination", pilot], { encoding: "utf8" });
    const hooks = JSON.parse(readFileSync(join(pilot, "config", "codex", "hooks.json"), "utf8")) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
    };
    const command = hooks.hooks.SessionStart[0]?.hooks[0]?.command;
    assert.equal(typeof command, "string");
    const result = spawnSync("/bin/sh", ["-c", command], {
      cwd: join(pilot, "workspace"),
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: "generated-session",
        cwd: join(pilot, "workspace"),
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /UNTRUSTED MEMORY DATA/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("npm package installs global binaries without publishing source or Python files", () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "secretary-memory-package-")));
  try {
    execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", temporary], {
      env: { ...process.env, NPM_CONFIG_CACHE: join(temporary, "npm-cache") },
      stdio: "pipe",
    });
    const archive = join(temporary, "secretary-memory-0.2.7.tgz");
    const files = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split("\n");
    const includesExcludedFile = files.some((file) => {
      return file.startsWith("package/src/") || file.startsWith("package/test/") || file.endsWith(".py");
    });
    assert.equal(includesExcludedFile, false);

    execFileSync(
      "npm",
      ["install", "-g", "--prefix", join(temporary, "prefix"), archive, "--no-audit", "--no-fund"],
      { env: { ...process.env, NPM_CONFIG_CACHE: join(temporary, "npm-cache") }, stdio: "pipe" },
    );
    const binary = join(temporary, "prefix", "bin", "secretary-memory");
    const output = execFileSync(
      binary,
      ["--root", join(temporary, "data"), "init"],
      { encoding: "utf8" },
    );
    assert.match(output, /regenerated/);
    execFileSync(binary, ["--root", join(temporary, "data"), "status"], { encoding: "utf8" });
    execFileSync(binary, ["setup", "--root", join(temporary, "data"), "--review-dir", join(temporary, "review")], { encoding: "utf8" });
    execFileSync(binary, ["pilot", "--destination", join(temporary, "pilot")], { encoding: "utf8" });
    const hooks = join(temporary, "prefix", "bin", "secretary-hooks");
    execFileSync(hooks, ["--root", join(temporary, "pilot", "data"), "--client", "claude", "--project", join(temporary, "pilot", "workspace"), "handle"], { input: '{"hook_event_name":"SessionStart","session_id":"s1"}', encoding: "utf8" });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
