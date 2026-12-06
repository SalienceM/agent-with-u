import asyncio
import json
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from src.backend import bridge_ws, codex_rate_limits as quota
from src.backend.codex_model_catalog import CatalogError
from src.types import BackendType, ModelBackendConfig, Session


class QuotaTests(unittest.IsolatedAsyncioTestCase):
    async def read(self, replies, env=None):
        conn = MagicMock()
        conn.start = AsyncMock()
        conn.request = AsyncMock(side_effect=replies)
        conn.close = AsyncMock()
        with patch.object(quota, "CatalogProcess", return_value=conn):
            result = await quota.query_codex_rate_limits("codex", env or {}, [], "workspace")
        return conn, result

    async def test_projection_contains_only_real_windows(self):
        default = {"usedPercent": 0, "windowDurationMins": 300, "resetsAt": 1799999999}
        snapshot = {
            "accountId": "private-id", "rateLimitResetCredits": {"private-id": 1},
            "rateLimits": {"primary": default, "limitId": "codex"},
            "rateLimitsByLimitId": {
                "codex": {"primary": default, "credits": {"balance": "private-balance"},
                          "secondary": {"usedPercent": 100, "windowDurationMins": 10080}},
                "spark": {"limitName": "Spark", "primary": {"usedPercent": 75}},
            },
        }
        account = {"requiresOpenaiAuth": True, "account": {"type": "chatgpt", "email": "private-email"}}
        conn, result = await self.read([{"config": {}}, account, snapshot])
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["windows"], [
            {**default, "limitId": "codex", "limitName": "", "kind": "primary"},
            {"limitId": "codex", "limitName": "", "kind": "secondary",
             "usedPercent": 100, "windowDurationMins": 10080, "resetsAt": None},
            {"limitId": "spark", "limitName": "Spark", "kind": "primary",
             "usedPercent": 75, "windowDurationMins": None, "resetsAt": None},
        ])
        self.assertNotIn("private", str(result))
        self.assertTrue(result["fetchedAt"])
        self.assertEqual([call.args for call in conn.request.await_args_list], [
            ("config/read", {"includeLayers": False, "cwd": "workspace"}),
            ("account/read", {"refreshToken": False}),
            ("account/rateLimits/read", {"excludeResetCreditDetails": True}),
        ])
        conn.close.assert_awaited_once()
        single = {"rateLimits": {"secondary": default, "limitId": "legacy", "limitName": "Legacy"}}
        self.assertEqual(quota._quota_windows(single), [
            {**default, "kind": "secondary", "limitId": "legacy", "limitName": "Legacy"}])

    async def test_missing_malformed_or_unsupported_never_become_zero_percent(self):
        for snapshot, code in [
            ({"rateLimits": {"primary": None}}, "empty"), ({}, "invalid"),
            ({"rateLimits": {"primary": {}}}, "invalid"),
            ({"rateLimits": {"primary": {"usedPercent": False}}}, "invalid"),
            ({"rateLimits": {"primary": {"usedPercent": -1}}}, "invalid"),
            (CatalogError("unsupported", "private-server-text"), "unsupported"),
            (RuntimeError("private-server-text"), "unavailable"), (asyncio.TimeoutError(), "timeout"),
        ]:
            with self.subTest(code=code, response=type(snapshot).__name__):
                conn, result = await self.read([{"config": {}},
                    {"requiresOpenaiAuth": True, "account": {"type": "chatgpt"}}, snapshot])
                self.assertEqual(result["code"], code)
                self.assertNotIn("windows", result)
                self.assertNotIn("private-server-text", str(result))
                conn.close.assert_awaited_once()

    async def test_provider_and_account_boundaries_precede_quota_query(self):
        conn, result = await self.read([], {"OPENAI_BASE_URL": "https://other.invalid"})
        self.assertEqual(result["code"], "unsupported")
        conn.start.assert_not_awaited()
        for config in [{"model_provider": "alternate"}, {"openai_base_url": "https://example.invalid"},
                       {"model_provider": "agentwithu_http", "model_providers": {"agentwithu_http": {
                           "base_url": quota._CHATGPT_CODEX_URL, "env_key": "ALT_KEY"}}}]:
            conn, result = await self.read([{"config": config}])
            self.assertEqual(result["code"], "unsupported")
            conn.request.assert_awaited_once()
        generated = {"model_provider": "agentwithu_http", "model_providers": {"agentwithu_http": {
            "base_url": quota._CHATGPT_CODEX_URL, "requires_openai_auth": True}}}
        for auth, code in [(None, "auth"), ({"type": "apiKey"}, "unsupported")]:
            conn, result = await self.read([{"config": generated},
                {"account": auth, "requiresOpenaiAuth": True}])
            self.assertEqual(result["code"], code)
            self.assertEqual(conn.request.await_count, 2)

    async def test_cancel_closes_query_process(self):
        started = asyncio.Event()
        conn = MagicMock()
        conn.start = AsyncMock()
        conn.close = AsyncMock()
        async def wait(method, params):
            started.set()
            await asyncio.Event().wait()
        conn.request = wait
        with patch.object(quota, "CatalogProcess", return_value=conn):
            task = asyncio.create_task(quota.query_codex_rate_limits("codex", {}, [], None))
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        conn.close.assert_awaited_once()


class RpcTests(unittest.IsolatedAsyncioTestCase):
    async def test_reconfigured_account_or_session_discards_inflight_quota_without_loading_history(self):
        cfg = ModelBackendConfig(id="selected", type=BackendType.CODEX_OFFICIAL, label="Selected")
        bridge = bridge_ws.BridgeWS.__new__(bridge_ws.BridgeWS)
        bridge._active_sessions = {}
        bridge._session_store = MagicMock()
        bridge._session_store.load.side_effect = AssertionError("no transcript read")
        for change in ("account", "session"):
            bridge._backend_configs = [cfg]
            meta = {"backendId": "selected", "workingDir": "project", "codexConnectionMode": "node"}
            bridge._session_store.get_meta.return_value = meta
            async def query(*args, **kwargs):
                if change == "account":
                    bridge._backend_configs[0] = ModelBackendConfig(id=cfg.id, type=cfg.type, label="Updated",
                                                                  env={"CODEX_HOME": "another-account"})
                else:
                    meta["backendId"] = "other"
                return {"status": "ok", "windows": [{"usedPercent": 42}]}
            with self.subTest(change=change), patch.object(quota, "query_codex_rate_limits", side_effect=query):
                result = json.loads(await bridge._rpc_codexSessionRateLimits("s"))
                self.assertEqual(result["code"], "stale")
                self.assertNotIn("windows", result)
        bridge._session_store.load.assert_not_called()

    async def test_only_session_owner_with_node_account_access_can_read_current_backend(self):
        session = Session(id="s", title="S", working_dir="project", backend_id="selected",
                          created_at=1, updated_at=1, messages=[], owner_id="alice", agent_session_id="preserved")
        bridge = bridge_ws.BridgeWS.__new__(bridge_ws.BridgeWS)
        bridge._active_sessions = {"s": session}
        bridge._backend_configs = [
            ModelBackendConfig(id="other", type=BackendType.OPENAI_COMPATIBLE, label="Other"),
            ModelBackendConfig(id="selected", type=BackendType.CODEX_OFFICIAL, label="Selected",
                               cli_path="selected-cli", env={"CODEX_HOME": "selected-home"}),
        ]
        with patch.object(quota, "query_codex_rate_limits", new_callable=AsyncMock) as query:
            query.return_value = {"status": "ok", "windows": []}
            owner = bridge_ws._REQUEST_OWNER_ID.set("alice")
            via = bridge_ws._REQUEST_IDENTITY_SOURCE.set("relay")
            primary = bridge_ws._REQUEST_CAN_CLAIM_LEGACY.set(False)
            try:
                rpc = bridge._rpc_codexSessionRateLimits
                self.assertEqual(json.loads(await rpc("s"))["code"], "forbidden")
                with self.assertRaises(PermissionError):
                    await rpc("foreign")
                query.assert_not_awaited()
                bridge_ws._REQUEST_CAN_CLAIM_LEGACY.set(True)
                for source in ["relay", "local-user"]:
                    bridge_ws._REQUEST_IDENTITY_SOURCE.set(source)
                    response = json.loads(await rpc("s"))
                    self.assertEqual(response["backendId"], "selected")
                    self.assertEqual(query.await_args.args[0], "selected-cli")
                    self.assertEqual(query.await_args.args[1]["CODEX_HOME"], "selected-home")
                    self.assertEqual(query.await_args.kwargs, {"cwd": "project"})
                query.reset_mock()
                session.codex_connection_mode = "ssh"
                self.assertEqual(json.loads(await rpc("s"))["code"], "unsupported")
                session.codex_connection_mode = "node"
                session.backend_id = "other"
                self.assertEqual(json.loads(await rpc("s"))["code"], "backend")
                self.assertEqual(session.agent_session_id, "preserved")
                bridge_ws._REQUEST_OWNER_ID.set("bob")
                with self.assertRaises(PermissionError):
                    bridge._authorize_rpc("codexSessionRateLimits", rpc, ["s"])
                query.assert_not_awaited()
            finally:
                bridge_ws._REQUEST_CAN_CLAIM_LEGACY.reset(primary)
                bridge_ws._REQUEST_IDENTITY_SOURCE.reset(via)
                bridge_ws._REQUEST_OWNER_ID.reset(owner)
