#!/usr/bin/env node
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  Pilot,
  PilotError,
  implicitProductionProject,
  readPayload,
  sessionRoutedProductionProject,
} from "./secretary_hooks.js";
import { packageVersion, runMcp } from "./mcp_stdio.js";

type Arguments = {
  production: boolean;
  root?: string;
  client?: "codex" | "claude";
  project?: string;
  command?: string;
};

function usage(): string {
  return [
    "Usage: secretary-hooks [--production] [--root <path>] --client <codex|claude> [--project <path>] <handle|serve>",
    "",
    "Commands:",
    "  handle  Read one hook event from standard input",
    "  serve   Run the MCP server over standard input and output",
    "",
    "--production uses the production data root and project routing.",
  ].join("\n");
}

function parse(argv: string[]): Arguments {
  const result: Arguments = { production: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index] as string;
    if (item === "--production") result.production = true;
    else if (item === "--root") result.root = argv[++index];
    else if (item === "--client") result.client = argv[++index] as "codex" | "claude";
    else if (item === "--project") result.project = argv[++index];
    else if (!result.command) result.command = item;
    else throw new PilotError("local setup unavailable");
  }
  if (
    !result.client
    || (result.client !== "codex" && result.client !== "claude")
    || (result.command !== "handle" && result.command !== "serve")
  ) {
    throw new PilotError("local setup unavailable");
  }
  return result;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }
  try {
    const args = parse(argv);
    const root = args.root
      ?? (args.production
        ? resolve(`${process.env.HOME ?? homedir()}/.secretary-memory`)
        : undefined);
    if (args.command === "serve") {
      const project = args.project ?? (args.production
        ? implicitProductionProject(process.cwd())
        : process.cwd());
      await runMcp(
        new Pilot(root as string, args.client as "codex" | "claude", project, args.production).buildMcpServer(),

        packageVersion(),
      );
      return 0;
    }
    const payload = readPayload();
    const routed = args.project === undefined && args.production ? sessionRoutedProductionProject(root as string,
    args.client as "codex" | "claude", payload) : undefined;
    const project = args.project ?? routed?.[0];
    const pilot = new Pilot(
      root as string,
      args.client as "codex" | "claude",
      project as string,
      args.production,
    );
    pilot.allowRoutedCwd = routed?.[1] ?? false;
    const output = pilot.handle(payload);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    if (process.argv.includes("serve")) {
      process.stderr.write("secretary-memory pilot server unavailable\n");
      return 2;
    }
    process.stdout.write('{"systemMessage":"secretary-memory pilot warning: local setup unavailable"}\n');
  }
  return 0;
}

main().then((code) => { process.exitCode = code; });
