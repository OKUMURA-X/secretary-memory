import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


@asynccontextmanager
async def connect(root, env=None):
    parameters = StdioServerParameters(command=sys.executable, args=[
        str(Path(__file__).resolve().parents[1] / "secretary_memory.py"), "--root", root, "serve"], env=env)
    async with stdio_client(parameters) as streams:
        async with ClientSession(*streams) as session:
            await session.initialize()
            yield session


class MCPIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_stdio_recall_omits_working_memory_for_a_query(self):
        with TemporaryDirectory() as root:
            async with connect(root) as session:
                remembered = await session.call_tool("remember", {
                    "id": "queried", "content": "queried synthetic content", "event_type": "note",
                    "memory_candidate": "working", "status": "in_progress",
                    "occurred_at": "2026-01-01T00:00:00Z", "source_refs": ["synthetic:queried"],
                })
                self.assertFalse(remembered.isError)

                queried = (await session.call_tool("recall", {"query": "queried synthetic"})).structuredContent
                blank = (await session.call_tool("recall", {"query": "   "})).structuredContent

            self.assertIsNone(queried["working_memory"])
            self.assertEqual("managed", queried["working_memory_status"])
            self.assertIn("queried synthetic content", blank["working_memory"])

    async def test_generated_client_servers_start_the_production_adapter(self):
        from autonomous_config import server
        with TemporaryDirectory() as temporary:
            base = Path(temporary).resolve()
            root, workspace = base / "memory", base / "workspace"
            workspace.mkdir()
            for client in ("claude", "codex"):
                config = server(client, root)
                parameters = StdioServerParameters(command=config["command"], args=config["args"], cwd=str(workspace))
                async with stdio_client(parameters) as streams:
                    async with ClientSession(*streams) as session:
                        await session.initialize()
                        result = await session.call_tool("status", {})
                        self.assertFalse(result.isError)
                        self.assertEqual(str(root), result.structuredContent["root"])
                        self.assertIn("current_time", result.structuredContent)

    async def test_stdio_correction_forget_and_restart(self):
        with TemporaryDirectory() as root:
            async with connect(root) as session:
                listed = (await session.list_tools()).tools
                names = {tool.name for tool in listed}
                self.assertEqual({"remember", "correct", "forget", "recall", "recall_related", "completed_tasks", "refresh_ontology", "status"}, names)
                recall = next(tool for tool in listed if tool.name == "recall")
                self.assertEqual({"query", "limit"}, set(recall.inputSchema["properties"]))
                for tool in listed:
                    if tool.name in {"status", "recall", "completed_tasks"}:
                        self.assertFalse(tool.annotations.readOnlyHint)
                result = await session.call_tool("remember", {"id": "fact", "content": "Old fact", "event_type": "note",
                    "occurred_at": "2026-01-01T00:00:00Z", "source_refs": ["synthetic:test"]})
                self.assertFalse(result.isError)
                related = await session.call_tool("recall_related", {"query": "Old"})
                self.assertFalse(related.isError)
                self.assertEqual(["fact"], [event["id"] for event in related.structuredContent["events"]])
                self.assertFalse((await session.call_tool("refresh_ontology", {})).isError)
                self.assertFalse((await session.call_tool("remember", {"id": "reflection", "content": "Derived lesson", "event_type": "lesson",
                    "kind": "reflection", "derived_from": ["fact"], "occurred_at": "2026-01-01T00:00:00Z", "source_refs": ["synthetic:test"]})).isError)
                corrected = await session.call_tool("correct", {"target_id": "fact", "content": "New fact",
                    "occurred_at": "2026-01-01T00:00:00Z", "source_refs": ["synthetic:correction"]})
                self.assertFalse(corrected.isError)
                replacement = corrected.structuredContent["id"]
            async with connect(root) as session:
                recalled = (await session.call_tool("recall", {})).structuredContent
                self.assertEqual([replacement], [e["id"] for e in recalled["events"]])
                self.assertNotIn("New fact", recalled["working_memory"])
                self.assertNotIn("Old fact", recalled["working_memory"])
                status = (await session.call_tool("status", {})).structuredContent
                self.assertEqual(1, status["stale_event_count"])
                self.assertFalse((await session.call_tool("forget", {"target_id": replacement})).isError)
                self.assertEqual([], (await session.call_tool("recall", {})).structuredContent["events"])


    async def test_stdio_completed_tasks_paginates_a_stable_snapshot(self):
        with TemporaryDirectory() as root:
            async with connect(root) as session:
                for event_id, occurred_at in (("task-one", "2026-01-01T00:00:00Z"),
                                              ("task-two", "2026-01-02T00:00:00Z")):
                    result = await session.call_tool("remember", {
                        "id": event_id, "content": event_id, "event_type": "task", "status": "completed",
                        "occurred_at": occurred_at, "source_refs": [f"synthetic:{event_id}"],
                    })
                    self.assertFalse(result.isError)
                first_result = await session.call_tool("completed_tasks", {
                    "start": "2026-01-01", "end": "2026-01-31", "timezone": "UTC", "limit": 1,
                })
                self.assertFalse(first_result.isError)
                first = first_result.structuredContent
                self.assertEqual(2, first["total_tasks"])
                self.assertTrue(first["has_more"])
                second_result = await session.call_tool("completed_tasks", {
                    "start": "2026-01-01", "end": "2026-01-31", "timezone": "UTC", "limit": 1,
                    "offset": first["next_offset"], "snapshot_digest": first["source_snapshot_digest"],
                })
                self.assertFalse(second_result.isError)
                second = second_result.structuredContent
                self.assertEqual(["task-one", "task-two"], [
                    first["rows"][0]["representative_event_id"], second["rows"][0]["representative_event_id"],
                ])
                missing_digest = await session.call_tool("completed_tasks", {
                    "start": "2026-01-01", "end": "2026-01-31", "timezone": "UTC", "limit": 1, "offset": 1,
                })
                self.assertTrue(missing_digest.isError)


if __name__ == "__main__":
    unittest.main()
