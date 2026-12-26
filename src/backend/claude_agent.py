"""ClaudeAgentBackend — uses claude_agent_sdk."""
import os, sys, asyncio, json, threading
from pathlib import Path
from typing import Optional, Callable, Awaitable
from ..types import ModelBackendConfig, ChatMessage, ImageAttachment, ToolCallInfo, new_id
from .base import ModelBackend, StreamDelta, PermissionRequest, _exc_msg, resolve_claude_cli

# ---------------------------------------------------------------------------
#  Claude Agent Backend
# ---------------------------------------------------------------------------

STREAM_CHUNK_SIZE = 4        # characters per chunk
STREAM_CHUNK_DELAY = 0.015   # seconds between chunks (~266 chars/s)

# ★ Phase-1 诊断：SDK 把 Task 工具产生的事件包装成 TaskStartedMessage /
# TaskProgressMessage / TaskNotificationMessage，但具体字段没有稳定文档。
# 为了反推 schema，前 _TASK_DIAG_MAX 次遇到每种消息时，把完整 repr + 属性表
# 打到日志；达到次数后自动沉默，避免刷屏。
_TASK_DIAG_COUNT: dict[str, int] = {}
_TASK_DIAG_MAX = 3


def _diag_log_task_msg(msg_type: str, message) -> None:
    """Dump a task_* message's repr + attribute table to stderr, at most _TASK_DIAG_MAX times per type."""
    n = _TASK_DIAG_COUNT.get(msg_type, 0)
    if n >= _TASK_DIAG_MAX:
        return
    _TASK_DIAG_COUNT[msg_type] = n + 1
    try:
        attrs = {}
        for k in dir(message):
            if k.startswith("_"):
                continue
            try:
                v = getattr(message, k, None)
            except Exception:
                continue
            if callable(v):
                continue
            attrs[k] = repr(v)[:200]
    except Exception as e:
        attrs = {"<attr_dump_failed>": str(e)}
    try:
        attrs_json = json.dumps(attrs, ensure_ascii=False, default=str)[:800]
    except Exception:
        attrs_json = str(attrs)[:800]
    print(
        f"[ClaudeAgent][diag] {msg_type} #{n+1}/{_TASK_DIAG_MAX} "
        f"class={type(message).__name__} "
        f"repr={repr(message)[:400]} "
        f"attrs={attrs_json}",
        file=sys.stderr, flush=True,
    )


class ClaudeAgentBackend(ModelBackend):
    """
    Uses the official `claude_agent_sdk` Python package (pip install claude-agent-sdk).
    The package bundles the Claude Code CLI internally — no separate CLI installation needed.

    Image support: images are passed natively via the AsyncIterable[dict] form of
    the prompt parameter using Anthropic content blocks (type: image / source: base64).
    """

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

        def emit(delta_type: str, **kwargs):
            if not self.is_cancelled(session_id):
                on_delta(StreamDelta(session_id, message_id, delta_type, **kwargs))

        try:
            from claude_agent_sdk import query as sdk_query, ClaudeAgentOptions
            try:
                from claude_agent_sdk import AgentDefinition  # type: ignore
            except Exception:
                AgentDefinition = None  # type: ignore
        except ImportError as _imp_err:
            import traceback as _tb
            _detail = str(_imp_err)
            print(f"[ClaudeAgent] ImportError: {_detail}\n{_tb.format_exc()}", file=sys.stderr, flush=True)
            emit("error", error=(
                f"claude-agent-sdk 加载失败: {_detail}\n请确认: pip install claude-agent-sdk"
            ))
            emit("done")
            return {}

        agent_sid = agent_session_id

        print(f"[ClaudeAgent] 收到请求, agent_session_id={agent_session_id!r}",
              file=sys.stderr, flush=True)

        try:
            model = self.get_env("ANTHROPIC_MODEL") or self.config.model
            tools: list[str] = list(getattr(self.config, "allowed_tools", None) or [
                "Read", "Edit", "Bash", "Glob", "Grep", "Write"
            ])
            # ★ 始终确保 Skill 工具可用，使 ~/.claude/skills/ 和 .claude/skills/ 中的 skill 可被调用
            if "Skill" not in tools:
                tools.append("Skill")
            # ★ Phase-1：开启 Task 工具（subagent 派发），让日志中观察到的
            # TaskStartedMessage / TaskProgressMessage / TaskNotificationMessage
            # 成为"合法路径"。字段 schema 由 _diag_log_task_msg 反推。
            if "Task" not in tools:
                tools.append("Task")
            cwd = working_dir or getattr(self.config, "working_dir", None) or "."
            if skip_permissions is None:
                skip_permissions = getattr(self.config, "skip_permissions", True)

            # 收集环境变量传给 SDK
            # ★ 代理：先自动检测系统代理，后端配置可覆盖
            import urllib.request as _urllib_req
            env_dict: dict[str, str] = {}
            try:
                sys_proxies = _urllib_req.getproxies()
                for scheme, env_keys in [("https", ("HTTPS_PROXY",)), ("http", ("HTTP_PROXY",))]:
                    url = sys_proxies.get(scheme)
                    if url:
                        for k in env_keys:
                            env_dict.setdefault(k, url)
            except Exception:
                pass
            for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
                        "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL",
                        "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
                        "https_proxy", "http_proxy", "all_proxy", "no_proxy"):
                val = self.get_env(key)
                if val:
                    env_dict[key] = val
            print(f"[ClaudeAgent] auth: API_KEY={'yes' if 'ANTHROPIC_API_KEY' in env_dict else 'no'}"
                  f", AUTH_TOKEN={'yes' if 'ANTHROPIC_AUTH_TOKEN' in env_dict else 'no'}"
                  f", proxy={env_dict.get('HTTPS_PROXY') or env_dict.get('https_proxy') or 'none'}",
                  file=sys.stderr, flush=True)

            # ★ root/容器环境允许 bypassPermissions（SDK 内部传 --dangerously-skip-permissions）
            from .base import apply_root_sandbox_env
            apply_root_sandbox_env(env_dict)

            # ★ 权限敏感的工具列表：这些工具需要用户确认
            PERMISSION_SENSITIVE_TOOLS = {"Bash", "Edit", "Write"}
            # ★ Layer 2 沙盒：需要路径校验的工具
            SANDBOX_TOOLS = {"Read", "Write", "Edit", "Bash", "Glob", "Grep", "NotebookEdit"}

            # ★ 图片处理：使用 AsyncIterable[dict] 形式的 prompt 原生传递图片
            # SDK 支持通过 yield Anthropic content blocks 的方式直接传递图片
            has_images = bool(images)

            # ★ 权限门控状态 —— Phase-2：按 tool_id 隔离，防止父/子 agent tool_use 交织时互相覆盖
            # 每个正在"流式累积输入"的 tool_use 都拥有自己的 pending 条目：
            #   tool_id → {"name", "parts": list[str], "parentToolUseId": str | None}
            _pending_perms: dict[str, dict] = {}
            # ★ 用于把 content_block_delta（只带 index / uuid）路由回正确的 tool_id
            #   (message_uuid, block_index) → tool_id
            _block_idx_to_tool: dict[tuple[str, int], str] = {}
            # ★ Task tool_use.id → subagent task_id（由 TaskStartedMessage 建立）
            _tool_use_to_task: dict[str, str] = {}

            async def _wait_for_permission(tool_id: str, tool_name: str, tool_input: str,
                                           parent_tool_use_id: Optional[str] = None) -> bool:
                """等待权限确认，返回是否授权。每次调用拥有独立的 PermissionRequest，天然支持并发。"""
                # ★ Layer 2 沙盒校验：在权限检查之前执行，不受 skip_permissions 影响，受 sandbox_enabled 控制
                if sandbox_enabled and cwd and tool_name in SANDBOX_TOOLS:
                    from .bridge_ws import validate_tool_sandbox
                    is_valid, reason = validate_tool_sandbox(tool_name, tool_input, cwd)
                    if not is_valid:
                        print(f"[ClaudeAgent] 🔒 沙盒拦截: {tool_name} — {reason}",
                              file=sys.stderr, flush=True)
                        emit("error", error=f"🔒 沙盒拦截: {reason}")
                        return False
                if skip_permissions:
                    return True
                if tool_name not in PERMISSION_SENSITIVE_TOOLS:
                    return True
                if not on_permission_request:
                    return True

                # 发送权限请求 delta 给前端（带 parentToolUseId，方便 UI 归属到子 agent）
                perm_payload: dict = {
                    "id": tool_id,
                    "name": tool_name,
                    "input": tool_input,
                }
                if parent_tool_use_id:
                    perm_payload["parentToolUseId"] = parent_tool_use_id
                emit("permission_request", tool_call=perm_payload)

                req = PermissionRequest(session_id, message_id, tool_id, tool_name, tool_input)
                return await on_permission_request(req)

            async def _build_prompt():
                # ★ 注入约束/提示词到 prompt 中
                final_content = content
                if constraints:
                    final_content = f"以下是你必须遵守的规则和约束：\n\n{constraints}\n\n---\n\n{content}"

                if not has_images:
                    yield final_content
                    return
                import base64 as _b64
                content_blocks: list[dict] = []
                for img in images:  # type: ignore[union-attr]
                    img_b64 = img.base64
                    if not img_b64 and img.file_path and os.path.exists(img.file_path):
                        with open(img.file_path, "rb") as f:
                            img_b64 = _b64.b64encode(f.read()).decode("ascii")
                    if img_b64:
                        content_blocks.append({
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": img.mime_type,
                                "data": img_b64,
                            },
                        })
                content_blocks.append({"type": "text", "text": final_content})
                yield {
                    "type": "user",
                    "message": {"role": "user", "content": content_blocks},
                }

            # ★ stderr 回调：捕获 CLI 子进程的 stderr 输出，用于排查启动失败
            _stderr_lines: list[str] = []
            def _on_stderr(line: str):
                line = line.rstrip()
                if line:
                    _stderr_lines.append(line)
                    print(f"[ClaudeAgent][CLI stderr] {line}", file=sys.stderr, flush=True)

            main_loop = asyncio.get_running_loop()
            import contextvars
            request_context = contextvars.copy_context()

            async def _permission_on_main(tool_name, tool_input, context):
                from claude_agent_sdk import PermissionResultAllow, PermissionResultDeny
                tool_id = getattr(context, 'tool_use_id', None)
                if not tool_id:
                    return PermissionResultDeny(message='缺少原生 tool_use_id，未执行。')
                if tool_name == 'AskUserQuestion':
                    from .claude_user_interactions import claude_question_input
                    updated = await claude_question_input(tool_input, tool_id, session_id=session_id,
                        message_id=message_id, callback=on_user_interaction,
                        cancelled=lambda: self.is_cancelled(session_id))
                    if updated is None:
                        return PermissionResultDeny(message='用户未回答或当前调用没有问答通道。请用普通文字结束本轮，等待下一轮回复。')
                    return PermissionResultAllow(updated_input=updated)
                granted = await _wait_for_permission(tool_id, tool_name, json.dumps(tool_input, ensure_ascii=False))
                return PermissionResultAllow() if granted else PermissionResultDeny(message='用户拒绝了本次工具操作。')

            async def _can_use_tool(tool_name, tool_input, context):
                # SDK 在独立线程运行，所有 Session 状态和问答 futures 归属主 loop。
                pending = request_context.copy().run(asyncio.run_coroutine_threadsafe,
                    _permission_on_main(tool_name, tool_input, context), main_loop)
                try:
                    return await asyncio.wrap_future(pending)
                except BaseException:
                    pending.cancel()
                    raise

            async def _question_hook(_input, _tool_id, _context):
                return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'ask',
                                               'permissionDecisionReason': '通过 AWU 问答卡收集真实答案'}}

            from claude_agent_sdk import HookMatcher
            options_kwargs: dict = dict(
                # bypassPermissions 和 allowed_tools 都可能跳过 can_use_tool；问题必须进入回调。
                allowed_tools=[tool for tool in tools if tool != 'AskUserQuestion'
                               and (skip_permissions or tool not in PERMISSION_SENSITIVE_TOOLS)],
                cwd=cwd,
                env=env_dict,
                permission_mode="default",
                can_use_tool=_can_use_tool,
                hooks={'PreToolUse': [HookMatcher(matcher='AskUserQuestion', hooks=[_question_hook])]},
                include_partial_messages=True,
                # ★ 加载用户级和项目级 settings（~/.claude/skills/ 和 .claude/skills/）
                # 这是 Skills 系统生效的必要条件，默认 SDK 不加载任何 settings
                setting_sources=["user", "project"],
                stderr=_on_stderr,
            )
            if agent_session_id:
                options_kwargs["resume"] = agent_session_id
            if model and model not in ("sonnet", "claude-sonnet", "default"):
                options_kwargs["model"] = model
            resolved_cli = resolve_claude_cli(getattr(self.config, "cli_path", None))
            if resolved_cli and resolved_cli != "claude":
                options_kwargs["cli_path"] = resolved_cli
                print(f"[ClaudeAgent] Using CLI: {resolved_cli}",
                      file=sys.stderr, flush=True)

            mcp_servers = getattr(self.config, "mcp_servers", None)
            if mcp_servers:
                options_kwargs["mcp_servers"] = mcp_servers
                print(f"[ClaudeAgent] MCP servers: {list(mcp_servers.keys())}",
                      file=sys.stderr, flush=True)

            # ★ Phase-2 诊断增强：显式注册一个通用型 subagent，
            # 否则某些 SDK/CLI 版本在没有 agents 定义时 Task 工具会直接拒派。
            if AgentDefinition is not None:
                options_kwargs["agents"] = {
                    "general-purpose": AgentDefinition(
                        description=(
                            "通用型子 agent：可并行处理独立的探索/分析/搜索任务。"
                            "当主任务可以拆成互不依赖的子查询时，优先使用 Task 工具派发。"
                        ),
                        prompt=(
                            "你是主 agent 派发的子 agent。专注完成分配给你的子任务，"
                            "不要反问、不要主动扩展范围。完成后用简短的小结返回关键发现。"
                        ),
                        tools=["Read", "Glob", "Grep", "Bash"],
                        model="inherit",
                    ),
                }
                print(f"[ClaudeAgent] agents registered: {list(options_kwargs['agents'].keys())}",
                      file=sys.stderr, flush=True)
            else:
                print(f"[ClaudeAgent] AgentDefinition 不可用，跳过 agents 注册（Task 工具可能无法派发）",
                      file=sys.stderr, flush=True)

            options = ClaudeAgentOptions(**options_kwargs)

            print(f"[ClaudeAgent] SDK query: model={model}, resume={agent_session_id!r}, "
                  f"images={len(images or [])}, cwd={cwd}",
                  file=sys.stderr, flush=True)

            _done_emitted = False
            from .provider_usage import ClaudeTurnUsage
            turn_usage = ClaudeTurnUsage()
            # 无图时直接传字符串，有图时用 async generator 传 content blocks
            # SDK 对 async generator yield str 的处理与直接传 str 行为不一致
            # ★ 注入约束到 prompt 中
            if has_images:
                prompt_arg = _build_prompt()
            elif constraints:
                prompt_arg = f"以下是你必须遵守的规则和约束：\n\n{constraints}\n\n---\n\n{content}"
            else:
                prompt_arg = content
            # ★ 持锁期间独占 SDK 运行时，防止不同 session 并发导致串流
            print(f"[ClaudeAgent] 等待 SDK 锁 session={session_id!r}",
                  file=sys.stderr, flush=True)
            # ★ 每次 sdk_query 在独立线程 + 独立 event loop 中运行，
            #   彻底隔离 anyio 运行时，多个 session 可真正并发且互不串扰。
            main_loop = asyncio.get_running_loop()
            _q: asyncio.Queue = asyncio.Queue()
            _DONE = object()
            _exc_box: list = [None]

            # 若 prompt_arg 是 async generator（有图片时），先在主循环中收集好，
            # 然后在子线程里用简单 list → async gen 的方式重新包装传给 SDK。
            _collected_prompt: list = []
            if has_images:
                async for _item in prompt_arg:  # type: ignore[union-attr]
                    _collected_prompt.append(_item)
                _prompt_for_thread: object = _collected_prompt
            else:
                # SDK 的 can_use_tool 要求 streaming input，即使纯文本也用相同协议。
                _prompt_for_thread = [{'type': 'user', 'message': {'role': 'user', 'content': prompt_arg}}]

            def _sdk_thread():
                import asyncio as _aio
                _tloop = _aio.new_event_loop()
                _aio.set_event_loop(_tloop)
                try:
                    async def _run():
                        if isinstance(_prompt_for_thread, list):
                            async def _gen():
                                for _x in _prompt_for_thread:
                                    yield _x
                            _p = _gen()
                        else:
                            _p = _prompt_for_thread  # type: ignore[assignment]
                        try:
                            async for _msg in sdk_query(prompt=_p, options=options):
                                main_loop.call_soon_threadsafe(_q.put_nowait, _msg)
                        except Exception as _e:
                            _exc_box[0] = _e
                        finally:
                            main_loop.call_soon_threadsafe(_q.put_nowait, _DONE)
                    _tloop.run_until_complete(_run())
                finally:
                    _tloop.close()

            _t = threading.Thread(target=_sdk_thread, daemon=True,
                                  name=f"sdk-{session_id[:8]}")
            _t.start()
            print(f"[ClaudeAgent] 线程 {_t.name} 已启动", file=sys.stderr, flush=True)

            # 从队列消费消息（线程推送到主循环）
            while True:
                _msg = await _q.get()
                if _msg is _DONE:
                    break
                message = _msg

                if self.is_cancelled(session_id):
                    break
                if _done_emitted:
                    continue

                _CLASS_TYPE_MAP = {
                    "SystemMessage": "system",
                    "StreamEvent": "stream_event",
                    "AssistantMessage": "assistant",
                    "TaskStartedMessage": "task_started",
                    "TaskProgressMessage": "task_progress",
                    "TaskNotificationMessage": "task_notification",
                    "UserMessage": "user",
                    "ResultMessage": "result",
                }
                _class_name = type(message).__name__
                # ★ 优先用类名映射，因为 Task*Message 的 .type 属性返回的是类名本身（如 "TaskProgressMessage"），
                #   不是我们期望的短名称（"task_progress"）。映射表不命中时才读 .type 属性。
                msg_type = _CLASS_TYPE_MAP.get(_class_name) or getattr(message, "type", None) or _class_name
                # ★ Phase-2 诊断：无条件打印每条 SDK 消息的类别，排查 Task 为什么没被派发
                _ptid = getattr(message, "parent_tool_use_id", None)
                print(f"[ClaudeAgent][msg] class={_class_name} type={msg_type}"
                      f"{' parent=' + _ptid if _ptid else ''}",
                      file=sys.stderr, flush=True)

                # ★ StreamEvent: include_partial_messages=True 时的流式增量事件
                if msg_type == "stream_event":
                    evt = getattr(message, "event", {})
                    etype = evt.get("type", "")
                    _msg_uuid = getattr(message, "uuid", "") or ""
                    _parent_tool_use_id = getattr(message, "parent_tool_use_id", None)
                    if etype == "content_block_delta":
                        delta = evt.get("delta", {})
                        dtype = delta.get("type", "")
                        idx = evt.get("index", -1)
                        if dtype == "text_delta":
                            emit("text_delta", text=delta.get("text", ""))
                        elif dtype == "thinking_delta":
                            thinking = delta.get("thinking", "")
                            if thinking:
                                emit("thinking", text=thinking)
                        elif dtype == "input_json_delta":
                            partial = delta.get("partial_json", "")
                            if partial:
                                # ★ 通过 (uuid, block_index) 路由回对应的 tool_id，避免父/子 agent 交织时错配
                                _tid = _block_idx_to_tool.get((_msg_uuid, idx))
                                tc_payload: dict = {"inputDelta": partial}
                                if _tid:
                                    tc_payload["id"] = _tid
                                if _parent_tool_use_id:
                                    tc_payload["parentToolUseId"] = _parent_tool_use_id
                                emit("tool_input", tool_call=tc_payload)
                                # ★ 同步累积到对应 tool_id 的 pending 条目，以便 content_block_stop 时拿到完整 input
                                if _tid and _tid in _pending_perms:
                                    _pending_perms[_tid]["parts"].append(partial)
                    elif etype == "content_block_start":
                        block = evt.get("content_block", {})
                        idx = evt.get("index", -1)
                        if block.get("type") == "tool_use":
                            tool_id = block.get("id", "")
                            tool_name = block.get("name", "")
                            # ★ 建立 (uuid, index) → tool_id 映射，供后续 delta / stop 路由
                            if tool_id and idx >= 0:
                                _block_idx_to_tool[(_msg_uuid, idx)] = tool_id
                            start_payload: dict = {
                                "id": tool_id,
                                "name": tool_name,
                                "input": "",
                                "status": "running",
                            }
                            if _parent_tool_use_id:
                                start_payload["parentToolUseId"] = _parent_tool_use_id
                            emit("tool_start", tool_call=start_payload)
                            # ★ 记录待确认 tool，等 content_block_stop 时输入完整再弹权限门 / 沙盒校验
                            # 实际门控已在 SDK can_use_tool 执行前完成，流事件不可再次询问。
                            _need_track = False
                            if _need_track and tool_id:
                                _pending_perms[tool_id] = {
                                    "name": tool_name,
                                    "parts": [],
                                    "parent_tool_use_id": _parent_tool_use_id,
                                }
                    elif etype == "content_block_stop":
                        # ★ 工具输入已完整，现在才发起权限确认
                        idx = evt.get("index", -1)
                        _tid = _block_idx_to_tool.pop((_msg_uuid, idx), None) if idx >= 0 else None
                        if _tid and _tid in _pending_perms:
                            perm = _pending_perms.pop(_tid)
                            full_input = "".join(perm["parts"])
                            granted = await _wait_for_permission(
                                _tid, perm["name"], full_input,
                                parent_tool_use_id=perm.get("parent_tool_use_id"),
                            )
                            if not granted:
                                emit("error", error=f"权限被拒绝：{perm['name']} 操作已取消")
                                self.abort(session_id)
                                break

                elif msg_type == "system":
                    if getattr(message, "subtype", None) == "compact_boundary":
                        data = getattr(message, "data", None) or {}
                        if not data.get("parent_tool_use_id") and data.get("session_id") == agent_sid:
                            turn_usage.compacted = True
                    if getattr(message, "subtype", None) == "init":
                        agent_sid = getattr(message, "session_id", agent_sid)
                        print(f"[ClaudeAgent] session_id={agent_sid}",
                              file=sys.stderr, flush=True)

                elif msg_type == "assistant":
                    turn_usage.observe(getattr(message, "usage", None),
                                       parent=getattr(message, "parent_tool_use_id", None),
                                       model=getattr(message, "model", ""))
                    # include_partial_messages=True 时 assistant 消息是已完成块的汇总
                    # 流式增量已通过 stream_event 处理，此处只处理 thinking/tool_use
                    _parent_tool_use_id = getattr(message, "parent_tool_use_id", None)
                    for block in getattr(message, "content", []):
                        btype = getattr(block, "type", "")
                        if btype == "thinking":
                            # thinking 不走增量，完整输出
                            thinking = getattr(block, "thinking", "")
                            if thinking:
                                emit("thinking", text=thinking)
                        elif btype == "tool_use":
                            tool_input = getattr(block, "input", {})
                            input_str = (
                                json.dumps(tool_input, ensure_ascii=False, indent=2)
                                if tool_input else ""
                            )
                            tc_payload: dict = {
                                "id": getattr(block, "id", ""),
                                "name": getattr(block, "name", ""),
                                "input": input_str,
                                "status": "running",
                            }
                            if _parent_tool_use_id:
                                tc_payload["parentToolUseId"] = _parent_tool_use_id
                            emit("tool_start", tool_call=tc_payload)

                elif msg_type == "user":
                    _parent_tool_use_id = getattr(message, "parent_tool_use_id", None)
                    for block in getattr(message, "content", []):
                        btype = (
                            getattr(block, "type", None)
                            or (block.get("type") if isinstance(block, dict) else None)
                            or ""
                        )
                        if btype == "tool_result":
                            result_content = (
                                getattr(block, "content", None)
                                or (block.get("content") if isinstance(block, dict) else None)
                                or ""
                            )
                            if isinstance(result_content, list):
                                result_content = "\n".join(
                                    (p.get("text", json.dumps(p, ensure_ascii=False))
                                     if isinstance(p, dict) else str(p))
                                    for p in result_content
                                )
                            output_str = str(result_content or "")
                            if len(output_str) > 5000:
                                output_str = output_str[:5000] + "\n... (truncated)"
                            is_error = (
                                getattr(block, "is_error", None)
                                or (block.get("is_error") if isinstance(block, dict) else None)
                                or False
                            )
                            # ★ 兼容多种属性名，确保拿到正确的 tool_use_id
                            tool_id = (
                                getattr(block, "tool_use_id", None)
                                or (block.get("tool_use_id") if isinstance(block, dict) else None)
                                or getattr(block, "tool_call_id", None)
                                or (block.get("tool_call_id") if isinstance(block, dict) else None)
                                or getattr(block, "id", None)
                                or (block.get("id") if isinstance(block, dict) else None)
                                or ""
                            )
                            print(f"[ClaudeAgent] tool_result: id={tool_id!r}, "
                                  f"status={'error' if is_error else 'done'}, len={len(output_str)}",
                                  file=sys.stderr, flush=True)
                            tr_payload: dict = {
                                "id": tool_id,
                                "output": output_str,
                                "status": "error" if is_error else "done",
                            }
                            if _parent_tool_use_id:
                                tr_payload["parentToolUseId"] = _parent_tool_use_id
                            emit("tool_result", tool_call=tr_payload)

                elif msg_type == "result":
                    agent_sid = getattr(message, "session_id", agent_sid)
                    print(f"[ClaudeAgent] session(result): {agent_sid}",
                          file=sys.stderr, flush=True)
                    is_error = getattr(message, "is_error", False)
                    subtype = getattr(message, "subtype", "")
                    if is_error or subtype == "error_during_execution":
                        print(f"[ClaudeAgent] Resume 失败: subtype={subtype}",
                              file=sys.stderr, flush=True)
                        emit("resume_failed")
                    usage_dict: Optional[dict] = None
                    try:
                        usage_dict = turn_usage.finish(getattr(message, "usage", None),
                                                       getattr(message, "model_usage", None), agent_sid)
                    except Exception as ue:
                        print(f"[ClaudeAgent] usage 读取失败: {ue}",
                              file=sys.stderr, flush=True)
                    emit("done", **({"usage": usage_dict} if usage_dict else {}))
                    _done_emitted = True  # 不 break，让生成器自然耗尽（线程会自行结束）

                elif msg_type in ("task_started", "task_progress", "task_notification"):
                    # ★ Phase-2：把 Task 子 agent 的生命周期转发成 subagent_* StreamDelta，
                    # 前端可据此把子 agent 的进度/结果挂到父级 Task tool_use 节点下。
                    _diag_log_task_msg(msg_type, message)
                    _task_id = getattr(message, "task_id", "") or ""
                    _tool_use_id = getattr(message, "tool_use_id", None)
                    _description = getattr(message, "description", "") or ""
                    _task_type = getattr(message, "task_type", None)

                    if msg_type == "task_started":
                        if _tool_use_id and _task_id:
                            _tool_use_to_task[_tool_use_id] = _task_id
                        payload = {
                            "taskId": _task_id,
                            "description": _description,
                            "taskType": _task_type,
                            "parentToolUseId": _tool_use_id,
                            "status": "running",
                        }
                        emit("subagent_start", subagent=payload)

                    elif msg_type == "task_progress":
                        _last_tool = getattr(message, "last_tool_name", None)
                        _usage_obj = getattr(message, "usage", None)
                        _usage_dict: Optional[dict] = None
                        if _usage_obj is not None:
                            try:
                                _usage_dict = {
                                    "totalTokens": getattr(_usage_obj, "total_tokens", 0) or 0,
                                    "toolUses": getattr(_usage_obj, "tool_uses", 0) or 0,
                                    "durationMs": getattr(_usage_obj, "duration_ms", 0) or 0,
                                }
                            except Exception:
                                _usage_dict = None
                        payload = {
                            "taskId": _task_id,
                            "description": _description,
                            "parentToolUseId": _tool_use_id,
                            "status": "running",
                            "lastToolName": _last_tool,
                            "usage": _usage_dict,
                        }
                        emit("subagent_progress", subagent=payload)

                    elif msg_type == "task_notification":
                        _status = getattr(message, "status", "") or ""
                        _summary = getattr(message, "summary", None)
                        _output_file = getattr(message, "output_file", None)
                        _usage_obj = getattr(message, "usage", None)
                        _usage_dict = None
                        if _usage_obj is not None:
                            try:
                                _usage_dict = {
                                    "totalTokens": getattr(_usage_obj, "total_tokens", 0) or 0,
                                    "toolUses": getattr(_usage_obj, "tool_uses", 0) or 0,
                                    "durationMs": getattr(_usage_obj, "duration_ms", 0) or 0,
                                }
                            except Exception:
                                _usage_dict = None
                        payload = {
                            "taskId": _task_id,
                            "parentToolUseId": _tool_use_id,
                            "status": _status or "completed",
                            "summary": _summary,
                            "outputFile": _output_file,
                            "usage": _usage_dict,
                        }
                        emit("subagent_done", subagent=payload)

                else:
                    print(f"[ClaudeAgent] 未处理的消息类型: {msg_type}",
                          file=sys.stderr, flush=True)

            # 等待线程结束，传播线程内异常
            _t.join(timeout=120)
            if _exc_box[0] is not None:
                raise _exc_box[0]
            if not _done_emitted:
                emit("done")
            return {"agentSessionId": agent_sid}

        except Exception as e:
            import traceback
            traceback.print_exc()
            err_msg = _exc_msg(e)
            if _stderr_lines:
                stderr_tail = "\n".join(_stderr_lines[-20:])
                err_msg = f"{err_msg}\n\nCLI stderr:\n{stderr_tail}"
                print(f"[ClaudeAgent] CLI stderr captured ({len(_stderr_lines)} lines):\n{stderr_tail}",
                      file=sys.stderr, flush=True)
            emit("error", error=err_msg)
            emit("done")
            return {"agentSessionId": agent_sid}


