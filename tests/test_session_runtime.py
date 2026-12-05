import asyncio
import json
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from src.backend.bridge_ws import BridgeWS
from src.backend.codex_office import CodexOfficeBackend
from src.backend.qwen_code_cli import QwenCodeSdkBackend
from src.backend.openai_compat import OpenAICompatibleBackend
from src.backend.deepseek_harness import DeepSeekHarnessBackend
from src.backend.codex_reasoning import normalize_reasoning_effort
from src.backend.loop_store import LoopPolicy
from src.types import BackendType, ModelBackendConfig, Session
from tests.test_session_appearance import _fixture


class _Store:
    def __init__(self):
        self.saved = None

    def load(self, _session_id):
        return None

    def save(self, session, async_=False):
        self.saved = session


class SessionRuntimeTests(unittest.TestCase):
    def test_service_tier_update_is_independent_and_older_clients_preserve_it(self):
        with _fixture() as (store, session, bridge, events):
            bridge._backend_configs = [ModelBackendConfig(session.backend_id, BackendType.CODEX_OFFICIAL, 'Codex')]
            session.model_override, session.reasoning_effort = "native", "high"
            session.agent_session_id = "original-thread"
            def update(raw):
                return json.loads(bridge._rpc_updateSessionRuntime(session.id, json.dumps(raw)))
            self.assertEqual(update({"serviceTier": "priority"})["runtime"],
                             {"model": "native", "reasoningEffort": "high", "serviceTier": "priority"})
            self.assertEqual(update({"model": "changed", "reasoningEffort": "low"})["runtime"]["serviceTier"], "priority")
            for invalid in (False, [], "bad\nflag", '"'):
                self.assertEqual(update({"model": "wrong", "serviceTier": invalid})["status"], "error")
                self.assertEqual((session.model_override, session.service_tier), ("changed", "priority"))
            self.assertEqual(update({"serviceTier": "default"})["runtime"]["serviceTier"], "default")
            asyncio.run(store.save_confirmed(session))
            self.assertEqual(store.load(session.id).service_tier, "default")
            self.assertEqual(store.get_meta(session.id)["serviceTier"], "default")
            self.assertEqual(events[-1]["summary"]["serviceTier"], "default")
            for empty in (None, ""):
                self.assertEqual(update({"serviceTier": empty})["runtime"],
                                 {"model": "changed", "reasoningEffort": "low", "serviceTier": None})
            self.assertEqual(session.agent_session_id, "original-thread")
            self.assertEqual(update({"model": "", "reasoningEffort": "", "serviceTier": None})["runtime"], {"serviceTier": None})

    def test_create_and_take_over_native_thread_with_service_tier(self):
        with _fixture() as (store, source, bridge, _):
            cfg = ModelBackendConfig(source.backend_id, BackendType.CODEX_OFFICIAL, 'Codex')
            bridge._backend_configs = [cfg]
            bridge._require_agent_execution_enabled = Mock()
            bridge._default_abilities = lambda: {}
            bridge._require_thread_available = Mock()
            backend = CodexOfficeBackend(cfg)
            bridge._get_backend = lambda _: backend
            with patch.object(backend, "_build_env", return_value={}), patch("src.backend.bridge_ws.resolve_codex_cli", return_value="codex"), \
                    patch("src.backend.bridge_ws.read_local_thread", new_callable=AsyncMock,
                          return_value={"name": "Detached", "cwd": source.working_dir, "turns": []}):
                for remote in ({}, {"mode": "node", "threadId": "thread"}):
                    result = json.loads(asyncio.run(bridge._rpc_createSession(source.working_dir, cfg.id, "normal",
                        json.dumps({"serviceTier": "priority"}), json.dumps(remote))))
                    self.assertEqual(result["serviceTier"], "priority")
                    self.assertEqual(result["agentSessionId"], remote.get("threadId"))
                    self.assertEqual(store.get_meta(result["id"])["serviceTier"], "priority")

    def test_unsupported_backend_rejects_speed_without_mutating_other_settings(self):
        with _fixture() as (_, session, bridge, events):
            cfg = ModelBackendConfig(session.backend_id, BackendType.DEEPSEEK_HARNESS, 'DSH')
            bridge._backend_configs = [cfg]
            bridge._require_agent_execution_enabled = Mock()
            raw = json.dumps({"model": "other", "reasoningEffort": "high", "serviceTier": "priority"})
            with self.assertRaisesRegex(ValueError, "不支持调整推理速度"):
                asyncio.run(bridge._rpc_createSession(session.working_dir, cfg.id, "normal", raw))
            result = json.loads(bridge._rpc_updateSessionRuntime(session.id, raw))
            self.assertEqual(result["status"], "error")
            self.assertFalse(events)
            self.assertIsNone(session.model_override)
            self.assertNotIn("serviceTier", bridge._resolved_runtime(cfg.id, json.loads(raw)))
            kwargs = {}
            BridgeWS._add_runtime_kwargs(DeepSeekHarnessBackend(cfg), kwargs, json.loads(raw))
            self.assertEqual(kwargs, {"model_override": "other", "reasoning_effort": "high"})

    def test_harness_creation_persists_effort_without_speed(self):
        with _fixture() as (store, source, bridge, _):
            cfg = ModelBackendConfig(source.backend_id, BackendType.DEEPSEEK_HARNESS, 'DSH')
            bridge._backend_configs = [cfg]
            bridge._require_agent_execution_enabled = Mock()
            bridge._default_abilities = lambda: {}
            def create(effort):
                return json.loads(asyncio.run(bridge._rpc_createSession(source.working_dir, cfg.id,
                    "normal", json.dumps({"reasoningEffort": effort}))))
            with self.assertRaisesRegex(ValueError, "Harness 当前支持"):
                create("ultra")
            created = create("low")
            self.assertEqual(created["reasoningEffort"], "low")
            self.assertIsNone(created["serviceTier"])
            self.assertEqual(store.get_meta(created["id"])["reasoningEffort"], "low")

    def test_legacy_session_and_codex_turn_default_have_no_tier_override(self):
        with _fixture() as (store, session, _, _events):
            body = session.to_dict()
            del body["serviceTier"]
            store._session_path(session.id).write_text(json.dumps(body), encoding="utf-8")
            session = store.load(session.id)
            self.assertIsNone(session.service_tier)
            backend = CodexOfficeBackend(self._config(BackendType.CODEX_OFFICIAL))
            for tier in (None, "default", "priority"):
                session.service_tier = tier
                kwargs = {}
                BridgeWS._add_runtime_kwargs(backend, kwargs, BridgeWS._session_runtime(session))
                if tier is None:
                    self.assertNotIn("service_tier", kwargs)
                else:
                    self.assertEqual(kwargs["service_tier"], tier)

    def test_dynamic_effort_survives_session_loop_and_cli(self):
        runtime = {"model": "native-next", "reasoningEffort": "ultra"}
        self.assertEqual(LoopPolicy._clean_runtime(runtime), runtime)
        session, cfg = self._session(BackendType.CODEX_OFFICIAL)
        session.reasoning_effort = "ultra"
        session.model_override = "native-next"
        self.assertEqual(BridgeWS._session_runtime(session), runtime)
        bridge = object.__new__(BridgeWS)
        bridge._backend_configs = [cfg]
        bridge._active_sessions = {session.id: session}
        bridge._session_store = _Store()
        bridge._emit_session_updated = lambda _payload: None
        self.assertEqual(json.loads(bridge._rpc_updateSessionRuntime(session.id, json.dumps(runtime)))["runtime"], runtime)
        self.assertEqual(bridge._resolved_runtime(cfg.id, runtime), runtime)
        kwargs = {}
        backend = CodexOfficeBackend(cfg)
        BridgeWS._add_runtime_kwargs(backend, kwargs, runtime)
        self.assertEqual(kwargs["reasoning_effort"], "ultra")
        command = backend._build_cmd(codex_cli="codex", prompt="test", model="native-next",
            approval_mode="never", sandbox_mode="read-only", agent_session_id=None,
            output_path=None, image_paths=[], stdin_mode=False, reasoning_effort="ultra")
        self.assertIn("model_reasoning_effort=ultra", command)
        for invalid in [None, {}, "", "a" * 65, 'high"', "high;cmd", "high\ncmd", "--config"]:
            self.assertEqual(normalize_reasoning_effort(invalid), "")

    def _config(self, backend_type):
        return ModelBackendConfig(id="backend", label="Backend", type=backend_type)

    def _session(self, backend_type):
        return Session(
            id="session", title="test", created_at=time.time(), updated_at=time.time(),
            messages=[], working_dir=".", backend_id="backend",
            agent_session_id="native-thread-id",
        ), self._config(backend_type)

    def test_runtime_update_preserves_native_context(self):
        session, config = self._session(BackendType.CODEX_OFFICIAL)
        bridge = object.__new__(BridgeWS)
        bridge._active_sessions = {session.id: session}
        bridge._backend_configs = [config]
        bridge._session_store = _Store()
        bridge._emit_session_updated = lambda _payload: None

        result = json.loads(bridge._rpc_updateSessionRuntime(
            session.id, json.dumps({"model": "gpt-next", "reasoningEffort": "high"})
        ))

        self.assertEqual(result["status"], "ok")
        self.assertEqual(session.agent_session_id, "native-thread-id")
        self.assertEqual(session.model_override, "gpt-next")
        self.assertEqual(session.reasoning_effort, "high")
        self.assertIs(bridge._session_store.saved, session)

    def test_qwen_accepts_model_but_drops_codex_effort(self):
        session, config = self._session(BackendType.QWEN_CODE_CLI)
        bridge = object.__new__(BridgeWS)
        bridge._active_sessions = {session.id: session}
        bridge._backend_configs = [config]
        bridge._session_store = _Store()
        bridge._emit_session_updated = lambda _payload: None

        result = json.loads(bridge._rpc_updateSessionRuntime(
            session.id, json.dumps({"model": "qwen-next", "reasoningEffort": "high"})
        ))

        self.assertEqual(result["runtime"], {"model": "qwen-next"})
        self.assertEqual(session.agent_session_id, "native-thread-id")
        self.assertIsNone(session.reasoning_effort)

    def test_poe_chat_accepts_session_bot_but_drops_effort(self):
        session, config = self._session(BackendType.OPENAI_COMPATIBLE)
        config.base_url = "https://api.poe.com/v1"
        config.model = "assistant"
        bridge = object.__new__(BridgeWS)
        bridge._active_sessions = {session.id: session}
        bridge._backend_configs = [config]
        bridge._session_store = _Store()
        bridge._emit_session_updated = lambda _payload: None

        result = json.loads(bridge._rpc_updateSessionRuntime(
            session.id, json.dumps({"model": "GPT-Official-Bot", "reasoningEffort": "high"})
        ))

        self.assertEqual(result["runtime"], {"model": "GPT-Official-Bot"})
        self.assertEqual(session.model_override, "GPT-Official-Bot")
        self.assertIsNone(session.reasoning_effort)
        self.assertEqual(
            bridge._resolved_runtime(config.id, {"model": "GPT-Official-Bot"}),
            {"model": "GPT-Official-Bot"},
        )
        kwargs = {}
        BridgeWS._add_runtime_kwargs(OpenAICompatibleBackend(config), kwargs, result["runtime"])
        self.assertEqual(kwargs, {"model_override": "GPT-Official-Bot"})

    def test_poe_chat_rejects_skills_and_filters_legacy_skill_constraints(self):
        session, config = self._session(BackendType.OPENAI_COMPATIBLE)
        config.base_url = "https://api.poe.com/v1"
        session.abilities = {"skills": ["legacy-agent"], "prompts": ["tone"]}
        session.constraints = "LEGACY SKILL MANUAL MUST NOT LEAK"
        bridge = object.__new__(BridgeWS)
        bridge._active_sessions = {session.id: session}
        bridge._backend_configs = [config]
        bridge._session_store = _Store()
        bridge._prompt_store = SimpleNamespace(
            get_prompt=lambda name: {"content": "Be concise."} if name == "tone" else None,
        )
        bridge._build_asset_context_block = lambda: None

        rejected = json.loads(asyncio.run(bridge._rpc_updateSessionAbilities(
            session.id, json.dumps({"skills": ["new-agent"], "prompts": []}),
        )))

        self.assertEqual(rejected["status"], "error")
        self.assertIn("纯 Chat", rejected["message"])
        self.assertEqual(
            bridge._compose_constraints(session, include_skill_hints=False),
            "Be concise.",
        )

    def test_runtime_kwargs_are_backend_specific(self):
        qwen = QwenCodeSdkBackend(self._config(BackendType.QWEN_CODE_CLI))
        qwen_kwargs = {}
        BridgeWS._add_runtime_kwargs(
            qwen, qwen_kwargs, {"model": "qwen-next", "reasoningEffort": "high"}
        )
        self.assertEqual(qwen_kwargs, {"model_override": "qwen-next"})

        codex = CodexOfficeBackend(self._config(BackendType.CODEX_OFFICIAL))
        codex_kwargs = {}
        BridgeWS._add_runtime_kwargs(
            codex, codex_kwargs, {"model": "gpt-next", "reasoningEffort": "high"}
        )
        self.assertEqual(codex_kwargs["model_override"], "gpt-next")
        self.assertEqual(codex_kwargs["reasoning_effort"], "high")

    def test_qwen_inside_codex_attached_session_never_gets_codex_transport_kwargs(self):
        qwen = QwenCodeSdkBackend(self._config(BackendType.QWEN_CODE_CLI))
        attached = Session(
            id="attached", title="attached", created_at=1, updated_at=1,
            messages=[], working_dir=".", backend_id="codex",
            codex_connection_mode="node", codex_remote_host="devbox",
            codex_thread_attached=True,
        )
        kwargs = {}

        BridgeWS._add_runtime_kwargs(
            qwen, kwargs, {"model": "qwen-next"}, attached,
        )

        self.assertEqual(kwargs, {"model_override": "qwen-next"})
        self.assertNotIn("app_server_local", kwargs)
        self.assertNotIn("remote_host", kwargs)


if __name__ == "__main__":
    unittest.main()
