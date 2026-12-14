---
name: secretary-memory
description: Set up, update, verify, or remove Secretary Memory for Codex or Claude Code. Use when the user says "秘書のセットアップをして", "秘書を入れて", "set up Secretary Memory", "update Secretary Memory", or asks to configure its local memory ledger, MCP server, or lifecycle hooks.
---

# Secretary Memory setup

Use this skill's bundled runtime. Do not install `secretary-memory` from npm and do not use a global `secretary-memory` command. The executable is `<skill-dir>/runtime/src/cli.js`; require Node.js 24 or later.

## Set up safely

1. Find the directory containing this `SKILL.md` and call it `<skill-dir>`. Run `node "<skill-dir>/runtime/src/cli.js" --version`.
2. Ask for the target project, an absolute canonical data directory, and separate review and backup directories. All four must be outside `<skill-dir>`; the data directory must also be outside the project. `npx skills update` can replace `<skill-dir>`.
3. Ask whether an existing npm installation already has a ledger. If it does, preserve and reuse that data directory. Do not run `init`, move the ledger, or create a second ledger. For a new ledger only, after permission, create it with mode `0700` and run `node "<skill-dir>/runtime/src/cli.js" --root "<data>" init`.
4. Before changing client settings, back up every existing client file outside `<skill-dir>`. Generate review files:

   `node "<skill-dir>/runtime/src/cli.js" setup --root "<data>" --review-dir "<review>" --target-project "<project>"`

   Append `--existing-claude-settings "<project>/.claude/settings.json"` only when that file exists. Append `--existing-codex-hooks "<project>/.codex/hooks.json"` only when that file exists.

   `setup` writes review files only. It does not install or enable anything.
5. Review a sanitized diff with the user before enabling: redact credentials and unrelated settings. Map only these files: `codex-config.toml` to `<project>/.codex/config.toml`; `codex-hooks.json` to `<project>/.codex/hooks.json`; `claude-settings.json` to `<project>/.claude/settings.json`; `claude-mcp.json` to `<project>/.mcp.json`; and `memory-rules.md` to `AGENTS.md` for Codex or `CLAUDE.md` for Claude Code. Wait for explicit opt-in before merging.
6. Before merging, check project and active global client settings for older npm-based Secretary Memory entries. Leave one MCP entry and one hook per client event; replace or remove old Secretary Memory entries only with the same opt-in. Keep unrelated settings and hooks.
7. Restart the client and call MCP `status`. Verify that its data root is `<data>`; a local command exit code is not integration proof.

## Update and remove

- Install with `npx skills add OKUMURA-X/secretary-memory -g`. Update with `npx skills update`, then restart the client and call MCP `status`. The generated hook and MCP commands keep the stable path `<skill-dir>/runtime/src/hooks_cli.js`; rerun `setup` only after Node itself or the selected data/project paths change.
- To remove it, first delete only the Secretary Memory MCP, hook, and instruction entries from each client configuration. Then run `npx skills remove secretary-memory -g`. Keep the data directory unless the user explicitly chooses to discard its local records; `forget` is logical deletion, not physical erasure.

Never copy prompts, transcripts, credentials, or external documents into the ledger.
