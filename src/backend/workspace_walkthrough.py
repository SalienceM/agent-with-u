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
from .workspace_documents import _descriptor_path, _stat_key, decode_document, safe_document_path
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


def _tree_files(root: str, git: list[str], prefix: str, scope: str, ref: str, budget: SearchBudget,
                warnings: set[str]) -> list[tuple[str, bytes]]:
    commit = ref.lower().encode('ascii')
    resolved = _git_capture(root, git + ['rev-parse', '--verify', ref + '^{commit}'], budget).strip()
    if resolved != commit:
        raise WorkbenchError('git_invalid_commit')
    listing = _git_capture(root, git + ['ls-tree', '-r', '-l', '-z', '--full-tree', ref,
                                        '--', scope or '.'], budget)
    entries: list[tuple[str, bytes, int]] = []
    total = 0
    for line in listing.split(b'\0'):
        budget.check()
        header, _, raw = line.partition(b'\t')
        name = _source_path(raw, prefix, scope, warnings)
        if name is None or header.startswith((b'120000 ', b'160000 ')):
            continue
        match = re.fullmatch(rb'100(?:644|755) blob (' + OID + rb') +(\d+)', header)
        if not match:
            raise WorkbenchError('git_invalid_response')
        size = int(match[2])
        if size > MAX_FILE_BYTES:
            warnings.add(SIZE_LIMIT)
            continue
        if len(entries) >= MAX_FILES:
            warnings.add(FILE_LIMIT)
            break
        if total + size > MAX_SOURCE_BYTES:
            warnings.add(TOTAL_LIMIT)
            break
        entries.append((name, match[1], size))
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
            return None
        raise
    return _stat_key(info) if stat.S_ISREG(info.st_mode) else None


def _worktree_files(workspace: str, root: str, git: list[str], prefix: str, scope: str,
                    budget: SearchBudget, warnings: set[str]) -> list[tuple[str, bytes]]:
    names = _index_files(root, git, prefix, scope, budget, warnings)
    if len(names) > MAX_FILES:
        warnings.add(FILE_LIMIT)
    witnesses: dict[str, tuple[int, ...] | None] = {}
    sources = []
    total = 0
    for name in names[:MAX_FILES]:
        budget.check()
        try:
            key = _disk_key(workspace, name)
            witnesses[name] = key
            if key is None:
                continue
            if key[2] > MAX_FILE_BYTES:
                warnings.add(SIZE_LIMIT)
                continue
            if total + key[2] > MAX_SOURCE_BYTES:
                warnings.add(TOTAL_LIMIT)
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
    return sources


def walkthrough_sources(identity: WorkspaceIdentity, ref: str, cancelled: threading.Event, *,
                        managed: dict | None = None, scope_path: str = '') -> dict[str, Any]:
    if not isinstance(ref, str) or ref != 'WORKTREE' and not COMMIT_REF.fullmatch(ref):
        raise WorkbenchError('invalid_request')
    if managed and (managed['ownerId'] != identity.ownerId or managed['sessionId'] != identity.sessionId):
        raise WorkbenchError('git_managed_identity_changed')
    folder = _directory_scope(scope_path)
    budget = SearchBudget(cancelled)
    budget.check()
    root, prefix = _repository(identity.workingDir)
    scope = prefix + folder
    if folder and ref == 'WORKTREE':
        safe_document_path(identity.workingDir, scope_path)
    git = _git_prefix(root, budget, managed)
    warnings: set[str] = set()
    if ref == 'WORKTREE':
        sources = _worktree_files(identity.workingDir, root, git, prefix, scope, budget, warnings)
    else:
        sources = _tree_files(root, git, prefix, scope, ref.lower(), budget, warnings)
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
        total += len(json.dumps(row, ensure_ascii=False).encode('utf-8')) + 2
        if total > MAX_SOURCE_BYTES:
            warnings.add(TOTAL_LIMIT)
            break
        rows.append(row)
        manifest.update(name.encode('utf-8') + b'\0' + hashlib.sha256(data).digest())
    budget.check()
    return {'status': 'ok', 'workspace': identity.to_dict(), 'files': rows,
            'kind': 'worktree' if ref == 'WORKTREE' else 'commit',
            'version': manifest.hexdigest() if ref == 'WORKTREE' else ref.lower(),
            'warnings': sorted(warnings), 'complete': not warnings}
