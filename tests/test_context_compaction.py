"""Only fake backends and in-memory transcripts. No live model or Session."""
import asyncio
import json
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from src.backend.bridge_ws import BridgeWS, _codex_visible_messages
from src.backend.codex_app_server import compact_thread, read_visible_thread, CodexRequestRejected
from src.backend.context_compaction import bounded_history, compact_claude
from src.backend.sequence_scheduler import dispatch_sequence_message
from src.types import BackendType, ChatMessage, Session, ModelBackendConfig


def make_session():
    return Session("s", "test", 1, 1, [
        ChatMessage(str(i), "assistant" if i % 2 else "user", f"row-{i}") for i in range(18)
    ], ".", "backend", agent_session_id="thread")


class CompactionTests(IsolatedAsyncioTestCase):
    def setUp(self):
        self.s = make_session()
        self.b = b = BridgeWS.__new__(BridgeWS)
        b._active_sessions = {"s": self.s}
        b._session_store = Mock()
        b._emit_session_updated = Mock()
        b._get_backend = Mock(return_value=SimpleNamespace(
            config=ModelBackendConfig("backend", BackendType.CODEX_OFFICIAL, "fixture"),
            compact_context=AsyncMock()))
        self.backend = b._get_backend.return_value

    async def test_native_ack_is_insufficient_and_other_turns_do_not_count(self):
        for status, item, success in [("completed", "turn", True), ("failed", "turn", False),
                                      ("completed", "old", False)]:
            conn = AsyncMock()
            conn.request.side_effect = [{"thread": {"id": "thread", "status": {"type": "idle"}}}, {}]
            conn.next_message.side_effect = [
                {"method": "turn/started", "params": {"threadId": "thread", "turn": {"id": "turn"}}},
                {"method": "item/completed", "params": {"threadId": "other", "turnId": "turn",
                                                        "item": {"type": "contextCompaction"}}},
                {"method": "item/completed", "params": {"threadId": "thread", "turnId": item,
                                                        "item": {"type": "contextCompaction"}}},
                {"method": "turn/completed", "params": {"threadId": "thread", "turn": {"id": "turn", "status": status}}},
            ]
            job = compact_thread(conn, "thread", ".", "model")
            if success:
                await job
            else:
                with self.assertRaises(ValueError):
                    await job
            self.assertEqual([c.args[0] for c in conn.request.await_args_list], ["thread/resume", "thread/compact/start"])
            self.assertTrue(conn.request.await_args_list[0].args[1]["excludeTurns"])

    async def test_busy_thread_never_submits(self):
        conn = AsyncMock()
        conn.request.return_value = {"thread": {"id": "thread", "status": {"type": "active"}}}
        with self.assertRaises(ValueError):
            await compact_thread(conn, "thread", ".", None)
        self.assertEqual(conn.request.await_count, 1)

    async def test_paged_history_is_chronological_and_skips_tools_and_image_bytes(self):
        conn = AsyncMock()
        conn.request.side_effect = [
            {"thread": {"id": "thread"}},
            {"data": [{"status": "completed", "items": [
                {"id": "a", "type": "agentMessage", "text": "answer"},
                {"id": "t", "type": "commandExecution", "output": "noisy"}]}], "nextCursor": "cursor"},
            {"data": [{"status": "completed", "items": [
                {"id": "u", "type": "userMessage", "content": [{"type": "image", "url": "huge"}]}]}]},
        ]
        thread = await read_visible_thread(conn, "thread")
        self.assertNotIn("huge", str(thread))
        self.assertNotIn("noisy", str(thread))
        self.assertEqual([m.id for m in _codex_visible_messages(thread)[0]], ["u", "a"])
        self.assertFalse(conn.request.await_args_list[0].args[1]["includeTurns"])
        self.assertEqual(conn.request.await_args_list[-1].args[1]["cursor"], "cursor")

    async def test_legacy_only_falls_back_for_missing_method(self):
        for code in (-32601, -32000):
            conn = AsyncMock()
            err = CodexRequestRejected("denied")
            err.code = code
            conn.request.side_effect = [{"thread": {"id": "thread"}}, err, {"thread": {"id": "thread"}}]
            if code == -32601:
                await read_visible_thread(conn, "thread")
                self.assertTrue(conn.request.await_args_list[-1].args[1]["includeTurns"])
            else:
                with self.assertRaises(CodexRequestRejected):
                    await read_visible_thread(conn, "thread")
                self.assertEqual(conn.request.await_count, 2)

    async def test_manual_rpc_is_exclusive_and_keeps_history(self):
        b = self.b
        b._check_chat_turn_allowed = Mock()
        b._invalidate_followup = Mock()
        b._sequence_scheduler = Mock()
        before = list(self.s.messages)
        event = asyncio.Event()
        async def wait(session):
            await event.wait()
        self.backend.compact_context.side_effect = wait
        raw = json.dumps({"command": "compact_context", "sessionId": "s", "backendId": "backend"})
        self.assertEqual(json.loads(b._rpc_executeCommand(raw))["status"], "started")
        task, = b._active_chat_turn_tasks("s")
        await asyncio.sleep(0)
        self.assertEqual(json.loads(b._rpc_executeCommand(raw))["status"], "error")
        event.set()
        self.assertTrue(await task)
        self.assertEqual(before, self.s.messages)
        self.assertEqual(self.s.agent_session_id, "thread")
        self.assertEqual(self.s.token_usage["contextEvents"][-1]["removed"], 0)
        b._sequence_scheduler.turn_finished.assert_called_once_with("s", True)

    async def test_failed_or_changed_thread_never_reports_success(self):
        async def change(session):
            session.agent_session_id = "new"
        for effect in (TimeoutError(), change):
            self.backend.compact_context.side_effect = effect
            self.assertFalse(await self.b._compact_session_context(self.s))
            self.b._session_store.save.assert_not_called()
            self.assertEqual(self.b._emit_session_updated.call_args.args[0]["type"], "context_compaction_failed")
            self.assertEqual(len(self.s.messages), 18)

    async def test_claude_requires_compact_boundary(self):
        self.backend.get_env = lambda key: None
        for confirmed in (True, False):
            async def fake(*, prompt, options):
                self.assertEqual(prompt, "/compact")
                self.assertEqual(options.resume, "thread")
                self.assertEqual(options.tools, [])
                if confirmed:
                    yield SimpleNamespace(subtype="compact_boundary", data={"session_id": "thread"})
                yield SimpleNamespace(subtype="success", session_id="thread", is_error=False)
            with patch("claude_agent_sdk.query", fake), patch("src.backend.claude_code.ClaudeCodeOfficialBackend._build_env", return_value={}):
                if confirmed:
                    await compact_claude(self.backend, self.s)
                else:
                    with self.assertRaises(ValueError):
                        await compact_claude(self.backend, self.s)

    async def test_stateless_history_is_bounded_without_deleting_bubbles(self):
        self.backend.config.type = BackendType.OPENAI_COMPATIBLE
        self.s.agent_session_id = None
        self.s.messages[1].content = "旧"*500000
        ok = await dispatch_sequence_message(self.b, json.dumps({"content": "/compact", "sessionId": "s"}))
        self.assertTrue(ok)
        self.assertEqual(self.s.to_dict()["historyCompactThrough"], "15")
        rows, n = bounded_history(self.s.messages, lambda m: m.content, self.s.history_compact_through)
        self.assertEqual(n, 16)
        self.assertEqual([m.id for m in rows[1:]], ["16", "17"])
        self.assertLess(sum(len(m.content.encode()) for m in rows), 48000)
        self.assertEqual(len(self.s.messages), 18)
        self.assertEqual(len(self.s.messages[1].content), 500000)

    async def test_automatic_runtimes_do_not_destroy_or_fake_manual_compaction(self):
        for kind in (BackendType.DEEPSEEK_HARNESS, BackendType.QWEN_CODE_CLI):
            self.backend.config.type = kind
            self.assertTrue(await self.b._compact_session_context(self.s))
            self.assertEqual(self.b._emit_session_updated.call_args.args[0]["type"], "context_compaction_skipped")
            self.b._session_store.save.assert_not_called()
            self.assertEqual(len(self.s.messages), 18)

    def test_qwen_native_threshold_reserves_output_and_respects_project_override(self):
        import tempfile
        from pathlib import Path
        from src.backend.qwen_code_cli import QwenCodeSdkBackend
        cfg = ModelBackendConfig("q", BackendType.QWEN_CODE_CLI, "fixture",
                                 qwen_context_window_size=32000, qwen_max_output_tokens=16000)
        for value in (None, 0.35):
            with tempfile.TemporaryDirectory() as cwd:
                path = Path(cwd) / ".qwen/settings.json"
                if value:
                    path.parent.mkdir()
                    path.write_text(json.dumps({"model": {"chatCompression": {"contextPercentageThreshold": value}}}))
                QwenCodeSdkBackend(cfg)._ensure_project_auth_settings(cwd, "openai", "fixture")
                threshold = json.loads(path.read_bytes())["model"]["chatCompression"]["contextPercentageThreshold"]
                self.assertAlmostEqual(threshold, value or 0.475)

    async def test_api_history_and_current_prompt_each_sent_once(self):
        for kind in (BackendType.OPENAI_COMPATIBLE, BackendType.ANTHROPIC_API):
            self.s = make_session()
            self.s.agent_session_id = None
            self.s.messages.extend([ChatMessage("u", "user", "only-once"), ChatMessage("a", "assistant", "")])
            b = self.b
            self.backend.config.type = kind
            self.backend.send_message = AsyncMock(return_value={"success": True})
            b._backend_configs = []
            b._collect_backend_skills = Mock(return_value=([], {}))
            b._add_runtime_kwargs = b._clear_skip_permission = b._emit_delta = Mock()
            b._finalize_or_remove_assistant = Mock()
            await b._async_send_with_kit_tools(session=self.s, backend_id="backend", content="only-once",
                                              images=None, message_id="a")
            kwargs = self.backend.send_message.await_args.kwargs
            self.assertEqual(kwargs["content"], "only-once")
            self.assertNotIn("only-once", str(kwargs["messages"]))
            self.assertEqual(sum(m.content.count("row-17") for m in kwargs["messages"]), 1)
