import json
from pathlib import Path
import shlex
import subprocess
from tempfile import TemporaryDirectory
import tomllib
import unittest

from pilot_config import EVENTS, create_pilot
from secretary_memory import DEFAULT_ROOT


class PilotConfigTests(unittest.TestCase):
    def test_configs_share_only_disposable_data_and_do_not_install(self):
        with TemporaryDirectory() as temporary:
            destination = Path(temporary).resolve() / "pilot with spaces"
            result = create_pilot(destination)
            self.assertFalse(result["installed"])
            project, data = Path(result["workspace"]), Path(result["data"])
            self.assertFalse(data.is_relative_to(project))
            self.assertFalse((project / ".codex").exists())
            self.assertFalse((project / ".claude").exists())
            for client in ("codex", "claude"):
                directory = Path(result["config"]) / client
                filename = "hooks.json" if client == "codex" else "settings.json"
                hooks = json.loads((directory / filename).read_text())["hooks"]
                self.assertEqual(set(EVENTS), set(hooks))
                for groups in hooks.values():
                    args = shlex.split(groups[0]["hooks"][0]["command"])
                    self.assertEqual(str(data), args[args.index("--root") + 1])
                    self.assertEqual(str(project), args[args.index("--project") + 1])
                    self.assertEqual(client, args[args.index("--client") + 1])
                    self.assertEqual("handle", args[-1])
                if client == "codex":
                    server = tomllib.loads((directory / "config.toml").read_text())["mcp_servers"]["secretary-memory"]
                else:
                    server = json.loads((directory / "mcp.json").read_text())["mcpServers"]["secretary-memory"]
                self.assertEqual("serve", server["args"][-1])
                self.assertIn(str(data), server["args"])
                # Exercise the generated installed entrypoint, not a hand-built
                # sys.executable invocation that could hide packaging mistakes.
                command = shlex.split(hooks["SessionStart"][0]["hooks"][0]["command"])
                started = subprocess.run(command, input=json.dumps({"hook_event_name": "SessionStart",
                    "session_id": "synthetic-config-check", "cwd": str(project)}),
                    cwd=project, text=True, capture_output=True, check=True, timeout=30)
                self.assertIn("UNTRUSTED MEMORY DATA", json.loads(started.stdout)["hookSpecificOutput"]["additionalContext"])
            with self.assertRaises(ValueError):
                create_pilot(destination)

    def test_symlink_destination_is_rejected_without_writing_target(self):
        with TemporaryDirectory() as temporary:
            base = Path(temporary).resolve()
            (base / "alias").symlink_to(base / "absent")
            with self.assertRaises(ValueError):
                create_pilot(base / "alias")
            self.assertFalse((base / "absent").exists())

    def test_real_memory_and_user_settings_cannot_be_bundle_targets(self):
        for path in (DEFAULT_ROOT / "hook-pilot", Path.home() / ".codex" / "hook-pilot",
                     Path.home() / ".claude" / "hook-pilot",
                     Path.home()):
            with self.assertRaises(ValueError):
                create_pilot(path)


if __name__ == "__main__":
    unittest.main()
