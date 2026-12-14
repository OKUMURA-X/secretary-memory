#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeSettings, codexServer, hooks, memoryRules, server } from "./autonomous_config.js";
import { createPilot } from "./pilot_config.js";
import { buildMcpServer, compareCodePoints, MemoryError, Store, ValidationError } from "./secretary_memory.js";
import { packageVersion, runMcp } from "./mcp_stdio.js";
const COMMANDS = [
    { name: "init", usage: "init [--regenerate]", description: "Create or regenerate the ledger projection" },
    { name: "status", usage: "status", description: "Show ledger counts without changing anything" },
    {
        name: "remember",
        usage: "remember [--file <path>]",
        description: "Record one JSON event from standard input or --file",
    },
    {
        name: "correct",
        usage: "correct [--file <path>]",
        description: "Correct one JSON event from standard input or --file",
    },
    { name: "forget", usage: "forget <target_id>", description: "Log a logical deletion for an event" },
    { name: "recall", usage: "recall [--limit <count>] [query]", description: "Search recorded memory" },
    {
        name: "recall-related",
        usage: "recall-related [--limit <count>] <query>",
        description: "Find evidence related to a query",
    },
    { name: "ontology-refresh", usage: "ontology-refresh", description: "Refresh the related-search index" },
    { name: "ontology-export", usage: "ontology-export", description: "Export the related-search index" },
    {
        name: "tasks",
        usage: "tasks --start <YYYY-MM-DD> --end <YYYY-MM-DD> [--timezone <name>]",
        description: "List completed tasks in a date range",
    },
    { name: "serve", usage: "serve", description: "Run the MCP server over standard input and output" },
    {
        name: "setup",
        usage: "setup --root <path> --review-dir <path> [--target-project <path>] "
            + "[--existing-claude-settings <path>] [--existing-codex-hooks <path>]",
        description: "Write reviewable client configuration without installing it",
    },
    { name: "pilot", usage: "pilot --destination <path>", description: "Create an isolated synthetic pilot" },
];
function resolveCommand(value) {
    return COMMANDS.find((item) => item.name === value)?.name;
}
function wantsHelp(args) {
    for (const argument of args) {
        if (argument === "--")
            return false;
        if (argument === "--help" || argument === "-h")
            return true;
    }
    return false;
}
function usage() {
    const commands = COMMANDS.map((item) => `  secretary-memory ${item.usage}\n    ${item.description}`).join("\n");
    return [
        "Usage: secretary-memory [--root <path>] <command> [arguments]",
        "",
        "Commands:",
        commands,
        "",
        "Environment:",
        "  SECRETARY_MEMORY_DIR      Data directory when --root is omitted (default: ~/.secretary-memory)",
        "  SECRETARY_ONTOLOGY_ENABLED Set to 0 to disable the related-search index",
        "  SECRETARY_MEMORY_CHILD    Built-in children need no setting; hooks block writes.",
        "                           Set to 1 for external child conversations.",
        "                           If hooks are disabled, built-in children are not blocked.",
        "  SECRETARY_MEMORY_DEBUG    Set to 1 to include an error stack trace",
        "",
        "remember requires JSON keys: content, event_type, source_refs, occurred_at",
        "correct requires JSON keys: target_id, content, source_refs, occurred_at",
    ].join("\n");
}
function loadJsonInput(fileName) {
    try {
        const raw = fileName && fileName !== "-"
            ? readFileSync(fileName, "utf8")
            : readFileSync(0, "utf8");
        const value = JSON.parse(raw);
        if (!value || Array.isArray(value) || typeof value !== "object") {
            throw new Error();
        }
        return value;
    }
    catch {
        throw new ValidationError("write input must be a JSON object from --file or standard input");
    }
}
function sorted(value) {
    if (Array.isArray(value)) {
        return value.map(sorted);
    }
    if (value && typeof value === "object") {
        const entries = Object.entries(value);
        const ordered = entries.sort(([left], [right]) => {
            if (left === right) {
                return 0;
            }
            return compareCodePoints(left, right);
        });
        return Object.fromEntries(ordered.map(([key, item]) => [key, sorted(item)]));
    }
    return value;
}
function formatJson(value) {
    if (Array.isArray(value)) {
        return `[${value.map(formatJson).join(", ")}]`;
    }
    if (value && typeof value === "object") {
        const entries = Object.entries(value);
        const formatted = entries.map(([key, item]) => {
            return `${JSON.stringify(key)}: ${formatJson(item)}`;
        });
        return `{${formatted.join(", ")}}`;
    }
    return JSON.stringify(value);
}
function print(value) {
    process.stdout.write(`${formatJson(sorted(value))}\n`);
}
function asciiJson(value) {
    return JSON.stringify(value, null, 2).replace(/[^\x00-\x7f]/g, (character) => {
        return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
    });
}
function tomlJson(value) {
    if (Array.isArray(value)) {
        return `[${value.map(tomlJson).join(", ")}]`;
    }
    return JSON.stringify(value).replace(/[^\x00-\x7f]/g, (character) => {
        return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
    });
}
function safeRoot(root, target) {
    const value = resolve(root);
    if (!root.startsWith("/") || root !== value || realpathSync(dirname(value)) !== dirname(value)) {
        throw new ValidationError("data root must be an absolute canonical non-symlink path");
    }
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const inPackage = value === packageRoot || value.startsWith(`${packageRoot}/`);
    const resolvedTarget = target ? resolve(target) : undefined;
    const inTarget = resolvedTarget
        && (value === resolvedTarget || value.startsWith(`${resolvedTarget}/`));
    if (inPackage || inTarget) {
        throw new ValidationError("data root must be outside the checkout and target project");
    }
    return value;
}
function setup(args) {
    const parsed = parseArgs(args, ["--root", "--review-dir", "--target-project", "--existing-claude-settings",
        "--existing-codex-hooks"]);
    if (parsed.positionals.length)
        throw new ValidationError("setup accepts no positional arguments");
    const root = parsed.options.get("--root");
    const review = parsed.options.get("--review-dir");
    if (!root || !review)
        throw new ValidationError("setup requires --root and --review-dir");
    const data = safeRoot(root, parsed.options.get("--target-project"));
    const output = resolve(review);
    if (!existsSync(output))
        mkdirSync(output, { mode: 0o700 });
    const names = ["codex-config.toml", "codex-hooks.json", "claude-settings.json", "claude-mcp.json", "memory-rules.md"];
    if (names.some((name) => existsSync(`${output}/${name}`)))
        throw new ValidationError("review output already exists");
    const claudeFile = parsed.options.get("--existing-claude-settings");
    const codexFile = parsed.options.get("--existing-codex-hooks");
    const claudeExisting = claudeFile
        ? JSON.parse(readFileSync(claudeFile, "utf8"))
        : {};
    const codexExisting = codexFile
        ? JSON.parse(readFileSync(codexFile, "utf8"))
        : {};
    const codex = codexServer(data);
    const values = {
        "codex-config.toml": `[mcp_servers.secretary-memory]\n`
            + `command = ${tomlJson(codex.command)}\nargs = ${tomlJson(codex.args)}\n`
            + `env_vars = ${tomlJson(codex.env_vars)}\n`,
        "codex-hooks.json": `${asciiJson({
            hooks: hooks(codexExisting.hooks ?? {}, "codex", data),
        })}\n`,
        "claude-settings.json": `${asciiJson(claudeSettings(claudeExisting, data))}\n`,
        "claude-mcp.json": `${asciiJson({
            mcpServers: { "secretary-memory": { type: "stdio", ...server("claude", data) } },
        })}\n`,
        "memory-rules.md": memoryRules(""),
    };
    for (const [name, value] of Object.entries(values)) {
        writeFileSync(`${output}/${name}`, value, { mode: 0o600,
            flag: "wx" });
        chmodSync(`${output}/${name}`, 0o600);
    }
    return { files: names.map((name) => `${output}/${name}`), installed: false };
}
function parseArgs(args, names) {
    const allowed = new Set(names);
    const options = new Map();
    const positionals = [];
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === "--") {
            positionals.push(...args.slice(index + 1));
            break;
        }
        if (!argument.startsWith("--")) {
            positionals.push(argument);
            continue;
        }
        const equals = argument.indexOf("=");
        const name = equals < 0 ? argument : argument.slice(0, equals);
        if (!allowed.has(name) || options.has(name)) {
            throw new ValidationError(`unrecognized argument: ${argument}`);
        }
        const value = equals < 0 ? args[index + 1] : argument.slice(equals + 1);
        if (value === undefined || value.startsWith("--")) {
            throw new ValidationError(`argument ${name}: expected one argument`);
        }
        options.set(name, value);
        if (equals < 0) {
            index += 1;
        }
    }
    return { options, positionals };
}
function requireNoArgs(args, command) {
    if (args.length) {
        throw new ValidationError(`${command} accepts no positional arguments`);
    }
}
function requireWriteInput(input, required, allowed = required) {
    const unexpected = Object.keys(input).find((key) => !allowed.includes(key));
    if (unexpected) {
        throw new Error(`unexpected write input key: ${unexpected}`);
    }
    const missing = required.find((key) => !(key in input));
    if (missing) {
        throw new Error(`missing write input key: ${missing}`);
    }
}
export async function main(argv = process.argv.slice(2)) {
    let root;
    if (argv[0] === "--root") {
        root = argv[1];
        argv = argv.slice(2);
    }
    const [rawCommand, ...args] = argv;
    try {
        if (rawCommand === undefined || rawCommand === "--help" || rawCommand === "-h" || wantsHelp(args)) {
            process.stdout.write(`${usage()}\n`);
            return 0;
        }
        if (rawCommand === "--version") {
            process.stdout.write(`${packageVersion()}\n`);
            return 0;
        }
        const selected = resolveCommand(rawCommand);
        if (!selected) {
            throw new ValidationError(`unknown command: ${rawCommand}; see secretary-memory --help`);
        }
        const command = selected;
        if (command === "serve") {
            if (args.length)
                throw new ValidationError("serve accepts no positional arguments");
            await runMcp(buildMcpServer(root), packageVersion());
            return 0;
        }
        if (command === "status") {
            requireNoArgs(args, "status");
            print(new Store(root, false).status());
            return 0;
        }
        if (command === "init") {
            if (args.length > 1 || (args[0] !== undefined && args[0] !== "--regenerate")) {
                throw new ValidationError("init accepts only --regenerate");
            }
            const store = new Store(root);
            const output = args[0] === "--regenerate"
                || !store.status().working_memory_status
                || store.status().working_memory_status === "missing"
                ? store.regenerate()
                : { initialized: true, ...store.status() };
            print(output);
            return 0;
        }
        if (command === "setup") {
            print(setup(args));
            return 0;
        }
        if (command === "pilot") {
            const parsed = parseArgs(args, ["--destination"]);
            if (parsed.positionals.length || !parsed.options.has("--destination")) {
                throw new ValidationError("pilot requires --destination");
            }
            try {
                print(createPilot(parsed.options.get("--destination")));
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                throw new ValidationError(`Pilot configuration was not installed: ${message}`);
            }
            return 0;
        }
        if (command === "remember") {
            const parsed = parseArgs(args, ["--file"]);
            if (parsed.positionals.length) {
                throw new ValidationError("remember accepts no positional arguments");
            }
            const fileName = parsed.options.get("--file");
            const input = loadJsonInput(fileName);
            if (!("source_refs" in input))
                throw new Error("missing write input key: source_refs");
            const allowed = new Set([
                "content", "event_type", "memory_candidate", "kind", "source_refs", "occurred_at",
                "derived_from", "status", "subject_id", "id", "pilot_metadata",
            ]);
            const unexpected = Object.keys(input).find((key) => !allowed.has(key));
            if (unexpected)
                throw new Error(`unexpected write input key: ${unexpected}`);
            print(new Store(root).remember(input));
            return 0;
        }
        if (command === "correct") {
            const parsed = parseArgs(args, ["--file"]);
            if (parsed.positionals.length) {
                throw new ValidationError("correct accepts no positional arguments");
            }
            const input = loadJsonInput(parsed.options.get("--file"));
            const allowed = ["target_id", "content", "source_refs", "occurred_at", "pilot_metadata"];
            requireWriteInput(input, ["target_id", "content", "source_refs", "occurred_at"], allowed);
            print(new Store(root).correct(input.target_id, input.content, input.source_refs, input.occurred_at, input.pilot_metadata));
            return 0;
        }
        if (command === "forget") {
            const parsed = parseArgs(args, []);
            if (parsed.positionals.length !== 1) {
                throw new ValidationError("forget requires target_id");
            }
            print(new Store(root).forget(parsed.positionals[0]));
            return 0;
        }
        if (command === "recall") {
            const parsed = parseArgs(args, ["--limit"]);
            if (parsed.positionals.length > 1) {
                throw new ValidationError("recall accepts at most one query");
            }
            const limit = parsed.options.has("--limit") ? Number(parsed.options.get("--limit")) : 20;
            print(new Store(root).recall(parsed.positionals[0] ?? "", limit));
            return 0;
        }
        if (command === "tasks") {
            const parsed = parseArgs(args, ["--start", "--end", "--timezone"]);
            const start = parsed.options.get("--start");
            const end = parsed.options.get("--end");
            const timezone = parsed.options.get("--timezone") ?? "Asia/Tokyo";
            if (parsed.positionals.length || start === undefined || end === undefined) {
                throw new ValidationError("tasks requires --start and --end");
            }
            print(new Store(root).completedTasks(start, end, timezone));
            return 0;
        }
        if (command === "recall-related") {
            const parsed = parseArgs(args, ["--limit"]);
            if (parsed.positionals.length !== 1)
                throw new ValidationError("recall-related requires query");
            const limit = parsed.options.has("--limit") ? Number(parsed.options.get("--limit")) : 20;
            print(new Store(root).recallRelated(parsed.positionals[0], limit));
            return 0;
        }
        if (command === "ontology-refresh") {
            requireNoArgs(args, "ontology-refresh");
            print(new Store(root).refreshOntology());
            return 0;
        }
        if (command === "ontology-export") {
            requireNoArgs(args, "ontology-export");
            print(new Store(root).exportOntology());
            return 0;
        }
        throw new Error("unreachable command");
    }
    catch (error) {
        if (error instanceof MemoryError) {
            const value = { error: error.constructor.name, message: error.message };
            process.stderr.write(`${formatJson(sorted(value))}\n`);
            return 2;
        }
        const value = error instanceof Error
            ? { error: error.constructor.name, message: error.message }
            : { error: "Error", message: String(error) };
        process.stderr.write(`${formatJson(sorted(value))}\n`);
        if (process.env.SECRETARY_MEMORY_DEBUG === "1" && error instanceof Error && error.stack) {
            process.stderr.write(`${error.stack}\n`);
        }
        return 1;
    }
}
main().then((code) => { process.exitCode = code; });
