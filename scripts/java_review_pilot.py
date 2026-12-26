"""Benchmark two pinned Spring PetClinic Microservices changes in an existing local clone.

python -I -B -X utf8 scripts/java_review_pilot.py --repo <local-clone> --runs 10

Each case runs in a fresh interpreter. No fetching, checkout, build, test execution or
model call. Normal Git object reads and the AWU Java analyzer are the only subprocesses
inside each sample. The output directory retains both full reports and per-run metrics.
"""
from __future__ import annotations

import argparse
from collections import Counter
import ctypes
from datetime import datetime
import json
from math import ceil
import os
from pathlib import Path
import subprocess
import sys
from threading import Event
from time import perf_counter
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from src.backend.engine_workbench import WorkspaceIdentity
from src.backend.java_review.analyzer import _java, analyze
from src.backend.java_review.compare import Row, compare, digest, encode
from src.backend.java_review.features import DEFAULTS, _project
from src.backend.java_review.freeze import freeze
from src.backend.java_review.incremental import cached_facts

CASES = {
    'path': ('1d76b00d683e86b62867a6bf59530f8ab301244f', 'e8b747ab522721076cacb5cf688eb8a54ba8c5c9', 'report.json'),
    'validation': ('dc9ca15a71189bc4be6c02518d7180232c0555b7', 'a3f9d06d36d7183b8e7a957d4d93d2dfc884f5ae',
                   'validation-report.json'),
}
POM = '48895e752bc4cdb9b9054876d075d72a150a15b7'


def peak_mib(process: subprocess.Popen | None = None) -> float | None:
    """Windows peak working set, Linux high-water RSS. Never add peaks across processes."""
    if os.name == 'nt':
        handle = int(process._handle) if process else -1
        buf = ctypes.create_string_buffer(8 + 8 * ctypes.sizeof(ctypes.c_size_t))
        if not ctypes.windll.kernel32.K32GetProcessMemoryInfo(ctypes.c_void_p(handle), buf, ctypes.sizeof(buf)):
            raise ctypes.WinError()
        return ctypes.c_size_t.from_buffer(buf, 8).value / 2**20
    if sys.platform.startswith('linux'):
        try:
            for line in Path('/proc', str(process.pid) if process else 'self', 'status').read_text().splitlines():
                if line.startswith('VmHWM:'):
                    return int(line.split()[1]) / 1024
        except OSError:
            pass  # 子进程可能刚好已经退出。
    return None


class AnalyzerProcess(subprocess.Popen):
    maximum: float | None = None

    def poll(self) -> int | None:
        state = super().poll()
        if state is None and (value := peak_mib(self)) is not None:
            type(self).maximum = max(type(self).maximum or 0, value)
        return state


def _case(repo: Path, case: str, output: Path, save: bool) -> Row:
    lo, hi, name = CASES[case]
    scope = WorkspaceIdentity('local-pilot', 'pilot-executor', 'petclinic-microservices', str(repo), 'pilot-v1')
    stop = Event()
    t0 = perf_counter()
    base, head = freeze(scope, lo, hi, stop)
    t1 = perf_counter()
    for snapshot, ref in ((base, lo), (head, hi)):
        pom = snapshot['files']['pom.xml']
        if (snapshot['commit'] != ref or snapshot['manifest']['pom.xml']['oid'] != POM
                or b'<java.version>17</java.version>' not in pom or pom.count(b'<module>') != 8):
            raise ValueError('Unexpected commit or Maven module and JDK declarations')

    facts: list[Row] = []
    peaks: dict[str, float | None] = {}
    for side, snapshot in (('base', base), ('head', head)):
        AnalyzerProcess.maximum = None
        with patch('subprocess.Popen', AnalyzerProcess):
            facts.append(analyze(snapshot['files'], stop))
        peaks[side + 'Java'] = AnalyzerProcess.maximum
    left, right = facts
    report = compare(base, head, left, right, stop)
    t2 = perf_counter()
    method, = [m['id'] for m in right['methods'] if m['name'] == 'processUpdateForm'
               and m['file'].endswith('/PetResource.java')]
    stats = dict(method=method, sides=['base', 'head'])
    t3 = perf_counter()
    a, b = freeze(scope, lo, hi, stop)
    old, new = cached_facts(report['base'], a), cached_facts(report['head'], b)
    if not old or not new:
        raise RuntimeError('Could not validate frozen facts for the identical pair of commits')
    again = compare(a, b, old, new, stop, previous=report, stats=stats)
    t4 = perf_counter()
    definition = next(d for d in DEFAULTS if d['id'] == 'cond')
    t5 = perf_counter()
    detail = _project(report, dict(definition=definition, method=method), [])
    t6 = perf_counter()
    if save:
        # 原子替换输出文件，避免刷新页面时读到半份报告。
        path = output / name
        tmp = output / f'.{name}.{os.getpid()}.tmp'
        with tmp.open('xb') as stream:
            stream.write(encode(report))
        tmp.replace(path)
    result: Row = {
        'case': case, 'process': os.getpid(), 'commits': [lo, hi], 'report': name, 'reuse': stats,
        'exactMatch': again == report, 'reportDigest': digest(report), 'rerunDigest': digest(again),
        'entries': Counter(e['status'] for e in report['entries']),
        'changed': [e['label'] for e in report['entries'] if e['status'] == 'changed'],
        'durationsMs': {key: round(seconds * 1000, 2) for key, seconds in (
            ('freeze', t1 - t0), ('full', t2 - t0), ('rerun', t4 - t3), ('project', t6 - t5))},
    }
    for side, snapshot, parsed in (('base', base, left), ('head', head, right)):
        result[side] = dict(jdk=parsed['jdk'], methods=len(parsed['methods']),
                            calls=sum(len(m['calls']) for m in parsed['methods']),
                            incomplete=len(parsed['incompleteFiles']), errors=parsed['errors'],
                            gaps=len(snapshot.get('gaps', [])), java=sum(f.endswith('.java') for f in snapshot['files']),
                            condition=detail['focus'][side]['local'])
    peaks['python'] = peak_mib()
    result['peakMiB'] = {key: round(value, 1) if value is not None else None for key, value in peaks.items()}
    return result


def summarize(rows: list[Row]) -> Row:
    durations: Row = {}
    for key in ('freeze', 'full', 'rerun', 'project'):
        values = sorted(row['durationsMs'][key] for row in rows)
        durations[key] = {f'p{p}': values[ceil(len(values) * p / 100) - 1] for p in (50, 95)}
    peaks = {key: max((row['peakMiB'][key] for row in rows if row['peakMiB'][key] is not None), default=None)
             for key in ('python', 'baseJava', 'headJava')}
    hashes = sorted({row['reportDigest'] for row in rows})
    return {'count': len(rows), 'durationsMs': durations, 'peakMiB': peaks, 'reportDigests': hashes,
            'exactMatches': sum(row['exactMatch'] and row['reportDigest'] == row['rerunDigest'] for row in rows)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True, type=Path, help='Existing local spring-petclinic-microservices clone')
    parser.add_argument('--output', type=Path, default=ROOT / '.qa' / 'java-review-v2-pilot')
    parser.add_argument('--runs', type=int, default=1, help='Number of samples per case')
    parser.add_argument('--case', choices=(*CASES, 'both'), default='both')
    parser.add_argument('--sample', type=int, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.runs < 1 or args.sample is not None and (args.sample < 1 or args.case == 'both'):
        parser.error('Expected a positive run count and an individual case per sample')
    if any(str(p).startswith(('//', '\\\\')) for p in (args.repo, args.output)):
        parser.error('Use local paths')
    repo, output = args.repo.resolve(), args.output.resolve()
    if not (repo / '.git').is_dir() or output.is_relative_to(repo) or _java().is_relative_to(repo):
        parser.error('Provide a local Git clone with the output directory and JDK outside the clone')
    output.mkdir(parents=True, exist_ok=True)
    if args.sample is not None:
        result = _case(repo, args.case, output, args.sample == 1)
        print(encode({**result, 'round': args.sample}).decode())
        return
    groups = list(CASES) if args.case == 'both' else [args.case]
    stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
    metrics = output / f'pilot-{stamp}.jsonl'
    rows: list[Row] = []
    print('Samples:', metrics, flush=True)
    with metrics.open('x', encoding='utf-8') as log:
        # 每轮交替两组，各在独立进程中串行执行，不把父进程、写报告和进程启动计入分析耗时。
        for iteration in range(1, args.runs + 1):
            for case in groups:
                proc = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', str(Path(__file__).resolve()),
                                       '--repo', str(repo), '--output', str(output), '--case', case,
                                       '--sample', str(iteration)], cwd=ROOT, check=True, stdout=subprocess.PIPE)
                row = json.loads(proc.stdout)
                rows.append(row)
                log.write(encode(row).decode() + '\n')
                log.flush()
                print(iteration, case, row['durationsMs'], row['exactMatch'], flush=True)
    summary = {'pooled': summarize(rows),
               'cases': {key: summarize([r for r in rows if r['case'] == key]) for key in groups}}
    with metrics.with_suffix('.json').open('x', encoding='utf-8') as out:
        json.dump(summary, out, indent=2)
    print(json.dumps(summary, indent=2))
    if (summary['pooled']['exactMatches'] != len(rows)
            or any(len(group['reportDigests']) != 1 for group in summary['cases'].values())):
        raise SystemExit('A rerun differs from the full report or a case produced inconsistent digests')


if __name__ == '__main__':
    main()
