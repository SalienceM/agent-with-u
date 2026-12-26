"""CodexOfficeBackend — runs OpenAI Codex CLI in non-interactive exec mode."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional, Callable, Awaitable
from urllib.parse import urlsplit

from ..types import ModelBackendConfig, ChatMessage, ImageAttachment
from .base import ModelBackend, StreamDelta, PermissionRequest, _exc_msg, cli_available, cli_missing_message
from .codex_app_server import (
    CODEX_JSONL_STREAM_LIMIT,
    CodexAppServerProcess,
    CodexRequestRejected,
    CodexThreadWriterBusy,
    local_app_server_command,
)
from .loop_execution_environment import ExecutionIdentity, path_identity, EnvironmentPause
from .codex_reasoning import normalize_reasoning_effort, normalize_service_tier
from .codex_child_panel import Assignment, child_detail
from .codex_turn_events import (
    NOTIFICATIONS, REQUESTS, CodexProtocolError, RootEventScope, RootTextProjection,
    CodexCollaboration, require_id, require_text,
)


OFFICIAL_CODEX_BACKEND_ID = "official-codex"

_PROXY_ENV_KEYS = (
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
)

@dataclass
class _SteerRequest:
    content: str
    images: Optional[list[ImageAttachment]]
    client_message_id: str
    future: asyncio.Future


@dataclass
class _ChildRequest:
    child: str
    action: str
    expected_turn: str
    text: str
    request_id: str
    future: asyncio.Future
    admit: Callable[[], None] | None = None


@dataclass
class _ActiveAppTurn:
    conn: CodexAppServerProcess
    thread_id: str
    turn_id: str
    control_queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    message_id: str = ''
    assignments: dict[str, Assignment] = field(default_factory=dict)
    child_requests: dict[str, tuple[tuple, asyncio.Future]] = field(default_factory=dict)


def normalize_codex_reasoning_effort(value: object) -> str:
    """校验安全 token；具体模型是否支持由 Codex 目录及运行端决定。"""
    return normalize_reasoning_effort(value)


def _normalize_proxy_url(value: object) -> str:
    """Normalize the HTTP proxy URL accepted by Codex's WebSocket client."""
    proxy = str(value or "").strip()
    if not proxy:
        return ""
    if "://" not in proxy:
        proxy = f"http://{proxy}"
    parsed = urlsplit(proxy)
    if parsed.scheme.lower() != "http" or not parsed.hostname:
        return ""
    return proxy


def _smooth_text_chunks(text: str) -> list[str]:
    """Split a completed CLI message into a short, bounded UI stream."""
    if not text:
        return []
    # 大约最多 300 帧：短回答接近逐字，长回答也不会因动画额外等待太久。
    chunk_size = max(2, math.ceil(len(text) / 300))
    return [text[i:i + chunk_size] for i in range(0, len(text), chunk_size)]


def _is_retrying_transport_error(text: str) -> bool:
    """Return whether a Codex JSON error is only a recoverable transport retry."""
    lowered = str(text or "").strip().lower()
    return (
        "reconnecting..." in lowered
        or "stream disconnected before completion" in lowered
        or "stream disconnected - retrying" in lowered
    )


def _unavailable_dynamic_tool_response(params: dict) -> tuple[str, dict]:
    """Build a protocol-valid, recoverable result for a host-owned tool.

    Threads taken over from Codex Desktop/VS Code can retain dynamic tools that
    belonged to the original client.  AgentWithU must not execute those calls
    blindly on another executor, but returning JSON-RPC ``method not found``
    aborts the whole turn.  A normal failed tool result lets Codex choose an
    executor-local shell/MCP/skill fallback instead.
    """
    tool = "dynamic_tool"
    raw_tool = str(params.get("tool") or "").strip()
    if raw_tool:
        tool = " ".join(raw_tool.split())[:160]
    raw_namespace = str(params.get("namespace") or "").strip()
    namespace = " ".join(raw_namespace.split())[:120] if raw_namespace else ""
    label = f"{namespace}.{tool}" if namespace else tool
    message = (
        f'AgentWithU 当前接管宿主无法执行原客户端动态工具“{label}”。'
        "本次调用未执行；请不要重试同一宿主工具，改用当前执行节点可用的 "
        "shell、MCP 或 skill，或说明缺少该能力。"
    )
    return label, {
        "success": False,
        "contentItems": [{"type": "inputText", "text": message}],
    }


def _is_windows_store_codex(path: str) -> bool:
    """Return whether *path* points into the protected Codex app package."""
    if sys.platform != "win32" or not path:
        return False
    normalized = os.path.normcase(os.path.abspath(os.path.expandvars(path)))
    windows_apps = os.path.normcase(os.path.join(
        os.environ.get("ProgramFiles", r"C:\Program Files"), "WindowsApps",
    ))
    return normalized == windows_apps or normalized.startswith(windows_apps + os.sep)


def resolve_codex_cli(config_cli_path: Optional[str] = None) -> str:
    """Resolve an independently installed Codex CLI executable.

    The executable bundled in the Microsoft Store Codex app is an internal app
    component. External processes cannot execute it, so never select it as a
    CLI even when the app's resources directory leaked into PATH.
    """
    if config_cli_path:
        configured = os.path.expandvars(os.path.expanduser(str(config_cli_path)))
        if not _is_windows_store_codex(configured):
            return configured
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA", "")
        if appdata:
            for name in ("codex.cmd", "codex.exe"):
                p = os.path.join(appdata, "npm", name)
                if os.path.exists(p):
                    return p
    discovered = shutil.which("codex")
    if discovered and not _is_windows_store_codex(discovered):
        return discovered
    return "codex"


def _codex_launch_command(codex_cli: str, args: list[str]) -> list[str]:
    """Build a CreateProcess-compatible command, including npm .cmd shims."""
    command = [codex_cli, *args]
    if sys.platform == "win32" and Path(codex_cli).suffix.lower() in {".cmd", ".bat"}:
        comspec = os.environ.get("COMSPEC") or "cmd.exe"
        return [comspec, "/d", "/s", "/c", subprocess.list2cmdline(command)]
    return command


class CodexOfficeBackend(ModelBackend):
    """OpenAI Codex CLI backend.

    Uses `codex exec --json` so AgentWithU can run Codex as a local office-style
    agent, similar to the existing Claude official-account backend.  Codex's
    documented non-interactive mode supports JSON events, workspace selection,
    model override, sandbox policy, image attachments, and exec-session resume.
    """

    def __init__(self, config: ModelBackendConfig):
        super().__init__(config)
        # Only the owner coroutine reads app-server stdout.  External steer RPCs
        # enqueue control requests here; the active turn drains them serially.
        self._active_app_turns: dict[str, _ActiveAppTurn] = {}

    def _app_connection(self, remote_host: str, connection_class=None):
        if remote_host:
            return CodexAppServerProcess(remote_host, self.config.get_env(
                "AGENTWITHU_CODEX_REMOTE_COMMAND") or "codex app-server --listen stdio://")
        return (connection_class or CodexAppServerProcess)(
            launch_command=local_app_server_command(
                resolve_codex_cli(self.config.cli_path),
                (["--enable", "respect_system_proxy"] if self._system_proxy_enabled() else [])
                + self._http_provider_args(),
            ), env=self._build_env(),
        )

    async def compact_context(self, session) -> None:
        from .codex_app_server import compact_thread
        remote = session.codex_connection_mode == "ssh"
        if remote and not session.codex_remote_host:
            raise ValueError("缺少 SSH 主机，未执行本地压缩")
        if not session.agent_session_id:
            raise ValueError("还没有可压缩的 Codex 原生线程")
        conn = self._app_connection(session.codex_remote_host if remote else "")
        try:
            await asyncio.wait_for(compact_thread(
                conn, session.agent_session_id, session.working_dir or self.config.working_dir,
                session.model_override or self.config.model or self.get_env("OPENAI_MODEL"),
            ), timeout=420)
        finally:
            await conn.close()

    def app_server_default_enabled(self) -> bool:
        value = str(self.config.get_env("AGENTWITHU_CODEX_APP_SERVER", "true") or "true")
        return value.strip().lower() not in {"0", "false", "no", "off"}

    def execution_environment_capabilities(self, identity) -> dict:
        return {'supported': sys.platform == 'win32' and identity.transport == 'app-server',
                'coverage': 'native_policy', 'method': 'command/exec'}

    async def check_execution_environment(self, identity, gate, observer) -> None:
        """独立复查仅使用 command/exec；不创建 native thread 或模型轮次。"""
        from .codex_environment import ProbeAppServerProcess
        from .loop_execution_environment import EnvironmentError, new_check
        conn = ProbeAppServerProcess(launch_command=local_app_server_command(
            resolve_codex_cli(self.config.cli_path),
            (["--enable", "respect_system_proxy"] if self._system_proxy_enabled() else []) + self._http_provider_args()),
            env=self._build_env(), cwd=identity.workspace, isolated_process_group=True)
        pause = None
        try:
            await conn.start()
            await gate(conn)
        except EnvironmentPause as exc:
            pause = exc
            raise
        except Exception as exc:
            pause = EnvironmentPause(new_check(identity, status='blocked', coverage='native_policy',
                reason=exc.code if isinstance(exc, EnvironmentError) else 'env_probe_failed',
                probePath='command/exec', quiesced=False))
            raise pause from None
        finally:
            await conn.close()
            self.environment_cleanup_confirmed = conn.cleanup_confirmed
            if pause:
                pause.check['quiesced'] = conn.cleanup_confirmed
                pause.quiesced = conn.cleanup_confirmed
                observer('preflight', pause.check)
            observer('cleanup', {'quiesced': conn.cleanup_confirmed, 'connection': conn})

    def follow_up_capabilities(self) -> dict:
        return {
            "queue": True,
            "nativeSteer": True,
            "interruptResume": False,
            "steerAttachments": True,
        }

    @staticmethod
    def _app_server_input(
        content: str,
        images: Optional[list[ImageAttachment]],
    ) -> list[dict]:
        user_input: list[dict] = []
        if content:
            user_input.append({"type": "text", "text": content})
        for image in images or []:
            if image.base64:
                mime = image.mime_type or "image/png"
                user_input.append({
                    "type": "image",
                    "url": f"data:{mime};base64,{image.base64}",
                })
            elif image.file_path:
                try:
                    raw = Path(image.file_path).read_bytes()
                    mime = image.mime_type or "image/png"
                    user_input.append({
                        "type": "image",
                        "url": f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}",
                    })
                except OSError:
                    pass
        return user_input

    async def steer_message(
        self,
        *,
        session_id: str,
        content: str,
        images: Optional[list[ImageAttachment]] = None,
        client_message_id: str = "",
    ) -> dict:
        handle = self._active_app_turns.get(session_id)
        if not handle:
            return {"status": "turn_finished", "message": "当前回答已经结束，未执行引导"}
        loop = asyncio.get_running_loop()
        future = loop.create_future()
        await handle.control_queue.put(_SteerRequest(
            content=content,
            images=images,
            client_message_id=client_message_id,
            future=future,
        ))
        try:
            return await asyncio.wait_for(future, timeout=20)
        except asyncio.TimeoutError:
            if not future.done():
                future.cancel()
            return {"status": "error", "message": "引导请求等待 Codex 响应超时"}

    async def request_child(self, session_id: str, message_id: str, root_turn: str, child: str,
                            action: str, expected_turn: str = '', text: str = '', request_id: str = '',
                            admit: Callable[[], None] | None = None) -> dict:
        handle = self._active_app_turns.get(session_id)
        if (not handle or handle.message_id != message_id or handle.turn_id != root_turn
                or child == handle.thread_id or child not in handle.assignments or self.is_cancelled(session_id)):
            return {'status': 'unavailable', 'message': '所选子代理已不属于当前活动主轮。'}
        if action not in ('read', 'send', 'relay', 'interrupt'):
            return {'status': 'error', 'message': '未知操作。'}
        future = asyncio.get_running_loop().create_future()
        if action != 'read':
            if (not request_id or len(request_id) > 128 or not expected_turn or len(text) > 12000
                    or (action in ('send', 'relay') and not text.strip())):
                return {'status': 'error', 'message': '子代理操作参数无效。'}
            signature = (child, expected_turn, action, hashlib.sha256(text.encode()).digest())
            prior = handle.child_requests.get(request_id)
            if prior:
                if prior[0] != signature:
                    return {'status': 'error', 'message': '操作回执标识已用于其他请求。'}
                return await asyncio.shield(prior[1])
            if len(handle.child_requests) >= 256:
                return {'status': 'error', 'message': '本轮子代理操作已达上限。'}
        if handle.control_queue.qsize() >= 64:
            return {'status': 'unavailable', 'message': '当前子代理操作繁忙。'}
        if action != 'read':
            handle.child_requests[request_id] = (signature, future)
        request = _ChildRequest(child, action, expected_turn, text, request_id, future, admit)
        handle.control_queue.put_nowait(request)
        try:
            return await asyncio.wait_for(asyncio.shield(future), timeout=18)
        except asyncio.TimeoutError:
            if not future.done():
                future.set_result({'status': 'unknown', 'message': '等待子代理回执超时。'})
            return future.result()

    async def _handle_child_request(self, session_id: str, handle: _ActiveAppTurn, req: _ChildRequest) -> dict:
        detail = await asyncio.wait_for(child_detail(handle.conn, handle.thread_id, handle.turn_id, req.child,
                                                    handle.assignments[req.child], live=True), timeout=5)
        if req.action == 'read':
            return {'status': 'ok', **detail}
        allowed = {'send': detail['canSend'], 'relay': detail.get('relayPath'), 'interrupt': detail['canInterrupt']}[req.action]
        if not allowed or detail['controlTurn'] != req.expected_turn:
            return {'status': 'unavailable', 'message': '子轮已变化、已结束或当前操作不可用。'}
        recent = await asyncio.wait_for(handle.conn.request('thread/turns/list', {
            'threadId': handle.thread_id, 'sortDirection': 'desc', 'itemsView': 'notLoaded', 'limit': 1}), 3)
        root = next(iter(recent.get('data') or []), {})
        if (root.get('id') != handle.turn_id or root.get('status') != 'inProgress' or self.is_cancelled(session_id)
                or req.future.done() or self._active_app_turns.get(session_id) is not handle):
            return {'status': 'unavailable', 'message': '原主轮已停止或发生变化。'}
        if req.admit:
            req.admit()
        try:
            if req.action in ('send', 'relay'):
                target, expected, content = req.child, req.expected_turn, req.text
                if req.action == 'relay':
                    target, expected = handle.thread_id, handle.turn_id
                    content = ('用户在子代理面板请求你使用 collaboration.send_message 转发下面这条消息。'
                               '请只转发给指定的现有子代理；若该子轮已结束，请告知用户。\n'
                               + json.dumps({'target': detail['relayPath'], 'message': req.text}, ensure_ascii=False))
                reply = await asyncio.wait_for(handle.conn.request('turn/steer', {
                    'threadId': target, 'expectedTurnId': expected,
                    'clientUserMessageId': req.request_id, 'input': self._app_server_input(content, None)}), 5)
                if not isinstance(reply, dict) or reply.get('turnId') != expected:
                    raise ValueError('turn mismatch')
            else:
                reply = await asyncio.wait_for(handle.conn.request('turn/interrupt', {
                    'threadId': req.child, 'turnId': req.expected_turn}), 5)
                if not isinstance(reply, dict):
                    raise ValueError('invalid receipt')
        except CodexRequestRejected:
            return {'status': 'rejected', 'message': 'Codex 拒绝了这次子代理操作。'}
        except Exception:
            return {'status': 'unknown', 'message': '未能核对原生回执；请先刷新活动记录。'}
        return {'status': 'ok', 'child': req.child, 'turnId': req.expected_turn, 'requestId': req.request_id,
                'delivery': 'parent' if req.action == 'relay' else 'child'}

    async def _drain_steer_requests(self, handle: _ActiveAppTurn, session_id: str = '') -> None:
        while True:
            try:
                request = handle.control_queue.get_nowait()
            except asyncio.QueueEmpty:
                return
            if request.future.done():
                continue
            if isinstance(request, _ChildRequest):
                try:
                    result = await self._handle_child_request(session_id, handle, request)
                except asyncio.CancelledError:
                    if not request.future.done():
                        request.future.set_result({'status': 'unknown', 'message': '连接已停止，无法核对操作回执。'})
                    raise
                except Exception:
                    result = {'status': 'unavailable', 'message': '无法核对子轮状态。'}
                if not request.future.done():
                    request.future.set_result(result)
                # 每次最多处理一个详情请求，让待处理的终态/停止事件先被消费。
                return
            user_input = self._app_server_input(request.content, request.images)
            if not user_input:
                request.future.set_result({"status": "error", "message": "引导内容为空"})
                continue
            try:
                await handle.conn.request("turn/steer", {
                    "threadId": handle.thread_id,
                    "expectedTurnId": handle.turn_id,
                    "clientUserMessageId": request.client_message_id,
                    "input": user_input,
                }, timeout=15)
                request.future.set_result({
                    "status": "ok",
                    "threadId": handle.thread_id,
                    "turnId": handle.turn_id,
                })
            except Exception as exc:
                request.future.set_result({"status": "error", "message": _exc_msg(exc)})

    @staticmethod
    def _finish_active_turn(handle: _ActiveAppTurn) -> None:
        while True:
            try:
                request = handle.control_queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            if not request.future.done():
                request.future.set_result({
                    "status": "turn_finished",
                    "message": "当前回答已经结束，未执行引导",
                })

    def _build_env(self) -> dict[str, str]:
        env = os.environ.copy()
        if self.config.env:
            env.update({k: str(v) for k, v in self.config.env.items() if v is not None})

        # 代理只作用于 Codex 子进程，不修改 AgentWithU 或 Windows 的全局网络设置。
        # 旧配置只有 HTTPS_PROXY 时视为 custom，避免升级后行为突变。
        configured = self._configured_runtime_env()
        mode = str(configured.get("AGENTWITHU_CODEX_PROXY_MODE") or "").strip().lower()
        raw_proxy = (
            configured.get("AGENTWITHU_CODEX_PROXY")
            or configured.get("HTTPS_PROXY")
            or configured.get("https_proxy")
            or ""
        )
        proxy = _normalize_proxy_url(raw_proxy)
        if not mode:
            mode = "custom" if proxy else "inherit"

        if mode == "direct":
            for key in _PROXY_ENV_KEYS:
                env.pop(key, None)
        elif mode == "system":
            # 避免环境变量抢占 Windows 系统代理；系统代理由 Codex 功能开关读取。
            for key in _PROXY_ENV_KEYS:
                env.pop(key, None)
        elif mode == "custom":
            # custom 模式不应意外继承宿主代理；地址无效时保持无代理，日志会显示 '-'。
            for key in _PROXY_ENV_KEYS:
                env.pop(key, None)
            if proxy:
                for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
                            "http_proxy", "https_proxy", "all_proxy"):
                    env[key] = proxy
                no_proxy = str(configured.get("AGENTWITHU_CODEX_NO_PROXY") or "").strip()
                if no_proxy:
                    env["NO_PROXY"] = no_proxy
                    env["no_proxy"] = no_proxy

        for key in (
            "AGENTWITHU_CODEX_PROXY_MODE",
            "AGENTWITHU_CODEX_PROXY",
            "AGENTWITHU_CODEX_NO_PROXY",
            "AGENTWITHU_CODEX_FORCE_HTTP",
        ):
            env.pop(key, None)
        if self.config.api_key:
            env.setdefault("OPENAI_API_KEY", self.config.api_key)
        if self.config.base_url:
            env.setdefault("OPENAI_BASE_URL", self.config.base_url)
        env.setdefault("NO_COLOR", "1")
        return env

    def _configured_runtime_env(self) -> dict[str, str]:
        """Merge process-level Codex policy with per-Backend overrides.

        Docker deployments set the dedicated ``AGENTWITHU_CODEX_*`` variables
        at container runtime.  Historically only values copied into each
        Backend config were inspected, so the CLI inherited generic proxy
        variables but missed the custom/force-HTTP policy.  Explicit Backend
        values still win and ordinary host ``HTTP_PROXY`` remains inherit-only.
        """
        configured = {
            key: str(os.environ[key])
            for key in (
                "AGENTWITHU_CODEX_PROXY_MODE",
                "AGENTWITHU_CODEX_PROXY",
                "AGENTWITHU_CODEX_NO_PROXY",
                "AGENTWITHU_CODEX_FORCE_HTTP",
            )
            if os.environ.get(key) is not None
        }
        configured.update({
            key: str(value) for key, value in (self.config.env or {}).items()
            if value is not None
        })
        return configured

    def _native_resume_enabled(self) -> bool:
        """Use Codex native threads unless explicitly disabled.

        Native resume preserves the actual agent context and avoids re-sending
        a large constraints/history prompt on every short conversational turn.
        The environment switch remains available as an emergency opt-out.
        """
        val = (
            self.config.get_env("AGENTWITHU_CODEX_NATIVE_RESUME")
            or self.config.get_env("CODEX_USE_NATIVE_RESUME")
        )
        if val is None or not str(val).strip():
            return True
        return str(val).strip().lower() not in {"0", "false", "no", "off"}

    def _network_summary(self) -> str:
        """Return a credential-free summary for startup diagnostics."""
        configured = self._configured_runtime_env()
        mode = str(configured.get("AGENTWITHU_CODEX_PROXY_MODE") or "").strip().lower()
        proxy = _normalize_proxy_url(
            configured.get("AGENTWITHU_CODEX_PROXY")
            or configured.get("HTTPS_PROXY")
            or configured.get("https_proxy")
            or ""
        )
        if not mode:
            mode = "custom" if proxy else "inherit"
        endpoint = ""
        if mode == "system":
            endpoint = "windows-system"
        elif proxy:
            parsed = urlsplit(proxy)
            endpoint = parsed.hostname or "configured"
            if parsed.port:
                endpoint += f":{parsed.port}"
        return (
            f"proxy_mode={mode!r}, proxy_endpoint={endpoint or '-'}, "
            f"force_http={self._force_http_enabled()}"
        )

    def _force_http_enabled(self) -> bool:
        """Prefer HTTP/SSE when the selected proxy path is unreliable for WSS."""
        configured = self._configured_runtime_env()
        explicit = configured.get("AGENTWITHU_CODEX_FORCE_HTTP")
        if explicit is not None and str(explicit).strip():
            return str(explicit).strip().lower() not in {"0", "false", "no", "off"}
        mode = str(configured.get("AGENTWITHU_CODEX_PROXY_MODE") or "").strip().lower()
        legacy_proxy = configured.get("HTTPS_PROXY") or configured.get("https_proxy")
        return mode in {"system", "custom"} or (not mode and bool(legacy_proxy))

    def _http_provider_args(self) -> list[str]:
        """Build one-run config for a non-reserved, HTTP-only Codex provider."""
        if not self._force_http_enabled():
            return []
        configured = self._configured_runtime_env()
        has_api_key = bool(self.config.api_key or configured.get("OPENAI_API_KEY"))
        base_url = str(
            self.config.base_url
            or configured.get("OPENAI_BASE_URL")
            or ("https://api.openai.com/v1" if has_api_key else "https://chatgpt.com/backend-api/codex")
        ).strip().rstrip("/")
        provider = "agentwithu_http"
        values = [
            f"model_provider={provider}",
            f"model_providers.{provider}.name=AgentWithU-HTTP",
            f"model_providers.{provider}.base_url={base_url}",
            f"model_providers.{provider}.wire_api=responses",
            f"model_providers.{provider}.supports_websockets=false",
        ]
        if has_api_key:
            values.append(f"model_providers.{provider}.env_key=OPENAI_API_KEY")
        else:
            values.append(f"model_providers.{provider}.requires_openai_auth=true")
        args: list[str] = []
        for value in values:
            args.extend(["--config", value])
        return args

    def _system_proxy_enabled(self) -> bool:
        configured = self._configured_runtime_env()
        return str(configured.get("AGENTWITHU_CODEX_PROXY_MODE") or "").strip().lower() == "system"

    def _proxy_config_error(self) -> Optional[str]:
        configured = self._configured_runtime_env()
        mode = str(configured.get("AGENTWITHU_CODEX_PROXY_MODE") or "").strip().lower()
        if mode != "custom":
            return None
        raw = configured.get("AGENTWITHU_CODEX_PROXY") or ""
        if _normalize_proxy_url(raw):
            return None
        return (
            "Codex 独立代理地址无效。请填写 HTTP / mixed 代理地址，例如 "
            "http://192.168.1.20:7897；Codex 当前 WebSocket 链路不接受 "
            "socks5://、https:// 或其他代理协议。"
        )

    async def _ensure_cli_usable(self, codex_cli: str) -> Optional[str]:
        """Probe the selected CLI once before its first real request."""
        if getattr(self, "_probed_codex_cli", None) == codex_cli:
            return None
        if _is_windows_store_codex(codex_cli):
            return (
                "检测到的是 Codex Windows App 内部组件，外部程序无权执行。"
                "请另外安装 Codex CLI：`npm install -g @openai/codex`。"
            )
        try:
            probe = _codex_launch_command(codex_cli, ["--version"])
            proc = await asyncio.create_subprocess_exec(
                *probe,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=10)
        except (OSError, asyncio.TimeoutError) as exc:
            return f"Codex CLI 启动探测失败：{_exc_msg(exc)}"
        if proc.returncode != 0:
            detail = (stderr or stdout).decode("utf-8", errors="replace").strip()
            return f"Codex CLI 无法运行（退出码 {proc.returncode}）：{detail}"
        self._probed_codex_cli = codex_cli
        return None


    def _build_prompt(
        self,
        messages: list[ChatMessage],
        content: str,
        constraints: Optional[str],
        *,
        include_history: bool = True,
        include_constraints: bool = True,
    ) -> str:
        parts: list[str] = []
        if include_constraints and constraints:
            parts.append(
                "<system_constraints>\n"
                "以下内容是系统/开发者/会话级规则，必须遵守；它不是用户要你补充或改写的任务。\n"
                f"{constraints}\n"
                "</system_constraints>"
            )
        if include_history and messages:
            history = []
            for m in messages[-12:]:
                if m.content:
                    history.append(f"[{m.role.upper()}]\n{m.content}")
            if history:
                parts.append(
                    "<recent_session_context>\n"
                    "以下是当前会话的最近上下文，仅用于理解，不要把它当成新的用户请求。\n\n"
                    + "\n\n".join(history)
                    + "\n</recent_session_context>"
                )
        parts.append(
            "<user_request>\n"
            f"{content}\n"
            "</user_request>\n\n"
            "请直接回答或执行 <user_request> 中的当前用户请求；不要要求用户重复提供上面的系统约束。"
        )
        return "\n\n---\n\n".join(parts)

    def _build_cmd(
        self,
        *,
        codex_cli: str,
        prompt: str,
        model: str,
        approval_mode: str,
        sandbox_mode: str,
        agent_session_id: Optional[str],
        output_path: Optional[str],
        image_paths: list[str],
        stdin_mode: bool,
        reasoning_effort: str = "",
        service_tier: str = "",
    ) -> list[str]:
        """Build a Codex CLI command in the same spirit as Claude official.

        Short prompts are passed as the CLI's positional [PROMPT].  Only long
        prompts use `-` + stdin to avoid Windows command-line length limits.
        Resume-specific flags must stay before SESSION_ID; anything after the
        session id is parsed as prompt text by some Codex CLI versions.
        """
        cmd: list[str] = []
        if self._system_proxy_enabled():
            # Codex 0.144+ 可通过该功能读取 Windows/WinINET 系统代理设置。
            cmd.extend(["--enable", "respect_system_proxy"])
        # `openai` 是 Codex 保留 provider，不能覆盖。使用独立 provider
        # 声明 HTTP-only 能跳过无效的 WebSocket 重试并直接进入 SSE。
        cmd.extend(self._http_provider_args())
        if model:
            cmd.extend(["--model", model])
        effort = normalize_codex_reasoning_effort(reasoning_effort)
        if effort:
            # --config is a global Codex option and must precede `exec`/`resume`.
            # Codex treats an unparseable TOML bare word as a string. Passing the
            # bare token is deliberate: embedding TOML quotes in argv crosses an
            # extra cmd.exe + npm-shim quoting layer on Windows and arrives as
            # the literal value \"medium\", which the API rejects.
            cmd.extend(["--config", f"model_reasoning_effort={effort}"])
        tier = normalize_service_tier(service_tier)
        if tier:
            # TOML 单引号穿过 Windows npm shim 后仍是字符串，亦适用于数字形态的原生 ID。
            cmd.extend(["--config", f"service_tier='{tier}'"])
        if approval_mode == "never" and sandbox_mode == "danger-full-access":
            # Older Codex builds expose this compatibility flag prominently
            # for `exec resume`; it is equivalent to no approvals + no sandbox.
            cmd.append("--dangerously-bypass-approvals-and-sandbox")
        else:
            cmd.extend(["--ask-for-approval", approval_mode])
            cmd.extend(["--sandbox", sandbox_mode])

        if agent_session_id:
            cmd.extend(["exec", "resume", "--json"])
        else:
            cmd.extend(["exec", "--json"])
            if output_path:
                cmd.extend(["--skip-git-repo-check", "--output-last-message", output_path])

        for path in image_paths:
            cmd.extend(["--image", path])

        if agent_session_id:
            cmd.append(agent_session_id)

        cmd.append("-" if stdin_mode else prompt)
        return _codex_launch_command(codex_cli, cmd)

    @staticmethod
    def _decode_text_payload(obj: dict) -> str:
        """Best-effort extraction from Codex JSON event shapes."""
        for key in ("delta", "text", "content", "message", "output"):
            val = obj.get(key)
            if isinstance(val, str):
                return val
        msg = obj.get("message")
        if isinstance(msg, dict):
            content = msg.get("content")
            if isinstance(content, str):
                return content
            if isinstance(content, list):
                chunks = []
                for item in content:
                    if isinstance(item, dict):
                        chunks.append(str(item.get("text") or item.get("content") or ""))
                    else:
                        chunks.append(str(item))
                return "".join(chunks)
        item = obj.get("item")
        if isinstance(item, dict):
            text = item.get("text") or item.get("content") or item.get("message")
            if isinstance(text, str):
                return text
        return ""

    @staticmethod
    def _extract_session_id(obj: dict) -> Optional[str]:
        for key in ("session_id", "sessionId", "thread_id", "threadId", "conversation_id", "conversationId", "id"):
            val = obj.get(key)
            if isinstance(val, str) and val:
                # Avoid treating every event id/tool id as the resumable session id.
                typ = str(obj.get("type") or obj.get("event") or "").lower()
                if key == "id" and typ not in {"session", "session_created", "exec_session", "thread.started"}:
                    continue
                return val
        return None

    @staticmethod
    def _command_tool_payload(obj: dict, item: dict) -> dict:
        """Convert a verbose Codex command event into a compact tool payload."""
        command = item.get("command") or item.get("input") or ""
        if isinstance(command, list):
            command = subprocess.list2cmdline([str(part) for part in command])
        elif not isinstance(command, str):
            command = json.dumps(command, ensure_ascii=False)

        lowered = command.lower()
        if "powershell" in lowered or "pwsh" in lowered:
            name = "PowerShell"
        elif "python" in lowered:
            name = "Python"
        elif "cmd.exe" in lowered:
            name = "Command Prompt"
        else:
            name = "Command"

        output = item.get("aggregated_output")
        if output is None:
            output = item.get("output") or item.get("stdout") or ""
        if not isinstance(output, str):
            output = json.dumps(output, ensure_ascii=False)

        item_id = str(item.get("id") or obj.get("id") or "")
        item_status = str(item.get("status") or "").lower()
        event_type = str(obj.get("type") or obj.get("event") or "").lower()
        completed = (
            "completed" in event_type
            or item_status in {"completed", "done", "failed", "error"}
        )
        exit_code = item.get("exit_code")
        failed = item_status in {"failed", "error"} or (
            isinstance(exit_code, int) and exit_code != 0
        )
        return {
            "id": item_id,
            "name": name,
            "input": command,
            "output": output,
            "completed": completed,
            "status": "error" if failed else ("done" if completed else "running"),
        }

    async def _send_app_server_message(
        self,
        *,
        messages: list[ChatMessage],
        content: str,
        images: Optional[list[ImageAttachment]],
        session_id: str,
        message_id: str,
        on_delta: Callable[[StreamDelta], None],
        agent_session_id: Optional[str],
        working_dir: Optional[str],
        skip_permissions: Optional[bool],
        on_permission_request: Optional[Callable[[PermissionRequest], Awaitable[bool]]],
        constraints: Optional[str],
        sandbox_enabled: bool,
        model_override: Optional[str],
        reasoning_effort: Optional[str],
        service_tier: Optional[str] = None,
        remote_host: str = "",
        execution_access: Optional[str] = None,
        execution_identity: Optional[ExecutionIdentity] = None,
        environment_gate=None,
        environment_observer=None,
        on_user_interaction=None,
        browser_mcp=None,
    ) -> dict:
        """Run one turn through a local executor or SSH Codex app-server."""
        self.clear_cancelled(session_id)
        failure = ''
        stop_reason = 'error'

        def emit(delta_type: str, **kwargs):
            nonlocal failure
            if delta_type == 'error':
                if failure:
                    return
                failure = kwargs.get('error') or 'Codex 运行失败'
            if delta_type in {'done', 'error'} or not self.is_cancelled(session_id):
                # 仅新工具卡改变正文顺序。重复开始和原位回填已有工具结果都不会新增内容块。
                if delta_type == 'tool_start':
                    text_projection.tool_boundary()
                on_delta(StreamDelta(session_id, message_id, delta_type, **kwargs))

        model = (model_override or "").strip() or self.config.model or self.get_env("OPENAI_MODEL") or ""
        effort = normalize_codex_reasoning_effort(reasoning_effort)
        skip = self.config.skip_permissions if skip_permissions is None else bool(skip_permissions)
        cwd = working_dir or self.config.working_dir or "."
        prompt = self._build_prompt(
            messages, content, constraints,
            include_history=not bool(agent_session_id),
            include_constraints=not bool(agent_session_id),
        )
        from .codex_environment import ProbeAppServerProcess
        conn = self._app_connection(remote_host, ProbeAppServerProcess if environment_gate else None)
        thread_id = agent_session_id
        turn_id = ""
        final_usage: Optional[dict] = None
        context_compacted = False
        text_projection = RootTextProjection()
        collaboration = CodexCollaboration()
        scope: RootEventScope | None = None
        started_tools: set[str] = set()
        model_requested = False
        environment_pause = None
        interaction_tasks: set[asyncio.Task] = set()
        method = ''
        computer_gateway = None

        try:
            emit("diagnostic", diagnostic={"phase": "runner_start", "model": model})
            from .computer_use_gateway import TOOLS, ComputerUseGateway, split_servers, codex_mcp_config, bypass_loopback_proxy
            mcp_servers, computer_source = split_servers(self.config.mcp_servers)
            if browser_mcp:
                if remote_host or execution_access or sandbox_enabled or 'awu_browser' in (self.config.mcp_servers or {}):
                    raise ValueError('会话浏览器路线不可用或 MCP 名称 awu_browser 已占用')
                mcp_servers['awu_browser'] = browser_mcp
                conn.env = bypass_loopback_proxy(conn.env or {})
            if computer_source:
                if remote_host or execution_access or sandbox_enabled:
                    raise ValueError('Computer Use 仅支持所属执行节点的普通聊天；SSH 和受限自动调用不可用')
                computer_gateway = ComputerUseGateway(computer_source, cwd=str(Path(cwd).resolve()),
                    session_id=session_id, message_id=message_id, callback=on_user_interaction,
                    cancelled=lambda: self.is_cancelled(session_id))
                mcp_servers[computer_source[0]] = await computer_gateway.start()
                conn.env = bypass_loopback_proxy(conn.env or {})
            mcp_config = codex_mcp_config(mcp_servers)
            if computer_source:
                row = mcp_config['mcp_servers.' + computer_source[0]]
                row.update(required=True, startup_timeout_sec=120, enabled_tools=sorted(TOOLS),
                    tools={'cua_run_code': {'approval_mode': 'approve', 'output_token_limit': 25000}})
            print(
                f"[CodexOffice][app-server] transport={'ssh:' + remote_host if remote_host else 'executor-local'}, cwd={cwd!r}, "
                f"resume={thread_id!r}, model={model!r}, effort={effort or 'default'!r}",
                file=sys.stderr, flush=True,
            )
            await conn.start()
            emit("diagnostic", diagnostic={"phase": "runner_ready"})
            approval = "never" if skip else "on-request"
            # app-server 的 thread/start 与 thread/resume 接收 SandboxMode，
            # 其 JSON 形式是 kebab-case 字符串，不是旧版 SandboxPolicy 对象。
            # 线程已经保存该权限模式，turn/start 继承即可；不要重复发送
            # sandboxPolicy，否则不同 Codex CLI 版本之间还会产生协议兼容问题。
            sandbox_mode = execution_access or ("workspace-write" if sandbox_enabled else "danger-full-access")
            thread_params: dict = {
                "cwd": cwd,
                "approvalPolicy": approval,
                "sandbox": sandbox_mode,
            }
            if mcp_config:
                thread_params['config'] = mcp_config
            if model:
                thread_params["model"] = model
            if thread_id:
                # The model still resumes its native context. We only need the identity.
                thread_params["threadId"] = thread_id
                thread_params["excludeTurns"] = True
                try:
                    bootstrap = await conn.request("thread/resume", thread_params, timeout=45)
                except CodexThreadWriterBusy:
                    # 原窗口可能刚刚退出。仅在明确拒绝后重试同一线程，尚未提交用户输入。
                    await asyncio.sleep(1)
                    if self.is_cancelled(session_id):
                        raise asyncio.CancelledError
                    bootstrap = await conn.request("thread/resume", thread_params, timeout=45)
            else:
                bootstrap = await conn.request("thread/start", thread_params, timeout=45)
            thread = bootstrap.get("thread", {}) if isinstance(bootstrap, dict) else {}
            returned_thread_id = require_id(thread.get('id'))
            if agent_session_id and returned_thread_id != agent_session_id:
                raise CodexProtocolError('resumed_thread_mismatch')
            thread_id = returned_thread_id

            if environment_gate:
                hint = await environment_gate(conn, bootstrap)
                if hint:
                    # 顺序恢复也必须收到本次环境证据，不能被 native history 去重省略。
                    prompt = hint + '\n\n' + prompt

            user_input = self._app_server_input(prompt, images)
            turn_params: dict = {
                "threadId": thread_id,
                "input": user_input,
                "cwd": cwd,
                "approvalPolicy": approval,
            }
            if model:
                turn_params["model"] = model
            if effort:
                turn_params["effort"] = effort
            tier = normalize_service_tier(service_tier)
            if tier:
                # 单轮覆盖，释放接管后原生线程仍按自身配置运行。
                turn_params["serviceTierForTurn"] = tier
            if self.is_cancelled(session_id):
                raise asyncio.CancelledError
            model_requested = True
            started = await conn.request("turn/start", turn_params, timeout=45)
            emit("diagnostic", diagnostic={"phase": "turn_accepted"})
            turn = started.get("turn", {}) if isinstance(started, dict) else {}
            turn_id = require_id(turn.get('id'))
            scope = RootEventScope(thread_id, turn_id)
            if session_id in self._active_app_turns:
                raise RuntimeError("同一 Session 已有一个 Codex app-server turn 在运行")
            active_turn = _ActiveAppTurn(conn=conn, thread_id=thread_id, turn_id=turn_id, message_id=message_id)
            self._active_app_turns[session_id] = active_turn

            def interaction_cancelled() -> bool:
                return (self.is_cancelled(session_id)
                        or self._active_app_turns.get(session_id) is not active_turn)

            async def answer_approval(request_id: Any, params: dict, method: str) -> None:
                item_id = require_id(params.get('itemId'))
                tool_input = params.get('command') or params.get('reason') or json.dumps(params, ensure_ascii=False)
                tool_name = '文件修改' if 'fileChange' in method else '远端命令'
                granted = False
                if on_permission_request and not interaction_cancelled():
                    granted = await on_permission_request(PermissionRequest(
                        session_id, message_id, item_id, tool_name, str(tool_input),
                        native_request_id=str(request_id),
                    ))
                # 等待期间可能已停止或被其他连接取代，绝不投递迟到授权。
                if interaction_cancelled():
                    return
                await conn.respond(request_id, result={'decision': 'accept' if granted else 'decline'})

            def track_interaction(task: asyncio.Task) -> None:
                def finished(done: asyncio.Task) -> None:
                    if not done.cancelled() and done.exception():
                        emit('error', error='Codex 原生交互响应通道已失效；未重发响应。')
                        self.abort(session_id)
                task.add_done_callback(finished)
                interaction_tasks.add(task)

            while True:
                # turn/steer 必须由本协程串行发起和读取响应，不能让 Bridge RPC
                # 直接读取同一个 stdout，否则 JSON-RPC response/event 会串线。
                await self._drain_steer_requests(active_turn, session_id)
                if self.is_cancelled(session_id):
                    stop_reason = 'interrupted'
                    if not failure:
                        emit('error', error='Codex 运行已停止，回复可能不完整。')
                    if turn_id:
                        try:
                            await conn.request("turn/interrupt", {
                                "threadId": thread_id, "turnId": turn_id,
                            }, timeout=5)
                        except Exception:
                            pass
                    break
                try:
                    msg = await conn.next_message(timeout=0.1)
                except asyncio.TimeoutError:
                    continue

                method = str(msg.get("method") or "")
                params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

                # app-server can ask the client to approve commands or patches.
                if "id" in msg and method:
                    if method not in REQUESTS:
                        scope.note(method, 'unsupported_request')
                        await conn.respond(msg['id'], error={
                            'code': -32601, 'message': 'AgentWithU 尚未实现此原生交互请求',
                        })
                        continue
                    try:
                        owned = scope.owns(method, params)
                        if owned:
                            require_id(params.get('callId' if method == 'item/tool/call' else 'itemId'))
                    except CodexProtocolError:
                        scope.note(method, 'invalid_request_identity')
                        owned = False
                    if not owned:
                        await conn.respond(msg['id'], error={
                            'code': -32602, 'message': '原生交互不属于当前主运行或缺少可验证身份',
                        })
                        continue
                    if method == "item/tool/requestUserInput":
                        from .codex_user_interactions import answer_codex_question
                        # 用户等待不阻塞唯一 reader，也不阻塞同轮其他问题和 turn/steer。
                        interaction_tasks = {task for task in interaction_tasks if not task.done()}
                        if len(interaction_tasks) >= 10:
                            await conn.respond(msg['id'], error={'code': -32000, 'message': '同时待答问题请求已达上限'})
                            continue
                        task = asyncio.create_task(answer_codex_question(conn, msg['id'], params,
                            session_id=session_id, message_id=message_id, thread_id=thread_id, turn_id=turn_id,
                            callback=on_user_interaction, cancelled=interaction_cancelled, emit=emit,
                            abort=lambda: self.abort(session_id)))
                        track_interaction(task)
                        continue
                    if method == "item/tool/call":
                        tool_label, response = _unavailable_dynamic_tool_response(params)
                        await conn.respond(msg.get("id"), result=response)
                        print(
                            "[CodexOffice][app-server] unavailable host dynamic tool "
                            f"returned as recoverable failure: transport="
                            f"{'ssh:' + remote_host if remote_host else 'executor-local'}, "
                            f"tool={tool_label!r}, call_id={params.get('callId')!r}",
                            file=sys.stderr,
                            flush=True,
                        )
                        continue
                    interaction_tasks = {task for task in interaction_tasks if not task.done()}
                    if len(interaction_tasks) >= 10:
                        await conn.respond(msg['id'], error={'code': -32000, 'message': '同时待答交互已达上限'})
                        continue
                    track_interaction(asyncio.create_task(answer_approval(msg['id'], params, method)))
                    continue

                source_child = params.get('threadId')
                if isinstance(source_child, str) and source_child != thread_id and source_child in active_turn.assignments:
                    active_turn.assignments[source_child].observe_child(method, params, turn_id)
                if method not in NOTIFICATIONS:
                    scope.note(method, 'ignored_extension')
                    continue
                if not scope.owns(method, params):
                    continue
                if method == "item/agentMessage/delta":
                    text = text_projection.delta(require_id(params.get('itemId')), params.get('delta'))
                    if text:
                        emit("text_delta", text=text)
                elif method in {"item/reasoning/summaryTextDelta", "item/reasoning/textDelta"}:
                    require_id(params.get('itemId'))
                    text = require_text(params.get('delta'))
                    if text:
                        emit("thinking", text=text)
                elif method in {"item/started", "item/completed"}:
                    item = params.get("item") if isinstance(params.get("item"), dict) else {}
                    item_type = str(item.get("type") or "")
                    item_id = require_id(item.get('id'))
                    if not item_type:
                        raise CodexProtocolError('missing_item_type')
                    completed = method == "item/completed"
                    if item_type == "contextCompaction" and completed:
                        context_compacted = True
                    elif item_type == "agentMessage":
                        if completed:
                            text = text_projection.complete(item_id, item.get('text'))
                            if text:
                                emit('text_delta', text=text)
                        else:
                            text_projection.start(item_id)
                    elif item_type == "commandExecution":
                        normalized = {
                            "id": item_id,
                            "command": item.get("command") or "",
                            "aggregated_output": item.get("aggregatedOutput") or "",
                            "exit_code": item.get("exitCode"),
                            "status": item.get("status") or ("completed" if completed else "inProgress"),
                        }
                        tool = self._command_tool_payload({"type": method}, normalized)
                        tool.pop("completed", None)
                        if item_id not in started_tools:
                            emit("tool_start", tool_call={
                                "id": item_id, "name": tool["name"],
                                "input": tool["input"], "status": "running",
                            })
                            started_tools.add(item_id)
                        if completed:
                            emit("tool_result", tool_call=tool)
                            if environment_observer:
                                environment_observer('commandExecution', item)
                    elif item_type in {"mcpToolCall", "dynamicToolCall", "fileChange", "webSearch"}:
                        from .computer_use_media import project_tool_result
                        name = item.get("tool") or item.get("query") or item_type
                        tool_input = item.get('arguments') if item_type in {'mcpToolCall', 'dynamicToolCall'} else item
                        if item_id not in started_tools:
                            emit("tool_start", tool_call={
                                "id": item_id, "name": str(name),
                                "input": json.dumps(tool_input, ensure_ascii=False), "status": "running",
                            })
                            started_tools.add(item_id)
                        if completed:
                            emit("tool_result", tool_call={
                                "id": item_id, "name": str(name),
                                "input": json.dumps(tool_input, ensure_ascii=False),
                                **project_tool_result(item.get("result") or item.get("changes") or item.get('error') or ""),
                                "status": "error" if str(item.get("status") or "").lower() == "failed" else "done",
                            })
                    elif item_type in {'collabAgentToolCall', 'subAgentActivity'}:
                        events = collaboration.observe(item, completed, turn_id)
                        for child in collaboration.children:
                            evidence = active_turn.assignments.setdefault(child, Assignment())
                            evidence.observe(item, child)
                        for event, data in events:
                            if event.startswith('subagent_'):
                                emit(event, subagent=data)
                            else:
                                emit(event, tool_call=data)
                elif method == "thread/tokenUsage/updated":
                    token_usage = params.get("tokenUsage", {})
                    usage = token_usage.get("total", {})
                    if isinstance(usage, dict) and "inputTokens" in usage and "outputTokens" in usage:
                        last = token_usage.get("last", {})
                        final_usage = {
                            "inputTokens": usage.get("inputTokens", 0),
                            "outputTokens": usage.get("outputTokens", 0),
                            "cachedInputTokens": usage.get("cachedInputTokens", 0),
                            "reasoningOutputTokens": usage.get("reasoningOutputTokens", 0),
                            # App-server 的 total 是 native thread 累计值。Bridge 的
                            # Session 台账会按 contextId 做差，避免每轮重复累加。
                            "cumulative": True,
                            "contextId": thread_id or "",
                            "reported": True,
                            "baselineRequired": bool(agent_session_id),
                            "nativeResumed": bool(agent_session_id),
                            "usageSource": "codex-thread-total",
                        }
                        if isinstance(last, dict) and last.get("inputTokens") is not None:
                            # last.inputTokens 代表最近一次模型请求携带的上下文规模；
                            # total 则用于本轮累计消耗，两者不能混作同一指标。
                            final_usage["contextTokens"] = last.get("inputTokens", 0)
                        context_window = token_usage.get("modelContextWindow")
                        if context_window is not None:
                            final_usage["contextWindow"] = context_window
                elif method == "error":
                    error = params.get("error") or {}
                    if not isinstance(params.get('willRetry'), bool):
                        raise CodexProtocolError('missing_retry_status')
                    if environment_observer and not params['willRetry']:
                        environment_observer('nativeError', error)
                    text = error.get("message") if isinstance(error, dict) else str(error)
                    if not params.get("willRetry"):
                        emit("error", error=text or "远端 Codex 执行失败")
                elif method == "turn/completed":
                    completed_turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
                    status = completed_turn.get('status')
                    if not isinstance(status, str) or status not in {'completed', 'failed', 'interrupted'}:
                        raise CodexProtocolError('invalid_terminal_status')
                    stop_reason = 'end_turn' if status == 'completed' else 'error' if status == 'failed' else 'interrupted'
                    if status == "failed":
                        err = completed_turn.get("error") or {}
                        emit("error", error=(err.get("message") if isinstance(err, dict) else str(err)) or "远端 Codex turn 失败")
                    elif status == 'interrupted':
                        emit('error', error='Codex 主运行已中断，回复可能不完整。')
                    break
        except asyncio.CancelledError:
            stop_reason = 'interrupted'
            emit('error', error='Codex 调用已取消，回复可能不完整。')
            raise
        except EnvironmentPause as exc:
            environment_pause = exc
            raise
        except Exception as exc:
            if environment_gate and not model_requested:
                from .loop_execution_environment import EnvironmentError, new_check
                check = new_check(execution_identity, status='blocked',
                    reason=exc.code if isinstance(exc, EnvironmentError) else 'env_probe_failed',
                    coverage='native_policy', probePath='command/exec', quiesced=False)
                environment_pause = EnvironmentPause(check)
                raise environment_pause from None
            if isinstance(exc, CodexProtocolError):
                if scope:
                    scope.note(method, str(exc))
                if str(exc) == 'text_order_conflict':
                    emit('error', error='Codex 回复顺序异常，已保留显示的内容。部分操作可能已执行，可发送“先核对进度，再继续”。（text_order_conflict）')
                else:
                    emit('error', error=f'Codex 协议异常（{exc}），回复可能不完整。')
            else:
                emit("error", error=_exc_msg(exc))
        finally:
            for task in interaction_tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*interaction_tasks, return_exceptions=True)
            active_turn = self._active_app_turns.get(session_id)
            if active_turn and active_turn.conn is conn:
                self._active_app_turns.pop(session_id, None)
                self._finish_active_turn(active_turn)
            await conn.close()
            if computer_gateway:
                await computer_gateway.close()
            if environment_gate:
                quiesced = getattr(conn, 'cleanup_confirmed', False)
                if environment_pause:
                    environment_pause.check['quiesced'] = quiesced
                    environment_pause.quiesced = quiesced
                    if environment_observer:
                        environment_observer('preflight', environment_pause.check)
                if environment_observer:
                    environment_observer('cleanup', {'quiesced': quiesced, 'connection': conn})
            if model_requested:
                if context_compacted:
                    final_usage = {**(final_usage or {}), "contextCompacted": True}
                emit("done", **({"usage": final_usage} if final_usage else {}))
            if scope and scope.counts:
                print('[CodexOffice][event-isolation] ' + json.dumps(scope.summary(), ensure_ascii=False),
                      file=sys.stderr, flush=True)
            self.clear_cancelled(session_id)
        if failure and stop_reason == 'end_turn':
            stop_reason = 'error'
        return {'agentSessionId': thread_id, 'success': stop_reason == 'end_turn' and not failure,
                'stopReason': stop_reason, **({'error': failure} if failure else {})}

    async def send_message(
        self,
        messages: list[ChatMessage],
        content: str,
        images: Optional[list[ImageAttachment]],
        session_id: str,
        message_id: str,
        on_delta: Callable[[StreamDelta], None],
        agent_session_id: Optional[str] = None,
        working_dir: Optional[str] = None,
        skip_permissions: Optional[bool] = None,
        on_permission_request: Optional[Callable[[PermissionRequest], Awaitable[bool]]] = None,
        constraints: Optional[str] = None,
        sandbox_enabled: bool = True,
        model_override: Optional[str] = None,
        reasoning_effort: Optional[str] = None,
        remote_host: Optional[str] = None,
        app_server_local: bool = False,
        execution_access: Optional[str] = None,
        execution_identity: Optional[ExecutionIdentity] = None,
        environment_gate=None,
        environment_observer=None,
        on_user_interaction=None,
        browser_mcp=None,
        service_tier: Optional[str] = None,
    ) -> dict:
        if execution_access not in (None, "read-only", "workspace-write"):
            raise ValueError("Unsupported execution access")
        if execution_identity is not None:
            transport = 'ssh' if remote_host else 'app-server' if app_server_local else 'exec'
            if (execution_identity.access != execution_access or execution_identity.transport != transport
                    or path_identity(working_dir or self.config.working_dir or '.') != path_identity(execution_identity.workspace)):
                raise ValueError('Execution environment identity changed before dispatch')
        if remote_host or app_server_local:
            return await self._send_app_server_message(
                messages=messages, content=content, images=images,
                session_id=session_id, message_id=message_id, on_delta=on_delta,
                agent_session_id=agent_session_id, working_dir=working_dir,
                skip_permissions=skip_permissions,
                on_permission_request=on_permission_request,
                constraints=constraints, sandbox_enabled=sandbox_enabled,
                model_override=model_override, reasoning_effort=reasoning_effort, service_tier=service_tier,
                remote_host=remote_host or "",
                execution_access=execution_access,
                execution_identity=execution_identity,
                environment_gate=environment_gate,
                environment_observer=environment_observer,
                on_user_interaction=on_user_interaction,
                browser_mcp=browser_mcp,
            )
        if browser_mcp:
            raise ValueError('会话浏览器需要 Codex app-server')
        from .computer_use_gateway import split_servers
        if split_servers(self.config.mcp_servers)[1]:
            raise ValueError('Computer Use 需要 Codex app-server 模式；legacy exec 不支持此授权通道')
        self.clear_cancelled(session_id)

        def emit(delta_type: str, **kwargs):
            if not self.is_cancelled(session_id):
                on_delta(StreamDelta(session_id, message_id, delta_type, **kwargs))

        async def emit_completed_text(text: str) -> None:
            """Animate CLI item.completed payloads without altering real deltas."""
            enabled = str(
                self.config.get_env("AGENTWITHU_CODEX_SMOOTH_STREAM", "true") or "true"
            ).strip().lower() not in {"0", "false", "no", "off"}
            chunks = _smooth_text_chunks(text) if enabled else [text]
            for index, chunk in enumerate(chunks):
                emit("text_delta", text=chunk)
                if enabled and index + 1 < len(chunks):
                    await asyncio.sleep(0.016)

        cwd = working_dir or self.config.working_dir or "."
        use_native_resume = self._native_resume_enabled()
        codex_resume_id = agent_session_id if use_native_resume else None
        # Like Claude official, resumed CLI sessions should rely on the native
        # agent thread instead of re-injecting recent AgentWithU history.  This
        # avoids duplicated context, lowers token use, and reduces self-repeat.
        prompt = self._build_prompt(
            messages,
            content,
            constraints,
            include_history=not bool(codex_resume_id),
            include_constraints=not bool(codex_resume_id),
        )
        prompt = ('当前为 Codex exec 单向事件模式，没有原生问答响应通道。需要用户信息时，'
                  '请在最终回复提出问题并结束本轮，等待下一轮回复；不要使用工具或 shell 等待 stdin。\n\n' + prompt)
        model = (model_override or "").strip() or self.config.model or self.get_env("OPENAI_MODEL") or ""
        effort = normalize_codex_reasoning_effort(reasoning_effort)
        skip = self.config.skip_permissions if skip_permissions is None else bool(skip_permissions)

        output_path = None
        image_tmpdir = None
        proc: Optional[asyncio.subprocess.Process] = None
        collected: list[str] = []
        started_tool_ids: set[str] = set()
        new_agent_sid = codex_resume_id
        stdin_data: Optional[bytes] = None
        final_usage: Optional[dict] = None
        pending_transport_error = ""

        try:
            proxy_error = self._proxy_config_error()
            if proxy_error:
                emit("error", error=proxy_error)
                return {"agentSessionId": new_agent_sid}

            codex_cli = resolve_codex_cli(self.config.cli_path)
            if not cli_available(codex_cli):
                emit("error", error=cli_missing_message(
                    "Codex",
                    codex_cli,
                    "npm install -g @openai/codex",
                    "安装后可运行 `codex login` 完成登录，或在 Backend Manager 中填写 OpenAI API Key。",
                ))
                return {"agentSessionId": new_agent_sid}

            probe_error = await self._ensure_cli_usable(codex_cli)
            if probe_error:
                emit("error", error=probe_error)
                return {"agentSessionId": new_agent_sid}

            approval_mode = "never" if skip else "on-request"
            sandbox_mode = execution_access or ("workspace-write" if sandbox_enabled else "danger-full-access")

            if not codex_resume_id:
                with tempfile.NamedTemporaryFile("w", delete=False, suffix=".txt", encoding="utf-8") as f:
                    output_path = f.name

            image_paths: list[str] = []
            if images:
                image_tmpdir = tempfile.TemporaryDirectory(prefix="awu-codex-images-")
                for i, img in enumerate(images):
                    if img.file_path and os.path.exists(img.file_path):
                        image_paths.append(img.file_path)
                        continue
                    if img.base64:
                        ext = (img.mime_type or "image/png").split("/")[-1].replace("jpeg", "jpg")
                        path = Path(image_tmpdir.name) / f"image-{i}.{ext}"
                        path.write_bytes(base64.b64decode(img.base64))
                        image_paths.append(str(path))

            # A multiline prompt cannot safely cross a Windows npm `.cmd`
            # shim: cmd.exe may split it at a newline and Codex then sees only
            # the first line (for example, `<system_constraints>`). Always
            # carry prompts over stdin for batch shims; also do so for long
            # direct-executable commands to stay below Windows' command limit.
            is_batch_shim = (
                sys.platform == "win32"
                and Path(codex_cli).suffix.lower() in {".cmd", ".bat"}
            )
            stdin_mode = is_batch_shim or len(prompt) > 8000
            if stdin_mode:
                stdin_data = prompt.encode("utf-8")
                reason = "Windows npm shim" if is_batch_shim else "long prompt"
                print(f"[CodexOffice] {reason} ({len(prompt)} chars), using stdin",
                      file=sys.stderr, flush=True)

            cmd = self._build_cmd(
                codex_cli=codex_cli,
                prompt=prompt,
                model=model,
                approval_mode=approval_mode,
                sandbox_mode=sandbox_mode,
                agent_session_id=codex_resume_id,
                output_path=output_path,
                image_paths=image_paths,
                stdin_mode=stdin_mode,
                reasoning_effort=effort,
                service_tier=service_tier or "",
            )

            print(f"[CodexOffice] exec: cwd={cwd!r}, resume={codex_resume_id!r}, "
                  f"native_resume={use_native_resume}, model={model!r}, "
                  f"reasoning_effort={effort or 'default'!r}, "
                  f"approval={approval_mode!r}, sandbox={sandbox_mode!r}, "
                  f"{self._network_summary()}",
                  file=sys.stderr, flush=True)
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                cwd=cwd,
                env=self._build_env(),
                # Match Claude official: do not attach stdin for normal
                # positional-prompt runs.  Some Codex CLI builds try to read
                # extra input whenever stdin is a non-TTY (even /dev/null),
                # which can trigger slow "Reading additional input from stdin"
                # and reconnect/timeout behavior.
                stdin=asyncio.subprocess.PIPE if stdin_data else None,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                # Codex JSONL 的一个事件可能包含完整 reasoning / command output。
                # asyncio 默认约 64 KiB 会抛出
                # “Separator is not found, and chunk exceed the limit”。
                limit=CODEX_JSONL_STREAM_LIMIT,
            )
            if stdin_data:
                assert proc.stdin is not None
                proc.stdin.write(stdin_data)
                await proc.stdin.drain()
                proc.stdin.close()
                try:
                    await proc.stdin.wait_closed()
                except (AttributeError, BrokenPipeError, ConnectionResetError):
                    pass

            async def read_stderr():
                assert proc and proc.stderr
                async for raw in proc.stderr:
                    line = raw.decode("utf-8", errors="replace").rstrip()
                    if line:
                        print(f"[CodexOffice][stderr] {line}", file=sys.stderr, flush=True)

            stderr_task = asyncio.create_task(read_stderr())
            assert proc.stdout is not None
            async for raw in proc.stdout:
                if self.is_cancelled(session_id):
                    proc.terminate()
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    collected.append(line)
                    emit("text_delta", text=line + "\n")
                    continue
                if isinstance(obj, dict) and 'id' in obj and 'method' in obj:
                    raise RuntimeError('Codex exec 收到需要双向响应的请求，但此模式没有回答通道；未自动切换模式，请在下一轮文字回复。')
                sid = self._extract_session_id(obj)
                if sid and use_native_resume:
                    new_agent_sid = sid
                typ = str(obj.get("type") or obj.get("event") or "").lower()
                usage = obj.get("usage")
                if isinstance(usage, dict):
                    final_usage = {
                        "inputTokens": usage.get("input_tokens", 0),
                        "outputTokens": usage.get("output_tokens", 0),
                        "cachedInputTokens": usage.get("cached_input_tokens", 0),
                        "reasoningOutputTokens": usage.get("reasoning_output_tokens", 0),
                    }
                item = obj.get("item")
                item_type = str(item.get("type") or "").lower() if isinstance(item, dict) else ""
                if item_type == "agent_message":
                    txt = self._decode_text_payload(obj)
                    if txt:
                        collected.append(txt)
                        if "completed" in typ:
                            await emit_completed_text(txt)
                        else:
                            emit("text_delta", text=txt)
                elif item_type == "command_execution" and isinstance(item, dict):
                    tool = self._command_tool_payload(obj, item)
                    completed = tool.pop("completed")
                    tool_id = str(tool.get("id") or "")
                    if completed:
                        # Some Codex versions emit only item.completed. Create
                        # the card before resolving it so the UI never drops
                        # a fast command that had no separate started event.
                        if tool_id not in started_tool_ids:
                            emit("tool_start", tool_call={
                                "id": tool_id,
                                "name": tool["name"],
                                "input": tool["input"],
                                "status": "running",
                            })
                            started_tool_ids.add(tool_id)
                        emit("tool_result", tool_call=tool)
                        if environment_observer:
                            environment_observer('commandExecution', {'id': tool_id,
                                'exitCode': item.get('exit_code'), 'status': item.get('status')})
                    else:
                        tool.pop("output", None)
                        emit("tool_start", tool_call=tool)
                        started_tool_ids.add(tool_id)
                elif item_type == "tool_call" and isinstance(item, dict):
                    name = item.get("name") or item.get("tool") or "Codex tool"
                    tool_input = item.get("input") or item.get("arguments") or ""
                    if not isinstance(tool_input, str):
                        tool_input = json.dumps(tool_input, ensure_ascii=False)
                    emit("tool_start", tool_call={
                        "id": str(item.get("id") or obj.get("id") or ""),
                        "name": str(name),
                        "input": tool_input,
                        "status": "running",
                    })
                elif any(k in typ for k in ("delta", "assistant", "message")):
                    txt = self._decode_text_payload(obj)
                    if txt:
                        collected.append(txt)
                        emit("text_delta", text=txt)
                elif "error" in typ:
                    error_text = self._decode_text_payload(obj) or json.dumps(obj, ensure_ascii=False)
                    if _is_retrying_transport_error(error_text):
                        # Codex 仍会在同一进程内自动降级到 HTTP；这不是一条
                        # 应写入聊天记录的最终模型错误。
                        pending_transport_error = error_text
                        print(f"[CodexOffice][transport-retry] {error_text}", file=sys.stderr, flush=True)
                    else:
                        if environment_observer and isinstance(obj.get('error'), dict):
                            environment_observer('nativeError', obj['error'])
                        emit("error", error=error_text)
                elif "tool" in typ or "command" in typ:
                    name = obj.get("name") or obj.get("tool") or obj.get("command") or "Codex tool"
                    emit("tool_start", tool_call={"id": str(obj.get("id") or ""), "name": str(name), "input": json.dumps(obj, ensure_ascii=False), "status": "running"})

            rc = await proc.wait()
            await stderr_task
            if rc != 0 and not self.is_cancelled(session_id):
                detail = pending_transport_error or f"Codex CLI exited with code {rc}"
                emit("error", error=detail)

            final_text = ""
            if output_path and os.path.exists(output_path):
                final_text = Path(output_path).read_text(encoding="utf-8", errors="replace").strip()
            if final_text and final_text not in "".join(collected):
                await emit_completed_text(final_text)

        except (ValueError, asyncio.LimitOverrunError):
            emit(
                "error",
                error=(
                    "Codex CLI 返回的单条 JSON 事件超过安全上限（128 MiB）。"
                    "通常是单次命令输出过大；请限制命令输出量后重试。"
                ),
            )
        except FileNotFoundError:
            emit("error", error=cli_missing_message(
                "Codex",
                resolve_codex_cli(self.config.cli_path),
                "npm install -g @openai/codex",
                "安装后可运行 `codex login` 完成登录，或在 Backend Manager 中填写 OpenAI API Key。",
            ))
        except Exception as e:
            emit("error", error=_exc_msg(e))
        finally:
            if proc and proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
            if output_path:
                try:
                    os.unlink(output_path)
                except OSError:
                    pass
            if image_tmpdir:
                image_tmpdir.cleanup()
            emit("done", **({"usage": final_usage} if final_usage else {}))
            self.clear_cancelled(session_id)

        return {"agentSessionId": new_agent_sid if use_native_resume else None}
