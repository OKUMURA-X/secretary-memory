from pathlib import Path
import shlex
import unittest

from autonomous_config import EVENTS, claude_settings, codex_server, hooks, memory_rules, server


class AutonomousConfigTests(unittest.TestCase):
    def test_replaces_generated_handlers_and_preserves_legacy_and_matched_groups(self):
        previous = server("codex", Path("/old/data"))
        generated = shlex.join([previous["command"], *previous["args"][:-1], "handle"])
        old = {
            "Stop": [{"matcher": "Bash", "hooks": [
                {"command": generated}, {"command": "bash record-progress.sh turn"}, {"command": "notify"}]},
                     {"hooks": [{"command": generated}, {"command": "unmatched-notify"}]}],
            "PreToolUse": [{"matcher": "Write|Edit", "hooks": [{"command": "secret-guard"}]}],
        }
        new = hooks(old, "codex", Path("/synthetic/data"))
        self.assertEqual("bash record-progress.sh turn", new["Stop"][0]["hooks"][0]["command"])
        self.assertEqual("notify", new["Stop"][0]["hooks"][1]["command"])
        self.assertEqual("Bash", new["Stop"][0]["matcher"])
        self.assertEqual("unmatched-notify", new["Stop"][1]["hooks"][0]["command"])
        self.assertEqual("secret-guard", new["PreToolUse"][0]["hooks"][0]["command"])
        self.assertEqual("Write|Edit", new["PreToolUse"][0]["matcher"])
        self.assertIn("/synthetic/data", new["Stop"][1]["hooks"][1]["command"])
        self.assertEqual(new, hooks(new, "codex", Path("/synthetic/data")))
        self.assertEqual(generated, old["Stop"][0]["hooks"][0]["command"])
        for event in EVENTS:
            self.assertEqual(1, sum(
                "matcher" not in group and "secretary_hooks.py" in handler.get("command", "")
                for group in new[event] if isinstance(group, dict)
                for handler in group.get("hooks", []) if isinstance(handler, dict)))

    def test_malformed_and_unrelated_commands_are_not_claimed(self):
        old = {"Stop": [{"hooks": [
            {"command": "uv run --project /elsewhere python secretary_hooks.py --production"},
            {"command": "unterminated ' command"},
            {"command": "echo secretary_hooks.py"},
        ]}]}
        new = hooks(old, "codex", Path("/synthetic/data"))
        self.assertEqual(old["Stop"][0]["hooks"], new["Stop"][0]["hooks"][:3])

    def test_removes_empty_matched_group_after_owned_handler(self):
        previous = server("codex", Path("/old/data"))
        generated = shlex.join([previous["command"], *previous["args"][:-1], "handle"])
        old = {"Stop": [{"matcher": "Bash", "hooks": [{"command": generated}]}]}
        new = hooks(old, "codex", Path("/synthetic/data"))
        self.assertFalse(any(group.get("matcher") == "Bash" for group in new["Stop"]))
        self.assertEqual(1, sum("matcher" not in group for group in new["Stop"]))

    def test_permissions_and_other_plugins_are_preserved(self):
        old = {"permissions": {"deny": ["Bash(rm *)"]}, "enabledPlugins": {"claude-mem@thedotmack": True, "other": True}}
        new = claude_settings(old, Path("/synthetic/data"), disable_claude_mem=True)
        self.assertEqual(old["permissions"]["deny"], new["permissions"]["deny"])
        self.assertTrue(new["enabledPlugins"]["other"])
        self.assertFalse(new["enabledPlugins"]["claude-mem@thedotmack"])
        self.assertNotIn("mcp__secretary-memory__forget", new["permissions"]["allow"])
        for event in (*EVENTS, "PostToolUseFailure"):
            self.assertEqual(1, sum("secretary_hooks.py" in h.get("command", "")
                                    for group in new["hooks"][event] for h in group["hooks"]))
        config = codex_server(Path("/synthetic/data"))
        self.assertNotIn("--directory", config["args"])
        self.assertEqual(180, config["tool_timeout_sec"])
        self.assertEqual("approve", config["tools"]["remember"]["approval_mode"])
        self.assertNotIn("recall_related", config["tools"])
        self.assertNotIn("forget", config["tools"])

    def test_memory_rules_preserve_plain_memory_section(self):
        original = "# Rules\n\n## 記憶\nold recorder\n\n# Communication Rules\nkeep me\n"
        updated = memory_rules(original)
        self.assertIn("## 記憶\nold recorder", updated)
        self.assertIn("# Communication Rules\nkeep me", updated)
        self.assertEqual(1, updated.count("## Secretary Memory"))
        self.assertEqual(8, sum(line.startswith("- ") for line in updated.splitlines()))
        self.assertEqual(updated, memory_rules(updated))

    def test_memory_rules_at_end_are_idempotent(self):
        generated = memory_rules("# Rules\n")
        self.assertTrue(generated.endswith("\n"))
        self.assertEqual(generated, memory_rules(generated))

    def test_memory_rules_in_middle_keep_following_section_exact(self):
        original = ("# Rules\n\n## Secretary Memory\n\nold\n\n" +
                    "# Communication Rules\nkeep this spacing  \n\n")
        updated = memory_rules(original)
        following = "# Communication Rules\nkeep this spacing  \n\n"
        self.assertEqual(1, updated.count("## Secretary Memory"))
        self.assertIn("\n\n# Communication Rules\n", updated)
        self.assertTrue(updated.endswith(following))
        self.assertEqual(updated, memory_rules(updated))


if __name__ == "__main__":
    unittest.main()
