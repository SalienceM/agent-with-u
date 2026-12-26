"""仅在独立临时仓库验证走查输入，真实工作区与 Session 不参与。"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

from src.backend.engine_workbench import WorkbenchError, WorkspaceIdentity, canonical_workspace
from src.backend.java_review import freeze as source


@unittest.skipUnless(shutil.which('git'), 'requires local Git')
class JavaReviewFreezeTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory(prefix='awu-review-source-')
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name).resolve()
        self.root = self.scratch / 'repo'
        self.root.mkdir()
        self.identity = WorkspaceIdentity('user', 'instance', 'session', canonical_workspace(str(self.root)), 'rev')
        self.cancelled = threading.Event()
        self.git('init', '-q')
        self.git('config', 'user.name', 'Fixture')
        self.git('config', 'user.email', 'fixture@example.invalid')
        self.git('config', 'core.autocrlf', 'false')
        self.write('pom.xml', b'<project/>')
        self.write('src/Main.java', b'class Main {}\n')
        self.write('db/query.sql', b'SELECT * FROM flight;')
        self.write('db/mapper.xml', b'<mapper/>')
        self.write('.gitignore', b'Ignored.java\n')
        self.write('assets/icon.png', b'png')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        self.base = self.git('rev-parse', 'HEAD')

    def git(self, *args: str) -> str:
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            'PATH', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'TMP', 'TEMP'}}
        env.update({'HOME': str(self.scratch), 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull})
        return subprocess.run(['git', '-C', str(self.root), *args], capture_output=True,
                              check=True, timeout=10, env=env).stdout.decode().strip()

    def write(self, name: str, data: bytes) -> None:
        path = self.root / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(data)

    def capture(self, base: str = 'HEAD', head: str = 'WORKTREE', **options: bool) -> tuple[dict, dict]:
        return source.freeze(self.identity, base, head, self.cancelled, **options)

    def fingerprints(self) -> dict[str, str]:
        return {p.relative_to(self.root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in self.root.rglob('*') if p.is_file()}

    def test_dirty_workspace_is_read_only_and_keeps_both_index_and_disk_versions(self) -> None:
        self.write('src/Main.java', b'class Staged {}')
        self.git('add', 'src/Main.java')
        self.write('src/Main.java', b'class Newer {}')
        self.write('src/新.java', b'class New {}')
        self.write('Ignored.java', b'class Ignored {}')
        self.write('generated/Foo.java', b'class Foo {}')
        self.write('.env', b'PRIVATE')
        self.write('secret.json', b'PRIVATE')
        self.write('pom.xml', b'<project id="new"/>')
        (self.root / 'db/query.sql').unlink()
        self.git('rm', '-q', 'db/mapper.xml')
        before = self.fingerprints()
        left, right = self.capture(include_untracked=True)
        self.assertEqual(before, self.fingerprints())
        self.assertEqual(left['commit'], self.base)
        self.assertEqual(right['files']['src/Main.java'], b'class Newer {}')
        self.assertEqual(right['indexFiles']['src/Main.java'], b'class Staged {}')
        self.assertEqual(right['indexFiles']['db/query.sql'], left['files']['db/query.sql'])
        self.assertEqual(right['staged'], ['db/mapper.xml', 'src/Main.java'])
        self.assertEqual(right['unstaged'], ['db/query.sql', 'pom.xml', 'src/Main.java'])
        self.assertEqual(right['deleted'], ['db/mapper.xml', 'db/query.sql'])
        self.assertIn('src/新.java', right['untracked'])
        self.assertNotIn('Ignored.java', right['manifest'])
        self.assertNotIn('assets/icon.png', right['files'])
        self.assertEqual(right['gaps'], [])
        self.assertIn({'path': 'assets/icon.png', 'reason': 'outside_text_scope'}, right['excluded'])
        for name in ('.env', 'secret.json'):
            self.assertEqual(right['manifest'][name]['reason'], 'sensitive_path')
            self.assertNotIn(name, right['files'])
        self.assertEqual(right['profile']['targetJava'], 17)
        for field in ('dependencyDigest', 'configDigest', 'generatedDigest'):
            self.assertNotEqual(left['profile'][field], right['profile'][field])
        json.dumps({k: v for k, v in right.items() if k not in ('files', 'indexFiles')})
        self.assertNotIn('src/新.java', self.capture()[1]['files'])

    def test_repeatable_full_tree_and_both_directions(self) -> None:
        for i in range(300):
            self.write(f'src/T{i}.java', f'class T{i} {{}}'.encode())
        self.git('add', '.')
        self.git('commit', '-qm', 'more files')
        head = self.git('rev-parse', 'HEAD')
        a, b = self.capture(self.base, 'HEAD')
        self.assertEqual(b['commit'], head)
        self.assertEqual(sum(name.endswith('.java') for name in b['files']), 301)
        c, d = self.capture(head, self.base)
        self.assertEqual((a['id'], b['id']), (d['id'], c['id']))
        self.write('src/Main.java', b'disk only')
        self.assertEqual(self.capture(head, head)[0]['id'], b['id'])
        self.assertEqual(self.capture(self.base, head)[0]['id'], a['id'])
        with patch.object(source, 'MAX_FILES', 100):
            with self.assertRaisesRegex(WorkbenchError, 'review_file_count_limit'):
                self.capture(self.base, head)
        with patch.object(source, 'MAX_FILE_BYTES', 3):
            with self.assertRaisesRegex(WorkbenchError, 'review_source_limit'):
                self.capture()
        with patch.object(source, 'MAX_TREE_BYTES', 32):
            with self.assertRaisesRegex(WorkbenchError, 'review_source_limit'):
                self.capture()

    def test_invalid_input_never_starts_git(self) -> None:
        with patch.object(source, '_git_prefix') as command:
            for base, head in [('WORKTREE', 'HEAD'), ('HEAD', '--help'), ('branch', 'HEAD'),
                               ('HEAD', 'a' * 41), ('HEAD', 'a' * 7)]:
                with self.assertRaisesRegex(WorkbenchError, 'invalid_request'):
                    self.capture(base, head)
            with self.assertRaisesRegex(WorkbenchError, 'git_managed_identity_changed'):
                source.freeze(self.identity, 'HEAD', 'WORKTREE', self.cancelled, managed={'ownerId': 'other'})
            self.cancelled.set()
            with self.assertRaisesRegex(WorkbenchError, 'search_cancelled'):
                self.capture()
            command.assert_not_called()

    def test_rejects_unsafe_paths_unmerged_and_sparse_members(self) -> None:
        for raw in (b'../sibling.java', b'/absolute', b'target\\.git\\x', b'.Git/config',
                    b'file:stream', b'bad//path', b'aux.java'):
            with self.assertRaisesRegex(WorkbenchError, 'invalid_path'):
                source._relative(raw)
        with self.assertRaisesRegex(WorkbenchError, 'review_unmerged_index'):
            source._listing(b'M 100644 ' + b'a' * 40 + b' 2\tMain.java\0', index=True)
        self.git('update-index', '--skip-worktree', 'src/Main.java')
        with self.assertRaisesRegex(WorkbenchError, 'review_incomplete_index'):
            self.capture()

    def test_hardlinks_and_unverified_descriptors_are_rejected(self) -> None:
        with patch.object(source, '_descriptor_path', return_value=self.scratch / 'outside'):
            with self.assertRaisesRegex(WorkbenchError, 'review_source_changed'):
                self.capture()
        os.link(self.root / 'src/Main.java', self.scratch / 'alias.java')
        with self.assertRaisesRegex(WorkbenchError, 'review_unsafe_file'):
            self.capture()

    def test_content_index_and_target_drift_are_rejected(self) -> None:
        original = source._snapshot
        alternate = self.git('commit-tree', 'HEAD^{tree}', '-m', 'alternate', '-p', self.base)
        self.git('branch', 'same-tree', self.base)
        for mutate in (lambda: self.write('src/Main.java', b'class Mutated {}'),
                       lambda: self.git('rm', '--cached', '-q', 'src/Main.java'),
                       lambda: self.git('symbolic-ref', 'HEAD', 'refs/heads/same-tree'),
                       lambda: self.git('update-ref', 'HEAD', alternate)):
            def snapshot(*args: object, **kwargs: object) -> dict:
                result = original(*args, **kwargs)
                if args[0] == 'WORKTREE':
                    mutate()
                return result
            with patch.object(source, '_snapshot', side_effect=snapshot):
                with self.assertRaisesRegex(WorkbenchError, 'review_source_changed'):
                    self.capture()
            self.git('add', '.')

    def test_unique_and_criss_cross_merge_bases(self) -> None:
        def node(title: str, *parents: str) -> str:
            args = [arg for parent in parents for arg in ('-p', parent)]
            return self.git('commit-tree', 'HEAD^{tree}', '-m', title, *args)
        a, b = node('A', self.base), node('B', self.base)
        left, right = self.capture(a, b, merge_base=True)
        self.assertEqual((left['targetCommit'], left['commit'], right['commit']), (a, self.base, b))
        with self.assertRaises(source.AmbiguousMergeBase) as captured:
            self.capture(node('X', a, b), node('Y', b, a), merge_base=True)
        self.assertCountEqual(captured.exception.candidates, [a, b])

    def test_linked_worktree_requires_verified_registration(self) -> None:
        from src.backend.session_collaboration_store import fingerprint
        from src.backend.task_git import canonical_path
        checkout = self.scratch / 'registered'
        self.git('worktree', 'add', '--quiet', '--detach', str(checkout), self.base)
        identity = WorkspaceIdentity('user', 'instance', 'session', canonical_workspace(str(checkout)), 'rev')
        common = self.root / '.git'
        info = common.stat()
        managed = {'ownerId': 'user', 'sessionId': 'session', 'root': canonical_path(checkout),
                   'gitDir': canonical_path((checkout / '.git').read_text(encoding='utf-8').strip()[8:]),
                   'commonDir': canonical_path(common),
                   'repositoryId': fingerprint([canonical_path(common), info.st_dev, info.st_ino])}
        with self.assertRaisesRegex(WorkbenchError, 'git_repository_unavailable'):
            source.freeze(identity, 'HEAD', 'WORKTREE', self.cancelled)
        left, right = source.freeze(identity, 'HEAD', 'WORKTREE', self.cancelled, managed=managed)
        self.assertEqual(left['files'], right['files'])
        with self.assertRaisesRegex(WorkbenchError, 'git_managed_identity_changed'):
            source.freeze(identity, 'HEAD', 'WORKTREE', self.cancelled, managed={**managed, 'repositoryId': 'old'})
