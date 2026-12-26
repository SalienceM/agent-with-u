"""在仓外对已冻结的内存源码运行 JDK Tree API，输出可反查的声明与调用点。"""
from __future__ import annotations

import base64
from collections import defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import tempfile
import threading
import time
from typing import Any, Iterator
from xml.parsers import expat

_SOURCE = Path(__file__).with_name('Analyzer.java').resolve()
_TIMEOUT = 90
_MAX_BYTES = 96 * 1024 * 1024
_MAX_ROWS = 750_000
_MAX_OUTPUT = 128 * 1024 * 1024
_TABLE = r'([\w$]+(?:\.[\w$]+)?)'
_SQL = {
    'READ': re.compile(r'^select\b[^;]*?\bfrom\s+' + _TABLE + r'(?=\s|;|$)', re.I | re.S),
    'WRITE': re.compile(r'^(?:insert\s+into|replace\s+into|update|delete\s+from)\s+' +
                        _TABLE + r'(?=\s|;|\(|$)', re.I),
}


def _java() -> Path:
    # 不查找相对 PATH、当前目录、项目指定的 wrapper 或 JVM 选项。
    suffix = '.exe' if os.name == 'nt' else ''
    for part in os.get_exec_path():
        binary = Path(part) / ('java' + suffix)
        if binary.is_absolute() and binary.is_file() and binary.resolve().with_name('javac' + suffix).is_file():
            return binary.resolve()
    raise ValueError('执行节点 PATH 中未找到可用的 JDK 17 或更高版本')


def _check(cancelled: threading.Event) -> None:
    if cancelled.is_set():
        raise ValueError('cancelled')


def _run(folder: Path, sources: dict[str, bytes], cancelled: threading.Event) -> Iterator[list[str]]:
    launcher = folder / _SOURCE.name
    launcher.write_bytes(_SOURCE.read_bytes())
    with (folder / 'sources.bin').open('wb') as stream:
        stream.write(struct.pack('>I', len(sources)))
        for name, data in sources.items():
            _check(cancelled)
            for part in (name.encode('utf-8'), data):
                stream.write(struct.pack('>I', len(part)))
                stream.write(part)
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE'}}
    env.update(TEMP=str(folder), TMP=str(folder), HOME=str(folder), USERPROFILE=str(folder))
    argv = [str(_java()), '-Xmx768m', '-XX:ActiveProcessorCount=2', '-Dfile.encoding=UTF-8',
            '-Duser.home=' + str(folder), '-Djava.io.tmpdir=' + str(folder), '--class-path', str(folder),
            '--source', '17', str(launcher)]
    deadline = time.monotonic() + _TIMEOUT
    with (folder / 'output').open('w+b') as out:
        # 只创建一个 Java 进程。它只读取内存文件对象，不派生构建进程。
        proc = subprocess.Popen(argv, cwd=folder, env=env, stdin=subprocess.DEVNULL,
            stdout=out, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        try:
            while proc.poll() is None:
                _check(cancelled)
                if time.monotonic() > deadline:
                    raise ValueError('Java 源码分析超时')
                cancelled.wait(.05)
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait()
        if proc.returncode:
            raise ValueError('Java 分析进程失败，请核对执行节点的 JDK 17+ 与可用内存')
        if out.tell() > _MAX_OUTPUT:
            raise ValueError('Java 分析结果超出上限')
        out.seek(0)
        for index, raw in enumerate(out):
            _check(cancelled)
            if index >= _MAX_ROWS:
                raise ValueError('Java 证据条数超出上限')
            kind, *fields = raw.rstrip(b'\r\n').split(b'\t')
            yield [kind.decode('ascii'), *(base64.b64decode(f, validate=True).decode('utf-8') for f in fields)]


def _sql(method: dict[str, Any], sql: str, evidence: dict[str, Any]) -> None:
    # 不从方法名推断效果。只识别单表静态声明，动态表、嵌套、拼接、过程保留缺口。
    sql = sql.strip()
    value = sql.rstrip(';')
    if not re.search(r'\$\{|;|--|/\*|\b(?:join|union|call)\b|\(\s*select\b', value, re.I):
        # 引号内的 from 只是字符串。带引号的对象、多个表等需要方言解析器。
        value = re.sub(r"'(?:''|[^'])*'", "?", value)
        for kind, pattern in _SQL.items():
            match = pattern.match(value)
            if match and not re.match(r'\s*,', value[match.end():]):
                method['features'].append(dict(evidence, kind=kind, value=match[1],
                    sqlHash=hashlib.sha256(re.sub(r'\r\n?|\n', ' ', sql).encode()).hexdigest()))
                return
    method['unknowns'].append(f"{evidence.get('file', method['file'])}:{evidence['line']} 动态或未支持的 SQL")


def _mappings(data: bytes) -> list[tuple[str, str, str, int, int]]:
    """MyBatis XML 仅认 mapper 的直接子节点，不解析外部实体或动态片段。"""
    parser = expat.ParserCreate()
    entries: list[tuple[str, str, str, int, int]] = []
    namespace = statement = ''
    start = depth = 0
    chunks: list[str] = []
    dynamic = False

    def begin(tag: str, attrs: dict[str, str]) -> None:
        nonlocal namespace, statement, start, depth, dynamic
        depth += 1
        if depth == 1 and tag == 'mapper':
            namespace = attrs.get('namespace', '')
        if depth == 2 and tag in {'select', 'insert', 'delete', 'update'}:
            start = parser.CurrentLineNumber
            statement = attrs.get('id', '')
            dynamic = False
            chunks.clear()
        elif depth > 2:
            dynamic = True

    def finish(tag: str) -> None:
        nonlocal depth, statement
        if depth == 2 and statement:
            entries.append((namespace, statement, '?' if dynamic else ''.join(chunks), start, parser.CurrentLineNumber))
            statement = ''
        depth -= 1

    def reject_entity(*_: Any) -> None:
        raise ValueError('XML 实体声明不受支持')

    parser.EntityDeclHandler = reject_entity
    parser.StartElementHandler = begin
    parser.EndElementHandler = finish
    parser.CharacterDataHandler = lambda text: chunks.append(text) if statement else None
    parser.Parse(data, True)
    return entries


def _map_xml(files: dict[str, bytes], methods: list[dict[str, Any]], diagnostics: list[str],
             incomplete: set[str], cancelled: threading.Event) -> None:
    symbols: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    statements: dict[tuple[str, str], list[tuple[str, int, int, str]]] = defaultdict(list)
    for method in methods:
        symbols[method['owner'], method['name']].append(method)
    for path, data in sorted(files.items()):
        _check(cancelled)
        if not path.lower().endswith('.xml') or b'<mapper' not in data:
            continue
        try:
            mappings = _mappings(data)
        except (ValueError, expat.ExpatError, LookupError):
            incomplete.add(path)
            diagnostics.append(f'{path} 无法解析映射文件')
            continue
        for namespace, statement, sql, line, end in mappings:
            statements[namespace, statement].append((path, line, end, sql))
    for (namespace, statement), bindings in statements.items():
        matches = symbols.get((namespace, statement), [])
        if len(matches) == len(bindings) == 1:
            path, line, end, sql = bindings[0]
            _sql(matches[0], sql, {'file': path, 'line': line, 'end': end})
        else:
            for path, line, _, _ in bindings:
                incomplete.add(path)
                diagnostics.append(f'{path}:{line} 找不到唯一映射 {namespace}.{statement}')


def _link(methods: list[dict[str, Any]], supers: dict[str, set[str]], incomplete: set[str],
          diagnostics: list[str]) -> list[dict[str, Any]]:
    symbols: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for method in methods:
        symbols[method['id']].append(method)
    index = {symbol: group[0] for symbol, group in symbols.items() if len(group) == 1}
    for symbol, group in symbols.items():
        if len(group) > 1:
            incomplete.update(m['file'] for m in group)
            diagnostics.append(f'多个定义无法唯一定位 {symbol}')
    for method in index.values():
        calls = method['calls']
        method['calls'] = []
        for call in calls:
            if call['target'] in index:
                method['calls'].append(call)
            else:
                method['unknowns'].append(f"L{call['line']} 缺少唯一声明 {call['target']}")
        for i, step in enumerate(method['steps']):
            if 'target' in step and step['target'] not in index:
                del step['target']
                step['kind'] = 'UNKNOWN'
                method['flow'].append({'from': i, 'to': -3, 'kind': '缺少唯一声明'})
        if method['abstract']:
            # 仅展示静态候选，不凭单个实现类断定容器运行时的 Bean。
            todo, seen = list(supers.get(method['owner'], set())), set()
            while todo:
                child = todo.pop()
                if child not in seen:
                    seen.add(child)
                    todo.extend(supers.get(child, set()))
            suffix = method['id'][len(method['owner']):]
            candidates = sorted(c + suffix for c in seen if c + suffix in index and not index[c + suffix]['abstract'])
            if candidates:
                method['candidates'] = candidates
                method['unknowns'].append(f'有 {len(candidates)} 个静态实现候选，实际分派未知')
            elif not any(f['kind'] in ('READ', 'WRITE') for f in method['features']) and not method['unknowns']:
                method['unknowns'].append('未找到实现或持久层映射')
    return sorted(index.values(), key=lambda m: (m['file'], m['line'], m['id']))


def _extract(sources: dict[str, bytes], diagnostics: list[str], incomplete: set[str],
             cancelled: threading.Event) -> tuple[list[dict[str, Any]], dict[str, set[str]], str, int]:
    methods: list[dict[str, Any]] = []
    stack: list[dict[str, Any]] = []
    supers: dict[str, set[str]] = defaultdict(set)
    generated: set[tuple[str, str, str]] = set()
    jdk = ''
    with tempfile.TemporaryDirectory(prefix='awu-java-facts-') as directory:
        for tag, *v in _run(Path(directory), sources, cancelled):
            if tag == 'TOOL':
                jdk = v[0]
            elif tag == 'END':
                errors = int(v[0])
                break
            elif tag == 'INCOMPLETE':
                incomplete.add(v[0])
            elif tag == 'GENERATED':
                path, line, annotation = v
                incomplete.add(path)
                generated.add((path, line, annotation))
            elif tag == 'SUPERTYPE':
                supers[v[1]].add(v[0])
            elif tag == 'ERROR':
                incomplete.add(v[0])
                diagnostics.append(f'{v[0]}:{v[1]} {v[2]}')
            elif tag == 'METHOD':
                symbol, name, owner, path, begin, last, digest, form, block_hash = v
                if path not in sources or not 1 <= int(begin) <= int(last):
                    raise ValueError('方法缺少源码定位')
                stack.append(dict(id=symbol, name=name, owner=owner, file=path, line=int(begin),
                    end=int(last), bodyHash=digest, abstract=form == 'abstract', calls=[],
                    entries=[], features=[], steps=[], unknowns=[], flow=[], blockHash=block_hash))
            elif tag == 'EDGE':
                caller, target, label = v
                stack[-1]['flow'].append({'from': int(caller), 'to': int(target), 'kind': label})
            elif tag == 'CLOSE':
                current = stack.pop()
                count = len(current['steps'])
                if any(not (-1 <= arc['from'] < count and (-3 <= arc['to'] <= -2 or 0 <= arc['to'] < count))
                       for arc in current['flow']):
                    raise ValueError('步骤引用无法定位')
                methods.append(current)
            elif tag == 'GAP':
                stack[-1]['unknowns'].append(f'L{v[0]} {v[1]}')
            elif tag == 'ENTRY':
                stack[-1]['entries'].append(v[0])
                stack[-1].setdefault('entry', v[0])
            else:
                begin, last, kind, label, target, depth, context, fingerprint = v
                evidence: dict[str, Any] = dict(line=int(begin), end=int(last))
                if fingerprint:
                    evidence['expressionHash'] = fingerprint
                if context:
                    evidence['context'] = context
                m = stack[-1]
                if tag == 'SQL':
                    _sql(m, label, evidence)
                elif tag == 'FEATURE':
                    m['features'].append(dict(evidence, kind=kind, value=label))
                elif tag in {'STEP','CALL'}:
                    if target:
                        evidence['target'] = target
                        m['calls'].append(dict(evidence, kind=kind))
                    m['steps'].append(dict(evidence, kind=kind, label=label, depth=int(depth)))
                else:
                    raise ValueError('未知 Java 分析记录')
        else:
            raise ValueError('Java 分析结果不完整')
    if stack:
        raise ValueError('缺少方法结束标记')
    if errors > 150:
        diagnostics.append(f'共 {errors} 条编译诊断，仅显示前 150 条')
    # 编译器的缺包诊断可能淹没更有用的生成源提示。每个文件仍列入缺口清单。
    if generated:
        notices = [f'{path}:{line} 检出 @{annotation}，仅分析已有源码，未运行或验证生成器'
                   for path, line, annotation in sorted(generated, key=lambda x: (x[0], int(x[1]), x[2]))[:50]]
        if len(generated) > 50:
            notices.append(f'共 {len(generated)} 处生成相关注解，仅显示前 50 条')
        diagnostics[:0] = notices
    return methods, supers, jdk, errors


def _comment_lines(raw: bytes) -> tuple[list[int], list[int]]:
    """按 Java 字面量、块注释和行注释状态统计，忽略空白行。只作提示，不作质量判决。"""
    state = ''
    comments = [0]
    occupied = [0]
    for line in raw.decode('utf-8').replace('\r\n', '\n').replace('\r', '\n').split('\n'):
        comment = state == '*/'
        i = 0
        while i < len(line):
            if state:
                if line.startswith(state, i):
                    i += len(state)
                    state = ''
                else:
                    i += 2 if state != '*/' and line[i] == '\\' else 1
            elif line.startswith('//', i):
                comment = True
                break
            elif line.startswith('/*', i):
                state, comment, i = '*/', True, i + 2
            elif line.startswith('"""', i):
                state, i = '"""', i + 3
            else:
                if line[i] in ('"', "'"):
                    state = line[i]
                i += 1
        if state in ('"', "'"):
            state = ''
        occupied.append(occupied[-1] + bool(line.strip()))
        comments.append(comments[-1] + (comment and bool(line.strip())))
    return occupied, comments


def _anchors(methods: list[dict[str, Any]], sources: dict[str, bytes], cancelled: threading.Event) -> None:
    path = ''
    for method in methods:
        _check(cancelled)
        begin, end = method['line'], method['end']
        if end - begin >= 19 and not method['abstract']:
            if method['file'] != path:
                path = method['file']
                occupied, comments = _comment_lines(sources[path])
            n = occupied[end] - occupied[begin - 1]
            notes = comments[end] - comments[begin - 1]
            if n >= 20 and notes * 10 < n:
                method['features'].append(dict(kind='LOW_COMMENT', value=f'{notes}/{n}', line=begin, end=end))
        # 序号只在同方法同规范化证据内累计，前方插行不会令锚点整体漂移。
        frequencies: dict[str, int] = defaultdict(int)
        for item in [*method['features'], *method['calls']]:
            key = json.dumps([method['id'], item['kind'], item.get('target', item.get('value')),
                              item.get('sqlHash'), item.get('context'), item.pop('expressionHash', None)],
                             separators=(',', ':'))
            frequencies[key] += 1
            item['anchor'] = hashlib.sha256(f"{key}:{frequencies[key]}".encode()).hexdigest()


def analyze(files: dict[str, bytes], cancelled: threading.Event) -> dict[str, Any]:
    _check(cancelled)
    diagnostics: list[str] = []
    incomplete: set[str] = set()
    sources: dict[str, bytes] = {}
    if sum(map(len, files.values())) > _MAX_BYTES:
        raise ValueError('冻结输入超出 Java 分析上限')
    # 原始字节摘要与结构摘要分离。即使注释、BOM 或换行变化，仍只能回到原始版本。
    source_hashes = {path: hashlib.sha256(raw).hexdigest() for path, raw in sorted(files.items())}
    for name, data in sorted(files.items()):
        if not name.endswith('.java'):
            continue
        if ('\\' in name or any(part in {'', '.', '..'} for part in name.split('/'))
                or any(ord(c) < 32 for c in name)):
            raise ValueError('无效 Java 源文件名')
        if name.split('/')[-1] == 'module-info.java':
            diagnostics.append(f'{name} 本轮未绑定 JPMS 模块图')
            incomplete.add(name)
            continue
        try:
            data.decode('utf-8-sig')
        except UnicodeError:
            diagnostics.append(f'{name} 非 UTF-8 源码')
            incomplete.add(name)
            continue
        sources[name] = data.removeprefix(b'\xef\xbb\xbf')
        if any(p.lower().startswith('generated') for p in name.split('/')[:-1]):
            diagnostics.append(f'{name} 仅分析已冻结的生成源，未运行生成器')
            incomplete.add(name)
    if len(sources) > 6000:
        raise ValueError('Java 源文件数量超出分析上限')
    methods, supers, jdk, errors = _extract(sources, diagnostics, incomplete, cancelled)
    _map_xml(files, methods, diagnostics, incomplete, cancelled)
    methods = _link(methods, supers, incomplete, diagnostics)
    _anchors(methods, sources, cancelled)
    _check(cancelled)
    return {'schema': 'java-facts/1', 'featureSchema': 2, 'sourceHashes': source_hashes, 'methods': methods,
            'diagnostics': diagnostics, 'incompleteFiles': sorted(incomplete),
            'jdk': jdk, 'analyzer': hashlib.sha256(_SOURCE.read_bytes()).hexdigest(), 'errors': errors}
