"""全局通知 RPC：摘要恢复与导航，不执行任何原业务操作。"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

from .notification_store import NotificationStore
from .session_collaboration_store import CollaborationScope


class NotificationBridge:
    def _notification_attach(self, store: Any) -> None:
        if not callable(getattr(self, '_send_to_owner', None)):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        def changed(scope: CollaborationScope) -> None:
            if loop.is_closed():
                return
            async def send() -> None:
                try:
                    await self._send_to_owner(scope.owner, {'event': 'notificationUpdated', 'data': json.dumps({'changed': True})})
                except Exception:
                    logging.exception('通知推送失败，重连时读取摘要')
            loop.call_soon_threadsafe(lambda: asyncio.create_task(send()))
        store.notification_callback = changed

    def _notification_scope(self) -> CollaborationScope:
        return CollaborationScope(self._current_owner_id(), self._loop_environment_executor())

    def _notifications(self) -> NotificationStore:
        return NotificationStore(self._collaboration_store())

    def _notification_sessions(self) -> list[str]:
        owner = self._current_owner_id()
        return [row['id'] for row in self._session_store.list() if str(row.get('ownerId') or 'local') == owner]

    def _notification_changed(self, scope: CollaborationScope) -> None:
        callback = getattr(self._collaboration_store(), 'notification_callback', None)
        if callback:
            callback(scope)

    def _notification_kit(self, state: Any, *, force: bool = False) -> bool:
        """只能在 Kit 原文件成功保存之后调用；失败不改变原运行。"""
        try:
            scope = self._collaboration_scope(state.session_id)
            store = self._notifications()
            titles = {kit.id: kit.title for kit in state.kits}
            changed = False
            if not hasattr(self, '_notification_kit_versions'):
                self._notification_kit_versions: dict[tuple, tuple] = {}
            for run in state.runs:
                step = run.steps[run.current_step] if 0 <= run.current_step < len(run.steps) else None
                key = (scope.owner, scope.executor, state.session_id, run.id)
                signature = (run.notification_revision, titles.get(run.kit_id, ''), run.status, step.id if step else '')
                if not force and self._notification_kit_versions.get(key) == signature:
                    continue
                changed = store.project(scope, 'kit', {'id': run.id, 'sessionId': state.session_id,
                    'status': run.status, 'stepId': step.id if step else '', 'title': titles.get(run.kit_id, 'Kit 运行')},
                    run.notification_revision) or changed
                self._notification_kit_versions[key] = signature
                if len(self._notification_kit_versions) > 10000:
                    self._notification_kit_versions.pop(next(iter(self._notification_kit_versions)))
            if changed:
                self._notification_changed(scope)
            return True
        except Exception:
            self._notification_projection_gap = True
            logging.exception('Kit 已保存，通知投影待恢复')
            return False

    def _notification_permission(self, session: str, request: str, status: str) -> None:
        try:
            scope = self._collaboration_scope(session)
            if self._notifications().project(scope, 'permission', {'id': request, 'sessionId': session, 'status': status},
                                              1 if status == 'pending' else 2):
                self._notification_changed(scope)
        except Exception:
            logging.exception('权限通知投影待恢复')

    def _notification_recovery(self, restart: bool = False) -> str:
        scope = self._notification_scope()
        key = (scope.owner, scope.executor)
        if not hasattr(self, '_notification_recoveries'):
            self._notification_recoveries: dict[tuple[str, str], dict] = {}
        saved = self._notification_recoveries.get(key)
        if saved and not saved['task'].done():
            return 'recovering'
        if saved and not restart and not getattr(self, '_notification_projection_gap', False):
            return saved['coverage']
        self._notification_projection_gap = False
        state: dict[str, Any] = {'coverage': 'recovering'}
        self._notification_recoveries[key] = state

        async def recover() -> None:
            store = self._notifications()
            partial = False
            try:
                after = store.checkpoint(scope, 'records')
                more = True
                while more:
                    after, more = await asyncio.to_thread(store.recover_records, scope, after)
                    await asyncio.to_thread(store.checkpoint, scope, 'records', after)
                    await asyncio.sleep(0)
                # 只枚举文件元数据；逐个已变化文件在线程读取，不调用全量 Kit 状态 RPC。
                kit_store = getattr(self, '_kit_store', None)
                allowed = set(self._notification_sessions())
                kit_files: set[str] | None = None
                if kit_store is not None:
                    files = await asyncio.to_thread(lambda: sorted(kit_store._dir.glob('*.json')))
                    kit_files = {path.stem for path in files}
                    for offset in range(0, len(files), 20):
                        for path in files[offset:offset + 20]:
                            if path.stem not in allowed:
                                continue
                            try:
                                stat = await asyncio.to_thread(path.stat)
                                version = f'{stat.st_mtime_ns}:{stat.st_size}'
                                checkpoint = f'kit:{path.stem}'
                                if await asyncio.to_thread(store.checkpoint, scope, checkpoint) == version:
                                    continue
                                value = await asyncio.to_thread(kit_store.load, path.stem)
                                if value is None:
                                    partial = True
                                    continue
                                if not self._notification_kit(value, force=True):
                                    partial = True
                                    continue
                                await asyncio.to_thread(store.checkpoint, scope, checkpoint, version)
                            except (OSError, ValueError):
                                partial = True
                        await asyncio.sleep(0)
                # 重启后没有原生等待的旧提醒只标未知/中断，不重建原等待。
                after_id = ''
                while True:
                    def batch() -> list:
                        with store.store._connection() as db:
                            return db.execute('SELECT id,body,source_revision FROM notifications WHERE owner=? AND executor=? AND id>? ORDER BY id LIMIT 20', (*key, after_id)).fetchall()
                    pending = await asyncio.to_thread(batch)
                    if not pending:
                        break
                    for nid, body, revision in pending:
                        row = json.loads(body)
                        if row['sessionId'] not in allowed:
                            continue
                        kind = row['sourceKind']
                        if kind in {'merge', 'interaction'}:
                            source = await asyncio.to_thread(store.store.read, scope, kind, row['sourceId'])
                            if source is None:
                                row.update(state='unavailable', category='result', requiresAction=False, label='原记录不可用')
                                from .notification_store import upsert
                                with store.store._connection() as db:
                                    upsert(db, scope, row, revision)
                                continue
                        if kind == 'kit' and kit_files is not None and row['sessionId'] not in kit_files:
                            store.project(scope, kind, {'id': row['sourceId'], 'sessionId': row['sessionId'], 'title': row['title'], 'status': 'unavailable'}, revision)
                        if kind == 'merge' and row['state'] == 'running':
                            if self._merge_job_key(scope, row['sourceId']) not in self._merge_repair_jobs():
                                source['repair'] = {**(source.get('repair') or {}), 'status': 'unknown'}
                                store.project(scope, kind, source, revision)
                        if kind not in {'interaction', 'permission'} or row['state'] not in {'pending', 'responding'}:
                            continue
                        registry = getattr(self, '_user_interaction_registry', None)
                        live = set(getattr(registry, 'pending', {})) | set(getattr(registry, 'registering', set())) | set(getattr(registry, 'delivering', set()))
                        active = (row['sourceId'] in live if kind == 'interaction' else
                                  getattr(self, '_permission_gate_ids', {}).get(row['sessionId']) == row['sourceId'])
                        if not active:
                            store.project(scope, kind, {'id': row['sourceId'], 'sessionId': row['sessionId'], 'title': row['title'],
                                'status': 'unknown' if row['state'] == 'responding' else 'interrupted'}, revision)
                    after_id = pending[-1][0]
                    await asyncio.sleep(0)
            except Exception:
                partial = True
                logging.exception('通知摘要恢复未完成')
            finally:
                state['coverage'] = 'partial' if partial else 'ready'
                self._notification_projection_gap = False
                self._notification_changed(scope)
        state['task'] = asyncio.create_task(recover())
        return 'recovering'

    def _rpc_notificationCapabilities(self) -> str:
        self._declare_interaction_client(1)
        return json.dumps({'version': 1, 'sessionFilter': True, 'coverage': self._notification_recovery()})

    def _visible_notification_sessions(self, inventory: set[str], visible_sessions: list[str]) -> set[str]:
        if not isinstance(visible_sessions, list) or not all(isinstance(sid, str) for sid in visible_sessions):
            raise ValueError('通知会话范围无效')
        return inventory.intersection(visible_sessions)

    async def _rpc_notificationList(self, category: str = 'action', cursor: str = '', limit: int = 30,
                                    refresh: bool = False, visible_sessions: list[str] | None = None) -> str:
        scope = self._notification_scope()
        coverage = self._notification_recovery(restart=refresh)
        inventory = set(self._notification_sessions())
        # 窗口可见范围只缩小本次分页和计数，不改变通知记录或 Session 访问权限。
        allowed = inventory if visible_sessions is None else self._visible_notification_sessions(inventory, visible_sessions)
        result = await asyncio.to_thread(self._notifications().list, scope, sorted(allowed), category, cursor, limit)
        titles = {row['id']: str(row.get('title') or '')[:160] for row in self._session_store.list() if row['id'] in allowed}
        for row in result['items']:
            row['sessionTitle'] = titles.get(row['sessionId'], '')
            if row['sourceKind'] == 'merge' and row.get('timing'):
                timing = row['timing']
                elapsed = self._repair_elapsed(scope, row['sourceId'], timing)
                owned = self._merge_job_key(scope, row['sourceId']) in self._merge_repair_jobs()
                if owned and elapsed is not None and not timing.get('endedAt'):
                    timing.update(elapsedMs=elapsed, lastObservedAt=time.time(), timingState='live')
                else:
                    timing['timingState'] = 'finished' if timing.get('endedAt') and timing.get('durationMs') is not None else 'unknown'
        if scope != self._notification_scope() or inventory != set(self._notification_sessions()):
            raise PermissionError('通知范围已变化，请重新读取')
        return json.dumps({**result, 'coverage': coverage}, ensure_ascii=False)

    async def _rpc_notificationMarkAllRead(self, read_through: str, visible_sessions: list[str]) -> str:
        scope = self._notification_scope()
        inventory = set(self._notification_sessions())
        allowed = self._visible_notification_sessions(inventory, visible_sessions)
        await asyncio.to_thread(self._notifications().mark_all_read, scope, sorted(allowed), read_through)
        if scope != self._notification_scope() or inventory != set(self._notification_sessions()):
            raise PermissionError('通知范围已变化')
        self._notification_changed(scope)
        return json.dumps({'status': 'ok'})

    async def _rpc_notificationMarkRead(self, items_json: str) -> str:
        scope = self._notification_scope()
        allowed = self._notification_sessions()
        items = json.loads(items_json)
        await asyncio.to_thread(self._notifications().mark_read, scope, allowed, items)
        if scope != self._notification_scope() or set(allowed) != set(self._notification_sessions()):
            raise PermissionError('通知范围已变化')
        self._notification_changed(scope)
        return json.dumps({'status': 'ok'})
