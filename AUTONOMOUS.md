# Manual automation guide

The hook adapter is opt-in for normal use. This guide is separate from the disposable pilot in `PILOT.md`: do not reuse a pilot workspace, data root, or generated client files for normal work. Secretary Memory does not inspect, modify, or claim the state of any existing Codex or Claude Code configuration; `setup` only reads the files you pass to it and writes review files.

## Prepare and review

For a new installation, first add the Skills CLI bundle with `npx skills add OKUMURA-X/secretary-memory -g` and ask the agent to set up Secretary Memory. The bundled runtime requires Node.js 24 or later; do not install `secretary-memory` from npm separately. Existing npm installations can continue to use the commands below.

The commands below use the existing npm binary. With Skills CLI and no global binary, replace each `secretary-memory` with `node /absolute/path/to/secretary-memory/runtime/src/cli.js`, using the installed skill directory.

Use project-scoped settings by default. The data root must be an absolute, canonical, non-symlink directory outside the target project and outside the installed package. Do not put it in `.codex`, `.claude`, or another client-configuration directory.

1. Create a new external data directory with mode `0700` and initialize it with `secretary-memory init`.
2. Generate reviewed entries into a separate review directory.
3. Back up each client file that already exists. Merge only the reviewed MCP server, hooks, and instruction section. Do not overwrite a whole settings file or leave pilot and normal hooks active for the same lifecycle event.
4. Start a client from the target project's real directory. Before recording real work, use that client to call `status` and verify that it reports the selected data root.

```sh
export SECRETARY_MEMORY_TARGET_PROJECT=/absolute/path/to/the/real-target-project
export SECRETARY_MEMORY_DATA_ROOT=/absolute/canonical/path/secretary-memory-data
export SECRETARY_MEMORY_REVIEW_DIR=/absolute/canonical/path/secretary-memory-review
mkdir -m 700 -p "$SECRETARY_MEMORY_DATA_ROOT"
secretary-memory --root "$SECRETARY_MEMORY_DATA_ROOT" init
secretary-memory setup \
  --root "$SECRETARY_MEMORY_DATA_ROOT" \
  --review-dir "$SECRETARY_MEMORY_REVIEW_DIR" \
  --target-project "$SECRETARY_MEMORY_TARGET_PROJECT"
```

`setup` does not modify a client configuration. It creates the review directory with mode `0700` when it does not exist and refuses to overwrite review files that are already there. To see the result of merging into files you already have, pass them with `--existing-claude-settings <path>` and `--existing-codex-hooks <path>`: other hooks and settings in those files are kept, and an earlier Secretary Memory handler for the same client is replaced rather than duplicated.

Review the files, then merge their selected entries into these project-scoped locations:

- `codex-config.toml`: `<target-project>/.codex/config.toml`
- `codex-hooks.json`: `<target-project>/.codex/hooks.json`
- `claude-settings.json`: `<target-project>/.claude/settings.json`
- `claude-mcp.json`: `<target-project>/.mcp.json`
- `memory-rules.md`: `AGENTS.md` for Codex or `CLAUDE.md` for Claude Code

`codex-hooks.json` already has the required `{"hooks": ...}` wrapper. `codex-config.toml` is a usable `[mcp_servers.secretary-memory]` entry with program arguments encoded as TOML strings. Do not replace unrelated settings or hooks when merging.

The generated commands contain the absolute path of the Node.js binary that ran `setup` and of the bundled runtime. Keep the data root, review directory, and backups outside the skill directory because `npx skills update` can replace that directory. After you switch Node.js versions, change the data/project paths, or move an npm installation, run `setup` again and replace the old entries; do not leave two Secretary Memory integrations enabled, including older global npm hooks.

From the target project's real directory, start Codex with `codex` and complete its normal project-trust review. Then call the `secretary-memory` MCP `status` tool and confirm the returned data root equals `$SECRETARY_MEMORY_DATA_ROOT`.

For an explicit Claude Code read-back, run this command from the same target-project directory and call `status` in the new session. The `--restricted` option was confirmed with Claude Code 2.1.336; use a recent version if that option is desired.

```sh
claude --restricted \
  --settings .claude/settings.json \
  --mcp-config .mcp.json \
  --strict-mcp-config
```

The `status` response from either launched client is the read-back check for the selected root; a local `secretary-memory status` command alone is not enough.

## Runtime contract

`SessionStart` injects bounded, untrusted JSON from the ledger: current-project unfinished records in `open`, their omitted count in `open_not_shown`, and other-project unfinished count in `other_projects_open`. `UserPromptSubmit` issues a request ID. Supported `Write`, `Edit`, patch, and verified commit observations carry a work sequence, but they do not create a completed task by themselves. A verified outcome must use `remember` with the request ID and the current `covers_work_seq` from `status`.

Built-in child conversations need no setting: hooks reject their writes. When another program starts an external child process, set `SECRETARY_MEMORY_CHILD=1`, for example `SECRETARY_MEMORY_CHILD=1 <command>`. Its hooks provide no instructions or request ID, and its hook MCP rejects writes; read tools remain available. The parent verifies and records the result. If hooks are disabled, built-in child conversations are not blocked. Codex passes this variable to hooks, and the generated Codex MCP configuration passes it to the server.

The adapter stores its operational log at `<data>/.secretary-hooks.jsonl` and routing/state under `<data>/.secretary-hooks/`. Prompts, transcripts, and command output are not copied to this log. Pilot hook input is limited to 64 KiB. Production Codex and Claude hook input is limited to 8 MiB. Production failures may add fixed reason codes and bounded byte counts to `$HOME/.secretary-memory-hook-errors.jsonl`; they never add event fields, paths, hook contents, or secrets. Hook output is limited to 8 KiB. The ledger remains authoritative; `MEMORY.md` is regenerated from it.

## Validate and remove

Check the installation before client opt-in:

```sh
secretary-memory --version
secretary-memory --root "$SECRETARY_MEMORY_DATA_ROOT" status
```

After opting in, validate a new session with a throwaway record, then inspect the data root's hook log and ledger. To update a Skills CLI installation, run `npx skills update`, restart the client, and repeat the `status` read-back. To remove a Skills CLI installation, delete only its MCP and hook entries from your client settings, then run `npx skills remove secretary-memory -g`. For an existing npm installation, use `npm uninstall -g secretary-memory` instead. Keep the data root unless you intentionally want to discard local records; `forget` is logical deletion, not physical erasure.

## Recording guidance

Record decisions as `event_type=decision` with chosen and rejected options and only stated reasons. Record a summarized `user_correction` when the user changes a task direction. Use `correct` only for factual corrections, and close work by recording `status=completed` with the same `subject_id`.

When a tool, skill, or hook does not work as expected, record one factual `tool_feedback` event with `status=observed`, `subject_id=feedback-<tool>`, and the goal, input, result, and next action; do not record successful calls. This is distinct from automatic hook-generated `tool_observation` events.
