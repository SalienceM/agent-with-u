"""读取当前 Session 范围内指定 Git 版本的 Java 源码。"""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import threading
from typing import Any

from .engine_workbench import WorkbenchError, WorkspaceIdentity
from .workspace_documents import _descriptor_path, _stat_key, decode_document, guarded_parent, safe_document_path
from .workspace_search import SearchBudget, _git_capture, _git_prefix

MAX_FILES = 256
MAX_FILE_BYTES = 512 * 1024
MAX_SOURCE_BYTES = 2 * 1024 * 1024
OID = rb'(?:[0-9a-f]{40}|[0-9a-f]{64})'
COMMIT_REF = re.compile(OID.decode(), re.ASCII | re.IGNORECASE)
FILE_LIMIT = 'Java 源文件数量超过采集上限，仅显示部分文件。'
SIZE_LIMIT = '部分 Java 源文件超过单文件大小上限，已略过。'
TOTAL_LIMIT = 'Java 源码超过本次总大小上限，仅显示部分文件。'
READ_ERROR = '部分 Java 源文件无法安全读取或解码，已略过。'
INDEX_LIMIT = '未取得完整 Git 索引状态，部分已修改的同名文件可能未被优先采集。'
WORKTREE_CHANGED = '采集期间工作区发生变化，本次结果可能包含不同时刻的文件。'


def _repository(workspace: str) -> tuple[str, str]:
    here = Path(workspace).resolve(strict=True)
    if any(part.lower() == '.git' for part in here.parts):
        raise WorkbenchError('invalid_path')
    for parent in (here, *here.parents):
        if os.path.lexists(parent / '.git'):
            prefix = here.relative_to(parent).as_posix()
            return str(parent), '' if prefix == '.' else prefix + '/'
    raise WorkbenchError('git_repository_unavailable')


def _directory_scope(relative: str) -> str:
    if (not isinstance(relative, str) or len(relative) > 4096
            or any(ord(char) < 32 or char in '\\:' for char in relative)):
        raise WorkbenchError('invalid_path')
    if not relative:
        return ''
    if any(part.casefold() in ('', '.', '..', '.git') for part in relative.split('/')):
        raise WorkbenchError('invalid_path')
    return relative + '/'


def _source_path(raw: bytes, prefix: str, scope: str, warnings: set[str]) -> str | None:
    if not raw.endswith(b'.java'):
        return None
    try:
        path = raw.decode('utf-8', errors='strict')
    except UnicodeDecodeError:
        warnings.add(READ_ERROR)
        return None
    if not path.startswith(scope):
        raise WorkbenchError('outside_workspace')
    relative = path[len(prefix):]
    if ('\\' in relative or ':' in relative or len(relative) > 4096
            or any(part.casefold() in ('', '.', '..', '.git') for part in relative.split('/'))):
        warnings.add(READ_ERROR)
        return None
    return relative


def _tree_index(root: str, git: list[str], prefix: str, scope: str, ref: str, budget: SearchBudget,
                warnings: set[str]) -> dict[str, tuple[bytes, int] | None]:
    commit = ref.lower().encode('ascii')
    resolved = _git_capture(root, git + ['rev-parse', '--verify', ref + '^{commit}'], budget).strip()
    if resolved != commit:
        raise WorkbenchError('git_invalid_commit')
    listing = _git_capture(root, git + ['ls-tree', '-r', '-l', '-z', '--full-tree', ref,
                                        '--', scope or '.'], budget)
    entries: dict[str, tuple[bytes, int] | None] = {}
    for line in listing.split(b'\0'):
        budget.check()
        header, _, raw = line.partition(b'\t')
        name = _source_path(raw, prefix, scope, warnings)
        if name is None:
            continue
        if header.startswith((b'120000 ', b'160000 ')):
            entries[name] = None
            continue
        match = re.fullmatch(rb'100(?:644|755) blob (' + OID + rb') +(\d+)', header)
        if not match:
            raise WorkbenchError('git_invalid_response')
        entries[name] = (match[1], int(match[2]))
    return entries


def _tree_files(root: str, git: list[str], tree: dict[str, tuple[bytes, int] | None],
                selection: list[str] | None, budget: SearchBudget, warnings: set[str]) -> list[tuple[str, bytes]]:
    entries: list[tuple[str, bytes, int]] = []
    total = 0
    for name in tree if selection is None else selection:
        entry = tree.get(name)
        if entry is None:
            continue
        oid, size = entry
        if size > MAX_FILE_BYTES:
            warnings.add(SIZE_LIMIT)
            continue
        if len(entries) >= MAX_FILES:
            warnings.add(FILE_LIMIT)
            break
        if total + size > MAX_SOURCE_BYTES:
            warnings.add(TOTAL_LIMIT)
            if selection is not None:
                continue
            break
        entries.append((name, oid, size))
        total += size
    if not entries:
        return []
    # 批量读取同一不可变树的普通 blob，绕过 checkout、过滤器和工作区文件。
    object_ids = b''.join(oid + b'\n' for _, oid, _ in entries)
    data = _git_capture(root, git + ['cat-file', '--batch'], budget, input_data=object_ids,
                        max_bytes=total + 128 * len(entries))
    stream = io.BytesIO(data)
    sources = []
    for name, oid, size in entries:
        budget.check()
        if stream.readline(128) != oid + b' blob ' + str(size).encode() + b'\n':
            raise WorkbenchError('git_invalid_response')
        blob = stream.read(size)
        if len(blob) != size or stream.read(1) != b'\n':
            raise WorkbenchError('git_invalid_response')
        sources.append((name, blob))
    if stream.read(1):
        raise WorkbenchError('git_invalid_response')
    return sources


def _index_files(root: str, git: list[str], prefix: str, scope: str, budget: SearchBudget,
                 warnings: set[str]) -> list[str]:
    output = _git_capture(root, git + ['ls-files', '-t', '--stage', '-z', '--cached', '--others',
                                       '--exclude-standard', '--', scope or '.'], budget)
    names: set[str] = set()
    for line in output.split(b'\0'):
        budget.check()
        if not line:
            continue
        if line.startswith(b'? '):
            raw = line[2:]
        else:
            header, _, raw = line.partition(b'\t')
            if not re.fullmatch(rb'[A-Z] (?:100644|100755) ' + OID + rb' [0-3]', header):
                continue  # Git symlink、子模块，包括在 Windows 上检出为普通文件的符号链接。
        name = _source_path(raw, prefix, scope, warnings)
        if name is not None:
            names.add(name)
    return sorted(names)


def _disk_key(workspace: str, name: str) -> tuple[int, ...] | None:
    try:
        info = safe_document_path(workspace, name).stat()
    except (FileNotFoundError, NotADirectoryError):
        return None  # 索引仍列出已从工作区删除的文件。
    except WorkbenchError as error:
        if error.reason == 'linked_path':
            return ()  # 存在被排除的链接，不能为对侧出具缺失证明。
        raise
    return _stat_key(info) if stat.S_ISREG(info.st_mode) else ()


_INDEX_STAT = re.compile(rb'  ctime: (\d+):(\d+)\n  mtime: (\d+):(\d+)\n'
                         rb'  dev: \d+\tino: \d+\n  uid: \d+\tgid: \d+\n'
                         rb'  size: (\d+)\tflags: [0-9a-fA-F]+\n')


def _worktree_candidates(workspace: str, root: str, git: list[str], prefix: str, scope: str,
                         tree: dict[str, tuple[bytes, int] | None], budget: SearchBudget,
                         warnings: set[str]) -> tuple[set[str], set[str]]:
    # 只读 Git 索引的对象号和 stat 缓存。直接 diff 工作区可能启动仓库配置的 clean 过滤器。
    # stat 不同只用于优先取样，最终差异由两侧实际读出的源码证明。
    def membership_only() -> tuple[set[str], set[str]]:
        # 索引过大或本机 Git 输出不同，仍按同一对比的成员集合采集，同时明确优先级受限。
        warnings.add(INDEX_LIMIT)
        return set(_index_files(root, git, prefix, scope, budget, warnings)), set()

    try:
        listing = _git_capture(root, git + ['ls-files', '-t', '--stage', '--debug', '-z', '--cached',
                                            '--others', '--exclude-standard', '--', scope or '.'], budget)
    except WorkbenchError as error:
        if error.reason == 'git_output_limit':
            return membership_only()
        raise
    names: set[str] = set()
    changed: set[str] = set()
    by_directory: dict[str, dict[str, tuple[int, int, int]]] = {}
    pos = 0
    while pos < len(listing):
        budget.check()
        end = listing.find(b'\0', pos)
        if end < 0:
            raise WorkbenchError('git_invalid_response')
        entry = listing[pos:end]
        pos = end + 1
        if entry.startswith(b'? '):
            name = _source_path(entry[2:], prefix, scope, warnings)
            if name is not None:
                names.add(name)
                changed.add(name)
            continue
        index_stat = _INDEX_STAT.match(listing, pos)
        if not index_stat:
            return membership_only()
        pos = index_stat.end()
        header, _, raw = entry.partition(b'\t')
        regular = re.fullmatch(rb'[A-Z] (?:100644|100755) (' + OID + rb') ([0-3])', header)
        name = _source_path(raw, prefix, scope, warnings)
        if name is None or regular is None:
            continue
        names.add(name)
        base = tree.get(name)
        if base is None or regular[1] != base[0] or regular[2] != b'0':
            changed.add(name)
            continue
        ctime_s, ctime_ns, mtime_s, mtime_ns, size = map(int, index_stat.groups())
        directory, _, filename = name.rpartition('/')
        by_directory.setdefault(directory, {})[filename] = (size, mtime_s * 10**9 + mtime_ns,
                                                            ctime_s * 10**9 + ctime_ns)
    # 同一目录只固定一次，仅读目录项的 stat。采集正文时仍逐文件复核实际句柄。
    workspace_root = Path(workspace)
    for directory, expected in by_directory.items():
        budget.check()
        folder = workspace_root / directory
        prefix_in_workspace = directory + '/' if directory else ''
        try:
            with guarded_parent(workspace_root, folder / '.awu-walkthrough-boundary') as fd:
                with os.scandir(folder if fd is None else fd) as entries:
                    for item in entries:
                        budget.check()
                        previous = expected.pop(item.name, None)
                        if previous is None:
                            continue
                        info = item.stat(follow_symlinks=False)
                        if not stat.S_ISREG(info.st_mode) or previous != _stat_key(info)[2:]:
                            changed.add(prefix_in_workspace + item.name)
        except (FileNotFoundError, NotADirectoryError):
            pass
        except (OSError, WorkbenchError):
            budget.check()
            warnings.add(READ_ERROR)
        changed.update(prefix_in_workspace + filename for filename in expected)
    return names, changed


def _comparison_selection(first: set[str], second: set[str], changed: set[str],
                          warnings: set[str]) -> list[str]:
    candidates = first | second
    changed.update(first ^ second)
    if len(candidates) > MAX_FILES:
        warnings.add(FILE_LIMIT)

    def priority(name: str) -> tuple[bool, bool, str]:
        test = any(part.casefold() in ('test', 'tests', 'testfixtures', 'integrationtest', 'androidtest')
                   for part in name.split('/')[:-1]) or name.endswith(('Test.java', 'Tests.java', 'ITCase.java'))
        return name not in changed, test, name

    return sorted(candidates, key=priority)[:MAX_FILES]


def _worktree_files(workspace: str, root: str, git: list[str], prefix: str, scope: str,
                    budget: SearchBudget, warnings: set[str], selection: list[str] | None = None,
                    absent: set[str] | None = None) -> list[tuple[str, bytes]]:
    names = _index_files(root, git, prefix, scope, budget, warnings)
    if len(names) > MAX_FILES:
        warnings.add(FILE_LIMIT)
    witnesses: dict[str, tuple[int, ...] | None] = {}
    sources = []
    total = 0
    members = set(names)
    for name in names[:MAX_FILES] if selection is None else selection:
        budget.check()
        try:
            key = _disk_key(workspace, name)
            witnesses[name] = key
            if not key:
                if key is None and absent is not None:
                    absent.add(name)
                continue
            if name not in members:
                continue
            if key[2] > MAX_FILE_BYTES:
                warnings.add(SIZE_LIMIT)
                continue
            if total + key[2] > MAX_SOURCE_BYTES:
                warnings.add(TOTAL_LIMIT)
                if selection is not None:
                    continue
                break
            target = safe_document_path(workspace, name)
            flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0)
            with os.fdopen(os.open(target, flags), 'rb') as stream:
                if _descriptor_path(stream) != target or _stat_key(os.fstat(stream.fileno())) != key:
                    warnings.add(WORKTREE_CHANGED)
                    continue
                data = stream.read(key[2] + 1)
                if len(data) != key[2] or _stat_key(os.fstat(stream.fileno())) != key:
                    warnings.add(WORKTREE_CHANGED)
                    continue
            total += len(data)
            sources.append((name, data))
        except (OSError, WorkbenchError):
            warnings.add(READ_ERROR)
    # 再枚举成员，复核文件身份、长度及修改时间；并发变化时不能宣称完整快照。
    if _index_files(root, git, prefix, scope, budget, warnings) != names:
        warnings.add(WORKTREE_CHANGED)
    for name, key in witnesses.items():
        budget.check()
        try:
            if _disk_key(workspace, name) != key:
                warnings.add(WORKTREE_CHANGED)
        except (OSError, WorkbenchError):
            warnings.add(WORKTREE_CHANGED)
    if absent is not None and WORKTREE_CHANGED in warnings:
        absent.clear()
    return sources


def walkthrough_sources(identity: WorkspaceIdentity, ref: str, cancelled: threading.Event, *,
                        managed: dict | None = None, scope_path: str = '', comparison_ref: str = '') -> dict[str, Any]:
    refs = (ref,) if comparison_ref == '' else (ref, comparison_ref)
    if not all(isinstance(item, str) and (item == 'WORKTREE' or COMMIT_REF.fullmatch(item)) for item in refs):
        raise WorkbenchError('invalid_request')
    if comparison_ref and ref.upper() == comparison_ref.upper():
        raise WorkbenchError('invalid_request')
    if managed and (managed['ownerId'] != identity.ownerId or managed['sessionId'] != identity.sessionId):
        raise WorkbenchError('git_managed_identity_changed')
    folder = _directory_scope(scope_path)
    budget = SearchBudget(cancelled)
    budget.check()
    root, prefix = _repository(identity.workingDir)
    scope = prefix + folder
    if folder and 'WORKTREE' in refs:
        safe_document_path(identity.workingDir, scope_path)
    git = _git_prefix(root, budget, managed)
    warnings: set[str] = set()
    trees = {item: _tree_index(root, git, prefix, scope, item.lower(), budget, warnings)
             for item in refs if item != 'WORKTREE'}
    selection = None
    absent: set[str] = set()
    if comparison_ref:
        first = next(iter(trees.values()))
        if 'WORKTREE' in refs:
            other, changed = _worktree_candidates(identity.workingDir, root, git, prefix, scope, first, budget, warnings)
        else:
            second = trees[comparison_ref]
            other = {name for name, entry in second.items() if entry is not None}
            changed = {name for name in first.keys() & second.keys() if first[name] != second[name]}
        selection = _comparison_selection({name for name, entry in first.items() if entry is not None},
                                          other, changed, warnings)
    if ref == 'WORKTREE':
        sources = _worktree_files(identity.workingDir, root, git, prefix, scope, budget, warnings, selection,
                                  absent if selection is not None else None)
    else:
        tree = trees[ref]
        if selection is not None:
            absent.update(name for name in selection if name not in tree)
        sources = _tree_files(root, git, tree, selection, budget, warnings)
    rows = []
    manifest = hashlib.sha256()
    total = 0
    for name, data in sources:
        budget.check()
        doc = decode_document(data, complete=True)
        if doc['reasonCode'] not in ('', 'mixed_eol', 'replacement_character'):
            warnings.add(READ_ERROR)
            continue
        row = {'path': name, 'text': doc['text']}
        size = len(json.dumps(row, ensure_ascii=False).encode('utf-8')) + 2
        if total + size > MAX_SOURCE_BYTES:
            warnings.add(TOTAL_LIMIT)
            if selection is not None:
                continue
            break
        total += size
        rows.append(row)
        manifest.update(name.encode('utf-8') + b'\0' + hashlib.sha256(data).digest())
    absent_paths = []
    for name in sorted(absent):
        size = len(json.dumps(name, ensure_ascii=False).encode('utf-8')) + 2
        if total + size > MAX_SOURCE_BYTES:
            warnings.add(TOTAL_LIMIT)
            continue
        total += size
        absent_paths.append(name)
    if ref == 'WORKTREE' and absent_paths:
        manifest.update(b'\0absent\0' + b'\0'.join(name.encode('utf-8') for name in absent_paths))
    budget.check()
    return {'status': 'ok', 'workspace': identity.to_dict(), 'files': rows,
            'kind': 'worktree' if ref == 'WORKTREE' else 'commit',
            'version': manifest.hexdigest() if ref == 'WORKTREE' else ref.lower(),
            'warnings': sorted(warnings), 'complete': not warnings,
            **({'absentPaths': absent_paths} if selection is not None else {})}
