"""可重建的通知投影。没有授权、正文或业务执行入口。"""
from __future__ import annotations

import base64
import hashlib
import json
import sqlite3
import time
from typing import Any

CATEGORIES = ('action', 'running', 'result')


def encode(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def initialize(db: sqlite3.Connection) -> None:
    db.execute('''CREATE TABLE IF NOT EXISTS notifications (
        owner TEXT NOT NULL, executor TEXT NOT NULL, id TEXT NOT NULL,
        source_revision INTEGER NOT NULL, revision INTEGER NOT NULL, attention INTEGER NOT NULL,
        seen INTEGER NOT NULL, updated REAL NOT NULL, body TEXT NOT NULL, semantic TEXT NOT NULL,
        PRIMARY KEY(owner, executor, id))''')
    db.execute('CREATE INDEX IF NOT EXISTS notification_recent ON notifications(owner,executor,updated DESC,id)')
    db.execute('''CREATE TABLE IF NOT EXISTS notification_recovery (
        owner TEXT NOT NULL, executor TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(owner,executor,key))''')
    db.execute('''CREATE TABLE IF NOT EXISTS merge_repair_attempts (
        owner TEXT NOT NULL, executor TEXT NOT NULL, operation TEXT NOT NULL, request TEXT NOT NULL,
        started REAL NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner,executor,operation,request))''')


def project_record(kind: str, row: dict) -> dict | None:
    """只投影白名单字段；工具参数/回答/日志即使出现在源记录也不能进入摘要。"""
    if kind not in {'merge', 'interaction', 'kit', 'permission'}:
        return None
    sid = str((row.get('sourceSessionId') if kind == 'merge' else row.get('sessionId')) or '')
    rid = str(row.get('id') or row.get('requestId') or '')
    if not sid or not rid:
        return None
    status = str(row.get('status', 'unknown'))
    category = 'result'
    target = {'kind': kind}
    required = [sid]
    value: dict[str, Any] = {}
    if kind == 'merge':
        repair = row.get('repair') or {}
        state = repair.get('status') if status in {'conflict', 'candidate'} and repair else status
        category = ('running' if state in {'running', 'preparing', 'applying'} else
                    'action' if state in {'unknown', 'conflict', 'candidate', 'ready', 'needs_attention', 'idle', 'preview'} else 'result')
        if state == 'failed' and status in {'conflict', 'candidate'}:
            category = 'action'
        target.update(operationId=rid, originSessionId=sid, focus='repair')
        required += [str((row.get(side) or {}).get('sessionId') or '') for side in ('source', 'target')]
        value['integrationSessionId'] = str((row.get('integration') or {}).get('sessionId') or '')
        value['groupKey'] = encode([sid, sorted(set(required))])
        value['createdAt'] = row.get('createdAt') or 0
        value['timing'] = {key: repair[key] for key in ('requestId', 'startedAt', 'endedAt', 'durationMs', 'elapsedMs', 'lastObservedAt', 'clockUnreliable') if key in repair}
        labels = {'preview': '待确认准备', 'preparing': '正在准备', 'applying': '正在合并', 'conflict': '需要修复',
                  'idle': '需要修复', 'running': '正在修复', 'ready': '待确认合并', 'candidate': '待核对候选',
                  'failed': '修复未完成', 'needs_attention': '需要处理', 'succeeded': '已合并', 'cancelled': '已取消', 'error': '合并失败'}
    else:
        state = status
        if kind == 'kit':
            category = 'action' if status in {'waiting_approval', 'unknown', 'result_unknown'} else 'running' if status in {'running', 'queued', 'waiting_client', 'evaluating', 'handing_off', 'waiting_restart', 'verifying'} else 'result'
            target.update(runId=rid, stepId=str(row.get('stepId') or '')[:200])
            labels = {'running': '运行中', 'queued': '等待启动', 'waiting_client': '等待客户端', 'waiting_approval': '待确认步骤',
                      'evaluating': '正在评估', 'handing_off': '正在转交', 'waiting_restart': '等待重启', 'verifying': '正在验证', 'result_unknown': '结果待核对',
                      'succeeded': '已完成', 'failed': '运行失败', 'error': '运行失败', 'cancelled': '已取消'}
        else:
            category = 'action' if status in {'pending', 'unknown'} else 'running' if status == 'responding' else 'result'
            target.update({('interactionId' if kind == 'interaction' else 'requestId'): rid})
            labels = {'pending': '待回答' if row.get('kind') == 'question' else '待确认执行', 'responding': '正在回传',
                      'answered': '已回传', 'auto_handled': '已自动处理', 'resolved': '已处理', 'cancelled': '已取消',
                      'expired': '已过期', 'interrupted': '原等待已结束', 'failed': '回传失败'}
    return {**value, 'id': f'{kind}:{rid}', 'sourceKind': kind, 'sourceId': rid, 'sessionId': sid,
            'requiredSessions': sorted(set(s for s in required if s)), 'target': target,
            'title': str(row.get('title') or {'merge': '合并请求', 'kit': 'Kit 运行', 'interaction': '原生交互', 'permission': '执行确认'}[kind])[:160],
            'state': str(state or 'unknown'), 'label': '原记录不可用' if state == 'unavailable' else labels.get(str(state), '状态待核对'), 'category': category,
            'requiresAction': category == 'action'}


def upsert(db: sqlite3.Connection, scope: Any, row: dict, source_revision: int) -> bool:
    keys = (scope.owner, scope.executor, row['id'])
    old = db.execute('SELECT source_revision,revision,attention,seen,body,semantic FROM notifications WHERE owner=? AND executor=? AND id=?', keys).fetchone()
    if old and source_revision < old[0]:
        return False
    body = encode(row)
    semantic = encode([row['category'], row['state'], row['target']])
    if old and old[4] == body:
        # 记录最新来源版本，但输出片段不能产生通知更新。
        if source_revision > old[0]:
            db.execute('UPDATE notifications SET source_revision=? WHERE owner=? AND executor=? AND id=?', (source_revision, *keys))
        return False
    revision = old[1] + 1 if old else 1
    # 一般运行阶段/步骤变化更新摘要，只有新待办或结果再次提醒。
    attention = (old[2] + int(old[5] != semantic and row['category'] != 'running')) if old else 1
    db.execute('INSERT OR REPLACE INTO notifications VALUES (?,?,?,?,?,?,?,?,?,?)',
               (*keys, source_revision, revision, attention, old[3] if old else 0, time.time(), body, semantic))
    return True


class NotificationStore:
    def __init__(self, collaboration: Any) -> None:
        self.store = collaboration

    def project(self, scope: Any, kind: str, row: dict, revision: int) -> bool:
        value = project_record(kind, row)
        if not value:
            return False
        with self.store._connection() as db:
            return upsert(db, scope, value, revision)

    def checkpoint(self, scope: Any, key: str, value: str | None = None) -> str:
        with self.store._connection() as db:
            if value is not None:
                db.execute('INSERT OR REPLACE INTO notification_recovery VALUES (?,?,?,?)', (scope.owner, scope.executor, key, value))
            result = db.execute('SELECT value FROM notification_recovery WHERE owner=? AND executor=? AND key=?', (scope.owner, scope.executor, key)).fetchone()
            return result[0] if result else ''

    def recover_records(self, scope: Any, after: str = '', limit: int = 20) -> tuple[str, bool]:
        """一次只取有界来源；使用稳定的 kind/id 游标，不解析会话正文。"""
        with self.store._connection() as db:
            priority = "CASE WHEN json_extract(body,'$.status') IN ('pending','responding','conflict','candidate','preparing','applying','unknown') THEN '0:' ELSE '1:' END||kind||':'||id"
            rows = db.execute(f"SELECT kind,id,body,revision,{priority} position FROM records WHERE owner=? AND executor=? AND kind IN ('merge','interaction') AND ({priority})>? ORDER BY position LIMIT ?",
                              (scope.owner, scope.executor, after, limit)).fetchall()
            for kind, rid, body, revision, _ in rows:
                value = project_record(kind, json.loads(body))
                if value:
                    upsert(db, scope, value, revision)
        return (rows[-1][4] if rows else after, len(rows) == limit)

    def _query(self, scope: Any, allowed: list[str]) -> tuple[str, tuple]:
        # 所有 requiredSessions 必须仍可访问；关联表来自真实 workspace/merge，不靠标题。
        query = '''WITH sessions AS (SELECT value FROM json_each(?)), permitted AS (
          SELECT n.rowid projection_order, n.*, json_extract(body,'$.sessionId') sid, json_extract(body,'$.sourceKind') kind,
            json_extract(body,'$.category') category, json_extract(body,'$.state') state
          FROM notifications n WHERE owner=? AND executor=? AND NOT EXISTS (
            SELECT 1 FROM json_each(n.body,'$.requiredSessions') s WHERE s.value NOT IN sessions)
            AND (coalesce(json_extract(body,'$.integrationSessionId'),'')='' OR json_extract(body,'$.integrationSessionId') IN sessions)
        ), linked AS (
          SELECT n.*, (SELECT m.id FROM permitted m JOIN records w ON w.owner=m.owner AND w.executor=m.executor AND w.kind='workspace'
            AND json_extract(w.body,'$.mergeOperationId')=json_extract(m.body,'$.sourceId')
            AND json_extract(w.body,'$.sessionId')=n.sid
            WHERE m.kind='merge' AND json_extract(m.body,'$.integrationSessionId')=n.sid
              AND n.kind IN ('interaction','permission') LIMIT 1) parent FROM permitted n
        ), decorated AS (
          SELECT n.*, (SELECT count(*) FROM linked c WHERE c.parent=n.id AND c.category='action') pending,
            (SELECT coalesce(max(attention),0) FROM linked c WHERE c.parent=n.id AND c.attention>c.seen) child_unread,
            CASE WHEN n.kind='merge' AND n.state NOT IN ('running','preparing','applying','unknown') AND
              EXISTS(SELECT 1 FROM permitted newer WHERE newer.kind='merge'
                AND json_extract(newer.body,'$.groupKey')=json_extract(n.body,'$.groupKey')
                AND json_extract(newer.body,'$.createdAt')>json_extract(n.body,'$.createdAt')) THEN 1 ELSE 0 END historic
          FROM linked n WHERE parent IS NULL
        ), visible AS (SELECT *, CASE WHEN pending>0 THEN 'action' WHEN historic=1 THEN 'result' ELSE category END bucket FROM decorated)
        '''
        return query, (encode(allowed), scope.owner, scope.executor)

    def list(self, scope: Any, allowed: list[str], category: str = 'action', cursor: str = '', limit: int = 30) -> dict:
        if category not in CATEGORIES or type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError('通知分页参数无效')
        position = None
        binding = hashlib.sha256(encode([scope.owner, scope.executor, category]).encode()).hexdigest()
        if cursor:
            try:
                token = json.loads(base64.urlsafe_b64decode(cursor))
                if token['scope'] != binding or not isinstance(token['updated'], (float, int)) or not isinstance(token['id'], str):
                    raise ValueError()
                position = (token['updated'], token['updated'], token['id'])
            except (ValueError, KeyError, TypeError):
                raise ValueError('通知游标无效') from None
        query, args = self._query(scope, allowed)
        with self.store._connection() as db:
            db.row_factory = sqlite3.Row
            totals = db.execute(query + 'SELECT bucket,count(*) n,sum(attention>seen OR child_unread>0) unread FROM visible GROUP BY bucket', args).fetchall()
            counts = {row['bucket']: row['n'] for row in totals}
            unread = sum(row['unread'] for row in totals)
            # upsert 用 INSERT OR REPLACE 写入变化的摘要，每次都会获得新的 rowid。
            # 与计数同一事务取边界，批量已读时保留之后到达或更新的提醒。
            read_through = db.execute(query + 'SELECT coalesce(max(projection_order),0) FROM permitted', args).fetchone()[0]
            boundary = ' AND (updated<? OR (updated=? AND id>?))' if position else ''
            rows = db.execute(query + 'SELECT * FROM visible WHERE bucket=?' + boundary + ' ORDER BY updated DESC,id LIMIT ?', (*args, category, *(position or ()), limit + 1)).fetchall()
            # 全页一次关联摘要查询，不为每个父行重复扫描/归约整个通知索引。
            related: dict[str, list[dict]] = {}
            children = db.execute(query + '''SELECT parent,id,attention FROM (
                SELECT parent,id,attention,row_number() OVER (PARTITION BY parent ORDER BY updated DESC,id) position
                FROM linked WHERE parent IN (SELECT value FROM json_each(?)) AND attention>seen)
                WHERE position<=30''', (*args, encode([row['id'] for row in rows[:limit]])))
            for child in children:
                related.setdefault(child['parent'], []).append({'id': child['id'], 'revision': child['attention']})
            items = []
            for row in rows[:limit]:
                value = json.loads(row['body'])
                if value.get('integrationSessionId') and value['integrationSessionId'] not in value['requiredSessions']:
                    value['requiredSessions'].append(value['integrationSessionId'])
                for key in ('groupKey', 'createdAt', 'integrationSessionId'):
                    value.pop(key, None)
                value.update(revision=row['revision'], attentionRevision=row['attention'], seenAttentionRevision=row['seen'],
                             unread=row['attention'] > row['seen'] or row['child_unread'] > 0, updatedAt=row['updated'],
                             category=row['bucket'], requiresAction=row['bucket'] == 'action', relatedCount=row['pending'])
                if row['pending']:
                    value['label'] = f"待处理 {row['pending']} 项交互"
                value['relatedNotifications'] = related.get(row['id'], [])
                items.append(value)
        next_cursor = base64.urlsafe_b64encode(encode({'scope': binding, 'updated': rows[limit - 1]['updated'], 'id': rows[limit - 1]['id']}).encode()).decode() if len(rows) > limit else None
        return {'items': items, 'counts': {key: counts.get(key, 0) for key in CATEGORIES}, 'unread': unread,
                'readThrough': str(read_through), 'nextCursor': next_cursor, 'serverNow': time.time()}

    def mark_all_read(self, scope: Any, allowed: list[str], read_through: str) -> None:
        if (not isinstance(read_through, str) or not read_through.isascii() or not read_through.isdecimal()
                or len(read_through) > 19 or int(read_through) > 2**63 - 1):
            raise ValueError('通知快照无效')
        query, args = self._query(scope, allowed)
        with self.store._connection() as db:
            db.execute(query + '''UPDATE notifications SET seen=attention WHERE rowid IN
                (SELECT projection_order FROM permitted WHERE projection_order<=? AND seen<attention)''',
                (*args, int(read_through)))

    def mark_read(self, scope: Any, allowed: list[str], items: list[dict]) -> None:
        if not isinstance(items, list) or len(items) > 100:
            raise ValueError('一次最多标记 100 条通知')
        with self.store._connection() as db:
            for item in items:
                if not isinstance(item, dict) or type(item.get('revision')) is not int or item['revision'] < 0:
                    raise ValueError('通知已读修订无效')
                row = db.execute('SELECT body,attention FROM notifications WHERE owner=? AND executor=? AND id=?', (scope.owner, scope.executor, item.get('id'))).fetchone()
                if row is None or not set(json.loads(row[0])['requiredSessions']).issubset(allowed):
                    raise PermissionError('通知不可用')
                db.execute('UPDATE notifications SET seen=max(seen,?) WHERE owner=? AND executor=? AND id=?',
                           (min(item['revision'], row[1]), scope.owner, scope.executor, item['id']))
