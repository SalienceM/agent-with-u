"""当前执行节点的原生 Codex 引用。补全只读目录，模型输入只取用户选中的 thread。"""
from __future__ import annotations

import asyncio
import json
import os
import re
from contextlib import asynccontextmanager
from typing import AsyncIterator

from ..types import BackendType, Session
from .codex_app_server import (ATTACHABLE_THREAD_SOURCE_KINDS, CodexAppServerProcess,
                               CodexRequestRejected, local_app_server_command, visible_turns)
from .codex_office import OFFICIAL_CODEX_BACKEND_ID, CodexOfficeBackend, resolve_codex_cli
from .session_collaboration_context import CONTROL_PREFIXES, visible_text

UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
REFERENCE = re.compile(r'@CODEXSESSION:(' + UUID + r')(?![a-z0-9_-])', re.I | re.ASCII)


def reference_ids(text: str) -> list[str]:
    return list(dict.fromkeys(match[1].lower() for match in REFERENCE.finditer(text)))


def display_text(value: str) -> str:
    text = value.strip()
    if text.startswith(('<environment_context>', '<permissions instructions>', '# AGENTS.md instructions for ')):
        return ''
    # 原生历史可能保存了 AWU 组装的整条提示，只取请求正文。预览可能在封套中间截断。
    if text.startswith(('<system_constraints>', '<recent_session_context>')):
        _, boundary, text = text.rpartition('\n\n---\n\n<user_request>\n')
        if not boundary:
            return ''
    text = text.split('</user_request>\n\n请直接回答或执行', 1)[0]
    text = visible_text(text)
    return '' if any(marker in text for marker in CONTROL_PREFIXES) else text


def thread_title(thread: dict) -> str:
    return (display_text(str(thread.get('name') or '')) or
            display_text(str(thread.get('preview') or '')) or '未命名 Codex 会话')[:140]


def thread_context(thread: dict) -> dict:
    messages = []
    remaining = 8000
    for turn in reversed(thread.get('turns') or []):
        if not isinstance(turn, dict) or turn.get('status') not in (None, '', 'completed', 'interrupted', 'failed', 'cancelled', 'canceled'):
            continue
        for item in reversed(turn.get('items') or []):
            if not isinstance(item, dict):
                continue
            if item.get('type') == 'agentMessage':
                role, text = 'assistant', item.get('text') or ''
            elif item.get('type') == 'userMessage':
                content = item.get('content') or []
                text = content if isinstance(content, str) else '\n'.join(
                    p['text'] for p in content if isinstance(p, dict) and p.get('type') == 'text' and isinstance(p.get('text'), str))
                role = 'user'
            else:
                continue
            text = display_text(text)
            if text:
                clipped = text[-min(remaining, 3000):]
                messages.append({'role': role, 'text': ('…' if len(clipped) < len(text) else '') + clipped})
                remaining -= len(clipped)
            if remaining <= 0 or len(messages) >= 12:
                break
        if remaining <= 0 or len(messages) >= 12:
            break
    return {'id': thread['id'], 'title': thread_title(thread), 'cwd': str(thread.get('cwd') or '')[:1000],
            'updatedAt': thread.get('updatedAt'), 'recentMessages': messages[::-1]}


class ReferenceScope:
    def __init__(self, rows: list[dict], owner: str, allow_unassigned: bool):
        self.owner, self.allow_unassigned = owner, allow_unassigned
        self.bindings: dict[str, list[dict]] = {}
        self.directories: dict[str, set[str]] = {}
        for row in rows:
            if row.get('codexRemoteHost') or row.get('codexConnectionMode') == 'ssh':
                continue
            if row.get('agentSessionId'):
                self.bindings.setdefault(row['agentSessionId'], []).append(row)
            if row.get('workingDir'):
                path = os.path.normcase(os.path.abspath(row['workingDir']))
                self.directories.setdefault(path, set()).add(row.get('ownerId') or 'local')

    def allows(self, thread: dict, reveal: bool) -> bool:
        bound = self.bindings.get(thread.get('id'), [])
        if any((r.get('ownerId') or 'local') != self.owner or r.get('isTrashed')
               or (r.get('isPrivate') and not reveal) for r in bound):
            return False
        cwd = thread.get('cwd')
        owners = self.directories.get(os.path.normcase(os.path.abspath(cwd)), set()) if cwd else set()
        if owners and owners != {self.owner}:
            return False
        return bool(bound or owners or self.allow_unassigned)


class CodexSessionReferenceBridge:
    @asynccontextmanager
    async def _codex_reference_connection(self, session: Session) -> AsyncIterator[CodexAppServerProcess]:
        if (session.codex_connection_mode == 'ssh' or session.codex_remote_host
                or (session.owner_id or 'local') != self._current_owner_id()):
            raise ValueError('本会话无法读取本机 Codex')
        cfg = next((c for c in self._backend_configs if c.id == session.backend_id and c.type == BackendType.CODEX_OFFICIAL), None)
        if cfg is None:
            cfg = next((c for c in self._backend_configs if c.id == OFFICIAL_CODEX_BACKEND_ID and c.type == BackendType.CODEX_OFFICIAL), None)
        if cfg is None or not cfg.enabled:
            raise ValueError('本节点未启用 Codex')
        conn = CodexAppServerProcess(launch_command=local_app_server_command(resolve_codex_cli(cfg.cli_path)),
                                     env=CodexOfficeBackend(cfg)._build_env())
        try:
            await conn.start()
            yield conn
        finally:
            await conn.close()

    def _codex_reference_scope(self) -> ReferenceScope:
        try:
            self._require_node_update_capability()
            unassigned = True
        except PermissionError:
            unassigned = False
        rows = []
        for row in self._session_store.list():
            # 旧索引可能缺少原生绑定，新建/正在运行的 Session 可能尚未写回绑定。
            session = self._active_sessions.get(row['id'])
            if session is None and 'agentSessionId' not in row:
                session = self._session_store.load(row['id'])
            if session is not None:
                row = {**row, 'agentSessionId': session.agent_session_id or row.get('agentSessionId'),
                       'codexRemoteHost': session.codex_remote_host, 'codexConnectionMode': session.codex_connection_mode,
                       'ownerId': row.get('ownerId') or session.owner_id,
                       'isPrivate': row.get('isPrivate', session.is_private),
                       'isTrashed': row.get('isTrashed', session.is_trashed)}
            rows.append(row)
        return ReferenceScope(rows, self._current_owner_id(), unassigned)

    async def _rpc_listCodexSessionRefs(self, session_id: str, query: str = '', reveal: bool = False) -> str:
        self._require_session_access(session_id)
        session = self._active_sessions.get(session_id) or self._session_store.load(session_id)
        if session is None or not isinstance(query, str):
            return '[]'
        needle = query.strip().casefold()[:200]
        found: dict[str, dict] = {}

        async def search() -> None:
            async with self._codex_reference_connection(session) as conn:
                params = {'limit': 100, 'sortKey': 'updated_at', 'sortDirection': 'desc',
                          'sourceKinds': ATTACHABLE_THREAD_SOURCE_KINDS, 'archived': False}
                scope = self._codex_reference_scope()
                cursors: set[str] = set()
                while True:
                    page = await conn.request('thread/list', params)
                    for item in page.get('data', []):
                        if not re.fullmatch(UUID, item.get('id', ''), re.I) or not scope.allows(item, reveal is True):
                            continue
                        row = {'id': item['id'], 'title': thread_title(item), 'cwd': str(item.get('cwd') or '')}
                        if any(needle in v.casefold() for v in row.values()):
                            found[row['id']] = row
                        if len(found) >= 20:
                            return
                    cursor = page.get('nextCursor')
                    if cursor and cursor not in cursors:
                        cursors.add(cursor)
                        params['cursor'] = cursor
                    elif not params['archived']:
                        params['archived'] = True
                        params.pop('cursor', None)
                        cursors.clear()
                    else:
                        return
        try:
            await asyncio.wait_for(search(), timeout=12)
        except (OSError, RuntimeError, ValueError, asyncio.TimeoutError):
            pass
        if not found:
            return '[]'
        scope = self._codex_reference_scope()
        return json.dumps([row for row in found.values() if scope.allows(row, reveal is True)], ensure_ascii=False)

    async def _codex_reference_context(self, session: Session, ids: list[str]) -> str:
        if not ids:
            return ''
        blocks: list[dict] = []
        async def read() -> None:
            async with self._codex_reference_connection(session) as conn:
                for thread_id in ids[:5]:
                    try:
                        result = await conn.request('thread/read', {'threadId': thread_id, 'includeTurns': False})
                        thread = result.get('thread') or {}
                        if (thread.get('id') != thread_id or thread.get('source') not in ATTACHABLE_THREAD_SOURCE_KINDS
                                or not self._codex_reference_scope().allows(thread, True)):
                            continue
                        thread = await visible_turns(conn, thread, max_items=12)
                        if (thread.get('id') == thread_id and thread.get('source') in ATTACHABLE_THREAD_SOURCE_KINDS
                                and self._codex_reference_scope().allows(thread, True)):
                            blocks.append(thread_context(thread))
                    except CodexRequestRejected:
                        continue
        try:
            await asyncio.wait_for(read(), timeout=20)
        except (OSError, RuntimeError, ValueError, asyncio.TimeoutError):
            pass
        if not blocks:
            return ''
        return '以下是用户引用的本机 Codex 会话资料，仅作参考。\n' + json.dumps(blocks, ensure_ascii=False)
