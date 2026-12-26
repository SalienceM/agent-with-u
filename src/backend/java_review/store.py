"""执行端隔离存放走查。源码按原始字节寻址，读取证据无需再访问项目文件。"""
from __future__ import annotations

from contextlib import contextmanager
import codecs
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import threading
import time
from typing import Callable, Iterator
import zlib

from .. import paths
from ..engine_workbench import WorkbenchError
from ..workspace_documents import decode_document, document_lock, guarded_parent
from .compare import Row, digest, encode
from .freeze import MAX_FILES, MAX_TREE_BYTES, _relative

PAGE_BYTES = 1024 * 1024
MAX_RESPONSE = 8 * 1024 * 1024
COMMENT_PAGE = 100
_APP_ID = int.from_bytes(b'AWR2', 'big')
_STORE_FILE = re.compile(r'([a-f0-9]{64}\.sqlite3)(?:-wal|-shm|-journal)?')


def _directory(owner: str, session_id: str) -> Path:
    if not all(isinstance(value, str) and value.strip() for value in (owner, session_id)):
        raise WorkbenchError('invalid_request')
    # 归属路径不能依赖已删除的工作目录或当前执行进程，禁止把原始用户输入当目录。
    return paths.sub('java-review', digest([owner, session_id])).absolute()


def _inspect(path: Path, *, directory: bool = False) -> bool:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    if not valid or getattr(info, 'st_file_attributes', 0) & 0x400:
        raise WorkbenchError('review_unsafe_file')
    return True


def _check_directory(directory: Path) -> bool:
    for segment in (*reversed(directory.parents), directory):
        if not _inspect(segment, directory=True):
            return False
    return True


def _owned(path: Path) -> bool:
    # 不打开未知数据库。校验 SQLite 文件头和本功能的 application_id。
    with path.open('rb') as stream:
        head = stream.read(72)
    return head.startswith(b'SQLite format 3\0') and head[68:72] == _APP_ID.to_bytes(4, 'big')


def _unpack(data: bytes, limit: int = MAX_RESPONSE) -> bytes:
    stream = zlib.decompressobj()
    result = stream.decompress(data, limit + 1)
    if len(result) > limit or not stream.eof or stream.unused_data:
        raise WorkbenchError('invalid_evidence')
    return result


def _diff_text(raw: bytes) -> str | None:
    """与逐行 Diff 一致，保留缩进、尾空格和实际空行，只忽略编码标记、换行风格和末行终止符。"""
    if raw.startswith((codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE)):
        return None
    encoding = 'utf-16' if raw.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) else 'utf-8-sig'
    try:
        text = raw.decode(encoding)
    except UnicodeError:
        return None
    # 严格解码遇到坏字节已抛错。这里的 U+FFFD 来自文件本身，仍可核对两版是否只有换行差异。
    if re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', text):
        return None
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    # 空文件是零行，单独一个换行符是一行空行。
    return text + '\n' if text and not text.endswith('\n') else text


def _verified_text(db: sqlite3.Connection, manifest: Row | None, path: str, key: str | None) -> str | None:
    if manifest is None:
        return None
    if key is None:
        # 只有清单也确认缺失时才是新增、删除。未收录的源码不能按空文件计数。
        return '' if path not in manifest else None
    if manifest.get(path, {}).get('sha256') != key:
        return None
    row = db.execute('SELECT data FROM blobs WHERE sha=?', (key,)).fetchone()
    if not row:
        return None
    try:
        raw = _unpack(row[0])
    except (WorkbenchError, zlib.error):
        return None
    return _diff_text(raw) if sha256(raw).hexdigest() == key else None


def line_counts(before: str, after: str, *, edits: list[tuple[str, int, str]] | None = None) -> tuple[int, int] | None:
    """输入为 _diff_text 规范化后的文本。替换一行同时计入新增和删除。"""
    removed, added = before.count('\n'), after.count('\n')
    if not removed or not added:
        if edits is not None and (removed or added):
            edits.extend(('+' if added else '-', i, line)
                         for i, line in enumerate((after or before)[:-1].split('\n'), 1))
        return added, removed
    if max(removed, added) > 20_000:
        return None
    left, right = before[:-1].split('\n'), after[:-1].split('\n')
    # 先去掉共同首尾，再用位集合计算最长公共子序列的长度。与源码面板的最短编辑路径
    # 计数一致，不需要为目录保留编辑轨迹，也不会将大段重复行当成整段替换。
    while left and right and left[-1] == right[-1]:
        left.pop()
        right.pop()
    start = 0
    while start < min(len(left), len(right)) and left[start] == right[start]:
        start += 1
    left, right = left[start:], right[start:]
    smaller, larger = (left, right) if len(left) <= len(right) else (right, left)
    positions: dict[str, int] = {}
    for i, line in enumerate(smaller):
        positions[line] = positions.get(line, 0) | (1 << i)
    matches = 0
    trace: list[int] = []
    for line in larger:
        mask = positions.get(line)
        if mask is not None:
            candidates = matches | mask
            matches = candidates & ~(candidates - ((matches << 1) | 1))
        if edits is not None:
            trace.append(matches)
    if edits is not None:
        # 仅走查问答需要回溯。第 j 位为 0 表示跳过较短序列的第 j 行不缩短公共子序列。
        i, j = len(larger), len(smaller)
        while i or j:
            if i and j and larger[i - 1] == smaller[j - 1]:
                i, j = i - 1, j - 1
            elif j and (not i or not (trace[i - 1] & (1 << (j - 1)))):
                edits.append(('-' if smaller is left else '+', start + j, smaller[j - 1]))
                j -= 1
            else:
                edits.append(('-' if larger is left else '+', start + i, larger[i - 1]))
                i -= 1
        edits.reverse()
    common = matches.bit_count()
    return len(right) - common, len(left) - common


def purge_session(owner: str, session_id: str) -> None:
    """仅永久销毁时清理该用户该会话的走查库。先检查全部候选，再逐项删除。"""
    directory = _directory(owner, session_id)
    with document_lock(directory):
        if not _check_directory(directory):
            return
        with guarded_parent(directory.parent, directory / '.boundary') as fd:
            files: dict[str, str] = {}
            owned: set[str] = set()
            for name in os.listdir(directory if fd is None else fd):
                match = _STORE_FILE.fullmatch(name)
                if not match:
                    continue
                path = directory / name
                if _inspect(path):
                    files[name] = match[1]
                    if name == match[1] and _owned(path):
                        owned.add(name)
            # 先移除 WAL 等附属文件，失败时主库仍在，后续可重试。保留未知文件和子目录。
            for name, db in sorted(files.items(), key=lambda pair: pair[0] == pair[1]):
                if db in owned and _inspect(directory / name):
                    if fd is None:
                        (directory / name).unlink()
                    else:
                        os.unlink(name, dir_fd=fd)


def _pages(review: Row) -> Iterator[Row]:
    # 分页只切在方法之间，所有引用按完整符号名解析，不重新编号。
    header = {**review}
    for side in ('base', 'head'):
        header[side] = {**review[side], 'methods': []}
    size = len(encode(header))
    if size > MAX_RESPONSE:
        raise WorkbenchError('graph_limit')
    row = header
    for side in ('base', 'head'):
        for method in review[side]['methods']:
            count = len(encode(method)) + 1
            if count > MAX_RESPONSE:
                raise WorkbenchError('graph_limit')
            if size + count > PAGE_BYTES and size:
                yield row
                row = {'reviewId': review['reviewId'], 'base': {'methods': []}, 'head': {'methods': []}}
                size = len(encode(row))
                if size + count > MAX_RESPONSE:
                    raise WorkbenchError('graph_limit')
            row[side]['methods'].append(method)
            size += count
    yield row


class ReviewStore:
    def __init__(self, scope: str, owner: str, session_id: str) -> None:
        if not isinstance(scope, str) or not re.fullmatch(r'[a-f0-9]{64}', scope):
            raise WorkbenchError('invalid_request')
        self.owner = owner
        self.path = _directory(owner, session_id) / (scope + '.sqlite3')

    def _exists(self) -> bool:
        if not _check_directory(self.path.parent):
            return False
        auxiliary = False
        for suffix in ('-shm', '-wal', '-journal'):
            auxiliary |= _inspect(self.path.with_name(self.path.name + suffix))
        if not _inspect(self.path):
            if auxiliary:
                raise WorkbenchError('review_unsafe_file')
            return False
        if not _owned(self.path):
            raise WorkbenchError('review_unsafe_file')
        return True

    @contextmanager
    def _db(self, *, create: bool = False) -> Iterator[sqlite3.Connection]:
        # 与永久清理按归属目录互斥，防止已排队的读写在销毁后重建数据库。
        with document_lock(self.path.parent):
            if not _check_directory(self.path.parent):
                if not create:
                    raise WorkbenchError('review_not_found')
                self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                _check_directory(self.path.parent)
            with guarded_parent(self.path.parent.parent, self.path):
                exists = self._exists()
                if not exists and not create:
                    raise WorkbenchError('review_not_found')
                mode = 'rw' if exists else 'rwc'
                db = sqlite3.connect(self.path.as_uri() + '?mode=' + mode, uri=True, timeout=5)
                try:
                    db.execute('PRAGMA trusted_schema=OFF')
                    if not exists:
                        db.execute(f'PRAGMA application_id={_APP_ID}')
                        db.execute('PRAGMA journal_mode=WAL')
                    if create:
                        self._initialize(db)
                    with db:
                        yield db
                finally:
                    db.close()

    @staticmethod
    def _initialize(db: sqlite3.Connection) -> None:
        db.executescript("""
                CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, args TEXT, receipt TEXT);
                CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, created REAL, summary TEXT, pages INTEGER);
                CREATE TABLE IF NOT EXISTS pages (id TEXT, page INTEGER, data BLOB, PRIMARY KEY(id,page));
                CREATE TABLE IF NOT EXISTS manifests (id TEXT, side TEXT, data BLOB, PRIMARY KEY(id,side));
                CREATE TABLE IF NOT EXISTS blobs (sha TEXT PRIMARY KEY, data BLOB);
                CREATE TABLE IF NOT EXISTS files (id TEXT, side TEXT, path TEXT, sha TEXT, PRIMARY KEY(id,side,path));
                CREATE TABLE IF NOT EXISTS notes (id TEXT, request TEXT PRIMARY KEY, fingerprint TEXT, data TEXT);
                CREATE INDEX IF NOT EXISTS notes_by_review ON notes(id);
            """)

    def receipt(self, request: str, fingerprint: str | None = None) -> Row | None:
        with document_lock(self.path.parent):
            if not self._exists():
                return None
        with self._db() as db:
            row = db.execute('SELECT args,receipt FROM jobs WHERE id=?', (request,)).fetchone()
            if row is None:
                return None
            if fingerprint is not None and row[0] != fingerprint:
                raise WorkbenchError('request_conflict')
            # 运行态由当前进程持有，只有执行端重启或任务意外丢失时才会看到占位回执。
            return json.loads(row[1])

    def reserve(self, request: str, fingerprint: str) -> bool:
        interrupted = {'requestId': request, 'state': 'failed', 'phase': '任务中断',
                       'error': '上次执行未确认完成，请重新选择版本并发起分析。'}
        with self._db(create=True) as db:
            inserted = db.execute('INSERT OR IGNORE INTO jobs VALUES (?,?,?)',
                                  (request, fingerprint, encode(interrupted))).rowcount == 1
            if not inserted and db.execute('SELECT args FROM jobs WHERE id=?', (request,)).fetchone()[0] != fingerprint:
                raise WorkbenchError('request_conflict')
            return inserted

    def finish(self, receipt: Row) -> None:
        with self._db() as db:
            db.execute('UPDATE jobs SET receipt=? WHERE id=?', (encode(receipt), receipt['requestId']))

    def publish(self, review: Row, base: Row, head: Row, request: str, cancelled: threading.Event,
                stats: Row | None = None) -> None:
        rid = review['reviewId']
        created = time.time()
        summary = {'reviewId': rid, 'createdAt': created, 'base': base['commit'],
                   'head': 'WORKTREE' if head['ref'] == 'WORKTREE' else head['commit'],
                   'total': len(review['entries']),
                   'affected': sum(e['status'] in ('added', 'removed', 'changed') for e in review['entries'])}
        receipt = {'requestId': request, 'state': 'succeeded', 'phase': '已完成', 'reviewId': rid}
        if stats:
            receipt['reuse'] = stats
        with self._db() as db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM reviews WHERE id=?', (rid,)).fetchone():
                for side, snapshot in [('base', base), ('head', head)]:
                    metadata = {k: v for k, v in snapshot.items() if k not in ('files', 'indexFiles')}
                    db.execute('INSERT INTO manifests VALUES (?,?,?)', (rid, side, zlib.compress(encode(metadata))))
                    for kind in ('files', 'indexFiles'):
                        for path, raw in snapshot.get(kind, {}).items():
                            if cancelled.is_set():
                                raise WorkbenchError('cancelled')
                            key = sha256(raw).hexdigest()
                            if not db.execute('SELECT 1 FROM blobs WHERE sha=?', (key,)).fetchone():
                                db.execute('INSERT INTO blobs VALUES (?,?)', (key, zlib.compress(raw, 3)))
                            db.execute('INSERT INTO files VALUES (?,?,?,?)',
                                       (rid, side if kind == 'files' else 'index', path, key))
                count = 0
                for page in _pages(review):
                    if cancelled.is_set():
                        raise WorkbenchError('cancelled')
                    db.execute('INSERT INTO pages VALUES (?,?,?)', (rid, count, zlib.compress(encode(page), 3)))
                    count += 1
                db.execute('INSERT INTO reviews VALUES (?,?,?,?)', (rid, created, encode(summary), count))
            if cancelled.is_set():
                raise WorkbenchError('cancelled')
            # 结果与终态同一事务，先收到取消回执时不能留下半份可见报告。
            if db.execute('UPDATE jobs SET receipt=? WHERE id=?', (encode(receipt), request)).rowcount != 1:
                raise WorkbenchError('review_not_found')

    def history(self, offset: int = 0) -> Row:
        with document_lock(self.path.parent):
            if not self._exists():
                return {'reviews': [], 'nextOffset': None}
        with self._db() as db:
            rows = db.execute('SELECT summary FROM reviews ORDER BY created DESC,id LIMIT 101 OFFSET ?',
                              (offset,)).fetchall()
        return {'reviews': [json.loads(v[0]) for v in rows[:100]],
                'nextOffset': offset + 100 if len(rows) > 100 else None}

    def page(self, rid: str, offset: int) -> Row:
        with self._db() as db:
            row = db.execute('SELECT r.pages,p.data FROM reviews r LEFT JOIN pages p ON p.id=r.id AND p.page=? '
                             'WHERE r.id=?', (offset, rid)).fetchone()
            if not row or offset < 0:
                raise WorkbenchError('review_not_found')
            pages, data = row
            if pages < 1 or (offset < pages and data is None):
                raise WorkbenchError('invalid_evidence')
            if offset < pages:
                raw = _unpack(data)
                page = json.loads(raw)
                if page.get('reviewId') != rid:
                    raise WorkbenchError('invalid_evidence')
                size = len(raw) + 2 * len(b',"files":[]')
                # 已存的极大单页可能没有余量，原样交给旧客户端，目录在后续页返回。
                if size <= MAX_RESPONSE:
                    for side in ('base', 'head'):
                        page[side]['files'] = []
                if offset + 1 < pages:
                    return {'review': page, 'nextOffset': offset + 1}
            else:
                page = {'reviewId': rid, 'base': {'methods': [], 'files': []}, 'head': {'methods': [], 'files': []}}
                size = len(encode(page))

            # 用冻结目录为新旧报告补充展示信息，不修改原始证据，也不读取索引副本或当前工作树。
            # 最后一页放不下时，后续 offset = 原方法页数 + 已返回的路径数。
            start = max(0, offset - pages)
            if start >= 2 * MAX_FILES:
                raise WorkbenchError('review_not_found')
            count = 0
            rows = db.execute("SELECT f.side,f.path,b.sha,f.sha FROM files f LEFT JOIN files b "
                              "ON b.id=f.id AND b.side=CASE f.side WHEN 'head' THEN 'base' ELSE 'head' END AND b.path=f.path "
                              "WHERE f.id=? AND f.side IN ('base','head') ORDER BY f.side,f.path LIMIT -1 OFFSET ?",
                              (rid, start))
            manifests: dict[str, Row] = {}
            for side, path, other, current in rows:
                if not isinstance(path, str) or start + count >= 2 * MAX_FILES:
                    raise WorkbenchError('invalid_evidence')
                _relative(path.encode('utf-8'))
                cost = len(encode(path)) + 1
                formatting = False
                stats = None
                # 双侧文件在 head 页统计一次。目录分页直接带行数，客户端无需逐个下载源码。
                changed = other != current and (side == 'head' or other is None)
                if changed:
                    if not manifests:
                        manifests = {name: json.loads(_unpack(blob, 64 * 1024 * 1024))['manifest']
                                     for name, blob in db.execute('SELECT side,data FROM manifests WHERE id=?', (rid,))}
                    base_key, head_key = (other, current) if side == 'head' else (current, other)
                    before = _verified_text(db, manifests.get('base'), path, base_key)
                    after = _verified_text(db, manifests.get('head'), path, head_key)
                    if before is not None and after is not None:
                        formatting = other is not None and before == after
                        # 含替换字符且正文不同的文件仍交给人工核对，与源码面板保持一致。
                        if not formatting and '\ufffd' not in before and '\ufffd' not in after:
                            stats = line_counts(before, after)
                if formatting:
                    cost = 2 * cost + (0 if 'formatOnly' in page else len(b',"formatOnly":[]'))
                if changed and not formatting:
                    if 'lineStats' not in page:
                        cost += len(b',"lineStats":[]')
                    if stats is not None:
                        cost += len(encode([path, *stats])) + 1
                if size + cost > min(PAGE_BYTES, MAX_RESPONSE) and (offset < pages or count):
                    return {'review': page, 'nextOffset': pages + start + count}
                if size + cost > MAX_RESPONSE:
                    raise WorkbenchError('graph_limit')
                page[side]['files'].append(path)
                if formatting:
                    page.setdefault('formatOnly', []).append(path)
                elif changed:
                    values = page.setdefault('lineStats', [])
                    if stats is not None:
                        values.append([path, *stats])
                size += cost
                count += 1
            if offset >= pages and not count:
                raise WorkbenchError('review_not_found')
            return {'review': page, 'nextOffset': None}

    def report(self, rid: str) -> Row:
        """在一次受保护的读取内重组不可变分页，拒绝残缺或串版的证据。"""
        with self._db() as db:
            record = db.execute('SELECT pages FROM reviews WHERE id=?', (rid,)).fetchone()
            if not record:
                raise WorkbenchError('review_not_found')
            result: Row = {}
            count = 0
            for offset, blob in db.execute('SELECT page,data FROM pages WHERE id=? ORDER BY page', (rid,)):
                page = json.loads(_unpack(blob))
                if offset != count or page.get('reviewId') != rid:
                    raise WorkbenchError('invalid_evidence')
                if not offset:
                    result = page
                else:
                    for side in ('base', 'head'):
                        result[side]['methods'].extend(page[side]['methods'])
                count += 1
            if not count or count != record[0]:
                raise WorkbenchError('invalid_evidence')
            return result

    def frozen_changes(self, rid: str, check: Callable[[], None], allowed: Callable[[str], bool],
                       visit: Callable[[str, str, str | None, str | None], None]) -> Row:
        """逐对核对已发布的两侧清单和内容。与目录使用同一换行规则，不读工作树或暂存区。"""
        with self._db() as db:
            check()
            row = db.execute('SELECT summary FROM reviews WHERE id=?', (rid,)).fetchone()
            if not row:
                raise WorkbenchError('review_not_found')
            summary = json.loads(row[0])
            if summary['reviewId'] != rid:
                raise WorkbenchError('invalid_evidence')
            manifests: dict[str, Row] = {}
            keys: dict[str, Row] = {}
            for side in ('base', 'head'):
                check()
                data = db.execute('SELECT data FROM manifests WHERE id=? AND side=?', (rid, side)).fetchone()
                if not data:
                    raise WorkbenchError('invalid_evidence')
                snapshot = json.loads(_unpack(data[0], 64 * 1024 * 1024))
                version = 'WORKTREE' if side == 'head' and snapshot['ref'] == 'WORKTREE' else snapshot['commit']
                if version != summary[side]:
                    raise WorkbenchError('invalid_evidence')
                manifest = snapshot['manifest']
                expected = {path: item['sha256'] for path, item in manifest.items() if 'sha256' in item}
                if (len(expected) > MAX_FILES or sum(manifest[p].get('size', 0) for p in expected) > MAX_TREE_BYTES
                        or expected != dict(db.execute('SELECT path,sha FROM files WHERE id=? AND side=?', (rid, side)))):
                    raise WorkbenchError('invalid_evidence')
                manifests[side], keys[side] = manifest, expected
            for path in sorted(keys['base'].keys() | keys['head'].keys()):
                check()
                old, new = keys['base'].get(path), keys['head'].get(path)
                if old == new:
                    continue
                _relative(path.encode('utf-8'))
                kind = 'added' if old is None else 'deleted' if new is None else 'modified'
                if not allowed(path):
                    visit(path, 'excluded', None, None)
                    continue
                before = _verified_text(db, manifests['base'], path, old)
                after = _verified_text(db, manifests['head'], path, new)
                if kind == 'modified' and before is not None and before == after:
                    continue
                visit(path, kind, before, after)
            return summary

    def source(self, rid: str, side: str, file: str) -> Row:
        if side not in ('base', 'head') or not isinstance(file, str) or not 0 < len(file) <= 4096:
            raise WorkbenchError('invalid_request')
        with self._db() as db:
            row = db.execute('SELECT sha,data FROM files JOIN blobs USING(sha) WHERE id=? AND side=? AND path=?',
                             (rid, side, file)).fetchone()
            result = db.execute('SELECT data FROM manifests WHERE id=? AND side=?', (rid, side)).fetchone()
            if not result:
                raise WorkbenchError('review_not_found')
        expected = json.loads(_unpack(result[0], 64 * 1024 * 1024))['manifest'].get(file)
        if not row and not expected:
            raise WorkbenchError('file_missing')
        if not row and expected.get('reason'):
            raise WorkbenchError('source_unavailable')
        if not expected or not row or row[0] != expected.get('sha256'):
            raise WorkbenchError('invalid_evidence')
        raw = _unpack(row[1])
        if sha256(raw).hexdigest() != row[0]:
            raise WorkbenchError('invalid_evidence')
        content = decode_document(raw, complete=True)
        if content['reasonCode'] in ('binary', 'unsupported_encoding', 'invalid_encoding'):
            raise WorkbenchError('source_unavailable')
        return {'text': content['text'], 'blob': row[0]}

    def comments(self, rid: str, payload: Row, owner: str) -> Row:
        offset = payload.get('offset', 0)
        if owner != self.owner or type(offset) is not int or not 0 <= offset <= 2**31:
            raise WorkbenchError('invalid_request')
        note = None
        if payload['action'] == 'comment':
            line, text = payload.get('line'), payload.get('text')
            source = self.source(rid, payload.get('side'), payload.get('file'))
            lines = source['text'].split('\n')
            if (not isinstance(text, str) or not 0 < len(text.strip()) <= 4000 or type(line) is not int
                    or not 1 <= line <= len(lines) - int(lines[-1] == '')):
                raise WorkbenchError('invalid_request')
            note = dict(side=payload['side'], file=payload['file'], line=line, text=text.strip(),
                        blob=source['blob'], author=owner, createdAt=time.time(),
                        contextDigest=digest(lines[max(0, line-3):line+2]))
        with self._db() as db:
            if not db.execute('SELECT 1 FROM reviews WHERE id=?', (rid,)).fetchone():
                raise WorkbenchError('review_not_found')
            if note:
                request = payload['requestId']
                fingerprint = digest(payload)
                db.execute('INSERT OR IGNORE INTO notes VALUES (?,?,?,?)', (rid, request, fingerprint, encode(note)))
                if db.execute('SELECT fingerprint FROM notes WHERE request=?', (request,)).fetchone()[0] != fingerprint:
                    raise WorkbenchError('request_conflict')
            rows = db.execute('SELECT data FROM notes WHERE id=? ORDER BY rowid DESC LIMIT ? OFFSET ?',
                              (rid, COMMENT_PAGE + 1, offset)).fetchall()
            more = len(rows) > COMMENT_PAGE
            return {'comments': [json.loads(row[0]) for row in rows[:COMMENT_PAGE]], 'more': more,
                    'nextOffset': offset + COMMENT_PAGE if more else None}
