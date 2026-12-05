"""同目录续建：保留旧正文并归档，新 Session 的来源字段就是持久回执。"""
from __future__ import annotations

import asyncio
import copy
import json
import re
import time
import uuid
from typing import Any

from ..types import Session
from . import paths
from .deepseek_harness_state import HarnessLayout, reject_links


def renewal_id(owner: str, source: str, request: str) -> str:
    if not isinstance(request, str) or not re.fullmatch(r"[\w-]{1,128}", request):
        raise ValueError("新会话请求标识无效")
    return str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(["awu-session-renew-v1", owner, source, request])))


def fresh_session(source: Session, sid: str, request: str, appearance: dict[str, Any]) -> Session:
    now = time.time()
    result = Session(id=sid, title=source.title, created_at=now, updated_at=now,
                     messages=[], working_dir=source.working_dir, backend_id=source.backend_id,
                     owner_id=source.owner_id)
    # 明确继承设置，不复制原生线程、聊天/用量、任务、工程身份或历史授权回执。
    for name in ("model_override", "reasoning_effort", "service_tier", "codex_connection_mode", "codex_remote_host",
                 "auto_continue", "skip_permissions", "max_continuations", "constraints", "abilities",
                 "auto_commit", "auto_commit_push", "auto_commit_backend_id",
                 "followup_suggestions_enabled", "followup_suggestions_config"):
        setattr(result, name, copy.deepcopy(getattr(source, name)))
    result.pinned = bool(appearance.get("pinned", source.pinned))
    result.is_private = bool(appearance.get("isPrivate", source.is_private))
    result.sidebar_color = str(appearance.get("sidebarColor", source.sidebar_color))
    result.history_root_id = source.history_root_id or source.id
    result.history_source_id = source.id
    result.history_request_id = request
    result.history_archive_required = True
    return result


class SessionHistoryBridge:
    def _rpc_sessionTrashStatus(self, session_id: str) -> str:
        self._require_session_access(session_id)
        meta = self._session_store.get_meta(session_id) or {}
        lock = getattr(self, "_session_renew_locks", {}).get(session_id)
        return json.dumps({"status": "pending" if lock and lock.locked() else "ok",
                           "session": {k: v for k, v in meta.items() if not k.startswith('_')}}, ensure_ascii=False)

    def _publish_trash(self, session_id: str) -> None:
        active = self._active_sessions.get(session_id)
        if active:
            self._session_store.update_meta(active)
        meta = self._session_store.get_meta(session_id) or {}
        self._emit_session_updated({"type": "session_changed", "sessionId": session_id,
                                    "summary": {k: v for k, v in meta.items() if not k.startswith('_')}})

    async def _pause_recycled_automation(self, session_id: str) -> None:
        # 生命周期提交前持久关闭自动执行；失败不推进回收站状态，排队正文/历史保留。
        state = self._loop_state(session_id)
        if state:
            state.auto = False
            self._loop_save(state)
            writer = getattr(self, '_loop_control_writes', {}).get(session_id)
            if writer:
                await writer.flush()
        kits = self._kit_get(session_id)
        for kit in kits.kits:
            kit.schedule['mode'] = 'manual'
            kit.schedule['nextRunAt'] = None
        self._kit_save(kits, durable=True)
        service = getattr(self, '_session_prompt_scheduler', None)
        if service:
            if not service.ready or service.error:
                raise ValueError("定时服务尚未就绪，暂不能安全恢复会话")
            async with service.lock:
                await service.io.run(service.store.pause_session,
                                     (self._session_owner_id(session_id), self._loop_environment_executor()), session_id)
        extras = self._chat_extras_get(session_id)
        extras.seq_auto = False
        extras.seq_error = "回收站操作已暂停自动派发，请核对队列后手动开启"
        self._chat_extras_save(extras)

    async def _change_session_trash(self, session_id: str, expected_revision: int, request_id: str, *, trashed: bool) -> str:
        self._require_session_access(session_id)
        self._window_guard(session_id)
        renewal_id(self._current_owner_id(), session_id, request_id)
        if type(expected_revision) is not int or not 0 <= expected_revision <= 9007199254740991:
            raise ValueError("回收站版本无效")
        locks = self.__dict__.setdefault('_session_renew_locks', {})
        async with locks.setdefault(session_id, asyncio.Lock()):
            meta = self._session_store.get_meta(session_id) or {}
            prior = (meta.get('_trashReceipts') or {}).get(request_id)
            if prior is not None:
                if prior != [trashed, expected_revision]:
                    raise ValueError("requestId 参数不一致")
                return json.dumps({"status": "ok", "session": {k: v for k, v in meta.items() if not k.startswith('_')}}, ensure_ascii=False)
            if expected_revision != meta.get('trashRevision', 0):
                return json.dumps({"status": "conflict", "message": "回收站状态已变化，请核对后重试"}, ensure_ascii=False)
            busy = self._session_destroy_busy_reason(session_id)
            if busy or self._has_native_session_activity(session_id) or session_id in getattr(self, '_destroying_sessions', set()):
                raise ValueError(busy or "执行尚未结束，请先停止任务再操作回收站")
            kit_state = self._kit_get(session_id)
            if any(run.status not in {'succeeded', 'failed', 'error', 'cancelled'} for run in kit_state.runs):
                raise ValueError("Kit 仍有未结束的运行，请先处理或取消")
            if self._loop_control_reserved(session_id):
                raise ValueError("控制权正在转交，请稍后再操作回收站")
            if meta.get('historyArchiveRequired') and not meta.get('historyArchiveCompleted'):
                raise ValueError("同目录新会话尚未完成，请先核对原请求")

            async def commit() -> dict:
                if trashed != bool(meta.get('isTrashed')):
                    await self._pause_recycled_automation(session_id)
                return await asyncio.to_thread(self._session_store.commit_trash, session_id,
                                               trashed=trashed, expected_revision=expected_revision, request_id=request_id)

            task = asyncio.create_task(commit())
            try:
                result = await asyncio.shield(task)
            except asyncio.CancelledError:
                result = await task
                if result['status'] == 'ok':
                    self._publish_trash(session_id)
                raise
            if result['status'] == 'ok':
                self._publish_trash(session_id)
            return json.dumps({**result, "session": json.loads(self._rpc_sessionTrashStatus(session_id))["session"]}, ensure_ascii=False)

    async def _rpc_sessionTrash(self, session_id: str, expected_revision: int, request_id: str) -> str:
        return await self._change_session_trash(session_id, expected_revision, request_id, trashed=True)

    async def _rpc_sessionTrashRestore(self, session_id: str, expected_revision: int, request_id: str) -> str:
        return await self._change_session_trash(session_id, expected_revision, request_id, trashed=False)

    async def _rpc_deleteSession(self, sid: str) -> bool:
        # 兼容旧客户端也只能软删除；新客户端通过带修订/回执的 sessionTrash 提交。
        revision = (self._session_store.get_meta(sid) or {}).get('trashRevision', 0)
        return json.loads(await self._rpc_sessionTrash(sid, revision, str(uuid.uuid4())))['status'] == 'ok'

    def _require_session_not_trashed(self, session_id: str) -> None:
        meta = self._session_store.get_meta(session_id) or {}
        if meta.get("isTrashed"):
            raise ValueError("此会话在回收站中，请先恢复会话。")
        lock = getattr(self, "_session_renew_locks", {}).get(session_id)
        if lock and lock.locked():
            raise ValueError("会话状态正在核对，请稍后再试。")

    def _require_session_conversation(self, session_id: str) -> None:
        self._require_session_not_trashed(session_id)
        meta = self._session_store.get_meta(session_id) or {}
        if meta.get("isArchived"):
            raise ValueError("此会话已归档，只能查看历史；恢复归档后才能继续对话。")
        lock = getattr(self, "_session_renew_locks", {}).get(session_id)
        if lock and lock.locked() or meta.get("historyArchiveRequired") and not meta.get("historyArchiveCompleted"):
            raise ValueError("新会话与归档状态正在核对，请稍后再试。")

    def _publish_archive(self, session_id: str) -> dict:
        active = self._active_sessions.get(session_id)
        if active:
            self._session_store.update_meta(active)
        meta = self._session_store.get_meta(session_id) or {}
        self._emit_session_updated({"type": "session_archived", "sessionId": session_id,
                                    "summary": {key: value for key, value in meta.items() if not key.startswith('_')}})
        return meta

    async def _commit_archive_confirmed(self, session_id: str, **kwargs: Any) -> dict:
        # 线程写入不能随 RPC 取消而被终止；确认落盘前不能释放来源的对话互斥锁。
        task = asyncio.create_task(asyncio.to_thread(self._session_store.commit_archive, session_id, **kwargs))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            result = await task
            if result['status'] == 'ok':
                self._publish_archive(session_id)
            raise

    async def _finish_renewal_archive(self, source_id: str, candidate: Session) -> None:
        if not candidate.history_archive_required or candidate.history_archive_completed:
            return
        busy = self._session_destroy_busy_reason(source_id)
        if busy or self._has_native_session_activity(source_id):
            raise ValueError(busy or "原生执行尚未结束，不能归档")
        await self._commit_archive_confirmed(source_id, archived=True,
                                             request_id=f"renew-{candidate.id}", renewal_id=candidate.id)
        candidate.history_archive_completed = True
        self._publish_archive(source_id)

    def _rpc_sessionArchiveStatus(self, session_id: str) -> str:
        self._require_session_access(session_id)
        meta = self._session_store.get_meta(session_id) or {}
        return json.dumps({"status": "ok", "session": {key: value for key, value in meta.items() if not key.startswith('_')}}, ensure_ascii=False)

    async def _rpc_sessionArchiveRestore(self, session_id: str, expected_revision: int, request_id: str) -> str:
        self._require_session_access(session_id)
        self._window_guard(session_id)
        renewal_id(self._current_owner_id(), session_id, request_id)  # 同样严格校验回执 ID。
        if type(expected_revision) is not int or expected_revision < 0:
            raise ValueError("归档版本无效")
        locks = self.__dict__.setdefault("_session_renew_locks", {})
        async with locks.setdefault(session_id, asyncio.Lock()):
            if (self._session_store.get_meta(session_id) or {}).get("isTrashed"):
                raise ValueError("请先从回收站恢复会话")
            result = await self._commit_archive_confirmed(session_id, archived=False,
                                                           expected_revision=expected_revision, request_id=request_id)
            if result['status'] == 'ok':
                self._publish_archive(session_id)
            return json.dumps({**result, "session": json.loads(self._rpc_sessionArchiveStatus(session_id))["session"]}, ensure_ascii=False)

    def _renewal_existing(self, session_id: str, request_id: str) -> Session | None:
        owner = self._current_owner_id()
        sid = renewal_id(owner, session_id, request_id)
        candidate = self._session_store.load(sid)
        if candidate and (candidate.owner_id != owner or candidate.history_source_id != session_id
                          or candidate.history_request_id != request_id):
            raise ValueError("新会话回执不匹配")
        return candidate

    async def _rpc_sessionRenew(self, session_id: str, request_id: str) -> str:
        self._require_session_access(session_id)
        self._require_agent_execution_enabled()
        self._window_guard(session_id)
        sid = renewal_id(self._current_owner_id(), session_id, request_id)
        # 同源提交串行化；响应丢失后相同 requestId 只返回已保存的新 Session。
        locks = self.__dict__.setdefault("_session_renew_locks", {})
        lock = locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            existing = self._renewal_existing(session_id, request_id)
            if existing:
                self._session_store.update_meta(existing)
                await self._finish_renewal_archive(session_id, existing)
                await asyncio.to_thread(self._session_store._save_index_sync)
                if existing.id not in self._active_sessions:
                    self._active_sessions[existing.id] = existing
                    self._emit_session_updated({"type": "session_created", "sessionId": existing.id,
                                                "summary": existing.meta_dict()})
                return json.dumps({"status": "succeeded", "session": existing.meta_dict()}, ensure_ascii=False)
            source = self._active_sessions.get(session_id) or self._session_store.load(session_id)
            if not source:
                raise ValueError("原会话不存在")
            if (self._session_store.get_meta(session_id) or {}).get("isTrashed"):
                raise ValueError("请先从回收站恢复会话")
            if (self._session_store.get_meta(session_id) or {}).get("isArchived"):
                return json.dumps({"status": "error", "message": "此会话已归档，请先恢复归档或切换到新会话。"}, ensure_ascii=False)
            if source.session_type != "normal" or source.relation_kind or source.workspace_id:
                return json.dumps({"status": "error", "message": "此入口用于普通对话；LOOP 和协作工作区请使用各自的新建入口。"}, ensure_ascii=False)
            busy = self._session_destroy_busy_reason(session_id)
            if busy or self._has_native_session_activity(session_id):
                return json.dumps({"status": "error", "message": busy or "执行尚未确认结束，请结束后再开启新会话。"}, ensure_ascii=False)
            if not any(item.id == source.backend_id for item in self._backend_configs):
                return json.dumps({"status": "error", "message": "原会话的 Backend 已不可用，请先调整模型设置。"}, ensure_ascii=False)
            candidate = fresh_session(source, sid, request_id, self._session_store.get_meta(session_id) or {})
            # 先完整落盘，再发布/切换。保存排在旧会话尚未完成的普通写入之后。
            await self._session_store.save_confirmed(candidate)
            await self._finish_renewal_archive(session_id, candidate)
            self._active_sessions[candidate.id] = candidate
            self._emit_session_updated({"type": "session_created", "sessionId": candidate.id,
                                        "summary": candidate.meta_dict()})
            return json.dumps({"status": "succeeded", "session": candidate.meta_dict()}, ensure_ascii=False)

    def _rpc_sessionRenewStatus(self, session_id: str, request_id: str) -> str:
        self._require_session_access(session_id)
        existing = self._renewal_existing(session_id, request_id)
        if not existing:
            lock = getattr(self, "_session_renew_locks", {}).get(session_id)
            return json.dumps({"status": "pending" if lock and lock.locked() else "not_found"})
        # 只读核对落盘的索引，不能把半完成写入当成可切换的成功。
        try:
            index = json.loads(self._session_store._index_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            index = []
        indexed = any(row.get("id") == existing.id and (not existing.history_archive_required or row.get("historyArchiveCompleted")) for row in index)
        lock = getattr(self, "_session_renew_locks", {}).get(session_id)
        return json.dumps({"status": "succeeded" if indexed else "pending" if lock and lock.locked() else "incomplete",
                           **({"session": existing.meta_dict()} if indexed else {})}, ensure_ascii=False)

    def _rpc_sessionHistory(self, session_id: str, offset: int = 0, limit: int = 30) -> str:
        self._require_session_access(session_id)
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 50:
            raise ValueError("历史分页参数无效")
        current = self._session_store.get_meta(session_id) or {}
        root = current.get("historyRootId") or session_id
        rows = [row for row in self._filter_sessions_for_current_owner(self._session_store.list())
                if not row.get("isTrashed") and (row["id"] == root or row.get("historyRootId") == root)]
        # 使用创建/换会话时间，回看和重命名不会改变时间轴顺序。
        rows.sort(key=lambda row: (row.get("createdAt", 0), row["id"]), reverse=True)
        end = offset + limit
        return json.dumps({"status": "ok", "items": rows[offset:end],
                           "nextOffset": end if end < len(rows) else None}, ensure_ascii=False)

    def _rpc_sessionNativeLogLocation(self, session_id: str) -> str:
        self._require_session_access(session_id)
        # 只按需返回当前位置，不启动模型、不恢复线程、不读取整份日志。
        meta = self._session_store.get_meta(session_id) or {}
        config = next((item for item in self._backend_configs if item.id == meta.get("backendId")), None)
        if not config or config.type.value != "deepseek-harness":
            return json.dumps({"status": "unsupported"})
        layout = HarnessLayout.for_session(owner=self._current_owner_id(), executor="local",
                                            backend=config.id, session=session_id)
        native_id = meta.get("agentSessionId")
        binding = layout.root / "session.json"
        reject_links(binding)
        if binding.is_file() and binding.stat().st_size <= 8192:
            native_id = json.loads(binding.read_text(encoding="utf-8")).get("nativeId")
        return json.dumps({"status": "ok", "nativeId": native_id,
                           "exists": (layout.home / "sessions").is_dir(),
                           "sessionsPath": str(layout.home / "sessions"), "bindingPath": str(binding),
                           "archivedBindingsPath": str(layout.root / "bindings"),
                           "backendLogPath": str(paths.log_file())}, ensure_ascii=False)
