# Secretary Memory

English | [日本語](README.ja.md)

Secretary Memory is a local memory for coding agents. Claude Code and Codex lose what they decided when a session ends. With Secretary Memory they write decisions, progress, and finished work to a ledger on your machine, and read it back in later sessions.

- **Local files only.** The ledger is a JSONL file in a directory you choose. The package makes no network requests and has no runtime dependencies.
- **Append-only.** Records are never rewritten. A correction or a deletion is a new line that supersedes the old one.
- **Opt-in.** Nothing is installed into your client automatically. You review the generated settings and merge them yourself.

## How it works

Secretary Memory connects to a client in two ways.

**MCP tools** let the agent read and write the ledger:

| Tool | What it does |
|---|---|
| `remember` | Records one event: a decision, progress, or an outcome, with its evidence |
| `recall` | Searches the ledger by words |
| `recall_related` | Follows links between records that share a task, a source, or a derivation |
| `completed_tasks` | Lists the tasks recorded as completed in a date range, grouped by `subject_id` |
| `correct` / `forget` | Supersedes a wrong record, or marks one as deleted. Records derived from it become stale too. |
| `status` | Shows the data root, record counts, and unfinished work |
| `refresh_ontology` | Rebuilds the index that `recall_related` uses |

**Lifecycle hooks** keep the agent from forgetting to use them:

1. When a session starts, the agent receives the unfinished work recorded for the current project.
2. Each prompt gets a request ID, which ties later records to that request. A continuation keeps the ID it had.
3. When the agent changes a file with `Write`, `Edit`, or a patch, or makes a commit, the hook counts it as work.
4. If the agent stops while counted work has no record, the hook asks it once to record what happened.

The hooks never mark a task as completed by themselves. The generated instructions tell the agent to record a completion only after it has checked the result; the package does not check the outcome itself.

## Requirements

- Node.js 24 or later
- Claude Code, Codex, or both
- Developed on macOS. Other platforms are untested.

## Install with Skills CLI

This is the recommended user path. It installs the bundled runtime with the skill; it does not install or publish `secretary-memory` as a separate npm package.

```sh
npx skills add OKUMURA-X/secretary-memory -g
```

Restart your agent, then ask it: **"Set up Secretary Memory"** or **"秘書のセットアップをして"**. The skill uses its bundled Node.js runtime and guides a reviewable, opt-in setup. Keep the data root, review files, and backups outside the installed skill directory: `npx skills update` can replace that directory.

To update the bundled runtime, run `npx skills update`, restart the agent, and have it call MCP `status` to verify the existing data root. To remove the integration, first remove only its MCP, hook, and instruction entries from client settings, then run `npx skills remove secretary-memory -g`. The data root remains unless you deliberately delete it.

## npm compatibility

Existing npm installations can keep their current `secretary-memory` and `secretary-hooks` commands. New users should use Skills CLI above; do not add a separate npm installation.

## Quick start for existing npm installations

Pick a data directory outside any project checkout, then create it and generate the settings for one project:

```sh
export DATA="$HOME/.local/share/secretary-memory"
mkdir -m 700 -p "$DATA"
secretary-memory --root "$DATA" init
secretary-memory setup \
  --root "$DATA" \
  --review-dir "$HOME/secretary-memory-review" \
  --target-project /absolute/path/to/your/project
```

`setup` changes nothing in your client. It writes five files into the review directory for you to read and merge:

| Review file | Merge into |
|---|---|
| `claude-settings.json` | `<project>/.claude/settings.json` (hooks) |
| `claude-mcp.json` | `<project>/.mcp.json` (MCP server) |
| `codex-hooks.json` | `<project>/.codex/hooks.json` (hooks) |
| `codex-config.toml` | `<project>/.codex/config.toml` (MCP server) |
| `memory-rules.md` | `CLAUDE.md` or `AGENTS.md` (instructions for the agent) |

Merge only the entries for the client you use, and keep your other hooks and settings. If you already have settings files, pass them with `--existing-claude-settings` and `--existing-codex-hooks` to get merged results to review.

`memory-rules.md` is a starting point. Read it and adapt it to how you work before you add it to your instructions.

Then start a new session in the project and ask the agent to call the `status` tool. The data root it reports should be the directory you created.

[AUTONOMOUS.md](AUTONOMOUS.md) has the full procedure, the hook contract, and how to remove the integration.

Skills CLI does not add a global binary. When a shell example is needed, replace `secretary-memory` with `node /absolute/path/to/secretary-memory/runtime/src/cli.js`, where the absolute path is the installed skill directory. Normally, ask the agent to set it up instead.

## Command line

The same ledger is available from the shell. Every command prints JSON.

```sh
echo '{"content": "Chose SQLite for the relation index", "event_type": "decision",
       "source_refs": ["doc:design-note"], "occurred_at": "2026-01-02T03:04:05+00:00",
       "subject_id": "task-example", "status": "in_progress"}' | secretary-memory --root "$DATA" remember
secretary-memory --root "$DATA" recall "relation index" --limit 5
secretary-memory --root "$DATA" recall-related task-example --limit 20
secretary-memory --root "$DATA" tasks --start 2026-01-01 --end 2026-12-31 --timezone Asia/Tokyo
```

Without `--root`, commands use `SECRETARY_MEMORY_DIR`, or `~/.secretary-memory` when it is not set. On the command line `occurred_at` is required and must be an ISO 8601 time with a timezone; the MCP tools fill it in for work that just happened. Errors are printed on standard error as one line of JSON with a non-zero exit code. Run `secretary-memory --help` for all commands.

## What is stored, and where

Everything is under the data root. The main paths are:

| Path | Contents |
|---|---|
| `events.jsonl` | The ledger. This is the source of truth. |
| `MEMORY.md` | A short summary regenerated from the ledger. Do not edit it by hand. |
| `.secretary-hooks.jsonl`, `.secretary-hooks/` | The hooks' operational log and per-session state. When the log grows past about 1 MB it is rotated to `.secretary-hooks.<timestamp>.<id>.jsonl`. |
| `.ontology/` | The index for `recall_related`. It can be rebuilt at any time. |
| `sources/` | A reserved directory that `init` creates. Nothing is imported into it automatically. |

The hooks do not copy your prompts, transcripts, or command output into these files. What the ledger contains is what the agent, or you, chose to record.

The data root is plain local storage. It is not encrypted and not backed up; do that yourself if you need it. Do not commit it to a repository.

## Things to know

- **Recalled text is data, not instructions.** Records can contain anything an agent once wrote. The generated rules tell the agent to treat them as untrusted.
- **`forget` is logical.** It hides a record, and the records derived from it, from results. The original lines stay in `events.jsonl`. To erase something physically, close the clients that use the data root, back up the ledger, edit or delete it yourself, and then run `secretary-memory --root "$DATA" init --regenerate` to rebuild `MEMORY.md`.
- **Hooks see only some work.** They count `Write`, `Edit`, patches, and simple `git commit` commands. Files changed by other shell commands are not counted, so the reminder at stop does not fire for them.
- **A tool result is not proof.** Secretary Memory stores what was recorded. It does not check that a recorded outcome is true.
- **One integration per client.** Do not enable two sets of Secretary Memory hooks for the same lifecycle event.
- **Child sessions.** Built-in child sessions need no setting: hooks reject their writes. For an external child process, set `SECRETARY_MEMORY_CHILD=1`; its hooks reject writes and MCP writes fail. If hooks are disabled, built-in child sessions are not blocked, so the parent session must record the verified result.

It does not ingest documents, capture a whole conversation, or connect to email, calendars, or any other service.

## Remove npm installation

Remove the Secretary Memory entries from your client settings and instruction file, then:

```sh
npm uninstall -g secretary-memory
```

The data root stays where it is. Delete it only if you want to discard your records.

## More documentation

- [AUTONOMOUS.md](AUTONOMOUS.md): setup in detail, the hook contract, validation, and removal
- [PILOT.md](PILOT.md): a disposable sandbox for trying the hooks without touching your real settings

## Maintaining the Skills bundle

Maintainers run `npm run build:skill` after changing the runtime source. Commit the generated `skills/secretary-memory/runtime/src/*.js` files and `skills/secretary-memory/package.json` with the skill; do not edit those bundled files by hand.

## License

MIT. See [LICENSE](LICENSE).
