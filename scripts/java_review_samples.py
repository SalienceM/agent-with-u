"""Run python scripts/java_review_samples.py to regenerate the two browser test fixtures."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]
PROOF = ROOT / 'openspec' / 'changes' / 'add-java-review-workbench' / 'proof'
sys.path.insert(0, str(ROOT))

from src.backend.engine_workbench import WorkspaceIdentity, canonical_workspace
from src.backend.java_review.analyzer import analyze
from src.backend.java_review.compare import Row, compare, digest, encode
from src.backend.java_review.features import INITIAL
from src.backend.java_review.freeze import freeze
from src.backend.java_review.governance import bind_governance


def _git(repository: Path, *args: str) -> str:
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        'PATH', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'TMP', 'TEMP'}}
    env.update(HOME=str(repository.parent), GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repository), '-c', 'core.autocrlf=false',
                           '-c', 'user.name=Sample', '-c', 'user.email=sample@example.invalid', *args],
                          check=True, stdout=subprocess.PIPE, env=env, timeout=15).stdout.decode().strip()


def sample(number: int) -> Row:
    stop = threading.Event()
    make_batch = runpy.run_path(str(PROOF / 'trace_features.py'))['make_batch']
    with tempfile.TemporaryDirectory(prefix='awu-java-samples-') as tmp:
        work = Path(tmp).resolve()
        repo = work / 'sample'
        repo.mkdir()
        _git(repo, 'init', '-q')
        commits = []
        for i, side in enumerate(('base', 'head')):
            tree = PROOF / 'fixtures' / side
            if number == 207:
                tree = work / side
                make_batch(tree, bool(i))
            # 复制受控样例的源码，并且只修改临时仓库。
            sources = {p.relative_to(tree): p.read_bytes().replace(b'\r\n', b'\n') for p in tree.rglob('*.java')}
            for path in repo.rglob('*.java'):
                if path.relative_to(repo) not in sources:
                    path.unlink()
            for name, data in sources.items():
                (repo / name).parent.mkdir(exist_ok=True, parents=True)
                (repo / name).write_bytes(data)
            _git(repo, 'add', '--all')
            _git(repo, 'commit', '-qm', side)
            commits.append(_git(repo, 'rev-parse', 'HEAD'))
        identity = WorkspaceIdentity('sample', 'local', 'sample', canonical_workspace(str(repo)), 'sample')
        base, head = freeze(identity, commits[0], commits[1], stop)
    policy = {'readOnlyEntries': ['demo.FlightApi#get(java.lang.String)']} if number == 128 else {}
    report = compare(base, head, analyze(base['files'], stop), analyze(head['files'], stop), stop, policy)
    report['catalogRevision'] = INITIAL
    report['reviewId'] = digest([report['reviewId'], INITIAL])
    bind_governance(report, dict(version='', generation=0, branch=''))
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / '.qa' / 'java-review-v2-smoke')
    output = parser.parse_args().output
    output.mkdir(parents=True, exist_ok=True)
    for number in (128, 207):
        report = sample(number)
        target = output / f'report-{number}.json'
        target.write_bytes(encode(report))
        print(f"{target} ({len(report['entries'])} entries)")


if __name__ == '__main__':
    main()
