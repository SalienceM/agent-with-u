"""子代理面板的按需读取。仅返回指定主轮分派的工作，与主消息流分开。"""
from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .codex_app_server import CodexAppServerProcess, CodexRequestRejected
from .session_collaboration_context import CONTROL_PREFIXES, visible_text


def excerpt(value: Any, limit: int = 2000) -> str:
    if not isinstance(value, str):
        return ''
    value = visible_text(value)
    if any(prefix in value for prefix in CONTROL_PREFIXES) or '/api/chat-kits' in value or '/api/chat-workspace' in value:
        return '（已隐藏会话工具调用信息）'
    # 仅传递可展示的片段，过滤常见凭据字段及认证头。
    value = re.sub(r'''(?i)(["']?(?:token|api[_-]?key|password|authorization)["']?\s*[:=]\s*)(?:bearer\s+)?["']?[^\s,"'}]+''',
                   r'\1[已隐藏]', value)
    value = re.sub(r'(?i)\bBearer\s+[^\s"\',}]+', 'Bearer [已隐藏]', value)
    return value[:limit] + ('…' if len(value) > limit else '')


@dataclass
class Assignment:
    task: str = ''
    result: str = ''
    actions: dict[str, dict] = field(default_factory=dict)
    spawn_id: str = ''
    active_turn: str = ''
    activity: dict[tuple[str, str], dict] = field(default_factory=dict)

    def observe_child(self, method: str, params: dict, root_turn: str) -> None:
        if method in ('turn/started', 'turn/completed'):
            turn = params.get('turn') or {}
            if isinstance(turn, dict) and turn.get('rootTurnId') == root_turn and isinstance(turn.get('id'), str):
                self.active_turn = turn['id'] if method == 'turn/started' else ''
            return
        if not self.active_turn or params.get('turnId') != self.active_turn or method not in ('item/started', 'item/completed'):
            return
        item = params.get('item')
        if not isinstance(item, dict) or not isinstance(item.get('id'), str):
            return
        row = _tool_row(item)
        if row:
            row['status'] = row.get('status') or ('completed' if method == 'item/completed' else 'inProgress')
            self.activity[(self.active_turn, item['id'])] = row
            if len(self.activity) > 60:
                del self.activity[next(iter(self.activity))]

    def observe(self, item: dict, child: str) -> None:
        if item.get('type') == 'subAgentActivity':
            if item.get('agentThreadId') == child:
                kind = item.get('kind')
                if kind == 'started' and not self.spawn_id:
                    self.spawn_id = item['id']
                if kind in ('started', 'completed', 'interrupted'):
                    self.actions[item['id']] = {'id': item['id'], 'name': 'subAgentActivity',
                                                'status': 'running' if kind == 'started' else kind}
                    if len(self.actions) > 32:
                        del self.actions[next(iter(self.actions))]
            return
        states = item.get('agentsStates') or {}
        if not isinstance(states, dict):
            states = {}
        receivers = item.get('receiverThreadIds')
        if child not in (receivers if isinstance(receivers, list) else []) and child not in states:
            return
        tool = item.get('tool')
        if tool in ('spawnAgent', 'followupTask') and item.get('prompt'):
            self.task = excerpt(item['prompt'], 6000)
        state = states.get(child)
        if isinstance(state, dict) and state.get('message') and state.get('status') in ('completed', 'errored', 'interrupted'):
            self.result = excerpt(state['message'], 8000)
        if isinstance(tool, str):
            self.actions[item['id']] = {'id': item['id'], 'name': tool, 'status': item.get('status') or ''}
            if len(self.actions) > 32:
                del self.actions[next(iter(self.actions))]


def _task_text(item: dict) -> str:
    return excerpt('\n'.join(v['text'] for v in item.get('content') or []
                             if isinstance(v, dict) and v.get('type') == 'text' and isinstance(v.get('text'), str)), 6000)


def _tool_row(item: dict) -> dict | None:
    kind = item.get('type')
    detail = ''
    if kind == 'commandExecution':
        detail = '\n'.join(filter(None, [excerpt(item.get('command')), excerpt(item.get('aggregatedOutput'))]))
    elif kind == 'fileChange':
        changes = item.get('changes')
        if isinstance(changes, list):
            detail = '\n'.join(excerpt(change.get('path'), 240) for change in changes[:24] if isinstance(change, dict))
    elif kind in ('mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall'):
        detail = excerpt(item.get('tool'))
    elif kind == 'functionCallOutput':
        output = item.get('output')
        if isinstance(output, list):
            output = '\n'.join(excerpt(part.get('text')) for part in output[:8]
                               if isinstance(part, dict) and part.get('type') == 'input_text')
        detail = '\n'.join(filter(None, [excerpt(item.get('name'), 160), excerpt(output)]))
    elif kind == 'webSearch':
        detail = excerpt(item.get('query'))
    elif kind not in ('imageView', 'imageGeneration', 'sleep', 'contextCompaction'):
        return None
    return {'id': item.get('id'), 'name': kind, 'status': item.get('status') or '', 'detail': detail,
            'at': item.get('startedAtMs') if isinstance(item.get('startedAtMs'), int) else None}


def _saved_assignment(path: str, root: str, turn: str, call_id: str) -> str:
    # v2 的状态条目没有 prompt。只从原生服务报告的本机主线程日志取同轮同调用的 message。
    file = Path(path)
    if not file.is_absolute() or not file.name.endswith(f'-{root}.jsonl') or not file.name.startswith('rollout-'):
        return ''
    try:
        with file.open('rb') as stream:
            meta = json.loads(stream.readline(1024 * 1024))
            if meta.get('type') != 'session_meta' or meta.get('payload', {}).get('id') != root:
                return ''
            end = stream.seek(0, 2)
            stream.seek(max(0, end - 8 * 1024 * 1024))
            if stream.tell():
                stream.readline(8 * 1024 * 1024)
            for line in stream.read(max(0, end - stream.tell())).splitlines():
                if len(line) > 512 * 1024 or b'function_call' not in line or b'spawn_agent' not in line:
                    continue
                row = json.loads(line)
                item = row.get('payload') or {}
                if (row.get('type') == 'response_item' and item.get('type') == 'function_call'
                        and item.get('namespace') == 'collaboration' and item.get('name') == 'spawn_agent'
                        and item.get('call_id') == call_id
                        and (item.get('internal_chat_message_metadata_passthrough') or {}).get('turn_id') == turn):
                    return excerpt(json.loads(item['arguments']).get('message'), 6000)
    except (OSError, ValueError, TypeError, AttributeError, KeyError):
        pass
    return ''


async def read_assignment(conn: CodexAppServerProcess, root: str, turn: str, child: str) -> Assignment:
    assignment = Assignment()
    # 只读取目标主轮；较老的派发记录可能在当前页之外。
    try:
        page = await conn.request('thread/items/list', {'threadId': root, 'turnId': turn, 'sortDirection': 'desc', 'limit': 100})
        items = [e['item'] for e in reversed(page['data']) if e.get('turnId') == turn]
    except CodexRequestRejected:
        thread = (await conn.request('thread/read', {'threadId': root, 'includeTurns': True}))['thread']
        items = [i for t in thread.get('turns', []) if thread.get('id') == root and t.get('id') == turn for i in t['items']]
    for item in items:
        if item.get('type') in ('subAgentActivity', 'collabAgentToolCall') and item.get('id'):
            assignment.observe(item, child)
    return assignment


async def child_detail(conn: CodexAppServerProcess, root: str, turn: str, child: str,
                       assignment: Assignment, *, live: bool) -> dict:
    panel = {'task': assignment.task, 'result': assignment.result, 'actions': list(assignment.actions.values()),
             'timeline': [], 'controlTurn': '', 'canSend': False, 'canInterrupt': False, 'note': ''}
    try:
        metadata = await conn.request('thread/read', {'threadId': child, 'includeTurns': False})
        thread = metadata['thread']
        if thread.get('id') != child or child == root:
            raise ValueError('identity')
        source = thread.get('source')
        sub = source.get('subAgent') if isinstance(source, dict) else None
        spawn = sub.get('thread_spawn') if isinstance(sub, dict) else None
        parent = thread.get('parentThreadId') or (spawn.get('parent_thread_id') if isinstance(spawn, dict) else None)
        if parent != root:
            panel['note'] = '未能核对子线程的直接父线程，仅显示主轮记录。'
            return panel
        if not assignment.task and assignment.spawn_id and not conn.host:
            owner = (await conn.request('thread/read', {'threadId': root, 'includeTurns': False})).get('thread', {})
            if owner.get('id') == root and owner.get('path'):
                assignment.task = await asyncio.to_thread(_saved_assignment, owner['path'], root, turn, assignment.spawn_id)
                panel['task'] = assignment.task
        try:
            page = await conn.request('thread/turns/list', {'threadId': child, 'sortDirection': 'desc',
                                      'limit': 8, 'itemsView': 'full'})
        except CodexRequestRejected:
            history = (await conn.request('thread/read', {'threadId': child, 'includeTurns': True}))['thread']
            if history.get('id') != child:
                raise ValueError('identity')
            page = {'data': list(reversed(history.get('turns', [])[-8:]))}
        recent = page['data']
        matched = [t for t in recent if t.get('id') and t['id'] != turn and t.get('rootTurnId') == turn]
        if not matched:
            panel['note'] = '近期子轮没有可核对的主轮标识，仅显示主轮记录。'
            return panel
        for t in reversed(matched):
            for item in t.get('items') or []:
                kind = item.get('type')
                if kind == 'userMessage' and not panel['task']:
                    panel['task'] = _task_text(item)
                elif kind == 'agentMessage':
                    body = excerpt(item.get('text'), 8000)
                    if not body:
                        continue
                    if item.get('phase') == 'final_answer' or (not item.get('phase') and t.get('status') == 'completed'):
                        panel['result'] = body
                    else:
                        panel['timeline'].append({'id': item.get('id'), 'name': 'agentMessage', 'detail': body[:2000]})
                else:
                    row = _tool_row(item)
                    if row:
                        panel['timeline'].append(row)
                if len(panel['timeline']) > 60:
                    del panel['timeline'][0]
                    panel['note'] = '仅显示最近 60 条活动。'
        current = matched[0]
        # 原生服务的进行中历史可能尚未包含刚开始的命令。用已核实子轮的通知补齐。
        active_ids = {t['id'] for t in matched}
        timeline = {row['id']: row for row in panel['timeline']}
        for (turn_id, item_id), row in assignment.activity.items():
            if turn_id in active_ids and (item_id not in timeline or row.get('status') != 'inProgress'):
                timeline[item_id] = row
        panel['timeline'] = list(timeline.values())[-60:]
        panel['turnStatus'] = current.get('status')
        if live and current is recent[0] and current.get('status') == 'inProgress':
            panel['controlTurn'] = current['id']
            panel['canSend'] = thread.get('canAcceptDirectInput') is True
            route = spawn.get('agent_path') if isinstance(spawn, dict) else ''
            if (thread.get('canAcceptDirectInput') is False and isinstance(route, str)
                    and re.fullmatch(r'/root/[a-zA-Z0-9_-]+', route)):
                panel['relayPath'] = route
            panel['canInterrupt'] = True
            assignment.active_turn = current['id']
        if page.get('nextCursor') and not panel['note']:
            panel['note'] = '显示最近 8 个子轮中属于本轮的记录。'
    except (KeyError, ValueError, TypeError, RuntimeError, OSError, TimeoutError):
        panel['note'] = '子线程详情暂不可读，显示主轮已记录的分派与结果。'
    return panel
