"""Codex 主运行事件归属及追加文本核对；不持有传输或第二个 reader。"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from typing import Any


NOTIFICATIONS = frozenset({
    'item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta',
    'item/started', 'item/completed', 'thread/tokenUsage/updated', 'error', 'turn/completed',
})
REQUESTS = frozenset({
    'item/tool/requestUserInput', 'item/tool/call',
    'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
})


class CodexProtocolError(ValueError):
    """只使用静态原因码，不把原生内容带入协议诊断。"""


def require_id(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise CodexProtocolError('missing_identity')
    return value


def require_text(value: Any) -> str:
    if not isinstance(value, str):
        raise CodexProtocolError('invalid_text')
    return value


@dataclass
class RootEventScope:
    thread_id: str
    turn_id: str
    counts: Counter = field(default_factory=Counter)

    def note(self, method: str, reason: str) -> None:
        # method 未知时不可记录原值；原因只由本模块/调用方的静态分支提供。
        category = method if method in NOTIFICATIONS | REQUESTS else 'unknown'
        self.counts[(category, reason)] += 1

    def owns(self, method: str, params: dict[str, Any]) -> bool:
        thread = require_id(params.get('threadId'))
        if thread != self.thread_id:
            self.note(method, 'foreign_thread')
            return False
        if method == 'turn/completed':
            turn = params.get('turn')
            if not isinstance(turn, dict):
                raise CodexProtocolError('missing_turn')
            turn_id = require_id(turn.get('id'))
            if 'turnId' in params and require_id(params['turnId']) != turn_id:
                raise CodexProtocolError('conflicting_turn')
        elif method == 'thread/tokenUsage/updated' and 'turnId' not in params:
            # 仅线程累计通知不冒充单轮证据；0.167.0 带 turnId，必须走下方核验。
            return True
        else:
            turn_id = require_id(params.get('turnId'))
        if turn_id != self.turn_id:
            self.note(method, 'foreign_turn')
            return False
        return True

    def summary(self) -> list[dict[str, Any]]:
        return [{'method': method, 'reason': reason, 'count': count}
                for (method, reason), count in sorted(self.counts.items())]


@dataclass
class _TextItem:
    index: int
    parts: list[str] = field(default_factory=list)
    length: int = 0
    completed: str | None = None


class RootTextProjection:
    def __init__(self) -> None:
        self.items: dict[str, _TextItem] = {}
        self._first_appendable = 0

    def start(self, item_id: str) -> _TextItem:
        require_id(item_id)
        if item_id not in self.items:
            # 先按声明顺序占位。仅收到 started 或空片段时，正文位置尚未推进。
            self.items[item_id] = _TextItem(index=len(self.items))
        return self.items[item_id]

    def tool_boundary(self) -> None:
        # 新工具卡占用当前正文位置，之前已声明的条目都不能越过它补写。
        self._first_appendable = len(self.items)

    def _advance(self, item: _TextItem) -> None:
        if item.index < self._first_appendable:
            raise CodexProtocolError('text_order_conflict')
        self._first_appendable = item.index

    def delta(self, item_id: str, text: str) -> str:
        text = require_text(text)
        item = self.start(item_id)
        if item.completed is not None:
            if text == item.completed:
                return ''
            raise CodexProtocolError('text_after_completion')
        if not text:
            return ''
        self._advance(item)
        item.parts.append(text)
        item.length += len(text)
        return text

    def complete(self, item_id: str, text: str) -> str:
        text = require_text(text)
        item = self.start(item_id)
        if item.completed is not None:
            if item.completed == text:
                return ''
            raise CodexProtocolError('completion_conflict')
        streamed = ''.join(item.parts)
        if not text.startswith(streamed):
            raise CodexProtocolError('completion_conflict')
        suffix = text[item.length:]
        if suffix:
            self._advance(item)
        item.parts.clear()
        item.length = len(text)
        item.completed = text
        return suffix


_CHILD_TERMINAL = {'completed', 'interrupted', 'errored', 'shutdown', 'notFound'}
_CHILD_STATUSES = _CHILD_TERMINAL | {'pendingInit', 'running'}
_ACTIVITY_STATUS = {'started': 'running', 'completed': 'completed', 'interrupted': 'interrupted'}
_ACTION_STATUS = {'completed': 'done', 'failed': 'error', 'interrupted': 'interrupted'}


def _target_states(item: dict) -> dict[str, str | None]:
    targets = item.get('receiverThreadIds')
    states = {key: None for key in targets if isinstance(key, str)} if isinstance(targets, list) else {}
    snapshots = item.get('agentsStates')
    if isinstance(snapshots, dict):
        for key, value in snapshots.items():
            status = value.get('status') if isinstance(value, dict) else None
            states[key] = status if isinstance(status, str) and status in _CHILD_STATUSES else None
    return states


class CodexCollaboration:
    """一轮主线程观测到的操作与子线程状态。仅投影协议白名单字段。"""

    def __init__(self) -> None:
        self.started: dict[str, int] = {}
        self.finished: set[str] = set()
        self.activity_kinds: dict[str, str] = {}
        self.children: dict[str, dict] = {}
        self.last_change: dict[str, int] = {}
        self.sequence = 0

    def observe(self, item: dict, completed: bool, turn_id: str) -> list[tuple[str, dict]]:
        item_id = item['id']
        activity = item['type'] == 'subAgentActivity'
        first = item_id not in self.started
        if item_id in self.finished or (not first and not completed):
            return []
        self.sequence += 1
        began = self.started.setdefault(item_id, self.sequence)
        if completed:
            self.finished.add(item_id)
        events = []
        if activity:
            kind = item.get('kind')
            # 两个通知可以包装同一个 started，稍后的重复只允许补充路径/模型。
            status = None
            if isinstance(kind, str) and self.activity_kinds.get(item_id) != kind:
                status = _ACTIVITY_STATUS.get(kind)
                self.activity_kinds[item_id] = kind
            states = {item['agentThreadId']: status} if isinstance(item.get('agentThreadId'), str) else {}
            details = {k: item[k] for k in ('agentPath', 'model', 'reasoningEffort') if isinstance(item.get(k), str)}
        else:
            tool = item.get('tool') if isinstance(item.get('tool'), str) else ''
            states = _target_states(item)
            action = {'id': item_id, 'name': tool or '子代理协作'}
            if first:
                events.append(('tool_start', {**action, 'status': 'running', 'input': ', '.join(states),
                                              'subagent': {'codexRole': 'action'}}))
            if completed:
                native = item.get('status')
                status = _ACTION_STATUS.get(native, 'unknown') if isinstance(native, str) else 'unknown'
                events.append(('tool_result', {**action, 'status': status, 'output': ', '.join(states)}))
            details = {}

        for child, status in states.items():
            if not child:
                continue
            previous = self.children.get(child, {})
            last = previous.get('status', 'unknown')
            # 交错操作的旧快照不能重启子线程；后续独立观察可以确认新任务已启动。
            predates_change = began < self.last_change.get(child, 0)
            if not status or (last in _CHILD_TERMINAL and status in {'pendingInit', 'running'} and predates_change):
                status = last
            if activity and status == 'completed' and last in _CHILD_TERMINAL:
                # 普通结束通知不覆盖目标状态里更具体的失败或中断原因。
                status = last
            current = {**previous, **details, 'codexRole': 'agent', 'taskId': child, 'status': status}
            if current == previous:
                continue
            self.children[child] = current
            if status != last:
                self.last_change[child] = self.sequence
            event = 'subagent_progress' if previous else 'subagent_start'
            if status in _CHILD_TERMINAL and status != last:
                event = 'subagent_done'
            events.append((event, {**current, 'parentToolUseId': f'codex-agent:{turn_id}:{child}'}))
        return events
