"""只读锁定 Java 走查的两侧输入。预算、权限或一致性检查失败时不返回部分树。"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
import time
from typing import Any

from ..engine_workbench import WorkbenchError, WorkspaceIdentity
from ..workspace_documents import _descriptor_path, _stat_key, safe_document_path
from ..workspace_search import SearchBudget, UNCONFIRMED_GIT, _git_capture, _git_environment, _git_prefix

MAX_FILES = 20_000
MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_TREE_BYTES = 96 * 1024 * 1024
MAX_SECONDS = 90.0
OID = re.compile(r'(?:[a-f0-9]{40}|[a-f0-9]{64})')
TEXT_TYPES = frozenset((
    '.java .xml .sql .properties .yaml .yml .toml .config .conf .ini .json .gradle .kts .kt '
    '.md .txt .sh .bat .cmd .ps1 .groovy .jsp .html .css .js .ts .py .lock .lockfile .proto .csv'
).split())
BUILD_FILES = frozenset((
    'pom.xml build.gradle build.gradle.kts settings.gradle settings.gradle.kts gradle.properties '
    'gradle.lockfile libs.versions.toml gradle-wrapper.properties maven.config jvm.config'
).split())
SECRET = re.compile(r'(?:^|[._-])(?:env|credentials?|secrets?|passwords?|tokens?|private[-_]?key|'
                    r'id_rsa|id_ed25519|keystore|truststore)(?:[._-]|$)', re.I)
ANALYZED_TYPES = frozenset({'.java', '.xml', '.sql', '.properties', '.yaml', '.yml', '.gradle', '.kts'})


class AmbiguousMergeBase(WorkbenchError):
    def __init__(self, candidates: list[str]) -> None:
        super().__init__('review_ambiguous_merge_base')
        self.candidates = candidates


def _digest(value: Any) -> str:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(raw.encode()).hexdigest()


def _blob(data: bytes, length: int) -> str:
    digest = hashlib.new('sha1' if length == 40 else 'sha256')
    digest.update(f'blob {len(data)}\0'.encode())
    digest.update(data)
    return digest.hexdigest()


def _relative(raw: bytes) -> str:
    path = raw.decode('utf-8', errors='strict')
    if (not path or len(path) > 4096 or any(c in '\\:' or ord(c) < 32 for c in path)
            or any(part.casefold() in ('', '.', '..', '.git') or part.rstrip(' .') != part
                   or re.fullmatch(r'(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?', part)
                   for part in path.split('/'))):
        raise WorkbenchError('invalid_path')
    return path


def _excluded(name: str, mode: str) -> str:
    if mode not in ('100644', '100755'):
        return 'submodule' if mode == '160000' else 'symbolic_link'
    path = Path(name.lower())
    if SECRET.search(path.name) or any(part in ('.ssh', '.aws', '.gnupg', '.env', '.secrets', 'secrets')
                                       for part in path.parts[:-1]):
        return 'sensitive_path'
    if path.suffix not in TEXT_TYPES and path.name not in BUILD_FILES | {'dockerfile', 'makefile'}:
        return 'outside_text_scope'
    return ''


def _listing(data: bytes, *, index: bool = False) -> dict[str, dict[str, str]]:
    if data and not data.endswith(b'\0'):
        raise WorkbenchError('git_invalid_response')
    if data.count(b'\0') > MAX_FILES:
        raise WorkbenchError('review_file_count_limit')
    rows: dict[str, dict[str, str]] = {}
    names: set[str] = set()
    for record in data.split(b'\0')[:-1]:
        if index and record.startswith(b'? '):
            mode, oid, raw = '100644', '', record[2:]
        else:
            header, _, raw = record.partition(b'\t')
            fields = header.decode('ascii').split()
            if index:
                if len(fields) != 4 or fields[3] != '0':
                    raise WorkbenchError('review_unmerged_index')
                if fields[0] != 'H':
                    raise WorkbenchError('review_incomplete_index')
                _, mode, oid, _ = fields
            else:
                if len(fields) != 3 or fields[1] not in ('blob', 'commit'):
                    raise WorkbenchError('git_invalid_response')
                mode, _, oid = fields
            if not OID.fullmatch(oid) or mode not in ('100644', '100755', '120000', '160000'):
                raise WorkbenchError('git_invalid_response')
        path = _relative(raw)
        if os.path.normcase(path) in names:
            raise WorkbenchError('review_ambiguous_path')
        names.add(os.path.normcase(path))
        rows[path] = {'mode': mode, 'oid': oid}
    return rows


class _Git:
    def __init__(self, root: str, budget: SearchBudget, managed: dict | None) -> None:
        self.root = root
        self.budget = budget
        self.prefix = _git_prefix(root, budget, managed) + [
            '-c', 'core.untrackedCache=false', '-c', f'core.excludesFile={os.devnull}']

    def read(self, *args: str) -> bytes:
        return _git_capture(self.root, [*self.prefix, *args], self.budget)

    def resolve(self, ref: str) -> str:
        oid = self.read('rev-parse', '--verify', ref + '^{commit}').strip().decode('ascii')
        if not OID.fullmatch(oid) or ref != 'HEAD' and ref != oid:
            raise WorkbenchError('git_invalid_commit')
        return oid

    def tree(self, commit: str) -> dict[str, dict[str, str]]:
        return _listing(self.read('ls-tree', '-r', '-z', '--full-tree', commit))

    def index(self, include_untracked: bool) -> dict[str, dict[str, str]]:
        options = ['--others', '--exclude-standard'] if include_untracked else []
        return _listing(self.read('ls-files', '-t', '--stage', '-z', '--cached', *options), index=True)

    def blobs(self, rows: dict[str, dict[str, str]], limit: int | None = None) -> dict[str, bytes]:
        """逐个请求固定对象并检查类型、长度、对象号，整批只启动一次 Git。"""
        wanted = {n: r['oid'] for n, r in rows.items() if not _excluded(n, r['mode'])}
        if not wanted:
            return {}
        proc = subprocess.Popen([*self.prefix, 'cat-file', '--batch'], cwd=self.root,
                                env=_git_environment(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL,
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        output: dict[str, bytes] = {}
        errors: list[Exception] = []

        def collect() -> None:
            remaining = MAX_TREE_BYTES if limit is None else limit
            try:
                assert proc.stdin is not None and proc.stdout is not None
                with proc.stdin as sink, proc.stdout as stream:
                    for name, oid in wanted.items():
                        self.budget.check()
                        sink.write(oid.encode() + b'\n')
                        sink.flush()
                        header = stream.readline(128).split()
                        if len(header) != 3 or header[:2] != [oid.encode(), b'blob'] or not header[2].isdigit():
                            raise WorkbenchError('git_invalid_response')
                        size = int(header[2])
                        if size > MAX_FILE_BYTES or size > remaining:
                            raise WorkbenchError('review_source_limit')
                        data = stream.read(size)
                        if len(data) != size or stream.read(1) != b'\n' or _blob(data, len(oid)) != oid:
                            raise WorkbenchError('git_invalid_response')
                        remaining -= size
                        output[name] = data
            except Exception as error:
                errors.append(error)

        worker = threading.Thread(target=collect, name='awu-java-review-blobs', daemon=True)
        worker.start()
        try:
            while worker.is_alive() or proc.poll() is None:
                self.budget.check()
                if errors:
                    raise errors[0]
                if worker.is_alive():
                    worker.join(.05)
                else:
                    time.sleep(.01)
            if errors:
                raise errors[0]
            if proc.returncode or len(output) != len(wanted):
                raise WorkbenchError('git_read_failed')
            return output
        finally:
            if proc.poll() is None:
                proc.kill()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                UNCONFIRMED_GIT.append(proc)
                raise WorkbenchError('git_cleanup_unconfirmed')
            worker.join(timeout=2)
            if worker.is_alive():
                raise WorkbenchError('git_cleanup_unconfirmed')


def _disk(root: str, name: str, limit: int, budget: SearchBudget) -> bytes | None:
    target = safe_document_path(root, name)
    try:
        before = target.stat()
    except (FileNotFoundError, NotADirectoryError):
        return None
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise WorkbenchError('review_unsafe_file')
    if before.st_size > min(limit, MAX_FILE_BYTES):
        raise WorkbenchError('review_source_limit')
    with target.open('rb') as stream:
        if (_descriptor_path(stream) != target or _stat_key(os.fstat(stream.fileno())) != _stat_key(before)
                or safe_document_path(root, name) != target):
            raise WorkbenchError('review_source_changed')
        budget.check()
        data = stream.read(before.st_size + 1)
        if (len(data) != before.st_size or _stat_key(before) != _stat_key(os.fstat(stream.fileno()))
                or _stat_key(before) != _stat_key(target.stat())):
            raise WorkbenchError('review_source_changed')
    return data


def _snapshot(ref: str, commit: str, rows: dict[str, dict[str, str]], files: dict[str, bytes],
              **metadata: Any) -> dict[str, Any]:
    manifest: dict[str, Any] = {}
    gaps: list[dict[str, str]] = []
    excluded: list[dict[str, str]] = []
    dependencies, config, generated = {}, {}, {}
    for name, row in sorted(rows.items()):
        reason = _excluded(name, row['mode'])
        if reason:
            # 无关的资源不应令所有入口的分析降级。真正缺失的分析输入仍明确进入缺口。
            target = gaps if reason == 'submodule' or Path(name.lower()).suffix in ANALYZED_TYPES else excluded
            target.append({'path': name, 'reason': reason})
            manifest[name] = {**row, 'reason': reason}
            continue
        data = files[name]
        digest = hashlib.sha256(data).hexdigest()
        manifest[name] = {**row, 'sha256': digest, 'size': len(data)}
        path = Path(name.lower())
        if path.name in BUILD_FILES or path.suffix in ('.lock', '.lockfile'):
            dependencies[name] = digest
        if path.suffix in ('.xml', '.yaml', '.yml', '.properties', '.toml', '.conf', '.json', '.ini', '.config'):
            config[name] = digest
        if path.suffix == '.java' and any(part.startswith('generated') for part in path.parts[:-1]):
            generated[name] = digest
    # 外部依赖、实际 JDK 和运行配置由分析器另行记录，不从构建文件猜测已安装内容。
    tools = [Path(__file__).with_name(n) for n in ('Analyzer.java', 'analyzer.py')]
    profile = {'targetJava': 17, 'toolDigest': _digest({
        p.name: hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None for p in tools}),
        'dependencyDigest': _digest(dependencies), 'dependencyFiles': sorted(dependencies),
        'configDigest': _digest(config), 'generatedDigest': _digest(generated)}
    snapshot = {'schema': 'java-source/1', 'commit': commit, 'manifest': manifest, 'gaps': gaps, 'excluded': excluded,
                'profile': profile, **metadata}
    return {'id': _digest(snapshot), 'ref': ref, 'files': files, **snapshot}


def _working(git: _Git, commit: str, tree: dict[str, dict[str, str]], include: bool) -> dict[str, Any]:
    listing = git.index(include)
    index = {name: row for name, row in listing.items() if row['oid']}
    staged = sorted(n for n in tree.keys() | index.keys() if tree.get(n) != index.get(n))
    rows: dict[str, dict[str, str]] = {}
    files: dict[str, bytes] = {}
    remaining = MAX_TREE_BYTES
    for name, row in listing.items():
        git.budget.check()
        if _excluded(name, row['mode']):
            rows[name] = {'mode': row['mode'], 'oid': ''}
            continue
        data = _disk(git.root, name, remaining, git.budget)
        if data is None:
            if not row['oid']:
                raise WorkbenchError('review_source_changed')
            continue
        files[name] = data
        remaining -= len(data)
        rows[name] = {'mode': row['mode'], 'oid': _blob(data, len(commit))}
    # 按原始字节对照索引。绝不调用仓库 clean/smudge 过滤器，CRLF 差异也保留。
    unstaged = sorted(n for n, r in index.items() if not _excluded(n, r['mode']) and rows.get(n) != r)
    index_files = git.blobs({n: index[n] for n in unstaged}, remaining)
    result = _snapshot('WORKTREE', commit, rows, files, index=index,
                       indexDigest=_digest(index), staged=staged, unstaged=unstaged,
                       untracked=sorted(listing.keys() - index.keys()), includeUntracked=include,
                       deleted=sorted(tree.keys() - rows.keys()))
    # 再读全量内容。单看时间戳无法识别同长度改写或读取期间删除后重建。
    for name, row in listing.items():
        git.budget.check()
        if not _excluded(name, row['mode']) and _disk(git.root, name, MAX_FILE_BYTES, git.budget) != files.get(name):
            raise WorkbenchError('review_source_changed')
    if git.index(include) != listing:
        raise WorkbenchError('review_source_changed')
    return {**result, 'indexFiles': index_files}


def freeze(identity: WorkspaceIdentity, base: str, head: str, cancelled: threading.Event, *,
           managed: dict | None = None, include_untracked: bool = False,
           merge_base: bool = False) -> tuple[dict[str, Any], dict[str, Any]]:
    """只接收完整提交号、HEAD 或右侧 WORKTREE。仅在明确要求时计算公共祖先。"""
    budget = SearchBudget(cancelled)
    budget.deadline = time.monotonic() + MAX_SECONDS
    budget.check()
    if (not isinstance(base, str) or not isinstance(head, str)
            or base != 'HEAD' and not OID.fullmatch(base.lower())
            or head not in ('HEAD', 'WORKTREE') and not OID.fullmatch(head.lower())
            or type(merge_base) is not bool or type(include_untracked) is not bool):
        raise WorkbenchError('invalid_request')
    if managed is not None and (not isinstance(managed, dict) or managed.get('ownerId') != identity.ownerId
                                or managed.get('sessionId') != identity.sessionId
                                or not (Path(identity.workingDir) / '.git').is_file()):
        raise WorkbenchError('git_managed_identity_changed')
    try:
        git = _Git(identity.workingDir, budget, managed)
        uses_head = base == 'HEAD' or head in ('HEAD', 'WORKTREE')
        symbolic = git.read('rev-parse', '--symbolic-full-name', 'HEAD') if uses_head else None
        expected = {ref: git.resolve(ref if ref == 'HEAD' else ref.lower())
                    for ref in dict.fromkeys((base, 'HEAD' if head == 'WORKTREE' else head))}
        left = expected[base]
        right = expected['HEAD' if head == 'WORKTREE' else head]
        if merge_base:
            candidates = git.read('merge-base', '--all', left, right).decode('ascii').splitlines()
            if not candidates or not all(OID.fullmatch(c) for c in candidates):
                raise WorkbenchError('git_invalid_response')
            if len(candidates) != 1:
                raise AmbiguousMergeBase(candidates)
            left = candidates[0]
        tree = git.tree(left)
        context = {'targetCommit': expected[base]} if merge_base else {}
        first = _snapshot(base, left, tree, git.blobs(tree), **context)
        if head == 'WORKTREE':
            second = _working(git, right, tree if right == left else git.tree(right), include_untracked)
        elif left == right:
            second = _snapshot(head, right, tree, dict(first['files']))
        else:
            tree = git.tree(right)
            second = _snapshot(head, right, tree, git.blobs(tree))
        # 同一提交的源码标识与引用方式无关，检出分支仅绑定报告发布资格。
        if head == 'HEAD' and symbolic:
            second['checkoutRef'] = symbolic.decode('utf-8').rstrip('\r\n')
        if managed and _Git(identity.workingDir, budget, managed).prefix != git.prefix:
            raise WorkbenchError('git_managed_identity_changed')
        if uses_head and (git.resolve('HEAD') != expected['HEAD']
                          or git.read('rev-parse', '--symbolic-full-name', 'HEAD') != symbolic):
            raise WorkbenchError('review_source_changed')
        budget.check()
        return first, second
    except (OSError, UnicodeError) as error:
        raise WorkbenchError('review_source_unavailable') from error
