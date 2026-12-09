"""构造两个真实 Git 提交，供调用走查验收或打开示例项目试用。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parents[4]))
from src.backend.engine_workbench import WorkspaceIdentity
from src.backend.workspace_walkthrough import walkthrough_sources


def create_project(directory: Path) -> dict:
    directory.mkdir(parents=True, exist_ok=False)

    def git(*args: str) -> str:
        cmd = ['git', '-C', str(directory), '-c', 'user.name=Walkthrough',
               '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
               '-c', 'core.hooksPath=' + str(directory / '.git' / 'unused-fixture-hooks'), *args]
        env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull,
               'GIT_AUTHOR_DATE': '2026-12-01T09:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-12-01T09:00:00+08:00'}
        return subprocess.run(cmd, check=True, capture_output=True, env=env).stdout.decode('utf-8').strip()

    git('init', '-q')
    git('config', 'core.autocrlf', 'false')
    source = directory / 'src'
    source.mkdir()
    (source / 'Ledger.java').write_text(
        'package orders;\n\nclass Ledger {\n    boolean hasConflict() {\n        return false;\n    }\n}\n',
        encoding='utf-8')
    processing = source / 'OrderService.java'
    old = ('package orders;\n\nclass OrderService {\n    private Ledger ledger;\n\n'
           '    boolean process() {\n        return ledger.hasConflict();\n    }\n\n'
           '    boolean retry() {\n        return false;\n    }\n\n'
           '    boolean runRetryQueue() {\n        return retry();\n    }\n}\n')
    processing.write_text(old, encoding='utf-8')
    git('add', 'src')
    git('commit', '-qm', '普通入口检查冲突')
    base = git('rev-parse', 'HEAD')
    processing.write_text(old.replace('return false;', 'return ledger.hasConflict();'), encoding='utf-8')
    git('add', 'src')
    git('commit', '-qm', '重试入口也检查冲突')
    head = git('rev-parse', 'HEAD')
    identity = WorkspaceIdentity('local', 'fixture-node', 'walk-fixture', str(directory), 'c' * 64)
    return {'base': base, 'head': head, 'directory': str(directory), 'identity': identity.to_dict(),
            'sources': {ref: walkthrough_sources(identity, ref, threading.Event()) for ref in (base, head, 'WORKTREE')}}


if __name__ == '__main__':
    print(json.dumps(create_project(Path(sys.argv[1]).resolve()), ensure_ascii=True))
