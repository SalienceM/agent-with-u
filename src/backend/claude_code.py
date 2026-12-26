"""ClaudeCodeOfficialBackend — spawns claude CLI subprocess."""
import os, sys, asyncio, json, subprocess
from pathlib import Path
from typing import Optional, Callable, Awaitable
from ..types import ModelBackendConfig, ChatMessage, ImageAttachment, ToolCallInfo, new_id
from .base import (
    ModelBackend, StreamDelta, PermissionRequest, _exc_msg,
    resolve_claude_cli, cli_available, cli_missing_message,
)
from . import paths

# ---------------------------------------------------------------------------
#  Claude Code Official Backend (官方 Claude.ai 账户，直接调用 claude CLI 子进程)
#  与 ClaudeAgentBackend 的区别：
#    - 专门面向 ANTHROPIC_AUTH_TOKEN（Claude.ai Pro/Max 账户 OAuth token）
#    - 绕过 claude-agent-sdk 的 token 验证层，直接调用 claude CLI 子进程
#    - 完整继承系统环境变量，不依赖 SDK 的 env 隔离
# ---------------------------------------------------------------------------

class ClaudeCodeOfficialBackend(ModelBackend):
    """
    官方 Claude.ai 账户后端。

    使用 ANTHROPIC_AUTH_TOKEN（Claude.ai Pro/Max 订阅的 OAuth token）
    直接启动 `claude` CLI 子进程并解析 stream-json 输出。

    与 ClaudeAgentBackend 的核心区别：
    - 不经过 claude-agent-sdk 的 Python 层，避免 SDK 内部 token 验证失败
    - 直接 exec claude CLI，环境变量完全透明可控
    - 适合官方账户（非 API Key 用户）使用 claude code 本地 agent 能力
    """

    @staticmethod
    def read_local_token() -> Optional[str]:
        """从 claude login 存储的凭证文件读取 accessToken。

        文件位置：~/.claude/.credentials.json
        字段：claudeAiOauth.accessToken（sk-ant-oat01-... 格式）

        返回 None 表示未登录或文件不存在。
        """
        cred_file = Path.home() / ".claude" / ".credentials.json"
        if not cred_file.exists():
            return None
        try:
            data = json.loads(cred_file.read_text(encoding="utf-8"))
            token = data.get("claudeAiOauth", {}).get("accessToken")
            if token and isinstance(token, str):
                # 简单检查过期（expiresAt 是毫秒时间戳）
                import time
                expires_at = data.get("claudeAiOauth", {}).get("expiresAt", 0)
                if expires_at and expires_at < time.time() * 1000:
                    print("[OfficialBackend] 凭证已过期，请重新运行 claude login",
                          file=sys.stderr, flush=True)
                    return None
                return token
        except Exception as e:
            print(f"[OfficialBackend] 读取凭证失败: {e}", file=sys.stderr, flush=True)
        return None

    def _resolve_cli(self) -> str:
        return resolve_claude_cli(getattr(self.config, "cli_path", None))

    def _build_cmd(self, content: str, agent_session_id: Optional[str], cwd: str,
                   stdin_mode: bool = False, interactive: bool = False,
                   skip_permissions: Optional[bool] = None) -> list[str]:
        import os as _os
        cmd = [self._resolve_cli()]

        model = self.get_env("ANTHROPIC_MODEL") or self.config.model
        if model and model not in ("sonnet", "claude-sonnet", "default"):
            cmd.extend(["--model", model])

        if agent_session_id:
            cmd.extend(["--resume", agent_session_id])

        tools: list[str] = list(getattr(self.config, "allowed_tools", None) or [
            "Read", "Edit", "Bash", "Glob", "Grep", "Write"
        ])
        # ★ 始终确保 Skill 工具可用
        if "Skill" not in tools:
            tools.append("Skill")
        for tool in tools:
            if interactive and (tool == 'AskUserQuestion' or not skip_permissions and tool in {'Bash', 'Edit', 'Write'}):
                continue
            cmd.extend(["--allowedTools", tool])

        cmd.extend(["--output-format", "stream-json", "--verbose"])

        if skip_permissions is None:
            skip_permissions = getattr(self.config, "skip_permissions", True)
        if interactive:
            cmd.extend(['--permission-mode', 'default', '--permission-prompt-tool', 'stdio'])
        elif skip_permissions:
            cmd.append("--dangerously-skip-permissions")

        # ★ MCP servers：写入临时配置文件，通过 --mcp-config 传给 CLI
        mcp_servers = getattr(self.config, "mcp_servers", None)
        if mcp_servers:
            mcp_conf_dir = paths.data_root()
            mcp_conf_dir.mkdir(parents=True, exist_ok=True)
            mcp_conf_path = mcp_conf_dir / f"mcp_{self.config.id}.json"
            mcp_conf_path.write_text(
                json.dumps({"mcpServers": mcp_servers}, ensure_ascii=False),
                encoding="utf-8",
            )
            cmd.extend(["--mcp-config", str(mcp_conf_path)])
            print(f"[OfficialBackend] MCP config: {list(mcp_servers.keys())} -> {mcp_conf_path}",
                  file=sys.stderr, flush=True)

        if stdin_mode:
            # ★ 图片模式：通过 stdin 传入 stream-json 格式的多模态消息
            # --input-format stream-json 只在 --print/-p 模式下有效
            cmd.extend(["-p", "--input-format", "stream-json"])
        elif len(content) > 8000:
            # ★ 长文本（如 AI commit 的大量 diff）：通过 stdin 传递，避免 Windows 命令行长度限制
            cmd.extend(["-p", "--input-format", "stream-json"])
        else:
            cmd.extend(["-p", content])

        return cmd

    def _build_env(self) -> dict:
        """构建子进程环境：继承系统 env，自动注入系统代理，再用后端配置覆盖。

        ★ 代理策略（优先级从低到高）：
          1. urllib.request.getproxies() 读取系统代理
             （Windows 注册表 / macOS 系统设置 / env 变量，三端通吃）
          2. 后端配置 env 字段显式设置（可覆盖自动检测）

        ★ 认证策略：
          - 默认不注入 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY（依赖 `claude login` 凭证）
          - 只有当后端配置的 env 字段中显式填写了 token 时才覆盖
        """
        import os as _os
        import urllib.request as _urllib_req

        proc_env = _os.environ.copy()

        # ── 步骤1：自动注入系统代理（仅在 env 里尚无代理时才填充）──────────
        # getproxies() 会读 Windows 注册表、macOS CFPreferences、以及 *_proxy 环境变量
        # 只要代理软件开了"系统代理"模式，这里就能自动拿到
        _already_has_proxy = any(
            proc_env.get(k)
            for k in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy")
        )
        if not _already_has_proxy:
            try:
                sys_proxies = _urllib_req.getproxies()
                # getproxies() 返回形如 {"https": "http://127.0.0.1:7890", "http": "..."}
                _proxy_map = {
                    "https": ("HTTPS_PROXY", "https_proxy"),
                    "http":  ("HTTP_PROXY",  "http_proxy"),
                }
                for scheme, env_keys in _proxy_map.items():
                    url = sys_proxies.get(scheme)
                    if url:
                        for k in env_keys:
                            proc_env.setdefault(k, url)
                _detected = proc_env.get("HTTPS_PROXY") or proc_env.get("https_proxy") or "none"
                print(f"[OfficialBackend] 系统代理自动检测: {_detected}",
                      file=sys.stderr, flush=True)
            except Exception as _pe:
                print(f"[OfficialBackend] 代理检测失败（无影响）: {_pe}",
                      file=sys.stderr, flush=True)

        # ── 步骤2：后端配置 env 字段（优先级最高，可覆盖上面所有）──────────
        for key in (
            "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL",
            "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
            "https_proxy", "http_proxy", "all_proxy", "no_proxy",
        ):
            val = self.config.get_env(key)
            if val is not None:
                if val:
                    proc_env[key] = val
                else:
                    # 显式设置空字符串 = 清除该变量（用于隔离/禁用代理）
                    proc_env.pop(key, None)

        # ── 步骤3：AUTH_TOKEN 兼容处理 ──────────────────────────────────────
        # ★ 核心规则：
        #   - OAuth token（sk-ant-oat01-）只能让 CLI 自己从 ~/.claude/.credentials.json
        #     读取，手动注入会绕过 CLI 内部的 token 刷新机制，导致
        #     "Failed to authenticate" 错误。
        #   - API key（sk-ant-api03-）可以通过 ANTHROPIC_API_KEY 注入。
        #
        # 处理流程：
        #   1. 若 proc_env 里的 ANTHROPIC_AUTH_TOKEN 是 OAuth token → 清除它，让 CLI 自管理
        #   2. 若 ANTHROPIC_AUTH_TOKEN 是真正的 API key → 同步到 ANTHROPIC_API_KEY

        cfg_auth = proc_env.get("ANTHROPIC_AUTH_TOKEN", "")
        if cfg_auth:
            if cfg_auth.startswith("sk-ant-oat"):
                # OAuth token：清除，让 CLI 自己走凭证文件路径
                proc_env.pop("ANTHROPIC_AUTH_TOKEN", None)
                print("[OfficialBackend] 使用本地 claude login 凭证（由 CLI 自管理，不手动注入 OAuth token）",
                      file=sys.stderr, flush=True)
            elif cfg_auth.startswith("sk-ant-api") and not proc_env.get("ANTHROPIC_API_KEY"):
                # 真正的 API key：同步给 ANTHROPIC_API_KEY
                proc_env["ANTHROPIC_API_KEY"] = cfg_auth

        # ── 步骤4：root/容器环境允许 --dangerously-skip-permissions ──────────
        from .base import apply_root_sandbox_env
        apply_root_sandbox_env(proc_env)

        return proc_env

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
        constraints: Optional[str] = None,  # ★ Session-level constraints/rules/prompts
        sandbox_enabled: bool = True,  # ★ 沙盒开关
        on_user_interaction=None,
    ) -> dict:
        self.clear_cancelled(session_id)
        _new_agent_sid: Optional[str] = agent_session_id

        def emit(delta_type: str, **kwargs):
            if not self.is_cancelled(session_id):
                on_delta(StreamDelta(session_id, message_id, delta_type, **kwargs))

        cwd = working_dir or getattr(self.config, "working_dir", None) or "."
        skip_permissions = self.config.skip_permissions if skip_permissions is None else skip_permissions

        # ★ 注入约束/提示词到 prompt 中
        final_content = content
        if constraints:
            final_content = f"以下是你必须遵守的规则和约束：\n\n{constraints}\n\n---\n\n{content}"

        # ★ 图片支持：有图时用 stdin stream-json 传递多模态内容块
        # claude CLI 不支持 --image 等独立图片参数，但 --input-format stream-json
        # 允许通过 stdin 传入包含 image content block 的 JSON 消息
        _stdin_data: Optional[bytes] = None
        if images:
            import base64 as _b64
            content_blocks: list[dict] = []
            for img in images:
                img_b64 = img.base64
                if not img_b64 and img.file_path and os.path.exists(img.file_path):
                    with open(img.file_path, "rb") as f:
                        img_b64 = _b64.b64encode(f.read()).decode("ascii")
                if img_b64:
                    content_blocks.append({
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": img.mime_type or "image/png",
                            "data": img_b64,
                        },
                    })
            content_blocks.append({"type": "text", "text": final_content})
            stdin_msg = json.dumps({
                "type": "user",
                "message": {"role": "user", "content": content_blocks},
            }) + "\n"
            _stdin_data = stdin_msg.encode("utf-8")
            print(f"[OfficialBackend] images: {len(content_blocks) - 1} block(s), using stdin stream-json",
                  file=sys.stderr, flush=True)
        else:
            # ★ 长文本通过 stdin 传递（避免 Windows 命令行 32K 字符限制）
            stdin_msg = json.dumps({
                "type": "user",
                "message": {"role": "user", "content": [{"type": "text", "text": final_content}]},
            }) + "\n"
            _stdin_data = stdin_msg.encode("utf-8")
            print(f"[OfficialBackend] long content ({len(final_content)} chars), using stdin stream-json",
                  file=sys.stderr, flush=True)

        cmd = self._build_cmd(final_content, agent_session_id, cwd, stdin_mode=True,
                              interactive=True, skip_permissions=skip_permissions)
        proc_env = self._build_env()
        claude_cli = cmd[0] if cmd else self._resolve_cli()
        if not cli_available(claude_cli):
            emit("error", error=cli_missing_message(
                "Claude Code",
                claude_cli,
                "npm install -g @anthropic-ai/claude-code",
                "安装后可运行 `claude login` 完成登录，或在 Backend Manager 中配置 Claude CLI 绝对路径。",
            ))
            emit("done")
            return {"agentSessionId": agent_session_id}

        auth_token = proc_env.get("ANTHROPIC_AUTH_TOKEN", "")
        api_key = proc_env.get("ANTHROPIC_API_KEY", "")
        print(
            f"[OfficialBackend] cwd={cwd}, resume={agent_session_id!r}, "
            f"AUTH_TOKEN={'set('+str(len(auth_token))+'chars)' if auth_token else 'NONE'}, "
            f"API_KEY={'set('+str(len(api_key))+'chars)' if api_key else 'NONE'}, "
            f"cmd={cmd[:6]}",
            file=sys.stderr, flush=True,
        )

        loop = asyncio.get_event_loop()
        msg_queue: asyncio.Queue = asyncio.Queue()

        # Windows: 不显示黑色控制台窗口
        _popen_kwargs: dict = dict(
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.PIPE if _stdin_data else None,
            env=proc_env,
            cwd=cwd,
            bufsize=0,
        )
        if sys.platform == "win32":
            # CREATE_NO_WINDOW 避免弹出 cmd 黑窗口
            _popen_kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
            # Windows 下不指定 encoding，手动 decode 避免 GBK 崩溃

        import threading
        process_box: list = [None]
        write_lock = threading.Lock()
        def write_packet(packet: dict) -> None:
            data = (json.dumps(packet, ensure_ascii=False) + '\n').encode('utf-8')
            with write_lock:
                proc = process_box[0]
                if proc is None or proc.poll() is not None or proc.stdin.closed:
                    raise RuntimeError('Claude 原运行已退出，未重发答案')
                proc.stdin.write(data)
                proc.stdin.flush()

        def _run():
            try:
                proc = subprocess.Popen(cmd, **_popen_kwargs)
                process_box[0] = proc
                print(f"[OfficialBackend] pid={proc.pid}", file=sys.stderr, flush=True)
                # 保持 stdin 开放用于 control_response；初始化完成后才发送用户输入。
                write_packet({'type': 'control_request', 'request_id': 'awu-initialize',
                              'request': {'subtype': 'initialize'}})
                line_count = 0
                while True:
                    raw = proc.stdout.readline()
                    if not raw:
                        break
                    # Windows 二进制模式：手动 utf-8 解码
                    if isinstance(raw, bytes):
                        raw = raw.decode("utf-8", errors="replace")
                    line = raw.strip()
                    if not line:
                        continue
                    line_count += 1
                    # 原生问答可能包含保密字段，不将 JSON 原文写入日志。
                    try:
                        obj = json.loads(line)
                        loop.call_soon_threadsafe(msg_queue.put_nowait, ("json", obj))
                    except json.JSONDecodeError:
                        loop.call_soon_threadsafe(msg_queue.put_nowait, ("text", line))
                proc.wait()
                raw_err = proc.stderr.read()
                if raw_err:
                    if isinstance(raw_err, bytes):
                        raw_err = raw_err.decode("utf-8", errors="replace")
                    stderr_s = raw_err.strip()
                    if stderr_s:
                        print(f"[OfficialBackend] stderr: {stderr_s[:800]}", file=sys.stderr, flush=True)
                loop.call_soon_threadsafe(msg_queue.put_nowait, ("proc_done", proc.returncode))
            except Exception as e:
                loop.call_soon_threadsafe(msg_queue.put_nowait, ("proc_error", str(e)))
            finally:
                # ★ 显式关闭 pipe，防止 Windows 文件描述符泄漏
                try:
                    proc.stdout.close()
                except Exception:
                    pass
                try:
                    proc.stderr.close()
                except Exception:
                    pass

        fut = loop.run_in_executor(None, _run)
        _done_emitted = False
        _usage: Optional[dict] = None
        from .provider_usage import ClaudeTurnUsage
        turn_usage = ClaudeTurnUsage()
        control_tasks: dict[str, asyncio.Task] = {}
        prompt_sent = False

        async def answer_control(obj: dict) -> None:
            from .claude_user_interactions import claude_question_input
            request_id = obj.get('request_id')
            req = obj.get('request') or {}
            try:
                if req.get('subtype') != 'can_use_tool':
                    raise ValueError(f"尚未支持 Claude 控制请求：{req.get('subtype')}")
                tool_id = req.get('tool_use_id')
                if not tool_id:
                    raise ValueError('Claude 控制请求缺少 tool_use_id')
                tool_name, tool_input = req.get('tool_name'), req.get('input') or {}
                if tool_name == 'AskUserQuestion':
                    async def deliver_question(updated):
                        decision = {'behavior': 'allow', 'updatedInput': updated} if updated is not None else {
                            'behavior': 'deny', 'message': '用户未回答。请结束本轮并等待下一轮文字回复。'}
                        await asyncio.to_thread(write_packet, {'type': 'control_response', 'response': {
                            'subtype': 'success', 'request_id': request_id, 'response': decision}})
                    updated = await claude_question_input(tool_input, tool_id, session_id=session_id,
                        message_id=message_id, callback=on_user_interaction,
                        cancelled=lambda: self.is_cancelled(session_id), deliver=deliver_question)
                    if on_user_interaction is not None:
                        return
                    decision = {'behavior': 'allow', 'updatedInput': updated} if updated is not None else {
                        'behavior': 'deny', 'message': '用户未回答。请结束本轮并等待下一轮文字回复。'}
                else:
                    granted = bool(skip_permissions)
                    if on_permission_request:
                        granted = await on_permission_request(PermissionRequest(session_id, message_id, tool_id,
                            str(tool_name), json.dumps(tool_input, ensure_ascii=False), native_request_id=str(request_id)))
                    decision = {'behavior': 'allow', 'updatedInput': tool_input} if granted else {'behavior': 'deny', 'message': '本次执行未获允许'}
                await asyncio.to_thread(write_packet, {'type': 'control_response', 'response': {
                    'subtype': 'success', 'request_id': request_id, 'response': decision}})
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                emit('error', error=f'Claude 交互失败：{exc}')
                # 不重试可能已到达原生进程的答案。
                self.abort(session_id)
        _suppress_exit_error = [False]  # auth 错误时压制 "exited with code 1" 提示

        def _process_json_obj(obj: dict):
            nonlocal _new_agent_sid, _usage
            msg_type = obj.get("type", "")

            if msg_type == "system" and obj.get("subtype") == "compact_boundary":
                if not obj.get("parent_tool_use_id") and obj.get("session_id") == _new_agent_sid:
                    turn_usage.compacted = True
            elif msg_type == "system" and obj.get("subtype") == "init":
                _new_agent_sid = obj.get("session_id", _new_agent_sid)
                print(f"[OfficialBackend] session init: {_new_agent_sid}", file=sys.stderr, flush=True)

            elif msg_type == "assistant":
                body = obj.get("message") or {}
                turn_usage.observe(body.get("usage"), parent=obj.get("parent_tool_use_id"), model=body.get("model", ""))
                for block in obj.get("message", {}).get("content", []):
                    btype = block.get("type", "")
                    if btype == "text":
                        t = block.get("text", "")
                        if t:
                            emit("text_delta", text=t)
                    elif btype == "thinking":
                        t = block.get("thinking", "")
                        if t:
                            emit("thinking", text=t)
                    elif btype == "tool_use":
                        _tool_name = block.get("name", "")
                        _tool_input = block.get("input", {})
                        emit("tool_start", tool_call={
                            "id": block.get("id", ""),
                            "name": _tool_name,
                            "input": json.dumps(_tool_input, ensure_ascii=False),
                            "status": "running",
                        })
                        # ★ Layer 2 沙盒检测：工具已执行，但可阻止后续操作（受 sandbox_enabled 控制）
                        if sandbox_enabled and cwd:
                            from .bridge_ws import validate_tool_sandbox
                            _ok, _reason = validate_tool_sandbox(_tool_name, _tool_input, cwd)
                            if not _ok:
                                print(f"[OfficialBackend] 🔒 沙盒违规检测: {_tool_name} — {_reason}",
                                      file=sys.stderr, flush=True)
                                emit("error", error=f"🔒 沙盒违规: {_reason}（操作可能已执行，已终止后续操作）")
                                self.abort(session_id)

            elif msg_type == "tool":
                for block in obj.get("content", []):
                    if block.get("type") == "tool_result":
                        raw_content = block.get("content", "")
                        if isinstance(raw_content, list):
                            raw_content = "\n".join(
                                p.get("text", json.dumps(p)) if isinstance(p, dict) else str(p)
                                for p in raw_content
                            )
                        output_str = str(raw_content)[:5000]
                        emit("tool_result", tool_call={
                            "id": block.get("tool_use_id", ""),
                            "output": output_str,
                            "status": "error" if block.get("is_error") else "done",
                        })

            elif msg_type == "content_block_delta":
                delta = obj.get("delta", {})
                dtype = delta.get("type", "")
                if dtype == "text_delta":
                    emit("text_delta", text=delta.get("text", ""))
                elif dtype == "thinking_delta":
                    emit("thinking", text=delta.get("thinking", ""))
                elif dtype == "input_json_delta":
                    emit("tool_input", tool_call={"inputDelta": delta.get("partial_json", "")})

            elif msg_type == "content_block_start":
                block = obj.get("content_block", {})
                if block.get("type") == "tool_use":
                    emit("tool_start", tool_call={
                        "id": block.get("id", ""),
                        "name": block.get("name", ""),
                        "input": "",
                        "status": "running",
                    })

            elif msg_type == "result":
                _new_agent_sid = obj.get("session_id", _new_agent_sid)
                is_error = obj.get("is_error", False)
                subtype = obj.get("subtype", "")
                if is_error or subtype == "error_during_execution":
                    result_text = obj.get("result", "")
                    print(f"[OfficialBackend] result error: subtype={subtype}, text={result_text[:300]}",
                          file=sys.stderr, flush=True)
                    # 判断是否为认证/网络错误（区别于 session-resume 失败）
                    _lower = result_text.lower()
                    _is_auth_or_network = any(k in _lower for k in (
                        "failed to auth", "authentication failed", "unauthorized",
                        "invalid", "login", "credential", "expired",
                        "failed to fetch", "network", "econnrefused", "enotfound",
                    ))
                    if _is_auth_or_network:
                        # 发送友好提示气泡，压制后续 "exited with code 1"
                        _suppress_exit_error[0] = True
                        emit("text_delta", text=(
                            "\n\n---\n\n"
                            "💡 **账户或网络问题，请检查：**\n\n"
                            "- **未登录 / token 已过期**：点击右上角 ⚙️ → 编辑后端 → **一键打开登录终端** 重新登录，"
                            "或在终端手动运行 `claude login`\n"
                            "- **代理未开启**：访问 Claude 服务需要代理（VPN），"
                            "请确认代理已开启并在后端配置 `HTTPS_PROXY` 字段填写代理地址（如 `http://127.0.0.1:7890`）\n"
                            "- **网络中断**：确认网络连接正常后重新发送消息\n"
                        ))
                    else:
                        emit("resume_failed")
                _usage = turn_usage.finish(obj.get("usage"), obj.get("modelUsage"), _new_agent_sid)

        try:
            TIMEOUT = 7200
            waited = 0
            POLL = 10
            while True:
                if self.is_cancelled(session_id):
                    break
                try:
                    tag, payload = await asyncio.wait_for(msg_queue.get(), timeout=POLL)
                except asyncio.TimeoutError:
                    waited += POLL
                    if waited < TIMEOUT:
                        continue
                    emit("error", error=f"Timeout after {TIMEOUT//3600}h")
                    break

                if tag == "json":
                    if payload.get('type') == 'control_response':
                        response = payload.get('response') or {}
                        if response.get('request_id') == 'awu-initialize' and not prompt_sent:
                            if response.get('subtype') != 'success':
                                raise RuntimeError('Claude 原生交互初始化失败，未发送输入')
                            await asyncio.to_thread(write_packet, json.loads(_stdin_data))
                            prompt_sent = True
                    elif payload.get('type') == 'control_request':
                        key = str(payload.get('request_id') or '')
                        if not key or key in control_tasks:
                            raise RuntimeError('Claude 交互请求 ID 缺失或重复')
                        control_tasks[key] = asyncio.create_task(answer_control(payload))
                    elif payload.get('type') == 'control_cancel_request':
                        task = control_tasks.get(str(payload.get('request_id') or ''))
                        if task:
                            task.cancel()
                    else:
                        _process_json_obj(payload)
                    if payload.get('type') == 'result':
                        break
                elif tag == "text":
                    emit("text_delta", text=payload + "\n")
                elif tag == "proc_done":
                    rc = payload
                    if rc != 0 and not _done_emitted and not _suppress_exit_error[0]:
                        emit("error", error=f"claude exited with code {rc}")
                    break
                elif tag == "proc_error":
                    emit("error", error=str(payload))
                    break

        except Exception as e:
            import traceback
            traceback.print_exc()
            emit("error", error=_exc_msg(e))
        finally:
            for task in control_tasks.values():
                if not task.done():
                    task.cancel()
            await asyncio.gather(*control_tasks.values(), return_exceptions=True)
            proc = process_box[0]
            if proc is not None:
                if proc.stdin and not proc.stdin.closed:
                    proc.stdin.close()
                try:
                    await asyncio.to_thread(proc.wait, timeout=3)
                except subprocess.TimeoutExpired:
                    proc.terminate()

        if not _done_emitted:
            emit("done", **(_usage and {"usage": _usage} or {}))

        await asyncio.shield(fut)   # 等待线程退出，避免资源泄漏
        return {"agentSessionId": _new_agent_sid}
