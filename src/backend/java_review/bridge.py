"""Java 走查 RPC。按 Session 显式分析，既有报告与评论只从执行端证据库读取。"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import re
import sqlite3
import threading
import zlib

from ..engine_workbench import WorkbenchError, WorkspaceIdentity
from ..loop_control import ID_PATTERN
from .analyzer import analyze
from .compare import Row, compare, digest
from .freeze import AmbiguousMergeBase, freeze
from .incremental import cached_facts
from .store import ReviewStore
from .assistant import assistant_action
from .features import catalog_pin, feature_action
from .governance import bind_governance, effective_policy, governance_action, pin_governance

_READ_OPS = {
    'assistant': ('options', 'preview', 'history', 'status'),
    'governance': ('get',),
    'features': ('state', 'project'),
}

_MESSAGES = {
    'review_read_only': '执行端已暂停新分析和写入，仍可回看原走查。',
    'governance_stale': '版本已经更新，请重新打开并核对差异。',
    'governance_denied': '当前身份没有此项管理权限。',
    'governance_blocked': '当前报告未满足主干、版本或证据要求。',
    'governance_invalid': '请检查标注范围、版本及证据格式。',
    'assistant_route': '后端或模型参数不可用，请重新选择。',
    'assistant_preview': '选择或后端配置已变化，请重新预览后再发送。',
    'assistant_question': '请检查问题长度并移除敏感信息。',
    'catalog_conflict': '特征清单已更新，请重新读取。',
    'catalog_missing': '未找到指定的特征清单。',
    'catalog_invalid': '特征定义或修订无效。',
    'catalog_inactive': '该特征尚未启用。',
    'feature_limit': '特征投影超出预算，请缩小范围。',
    'review_not_found': '当前工作区没有这份走查记录。',
    'file_missing': '该版本不存在此文件。',
    'source_unavailable': '此文件未纳入可读文本范围。',
    'request_conflict': '同一请求标识已经用于其他内容。',
    'review_busy': '已有分析正在执行，请查看任务进度。',
    'review_source_changed': '冻结期间源文件、分支或索引发生变化，请重新核对版本。',
    'review_ambiguous_merge_base': '没有唯一比较基点，请明确指定起点提交。',
    'review_unmerged_index': '暂存区仍有未解决的合并冲突。',
    'review_incomplete_index': '工作区含稀疏或忽略的索引项，无法确认完整源码。',
    'review_source_limit': '文件大小或源码总量超出走查预算，未发布部分结果。',
    'review_file_count_limit': '仓库文件过多，未发布部分结果。',
    'review_unsafe_file': '存在无法安全读取的文件，请核对链接和目录范围。',
    'graph_limit': '静态关系规模超出分析预算，未发布不完整的影响范围。',
    'no_methods': '两侧均未解析到 Java 方法，请确认项目和版本。',
    'invalid_evidence': '源码证据与冻结版本不一致，已拒绝保存。',
    'stale_workspace': '会话目录或执行节点已变化，请重新打开走查。',
    'git_read_failed': '无法读取指定提交或分支，请核对本地 Git 对象。',
    'git_repository_unavailable': '请从已启用 Git 的项目根目录发起走查。',
    'invalid_request': '请核对版本、文件或行号。',
    'review_unavailable': '当前执行节点无法提供这份走查，请检查本地存储与分析环境。',
}


def _read_only() -> bool:
    return os.getenv('AWU_JAVA_REVIEW_READ_ONLY', '').strip().lower() in ('1', 'true', 'yes', 'on')


def _message(code: str) -> str:
    return _MESSAGES.get(code, '走查无法完成，请核对当前仓库与执行环境。') + ' (' + code + ')'


def _arguments(payload: Row) -> Row:
    if not all(isinstance(payload.get(k), str) and len(payload[k]) <= 64 for k in ('base', 'head')):
        raise WorkbenchError('invalid_request')
    if any(type(payload.get(k, False)) is not bool for k in ('includeUntracked', 'mergeBase')):
        raise WorkbenchError('invalid_request')
    policy = {}
    for key in ('readOnlyEntries', 'serviceOnlyEntries', 'daoMethods'):
        values = payload.get(key, [])
        if (not isinstance(values, list) or len(values) > 100 or
                not all(isinstance(v, str) and 0 < len(v) <= 1024 for v in values)):
            raise WorkbenchError('invalid_request')
        policy[key] = sorted(set(values))
    rerun = payload.get('rerun')
    if rerun is not None and (not isinstance(rerun, dict) or set(rerun) != {'reviewId', 'method'} or
                              not isinstance(rerun['reviewId'], str) or not re.fullmatch('[a-f0-9]{64}', rerun['reviewId'])
                              or not isinstance(rerun['method'], str) or not 0 < len(rerun['method']) <= 1024):
        raise WorkbenchError('invalid_request')
    return {**({'rerun': rerun} if rerun else {}),
            'base': payload['base'], 'head': payload['head'], 'include_untracked': payload.get('includeUntracked', False),
            'merge_base': payload.get('mergeBase', False), 'policy': policy}


@dataclass
class ReviewJob:
    identity: WorkspaceIdentity
    request: str
    fingerprint: str
    state: str = 'queued'
    phase: str = '等待分析'
    stop: threading.Event = field(default_factory=threading.Event)
    task: asyncio.Task[None] | None = None

    def status(self) -> Row:
        return {'requestId': self.request, 'state': self.state, 'phase': '正在取消' if self.stop.is_set() else self.phase}


class JavaReviewBridge:
    _java_reviews: dict[str, ReviewJob]
    _java_slots: asyncio.Semaphore
    _java_admissions: asyncio.Lock

    def _java_scope(self, identity: WorkspaceIdentity) -> str:
        # workspaceRevision 含进程实例，仅用于本次请求。历史按同节点、目录对象与所有者隔离。
        root = Path(identity.workingDir)
        info = root.stat()
        marker = root / '.git'
        git_info = marker.lstat() if marker.exists() else None
        return digest([identity.ownerId, self._loop_environment_executor(), identity.sessionId, str(root),
                       info.st_dev, info.st_ino, git_info and (git_info.st_dev, git_info.st_ino)])

    def _java_require_available(self, session_id: str) -> None:
        # 销毁在后台删除目录时仍可收到其他窗口发来的 RPC，目录存在不能证明可接收任务。
        if session_id in getattr(self, '_destroying_sessions', ()):
            raise WorkbenchError('stale_workspace')

    def _java_guard(self, identity: WorkspaceIdentity, scope: str) -> None:
        self._java_require_available(identity.sessionId)
        self._workbench_identity(identity.sessionId, identity.to_dict())
        self._require_session_not_trashed(identity.sessionId)
        if self._java_scope(identity) != scope:
            raise WorkbenchError('stale_workspace')

    async def _rpc_javaReview(self, session_id: str, identity_json: str, payload_json: str) -> str:
        self._require_session_access(session_id)
        try:
            self._java_require_available(session_id)
            if (not isinstance(identity_json, str) or len(identity_json) > 16384 or
                    not isinstance(payload_json, str) or len(payload_json) > 65536):
                raise WorkbenchError('invalid_request')
            identity = self._workbench_identity(session_id)
            identity.require_match(json.loads(identity_json))
            payload = json.loads(payload_json)
            if not isinstance(payload, dict) or not isinstance(payload.get('action'), str):
                raise WorkbenchError('invalid_request')
            if not hasattr(self, '_java_reviews'):
                self._java_reviews = {}
                self._java_slots = asyncio.Semaphore(1)
                self._java_admissions = asyncio.Lock()
            action = payload['action']
            request = payload.get('requestId')
            if action in ('start', 'status', 'cancel', 'comment'):
                if not isinstance(request, str) or not ID_PATTERN.fullmatch(request):
                    raise WorkbenchError('invalid_request')
            if action in ('start', 'cancel', 'comment') or (
                    action in _READ_OPS and payload.get('op') not in _READ_OPS[action]):
                self._window_guard(session_id)
                self._require_session_conversation(session_id)
                if action != 'cancel' and not (action == 'assistant' and payload.get('op') == 'cancel'):
                    if _read_only():
                        raise WorkbenchError('review_read_only')
                    self._require_update_work_allowed()
            self._require_session_not_trashed(session_id)
            scope = self._java_scope(identity)
            store = ReviewStore(scope, identity.ownerId, session_id)
            if action == 'start':
                async with self._java_admissions:
                    self._java_guard(identity, scope)
                    result = await self._java_action(identity, scope, store, payload)
            else:
                result = await self._java_action(identity, scope, store, payload)
            self._java_guard(identity, scope)
            return json.dumps({'status': 'ok', **result}, ensure_ascii=False)
        except WorkbenchError as exc:
            code = exc.reason
        except (TypeError, ValueError, KeyError, OverflowError):
            code = 'invalid_request'
        except (sqlite3.Error, OSError, zlib.error):
            code = 'review_unavailable'
        return json.dumps({'status': 'error', 'reasonCode': code, 'message': _message(code)}, ensure_ascii=False)

    async def _java_action(self, identity: WorkspaceIdentity, scope: str, store: ReviewStore, payload: Row) -> Row:
        action = payload['action']
        request = payload.get('requestId', '')
        offset = payload.get('offset', 0)
        if type(offset) is not int or not 0 <= offset <= 2**31:
            raise WorkbenchError('invalid_request')
        if action == 'list':
            history = await asyncio.to_thread(store.history, offset)
            active = self._java_reviews.get(scope)
            return {**history, 'readOnly': _read_only(), **({'job': active.status()} if active else {})}
        if action in ('start', 'status', 'cancel'):
            active = self._java_reviews.get(scope)
            args = _arguments(payload) if action == 'start' else {}
            fingerprint = digest(args) if args else None
            if active and active.request == request:
                if fingerprint and active.fingerprint != fingerprint:
                    raise WorkbenchError('request_conflict')
                if action == 'cancel':
                    active.stop.set()
                return active.status()
            row = await asyncio.to_thread(store.receipt, request, fingerprint)
            if action != 'start' or row:
                active = self._java_reviews.get(scope)
                if active and active.request == request:
                    if action == 'cancel':
                        active.stop.set()
                    return active.status()
                if not row:
                    raise WorkbenchError('review_not_found')
                return row
            # 从上一次 await 返回后重新验权，同一作用域只允许一个在途任务。
            self._java_guard(identity, scope)
            self._window_guard(identity.sessionId)
            self._require_session_conversation(identity.sessionId)
            self._require_update_work_allowed()
            if scope in self._java_reviews or len(self._java_reviews) >= 8:
                raise WorkbenchError('review_busy')
            if not fingerprint:
                raise WorkbenchError('invalid_request')
            authority = self._task_git_authority(identity.sessionId)
            job = ReviewJob(identity, request, fingerprint)
            self._java_reviews[scope] = job
            try:
                # 先留存幂等回执。断线只能使请求变为待核对，不能无声重放。
                if not await asyncio.to_thread(store.reserve, request, fingerprint):
                    prior = await asyncio.to_thread(store.receipt, request, fingerprint)
                    if not prior:
                        raise WorkbenchError('review_not_found')
                    return prior
                pin = await asyncio.to_thread(pin_governance, store)
                catalog = await asyncio.to_thread(catalog_pin, store)
                self._java_guard(identity, scope)
                self._window_guard(identity.sessionId)
                self._require_session_conversation(identity.sessionId)
                self._require_update_work_allowed()
                job.task = asyncio.create_task(self._java_execute(job, scope, store, authority, args, pin, catalog))
            finally:
                if job.task is None:
                    self._java_reviews.pop(scope, None)
            return job.status()

        rid = payload.get('reviewId')
        if not isinstance(rid, str) or not re.fullmatch('[a-f0-9]{64}', rid):
            raise WorkbenchError('invalid_request')
        if action == 'get':
            return await asyncio.to_thread(store.page, rid, offset)
        if action == 'source':
            return await asyncio.to_thread(store.source, rid, payload.get('side'), payload.get('file'))
        if action in ('comments', 'comment'):
            return await asyncio.to_thread(store.comments, rid, payload, identity.ownerId)
        if action in _READ_OPS:
            handler = {'assistant': assistant_action, 'features': feature_action, 'governance': governance_action}[action]
            return await handler(self, store, identity, payload)
        raise WorkbenchError('invalid_request')

    async def _java_execute(self, job: ReviewJob, scope: str, store: ReviewStore,
                            authority: dict | None, args: Row, pin: Row, catalog: str) -> None:
        acquired = False
        try:
            while not acquired:
                if job.stop.is_set():
                    raise WorkbenchError('cancelled')
                try:
                    acquired = await asyncio.wait_for(self._java_slots.acquire(), .25)
                except asyncio.TimeoutError:
                    continue
            self._java_guard(job.identity, scope)
            job.state, job.phase = 'running', '冻结两个源码版本'
            rerun = args.pop('rerun', None)
            previous: Row = {}
            stats: Row = {}
            if rerun:
                previous = await asyncio.to_thread(store.report, rerun['reviewId'])
                old_base, old_head = previous['base'], previous['head']
                if (not any(m['id'] == rerun['method'] for side in (old_base, old_head) for m in side['methods'])
                        or args['base'] != (old_base.get('targetCommit') or old_base['commit'])
                        or args['head'] != ('WORKTREE' if old_head['ref'] == 'WORKTREE' else old_head['commit'])
                        or args['merge_base'] != bool(old_base.get('targetCommit'))
                        or args['include_untracked'] != bool(old_head['workspace'].get('includeUntracked'))
                        or any(args['policy'].values())):
                    raise WorkbenchError('invalid_request')
                args['policy'] = previous['policy']
                stats = dict(method=rerun['method'], sides=[])
            policy = await asyncio.to_thread(effective_policy, store, pin, args.pop('policy'))
            base, head = await asyncio.to_thread(freeze, job.identity, cancelled=job.stop, managed=authority, **args)

            async def extract(side: str, snapshot: Row) -> Row:
                if previous:
                    prior = await asyncio.to_thread(cached_facts, previous[side], snapshot)
                    if prior:
                        stats['sides'].append(side)
                        return prior
                return await asyncio.to_thread(analyze, snapshot['files'], job.stop)

            job.phase = '解析基线版本'
            left = await extract('base', base)
            job.phase = '解析待审版本'
            right = left if base['files'] == head['files'] else await extract('head', head)
            job.phase = '比对调用与特征'
            review = await asyncio.to_thread(compare, base, head, left, right, job.stop, policy, previous=previous, stats=stats)
            review['catalogRevision'] = catalog
            review['reviewId'] = digest([review['reviewId'], catalog])
            bind_governance(review, pin)
            self._java_guard(job.identity, scope)
            self._require_session_conversation(job.identity.sessionId)
            job.phase = '保存源码与证据'
            await asyncio.to_thread(store.publish, review, base, head, job.request, job.stop, stats)
        except asyncio.CancelledError:
            job.stop.set()
            raise
        except Exception as exc:
            if job.stop.is_set():
                receipt = {'requestId': job.request, 'state': 'cancelled', 'phase': '已取消'}
            else:
                reason = exc.reason if isinstance(exc, WorkbenchError) else 'review_unavailable'
                error = str(exc) if type(exc) is ValueError and job.phase.startswith('解析') else _message(reason)
                receipt = {'requestId': job.request, 'state': 'failed', 'phase': job.phase, 'error': error[:300]}
                if isinstance(exc, AmbiguousMergeBase):
                    receipt['candidates'] = exc.candidates
                    receipt['error'] += ' ' + '、'.join(exc.candidates[:4])
            try:
                await asyncio.to_thread(store.finish, receipt)
            except (OSError, sqlite3.Error):
                pass  # 保留首次登记的中断回执，避免重放启动。
        finally:
            if acquired:
                self._java_slots.release()
            self._java_reviews.pop(scope, None)
