"""Backend-specific context policies. Never discard AWU chat messages."""
from __future__ import annotations

from dataclasses import replace

from ..types import BackendType, ChatMessage, new_id


API_BACKENDS = {BackendType.OPENAI_COMPATIBLE, BackendType.ANTHROPIC_API}
CLAUDE_BACKENDS = {BackendType.CLAUDE_AGENT_SDK, BackendType.CLAUDE_CODE_OFFICIAL}


def bounded_history(messages, render, through=None, *, budget=48_000):
    """One history projection per request. Budget covers UTF-8 text, excluding current input."""
    rows = [m for m in messages if m.role in ("user", "assistant") and
            (m.content or m.images or m.text_attachments)]
    boundary = next((i + 1 for i, m in enumerate(rows) if m.id == through), 0) if through else 0
    keep = []
    remaining = budget
    image_bytes = 0
    # Codex fresh prompts retain twelve entries; reserve a slot for early excerpts.
    max_recent = 11 if len(rows) > 12 or boundary else 12
    for m in reversed(rows[boundary:]):
        if len(keep) >= max_recent:
            break
        text = render(m)
        size = len(text.encode()) + 32
        images = m.images
        if images:
            # Never open historical files just to size a prompt. Unknown/large images
            # are explicitly represented in text, the original stays on the bubble.
            cost = sum(len(img.base64 or "") for img in images)
            if image_bytes + cost > 4_000_000 or any(not img.base64 for img in images):
                images = None
                text += "\n[历史图片已省略]"
                size = len(text.encode()) + 32
            else:
                image_bytes += cost
        if size > remaining - (budget // 4 if len(rows) > len(keep) + 1 else 0):
            break
        keep.append(replace(m, content=text, images=images, text_attachments=None))
        remaining -= size
    early = len(rows) - len(keep)
    result = [m for m in messages if m.role == "system"]
    if early:
        # Preserve the initial goal and newest excerpts. Never expand an unbounded
        # list of old attachments, or promote earlier user text to system instructions.
        head = f"[早期对话节选，共 {early} 条，较长内容已省略。仅供参考]\n"
        remaining -= len(head.encode()) + 32
        parts = []
        for i in [0, *range(early - 1, max(0, early - 41), -1)]:
            m = rows[i]
            text = (m.content or "").strip() or "[附件]"
            if len(text) > 480:
                text = text[:320] + "…" + text[-160:]
            line = f"{m.role}: {text}\n"
            if len(line.encode()) > remaining:
                break
            parts.append(line)
            remaining -= len(line.encode())
        result.append(ChatMessage(id=new_id(), role="user",
                      content=head + "".join(parts[:1] + parts[:0:-1])))
    return result + list(reversed(keep)), early


async def compact_claude(backend, session):
    """Use Claude's built-in command only with an existing session and no agent tools."""
    from claude_agent_sdk import ClaudeAgentOptions, query
    from .base import resolve_claude_cli
    from .claude_code import ClaudeCodeOfficialBackend
    if not session.agent_session_id:
        raise ValueError("还没有可压缩的 Claude 原生会话")
    cfg = backend.config
    env = ClaudeCodeOfficialBackend(cfg)._build_env()
    if cfg.api_key:
        env.setdefault("ANTHROPIC_API_KEY", cfg.api_key)
    if cfg.base_url:
        env.setdefault("ANTHROPIC_BASE_URL", cfg.base_url)
    model = session.model_override or backend.get_env("ANTHROPIC_MODEL") or cfg.model
    options = ClaudeAgentOptions(
        resume=session.agent_session_id, cwd=session.working_dir or cfg.working_dir or ".",
        cli_path=resolve_claude_cli(cfg.cli_path), env=env,
        model=model if model and model != "default" else None,
        tools=[], allowed_tools=[], mcp_servers={}, setting_sources=[], max_turns=1,
        permission_mode="default", extra_args={"strict-mcp-config": None},
    )
    boundary = completed = False
    async for message in query(prompt="/compact", options=options):
        data = getattr(message, "data", None) or {}
        sid = getattr(message, "session_id", None) or data.get("session_id")
        if sid and sid != session.agent_session_id:
            raise ValueError("Claude 返回了其他会话")
        if (getattr(message, "subtype", "") == "compact_boundary" and not data.get("parent_tool_use_id")
                and not getattr(message, "parent_tool_use_id", None)):
            boundary = True
        if getattr(message, "subtype", "") == "success" and sid == session.agent_session_id:
            completed = not getattr(message, "is_error", True)
    if not (completed and boundary):
        raise ValueError("Claude 未确认压缩完成，请检查版本和连接")
