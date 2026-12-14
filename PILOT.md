# Isolated lifecycle-hook pilot

The pilot creates review-only configuration for synthetic work. It does not install hooks, change user settings, or use an existing ledger. The generated workspace and data root are disposable and must not be used for normal work.

For a new installation, add the Skills CLI bundle first (see [README.md](README.md)); it includes the runtime used below. Existing npm installations can use their current command.

The command below uses the existing npm binary. With Skills CLI and no global binary, use `node /absolute/path/to/secretary-memory/runtime/src/cli.js pilot --destination "$HOME/secretary-memory-pilot"`, using the installed skill directory.

```sh
secretary-memory pilot --destination "$HOME/secretary-memory-pilot"
```

The destination must not exist, must not be inside `~/.secretary-memory`, `~/.codex`, or `~/.claude`, and its parent must be a canonical path without symlinks. The generated bundle contains a synthetic `workspace`, an isolated `data` root, a `manifest.json`, and inactive client files under `config`. Both configurations invoke the installed hook entry point with the Node.js binary that ran the command and explicit `--root` and `--project` values.

For a Claude Code pilot, use the generated files without copying them into a normal settings location. Replace `/absolute/pilot` with the absolute destination passed above, start in the generated workspace, and keep normal interactive permission prompts enabled:

```sh
claude --restricted \
  --settings /absolute/pilot/config/claude/settings.json \
  --mcp-config /absolute/pilot/config/claude/mcp.json \
  --strict-mcp-config
```

Run that command from `/absolute/pilot/workspace`. Do not use a permission-skipping option for normal interactive use; respond to Claude Code's permission prompts as they appear.

For a Codex pilot, the generator writes these exact inactive files:

- `/absolute/pilot/config/codex/config.toml` contains the `secretary-memory` MCP server.
- `/absolute/pilot/config/codex/hooks.json` contains the lifecycle hooks and its `{"hooks": ...}` wrapper.

After reviewing them, merge the selected entries into `/absolute/pilot/workspace/.codex/config.toml` and `/absolute/pilot/workspace/.codex/hooks.json`. Those paths are inside the disposable workspace, not a normal user-level configuration directory. Start `codex` from `/absolute/pilot/workspace` and complete its normal project-trust review. The generated bundle does not disable hooks or servers that are installed elsewhere, and it does not supply unverified Codex command-line flags.

Review the generated commands before copying any entry into a client configuration. Do not replace a whole settings file or disable unrelated hooks. Test only synthetic content; other hooks configured outside this bundle may still run in a native client.

The hook contract is intentionally narrow:

- Session start loads bounded generated memory as untrusted data.
- Prompt submission creates or restores a request ID.
- Supported tool observations track work sequence numbers.
- Stop checks whether associated work has an evidence-backed record.

The pilot never treats tool success as task completion. It does not import transcripts, write to external systems, or physically erase data.

When you are done, delete the destination directory. Nothing else was installed.
