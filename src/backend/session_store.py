"""
SessionStore: Manages session persistence as JSON files.

Sessions stored in ~/.agent-with-u/sessions/<id>.json
Index kept in ~/.agent-with-u/sessions/index.json for fast listing.

★ Optimizations:
- Batch index saves (debounced) to reduce I/O
- Session file writes are still synchronous for data safety
"""

from __future__ import annotations

import json
import copy
import os
import sys
import time
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Optional

from ..types import (
    Session, ChatMessage, ImageAttachment, TextAttachment, ThinkingBlock, ToolCallInfo,
    normalize_session_view_mode,
)
from . import paths
from .codex_reasoning import normalize_service_tier


class SessionStore:
    def __init__(self):
        self._dir = paths.sub("sessions")
        self._dir.mkdir(parents=True, exist_ok=True)
        self._index_path = self._dir / "index.json"
        self._index: dict[str, dict] = {}
        # ★ Debounced index save
        self._index_dirty = False
        self._index_save_timer: Optional[threading.Timer] = None
        self._lock = threading.Lock()
        self._index_write_lock = threading.Lock()
        self._load_index()

        # ★ Worker thread for async file I/O
        self._io_queue: list[tuple[Callable, tuple]] = []
        self._io_ready = threading.Condition()
        self._io_closed = False
        self._io_thread = threading.Thread(target=self._io_loop, daemon=True)
        self._io_thread.start()

    def _io_loop(self) -> None:
        while True:
            with self._io_ready:
                self._io_ready.wait_for(lambda: self._io_queue or self._io_closed)
                if not self._io_queue:
                    return
                work_items, self._io_queue = self._io_queue, []
            for func, args in work_items:
                try:
                    func(*args)
                except Exception as exc:
                    print(f"IO thread error: {exc}", file=sys.stderr)

    def _queue_io_operation(self, func: Callable, *args: object, publish: Optional[Session] = None) -> None:
        with self._io_ready:
            if self._io_closed:
                raise RuntimeError("会话存储写入队列已关闭")
            if publish is not None:
                self.update_meta(publish)
            self._io_queue.append((func, args))
            self._io_ready.notify()

    def close(self) -> None:
        """停止接收异步写入，排空已接收的工作并保存最后一份索引。"""
        with self._io_ready:
            self._io_closed = True
            self._io_ready.notify()
        self._io_thread.join()
        with self._lock:
            timer = self._index_save_timer
        if timer:
            timer.cancel()
            timer.join()
        if self._index_dirty:
            self._save_index_sync()

    def _load_index(self):
        if self._index_path.exists():
            try:
                data = json.loads(self._index_path.read_text(encoding="utf-8"))
                with self._lock:
                    self._index = {item["id"]: item for item in data}
            except Exception:
                with self._lock:
                    self._index = {}

    def _save_index_sync(self):
        """Synchronously save index (used on shutdown)."""
        # 写线程单独排序；获取写锁后再冻结最新索引，避免旧 timer 覆盖新提交。
        # 内存锁不覆盖序列化、fsync 或 replace，转交镜像/轻量查询不等慢磁盘。
        with self._index_write_lock:
            with self._lock:
                snapshot = copy.deepcopy(self._index)
                self._index_dirty = True
            entries = sorted(snapshot.values(), key=lambda x: x.get("updatedAt", 0), reverse=True)
            self._atomic_write_text(self._index_path, json.dumps(entries, ensure_ascii=False, indent=2))
            with self._lock:
                # 写入期间的新值仍待后续 timer/flush 保存，不能错误清除 dirty。
                self._index_dirty = self._index != snapshot

    def _save_index_debounced(self):
        """Schedule index save with 500ms debounce to reduce I/O."""
        with self._lock:
            # Cancel pending save
            if self._index_save_timer:
                self._index_save_timer.cancel()
            # Schedule new save
            self._index_save_timer = threading.Timer(0.5, self._save_index_sync)
            self._index_save_timer.start()
            self._index_dirty = True

    def _session_path(self, sid: str) -> Path:
        return self._dir / f"{sid}.json"

    def backend_switch_state(self, sid: str) -> dict:
        path = self._session_path(sid).with_suffix('.backend-switch')
        try:
            return json.loads(path.read_text(encoding='utf-8'))
        except FileNotFoundError:
            return {}

    def commit_backend_switch(self, sid: str, state: dict) -> None:
        self._atomic_write_text(self._session_path(sid).with_suffix('.backend-switch'),
                                json.dumps(state, ensure_ascii=False))

    def list(self) -> list[dict]:
        with self._lock:
            # 返回副本，避免调用方排序/合并时意外改写内存索引。
            snapshot = [{key: value for key, value in item.items() if not key.startswith("_")}
                        for item in self._index.values()]
        return sorted(snapshot, key=lambda x: x.get("updatedAt", 0), reverse=True)

    def get_meta(self, sid: str) -> Optional[dict]:
        """从内存索引读取轻量元数据；不解析可能很大的 session 正文文件。"""
        with self._lock:
            item = self._index.get(sid)
            return dict(item) if item else None

    @staticmethod
    def _atomic_write_text(path: Path, text: str) -> None:
        """Write beside the target and replace it so a crash cannot leave half JSON."""
        import tempfile

        fd, temp_name = tempfile.mkstemp(
            prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent),
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_name, path)
        finally:
            try:
                os.unlink(temp_name)
            except OSError:
                pass

    def reassign_legacy_sessions(
        self, session_ids: list[str], target_owner_id: str,
    ) -> dict:
        """Atomically claim selected legacy/local Sessions for one stable user.

        Only Sessions whose current owner is ``local`` / ``legacy`` (including
        files written before ``ownerId`` existed) are eligible. A full archive is
        written before any mutation.  On an error, both bodies and index are
        restored from the in-memory originals before the exception escapes.
        """
        target = str(target_owner_id or "").strip()
        if not target or target in {"local", "legacy"}:
            raise ValueError("A managed Relay userId is required")
        selected = list(dict.fromkeys(
            str(session_id or "").strip() for session_id in session_ids
            if str(session_id or "").strip()
        ))
        if not selected:
            return {"count": 0, "sessionIds": [], "backupPath": ""}

        # Flush the current authoritative index before creating the recovery
        # archive. Session bodies themselves are always written atomically.
        self._save_index_sync()
        with self._lock:
            index_snapshot = {
                sid: dict(meta) for sid, meta in self._index.items()
            }

        original_text: dict[str, str] = {}
        updated_text: dict[str, str] = {}
        for sid in selected:
            meta = index_snapshot.get(sid)
            if meta is None or str(meta.get("ownerId") or "local") not in {"local", "legacy"}:
                raise ValueError(f"Session is no longer eligible: {sid}")
            path = self._session_path(sid)
            if not path.exists():
                raise ValueError(f"Session file is missing: {sid}")
            raw = path.read_text(encoding="utf-8")
            data = json.loads(raw)
            if str(data.get("ownerId") or "local") not in {"local", "legacy"}:
                raise ValueError(f"Session owner changed on disk: {sid}")
            data["ownerId"] = target
            original_text[sid] = raw
            updated_text[sid] = json.dumps(data, ensure_ascii=False, indent=2)

        backup_dir = paths.sub("backups")
        backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup_path = backup_dir / f"sessions-before-owner-claim-{stamp}-{time.time_ns() % 1_000_000:06d}.tar.gz"
        if not self.export_all(str(backup_path)):
            raise OSError("Could not create the pre-migration Session backup")

        try:
            for sid, payload in updated_text.items():
                self._atomic_write_text(self._session_path(sid), payload)
            with self._lock:
                # Revalidate the in-memory index immediately before commit.
                for sid in selected:
                    current = self._index.get(sid)
                    if current is None or str(current.get("ownerId") or "local") not in {"local", "legacy"}:
                        raise ValueError(f"Session changed during migration: {sid}")
                for sid in selected:
                    self._index[sid] = {**self._index[sid], "ownerId": target}
            self._save_index_sync()
        except Exception:
            for sid, payload in original_text.items():
                try:
                    self._atomic_write_text(self._session_path(sid), payload)
                except Exception:
                    pass
            with self._lock:
                self._index = index_snapshot
            self._save_index_sync()
            raise

        return {
            "count": len(selected),
            "sessionIds": selected,
            "backupPath": str(backup_path),
        }

    def update_meta(self, session: Session) -> None:
        """立即更新会话列表使用的内存索引，不等待后台磁盘 I/O。"""
        meta = session.meta_dict()
        with self._lock:
            current = self._index.get(session.id, {})
            if (current.get('handoffSelectedAt') or 0) > (meta.get('handoffSelectedAt') or 0):
                for key in ('handoffSelectedAt', 'handoffIncomingId', 'handoffIncomingTitle'):
                    meta[key] = current.get(key)
            # 收藏只有专用提交入口能推进版本；旧正文对象与后台保存不能回滚它。
            if current.get("favoriteRevision", 0) > 0:
                for key in ("pinned", "favoriteRevision", "_favoriteReceipt"):
                    if key in current:
                        meta[key] = copy.deepcopy(current[key])
                session.pinned = bool(current.get("pinned"))
                session.favorite_revision = current["favoriteRevision"]
            if current.get("privacyRevision", 0) > 0:
                for key in ("isPrivate", "privacyRevision", "_privacyReceipt"):
                    if key in current:
                        meta[key] = copy.deepcopy(current[key])
                session.is_private = bool(current.get("isPrivate"))
                session.privacy_revision = current["privacyRevision"]
            if current.get("archiveRevision", 0) > 0:
                for key in ("isArchived", "archiveRevision", "archivedAt", "_archiveReceipt"):
                    if key in current:
                        meta[key] = copy.deepcopy(current[key])
                session.is_archived = bool(current.get("isArchived"))
                session.archive_revision = current["archiveRevision"]
                session.archived_at = current.get("archivedAt", 0)
            if current.get("trashRevision", 0) > 0:
                for key in ("isTrashed", "trashRevision", "trashedAt", "_trashReceipts"):
                    if key in current:
                        meta[key] = copy.deepcopy(current[key])
                session.is_trashed = bool(current.get("isTrashed"))
                session.trash_revision = current["trashRevision"]
                session.trashed_at = current.get("trashedAt", 0)
            # 新会话落盘与来源归档是两个阶段；已确认的收尾不能被旧正文保存回滚。
            if current.get("historyArchiveCompleted"):
                meta["historyArchiveCompleted"] = True
                session.history_archive_completed = True
            self._index[session.id] = meta

    def commit_archive(self, sid: str, *, archived: bool, request_id: str,
                       expected_revision: Optional[int] = None, renewal_id: str = "") -> dict:
        """只提交归档元数据；续建时在同一次原子索引写入中确认新会话回执。"""
        with self._index_write_lock:
            with self._lock:
                current = copy.deepcopy(self._index.get(sid))
                if current is None:
                    raise ValueError("会话不存在")
                revision = current.get("archiveRevision", 0)
                signature = [archived, expected_revision, renewal_id]
                receipt = current.get("_archiveReceipt") or {}
                if receipt.get("requestId") == request_id:
                    if receipt.get("signature") != signature:
                        raise ValueError("requestId 参数不一致")
                    return {"status": "ok"}
                if expected_revision is not None and expected_revision != revision:
                    return {"status": "conflict", "message": "归档状态已变化，请核对当前状态"}
                fields = {"isArchived": archived, "archiveRevision": revision + 1,
                          "archivedAt": time.time() if archived else 0,
                          "_archiveReceipt": {"requestId": request_id, "signature": signature}}
                snapshot = copy.deepcopy(self._index)
                snapshot[sid].update(fields)
                if renewal_id:
                    candidate = snapshot.get(renewal_id)
                    if not archived or not candidate or candidate.get("historySourceId") != sid:
                        raise ValueError("新会话与来源不匹配")
                    candidate["historyArchiveCompleted"] = True
            entries = sorted(snapshot.values(), key=lambda x: x.get("updatedAt", 0), reverse=True)
            self._atomic_write_text(self._index_path, json.dumps(entries, ensure_ascii=False, indent=2))
            with self._lock:
                if sid in self._index:
                    self._index[sid].update(fields)
                if renewal_id in self._index:
                    self._index[renewal_id]["historyArchiveCompleted"] = True
                self._index_dirty = self._index != snapshot
            return {"status": "ok"}

    def commit_trash(self, sid: str, *, trashed: bool, expected_revision: int, request_id: str) -> dict:
        """回收只改索引，保留正文和全部 sidecar；旧请求不能再次删除已恢复的会话。"""
        with self._index_write_lock:
            with self._lock:
                current = copy.deepcopy(self._index.get(sid))
                if current is None:
                    raise ValueError("会话不存在")
                signature = [trashed, expected_revision]
                receipts = current.get("_trashReceipts", {})
                if request_id in receipts:
                    if receipts[request_id] != signature:
                        raise ValueError("requestId 参数不一致")
                    return {"status": "ok", "replayed": True}
                if expected_revision != current.get("trashRevision", 0):
                    return {"status": "conflict", "message": "回收站状态已变化，请核对后重试"}
                receipts[request_id] = signature
                fields = {"isTrashed": trashed, "trashRevision": expected_revision + 1,
                          "trashedAt": time.time() if trashed else 0,
                          "_trashReceipts": dict(list(receipts.items())[-64:])}
                snapshot = copy.deepcopy(self._index)
                snapshot[sid].update(fields)
            entries = sorted(snapshot.values(), key=lambda x: x.get("updatedAt", 0), reverse=True)
            self._atomic_write_text(self._index_path, json.dumps(entries, ensure_ascii=False, indent=2))
            with self._lock:
                self._index[sid].update(fields)
                self._index_dirty = self._index != snapshot
            return {"status": "ok"}

    def favorite_state(self, sid: str) -> dict:
        meta = self.get_meta(sid)
        if meta is None:
            return {"status": "not_found", "protocolVersion": 1}
        receipt = meta.get("_favoriteReceipt") or {}
        return {"status": "ok", "protocolVersion": 1,
                "pinned": bool(meta.get("pinned")),
                "favoriteRevision": meta.get("favoriteRevision", 0),
                "lastRequestId": receipt.get("requestId", "")}

    def privacy_state(self, sid: str) -> dict:
        meta = self.get_meta(sid)
        if meta is None:
            return {"status": "not_found", "protocolVersion": 1}
        receipt = meta.get("_privacyReceipt") or {}
        return {"status": "ok", "protocolVersion": 1,
                "isPrivate": bool(meta.get("isPrivate")),
                "privacyRevision": meta.get("privacyRevision", 0),
                "lastRequestId": receipt.get("requestId", "")}

    def commit_appearance(
        self, sid: str, patch: dict, *, expected_revision: Optional[int] = None,
        request_id: str = "",
    ) -> dict:
        """收藏/私密独立字段级 CAS；先提交磁盘，再发布内存。失败无未确认值供 timer 重放。"""
        private = "isPrivate" in patch
        field = "isPrivate" if private else "pinned"
        revision_field = "privacyRevision" if private else "favoriteRevision"
        receipt_field = "_privacyReceipt" if private else "_favoriteReceipt"
        with self._index_write_lock:
            with self._lock:
                current = copy.deepcopy(self._index.get(sid))
                if current is None:
                    return {"status": "not_found", "protocolVersion": 1}
                revision = current.get(revision_field, 0)
                receipt = current.get(receipt_field) or {}
                signature = {field: patch.get(field), "expectedRevision": expected_revision}
                if request_id and receipt.get("requestId") == request_id:
                    if receipt.get("signature") != signature:
                        return {"status": "error", "message": "requestId 参数不一致"}
                    return {"status": "ok", "protocolVersion": 1, field: bool(current.get(field)),
                            revision_field: revision, "lastRequestId": request_id}
                if expected_revision is not None and revision != expected_revision:
                    return {"status": "conflict", "protocolVersion": 1,
                            field: bool(current.get(field)), revision_field: revision}
                fields = dict(patch)
                if field in patch:
                    # 首次显式提交也建立保护版本，随后相同值不推进。
                    fields[revision_field] = revision + int(revision == 0 or patch[field] != bool(current.get(field)))
                    fields[receipt_field] = ({"requestId": request_id, "signature": signature} if request_id else {})
                candidate = {**current, **fields}
                snapshot = copy.deepcopy(self._index)
                snapshot[sid] = candidate
            entries = sorted(snapshot.values(), key=lambda x: x.get("updatedAt", 0), reverse=True)
            self._atomic_write_text(self._index_path, json.dumps(entries, ensure_ascii=False, indent=2))
            with self._lock:
                # 写盘期间其它字段可更新；只安装本次字段，不用整个旧快照回填。
                latest = self._index.get(sid)
                if latest is not None:
                    latest.update(fields)
                self._index_dirty = self._index != snapshot
            return {"status": "ok", "protocolVersion": 1,
                    "pinned": bool(candidate.get("pinned")),
                    "sidebarColor": candidate.get("sidebarColor", ""),
                    "favoriteRevision": candidate.get("favoriteRevision", 0),
                    "isPrivate": bool(candidate.get("isPrivate")),
                    "privacyRevision": candidate.get("privacyRevision", 0), "lastRequestId": request_id}

    def save_meta(
        self,
        session: Session,
        *,
        touch_updated: bool = True,
        immediate: bool = False,
    ) -> None:
        """只持久化 index 摘要，不重写可能很大的消息正文文件。

        侧栏收藏/底色不应把会话伪装成“刚完成一次对话”，因此这类调用会
        touch_updated=False；用户点击后又希望立刻跨重启可靠，使用 immediate=True。
        """
        if touch_updated:
            session.updated_at = time.time()
        self.update_meta(session)
        if immediate:
            self._save_index_sync()
        else:
            self._save_index_debounced()

    def load(self, sid: str) -> Optional[Session]:
        path = self._session_path(sid)
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            # sidebar 元数据可独立于巨型 Session 正文落盘；索引是其权威来源。
            # 这样收藏/换色不会为了一次轻量操作重新序列化全部历史消息。
            meta = {}
            if hasattr(self, "_lock"):
                meta = self.get_meta(sid) or {}
            messages = []
            for m in data.get("messages", []):
                images = None
                if m.get("images"):
                    _valid_keys = {"id", "base64", "mime_type", "size", "width", "height", "file_path"}
                    images = [
                        ImageAttachment(**{k: v for k, v in img.items() if k in _valid_keys})
                        for img in m["images"]
                    ]
                text_attachments = None
                if m.get("textAttachments"):
                    _text_keys = {"id", "name", "content", "size", "source"}
                    text_attachments = [
                        TextAttachment(**{k: v for k, v in item.items() if k in _text_keys})
                        for item in m["textAttachments"]
                        if isinstance(item, dict)
                    ]
                tool_calls = None
                if m.get("toolCalls"):
                    tool_calls = [ToolCallInfo(**tc) for tc in m["toolCalls"]]
                thinking_blocks = None
                if m.get("thinkingBlocks"):
                    thinking_blocks = [
                        ThinkingBlock(content=str(block.get("content") or ""))
                        for block in m["thinkingBlocks"]
                        if isinstance(block, dict)
                    ]
                message = ChatMessage(
                    id=m["id"],
                    role=m["role"],
                    workflow_ref=m.get('workflowRef') if isinstance(m.get('workflowRef'), dict) else None,
                    schedule_ref=m.get('scheduleRef') if isinstance(m.get('scheduleRef'), dict) else None,
                    image_request_id=m.get("imageRequestId") if isinstance(m.get("imageRequestId"), str) else None,
                    content=m["content"],
                    timestamp=m.get("timestamp", 0),
                    images=images,
                    text_attachments=text_attachments,
                    backend_id=m.get("backendId"),
                    usage=m.get("usage"),
                    tool_calls=tool_calls,
                    thinking_blocks=thinking_blocks,
                    error=m.get("error") if isinstance(m.get("error"), str) else None,
                    streaming=False,
                    delivery_mode=(
                        m.get("deliveryMode")
                        if m.get("deliveryMode") in {"steer", "redirect"}
                        else None
                    ),
                )
                # 旧版本会把中断/异常轮次保存成完全空的 Assistant。加载时迁移掉，
                # 避免它们继续参与历史、分页和模型上下文；工具型/思考型回复保留。
                if message.role == "assistant" and not message.has_visible_payload():
                    continue
                messages.append(message)
            session = Session(
                id=data["id"],
                title=data["title"],
                created_at=data["createdAt"],
                updated_at=data["updatedAt"],
                messages=messages,
                backend_id=data["backendId"],
                backend_handoff=dict(data.get('backendHandoff') or {}) if isinstance(data.get('backendHandoff'), dict) else {},
                owner_id=str(data.get("ownerId") or "local"),
                model_override=data.get("modelOverride"),
                reasoning_effort=data.get("reasoningEffort"),
                service_tier=normalize_service_tier(data.get("serviceTier")) or None,
                agent_session_id=data.get("agentSessionId"),
                harness_loop_agent_session_id=data.get("harnessLoopAgentSessionId"),
                codex_connection_mode=data.get("codexConnectionMode"),
                codex_remote_host=data.get("codexRemoteHost"),
                # 旧版 node 模式只允许选择既有 thread，可安全迁移为 attached。
                codex_thread_attached=bool(data.get(
                    "codexThreadAttached", data.get("codexConnectionMode") == "node",
                )),
                codex_sync_last_item_id=data.get("codexSyncLastItemId"),
                codex_sync_local_count=min(
                    len(messages), max(0, int(data.get("codexSyncLocalCount") or 0)),
                ),
                working_dir=data.get("workingDir"),
                auto_continue=data.get("autoContinue", True),
                max_continuations=data.get("maxContinuations", 10) if type(data.get("maxContinuations", 10)) is int and data.get("maxContinuations", 10) >= 0 else 10,
                skip_permissions=data.get("skipPermissions", True),
                # 沙盒功能已下线（UI 移除、支持不完善），一律关闭，忽略历史持久值。
                sandbox_enabled=False,
                constraints=data.get("constraints"),
                abilities=data.get("abilities"),
                session_type=data.get("sessionType", "normal"),
                view_mode=normalize_session_view_mode(meta.get("viewMode", data.get("viewMode"))),
                loop_execution_mode="aimein" if data.get("loopExecutionMode") == "aimein" else "loop",
                loop_control_mode=(
                    "manual" if data.get("loopControlMode") == "manual"
                    else "loop" if data.get("loopControlMode") == "loop"
                    else None
                ),
                pinned=bool(meta.get("pinned", data.get("pinned", False))),
                favorite_revision=int(meta.get("favoriteRevision", data.get("favoriteRevision", 0)) or 0),
                is_private=bool(meta.get("isPrivate", data.get("isPrivate", False))),
                privacy_revision=int(meta.get("privacyRevision", data.get("privacyRevision", 0)) or 0),
                is_archived=bool(meta.get("isArchived", data.get("isArchived", False))),
                is_trashed=bool(meta.get("isTrashed", data.get("isTrashed", False))),
                trash_revision=int(meta.get("trashRevision", data.get("trashRevision", 0)) or 0),
                trashed_at=float(meta.get("trashedAt", data.get("trashedAt", 0)) or 0),
                archive_revision=int(meta.get("archiveRevision", data.get("archiveRevision", 0)) or 0),
                archived_at=float(meta.get("archivedAt", data.get("archivedAt", 0)) or 0),
                sidebar_color=str(meta.get("sidebarColor", data.get("sidebarColor", "")) or ""),
                auto_commit=data.get("autoCommit", False),
                auto_commit_push=data.get("autoCommitPush", False),
                auto_commit_backend_id=data.get("autoCommitBackendId"),
                token_usage=dict(data.get("tokenUsage") or {}),
                history_compact_through=data.get("historyCompactThrough"),
                parent_session_id=data.get("parentSessionId"),
                relation_kind=data.get("relationKind"),
                project_group_id=data.get("projectGroupId"),
                role_id=data.get("roleId"),
                workspace_id=data.get("workspaceId"),
                followup_suggestions_enabled=data.get("followupSuggestionsEnabled") is True,
                history_root_id=data.get("historyRootId"),
                history_source_id=data.get("historySourceId"),
                history_request_id=data.get("historyRequestId"),
                history_archive_required=bool(data.get("historyArchiveRequired", False)),
                history_archive_completed=bool(meta.get("historyArchiveCompleted", data.get("historyArchiveCompleted", False))),
                followup_suggestions_config=dict(data.get("followupSuggestionsConfig") or {}) if isinstance(data.get("followupSuggestionsConfig"), dict) else {},
            )
            known_fields = session.to_dict().keys()
            session.backend_resume = self.backend_switch_state(sid).get('packet', {})
            session.persisted_extra = {key: value for key, value in data.items()
                                      if key not in known_fields}
            return session
        except Exception as e:
            print(f"Failed to load session {sid}: {e}")
            return None

    def save(self, session: Session, async_: bool = True):
        """Save session to disk. Default is async to avoid blocking UI.

        Args:
            session: Session to save
            async_: If True (default), queue I/O in background thread
        """
        session.updated_at = time.time()
        # 正文可以异步落盘，但列表摘要必须立即可见。否则紧随事件而来的
        # listSessions 会读到旧索引，把前端的乐观更新覆盖回去。
        if async_:
            self._queue_io_operation(self._save_sync_impl, session, publish=session)
        else:
            self.update_meta(session)
            self._save_sync_impl(session)

    async def save_confirmed(self, session: Session) -> None:
        """与普通异步保存同队列；等待实际写盘，不因等待者取消丢失结果。"""
        import asyncio
        loop = asyncio.get_running_loop()
        future = loop.create_future()
        def write() -> None:
            try:
                self._save_sync_impl(session)
            except Exception as exc:
                loop.call_soon_threadsafe(future.set_exception, exc)
            else:
                loop.call_soon_threadsafe(future.set_result, None)
        future.add_done_callback(lambda done: done.exception() if not done.cancelled() else None)
        self._queue_io_operation(write)
        await asyncio.shield(future)

    def _save_sync_impl(self, session: Session):
        """Actual save implementation - can be run in background thread."""
        path = self._session_path(session.id)

        # ★ Write session file (synchronous for data safety)
        self._atomic_write_text(path,
            json.dumps({**session.persisted_extra, **session.to_dict()}, ensure_ascii=False, indent=2),
        )

        # 写盘期间 session 仍可能产生新状态，再同步一次最新摘要。
        self.update_meta(session)

        # ★ Debounced index save (reduces I/O from 2 writes → 1 delayed write)
        self._save_index_debounced()

    def rename(self, sid: str, new_title: str) -> bool:
        """Rename a session title."""
        session = self.load(sid)
        if not session:
            return False
        session.title = new_title.strip()
        self.save(session, async_=False)
        return True

    def delete(self, sid: str) -> bool:
        path = self._session_path(sid)
        try:
            self._session_path(sid).with_suffix('.backend-switch').unlink(missing_ok=True)
            if path.exists():
                path.unlink()
            with self._lock:
                self._index.pop(sid, None)
            self._save_index_sync()
            return True
        except Exception:
            return False

    def export(self, sid: str, target_path: str) -> bool:
        session = self.load(sid)
        if not session:
            return False
        try:
            Path(target_path).write_text(
                json.dumps(session.to_dict(), ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            return True
        except Exception:
            return False

    def export_all(self, target_path: str) -> bool:
        """Export all sessions and index to a tar file."""
        import tarfile
        try:
            with tarfile.open(target_path, "w:gz") as tar:
                # Add all session files
                for session_file in self._dir.glob("*.json"):
                    if session_file.name != "index.json":
                        tar.add(session_file, arcname=f"sessions/{session_file.name}")
                        switch = session_file.with_suffix('.backend-switch')
                        if switch.is_file():
                            tar.add(switch, arcname=f"sessions/{switch.name}")
                # Add index file
                if self._index_path.exists():
                    tar.add(self._index_path, arcname="sessions/index.json")
            return True
        except Exception as e:
            print(f"Failed to export sessions: {e}")
            return False

    def import_all(self, source_path: str) -> bool:
        """Import sessions from a tar file, overwriting existing data."""
        import tarfile
        try:
            with tarfile.open(source_path, "r:gz") as tar:
                # Extract to temp directory first
                import tempfile
                with tempfile.TemporaryDirectory() as tmpdir:
                    tar.extractall(tmpdir)

                    # Copy session files
                    sessions_dir = Path(tmpdir) / "sessions"
                    if sessions_dir.exists():
                        # Copy individual session files
                        for session_file in sessions_dir.glob("*.json"):
                            if session_file.name != "index.json":
                                dest = self._dir / session_file.name
                                dest.write_text(session_file.read_text(encoding="utf-8"), encoding="utf-8")
                                switch = session_file.with_suffix('.backend-switch')
                                if switch.is_file():
                                    self._atomic_write_text(dest.with_suffix('.backend-switch'), switch.read_text(encoding='utf-8'))
                                else:
                                    dest.with_suffix('.backend-switch').unlink(missing_ok=True)

                        # Copy and merge index
                        index_src = sessions_dir / "index.json"
                        if index_src.exists():
                            # Load imported index
                            imported_data = json.loads(index_src.read_text(encoding="utf-8"))
                            imported_index = {item["id"]: item for item in imported_data}
                            # Merge: imported data overwrites existing
                            with self._lock:
                                self._index.update(imported_index)
                                self._index_dirty = True
                            self._save_index_sync()

                    # Reload index to sync with disk
                    self._load_index()
            return True
        except Exception as e:
            print(f"Failed to import sessions: {e}")
            return False
