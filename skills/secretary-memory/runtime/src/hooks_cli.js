#!/usr/bin/env node
import { closeSync, constants, fstatSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { HookInputError, MAX_PRODUCTION_INPUT_BYTES, Pilot, PilotError, implicitProductionProject, readPayload, sessionRoutedProductionProject, } from "./secretary_hooks.js";
import { packageVersion, runMcp } from "./mcp_stdio.js";
function usage() {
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
function parse(argv) {
    const result = { production: false };
    for (let index = 0; index < argv.length; index += 1) {
        const item = argv[index];
        if (item === "--production")
            result.production = true;
        else if (item === "--root")
            result.root = argv[++index];
        else if (item === "--client")
            result.client = argv[++index];
        else if (item === "--project")
            result.project = argv[++index];
        else if (!result.command)
            result.command = item;
        else
            throw new PilotError("local setup unavailable");
    }
    if (!result.client
        || (result.client !== "codex" && result.client !== "claude")
        || (result.command !== "handle" && result.command !== "serve")) {
        throw new PilotError("local setup unavailable");
    }
    return result;
}
const FAILURE_REASONS = new Map([
    ["local setup unavailable", "invalid_arguments"],
    ["timed out waiting for writer lock", "writer_lock_timeout"],
    ["project must be an existing non-symlink directory", "invalid_project_directory"],
    ["production cwd must not use aliases", "project_path_is_alias"],
    ["production root and project must not use aliases", "root_or_project_path_is_alias"],
    ["production root is unsafe", "unsafe_data_root"],
    ["production root may not alias the default root", "data_root_aliases_default"],
    ["production runtime directory is unsafe", "unsafe_runtime_directory"],
    ["production session routing is unsafe", "unsafe_session_routes"],
    ["production session routing is unreadable", "unreadable_session_routes"],
    ["production session routing exceeds its documented safety bound", "session_routes_size_limit"],
    ["a bounded session ID is required", "invalid_session_id"],
    ["tool-use ID is required for reliable observation", "missing_tool_use_id"],
    ["tool identity exceeds pilot limits", "tool_identity_size_limit"],
    ["pilot state is unreadable", "unreadable_state"],
    ["pilot state is unsafe", "unsafe_state"],
    ["pilot state is malformed", "invalid_state"],
    ["hook state exceeds its documented safety bound", "state_size_limit"],
]);
function reportFailure(stage, error, client) {
    const reason = error instanceof HookInputError ? error.reason
        : (error instanceof Error ? FAILURE_REASONS.get(error.message) : undefined) ?? "unexpected_error";
    const line = `${JSON.stringify({
        timestamp: new Date().toISOString(),
        stage,
        reason,
        client,
        ...(error instanceof HookInputError ? {
            input_bytes_read: error.inputBytes,
            input_limit_bytes: error.limitBytes,
        } : {}),
    })}\n`;
    try {
        const file = openSync(resolve(homedir(), ".secretary-memory-hook-errors.jsonl"), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
            const info = fstatSync(file);
            if (info.isFile() && info.uid === process.getuid?.() && info.nlink === 1 && (info.mode & 0o077) === 0
                && info.size < 1024 * 1024) {
                writeSync(file, line);
                return;
            }
        }
        finally {
            closeSync(file);
        }
    }
    catch {
        // The hook must still respond when its diagnostics cannot be written.
    }
}
async function main() {
    const argv = process.argv.slice(2);
    if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
        process.stdout.write(`${usage()}\n`);
        return 0;
    }
    if (argv.length === 1 && argv[0] === "--version") {
        process.stdout.write(`${packageVersion()}\n`);
        return 0;
    }
    let stage = "parse_arguments";
    let args;
    let payload;
    try {
        args = parse(argv);
        const root = args.root
            ?? (args.production
                ? resolve(`${process.env.HOME ?? homedir()}/.secretary-memory`)
                : undefined);
        if (args.command === "serve") {
            stage = "serve_mcp";
            const project = args.project ?? (args.production
                ? implicitProductionProject(process.cwd())
                : process.cwd());
            await runMcp(new Pilot(root, args.client, project, args.production).buildMcpServer(), packageVersion());
            return 0;
        }
        stage = "read_input";
        payload = readPayload(args.production ? MAX_PRODUCTION_INPUT_BYTES : undefined);
        stage = "route_session";
        const routed = args.project === undefined && args.production ? sessionRoutedProductionProject(root, args.client, payload) : undefined;
        const project = args.project ?? routed?.[0];
        stage = "initialize_hook";
        const pilot = new Pilot(root, args.client, project, args.production);
        pilot.allowRoutedCwd = routed?.[1] ?? false;
        if (args.production) {
            const client = args.client;
            pilot.onPersistenceError = (error) => { reportFailure("persist_hook_event", error, client); };
        }
        stage = "handle_hook_event";
        const output = pilot.handle(payload);
        process.stdout.write(`${JSON.stringify(output)}\n`);
    }
    catch (error) {
        if (argv.includes("--production"))
            reportFailure(stage, error, args?.client);
        if (argv.includes("serve")) {
            process.stderr.write("secretary-memory pilot server unavailable\n");
            return 2;
        }
        const warning = error instanceof HookInputError && error.reason === "input_too_large" && args?.production
            ? "secretary-memory warning: hook input exceeds 8 MiB limit"
            : "secretary-memory pilot warning: local setup unavailable";
        process.stdout.write(`${JSON.stringify({ systemMessage: warning })}\n`);
    }
    return 0;
}
main().then((code) => { process.exitCode = code; });
