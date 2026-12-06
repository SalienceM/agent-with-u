import tempfile
import time
import threading
import asyncio
import unittest
import json
from pathlib import Path
from unittest.mock import patch

from src.backend.session_store import SessionStore
from src.types import ChatMessage, Session


class SessionStoreRefreshTests(unittest.TestCase):
    def test_idle_writer_waits_for_notification_then_drains_fifo_on_close(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch("src.backend.session_store.paths.sub", return_value=Path(tmp)):
            store = SessionStore()
            idle, entered, release = threading.Event(), threading.Event(), threading.Event()
            waits, writes = [], []
            original_wait = store._io_ready.wait

            def observed_wait(timeout=None):
                waits.append(timeout)
                idle.set()
                return original_wait(timeout)

            def first_write():
                entered.set()
                release.wait(2)
                writes.append(0)

            try:
                with patch.object(store._io_ready, "wait", observed_wait):
                    store._queue_io_operation(lambda: None)
                    self.assertTrue(idle.wait(2))
                    time.sleep(0.06)
                    self.assertEqual(waits, [None])
                    store._queue_io_operation(first_write)
                    self.assertTrue(entered.wait(2))
                    for index in range(1, 21):
                        store._queue_io_operation(writes.append, index)
                    closer = threading.Thread(target=store.close)
                    closer.start()
                    release.set()
                    closer.join(2)
                    self.assertFalse(closer.is_alive())
                    self.assertEqual(writes, list(range(21)))
                    with self.assertRaises(RuntimeError):
                        store._queue_io_operation(writes.append, 21)
            finally:
                release.set()
                store.close()

    def test_confirmed_write_surfaces_disk_failure_and_next_write_survives_reopen(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch("src.backend.session_store.paths.sub", return_value=Path(tmp)):
            store = SessionStore()
            session = Session(id="fixture", title="latest", created_at=1, updated_at=1, messages=[], working_dir=tmp, backend_id="qa")
            try:
                with patch.object(store, "_atomic_write_text", side_effect=OSError("fixture full")):
                    with self.assertRaisesRegex(OSError, "fixture full"):
                        asyncio.run(store.save_confirmed(session))
                asyncio.run(store.save_confirmed(session))
            finally:
                store.close()
            reopened = SessionStore()
            try:
                self.assertEqual(reopened.get_meta("fixture")["title"], "latest")
                self.assertEqual(reopened.load("fixture").title, "latest")
            finally:
                reopened.close()

    def test_legacy_node_session_is_migrated_as_attached_thread(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "sessions"
            with patch("src.backend.session_store.paths.sub", return_value=root):
                store = SessionStore()
                legacy = Session(
                    id="legacy-node", title="Legacy", created_at=1.0, updated_at=1.0,
                    messages=[], working_dir=tmp, backend_id="codex",
                    agent_session_id="thread-1", codex_connection_mode="node",
                ).to_dict()
                legacy.pop("codexThreadAttached", None)
                (root / "legacy-node.json").write_text(
                    json.dumps(legacy, ensure_ascii=False), encoding="utf-8",
                )

                loaded = store.load("legacy-node")
                self.assertIsNotNone(loaded)
                self.assertTrue(loaded.codex_thread_attached)

                store.close()

    def test_async_save_updates_list_index_immediately(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "sessions"
            with patch("src.backend.session_store.paths.sub", return_value=root):
                store = SessionStore()
                session = Session(
                    id="session-1",
                    title="新会话",
                    created_at=1.0,
                    updated_at=1.0,
                    messages=[],
                    working_dir=tmp,
                    backend_id="backend-1",
                )

                store.save(session, async_=True)
                first = store.list()
                self.assertEqual(["session-1"], [item["id"] for item in first])
                self.assertEqual(0, first[0]["messageCount"])

                session.title = "立即可见的新标题"
                session.messages.append(ChatMessage(id="m1", role="user", content="hello"))
                store.save(session, async_=True)
                second = store.list()
                self.assertEqual("立即可见的新标题", second[0]["title"])
                self.assertEqual(1, second[0]["messageCount"])

                # list() 必须返回副本，调用方不能污染 store 的权威索引。
                second[0]["title"] = "被前端改坏"
                self.assertEqual("立即可见的新标题", store.list()[0]["title"])

                deadline = time.time() + 2
                session_path = root / "session-1.json"
                while not session_path.exists() and time.time() < deadline:
                    time.sleep(0.01)
                self.assertTrue(session_path.exists())

                store.close()

    def test_loop_control_meta_update_does_not_rewrite_session_body(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "sessions"
            with patch("src.backend.session_store.paths.sub", return_value=root):
                store = SessionStore()
                session = Session(
                    id="loop-1", title="Loop", created_at=1.0, updated_at=1.0,
                    messages=[ChatMessage(id="m1", role="user", content="large body")],
                    working_dir=tmp, backend_id="backend-1", session_type="loop",
                    loop_control_mode="loop",
                )
                store.save(session, async_=False)
                session_path = root / "loop-1.json"
                before = session_path.read_bytes()

                session.loop_control_mode = "manual"
                store.save_meta(session)

                self.assertEqual(store.get_meta("loop-1")["loopControlMode"], "manual")
                self.assertEqual(session_path.read_bytes(), before)
                store.close()


if __name__ == "__main__":
    unittest.main()
