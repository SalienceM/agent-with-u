import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

from src.backend.bridge_ws import BridgeWS, _REQUEST_OWNER_ID
from src.backend.engine_workbench import WorkbenchError, WorkspaceIdentity, canonical_workspace
from src.backend.workspace_walkthrough import (
    FILE_LIMIT, INDEX_LIMIT, READ_ERROR, SIZE_LIMIT, TOTAL_LIMIT, WORKTREE_CHANGED, walkthrough_sources,
)
from tests.engine_workbench_fixtures import EngineFixture


class WalkthroughRPCTests(unittest.IsolatedAsyncioTestCase):
    async def test_identity_and_routing(self):
        with EngineFixture() as fixture:
            session = fixture.session()
            bridge = BridgeWS.__new__(BridgeWS)
            bridge._active_sessions = {session.id: session}
            owner_token = _REQUEST_OWNER_ID.set(session.owner_id)
            try:
                identity = bridge._workbench_identity(session.id)
                encoded = json.dumps(identity.to_dict())
                rpc = bridge._rpc_workspaceWalkthroughSources
                for value in (None, {}, {**identity.to_dict(), 'ownerId': 'other'}):
                    result = json.loads(await rpc(session.id, json.dumps(value), 'req', 'WORKTREE'))
                    self.assertEqual(result['reasonCode'], 'stale_workspace')
                for ref in ('HEAD', 'a' * 39, 'b' * 41, '--all', 123):
                    result = json.loads(await rpc(session.id, encoded, 'req', ref))
                    self.assertEqual(result['reasonCode'], 'invalid_request')
                    result = json.loads(await rpc(session.id, encoded, 'req', 'WORKTREE', '', ref))
                    self.assertEqual(result['reasonCode'], 'invalid_request')
                for scope in ('../sibling', '/outside', 'C:/outside', '.git/objects', 'dir//sub',
                              'dir/.', ':(glob)*', 'dir\\other', None):
                    result = json.loads(await rpc(session.id, encoded, 'req', 'WORKTREE', scope))
                    self.assertEqual(result['reasonCode'], 'invalid_path')
                with patch('src.backend.workspace_walkthrough._git_prefix', return_value=['git']), \
                     patch('src.backend.workspace_walkthrough._git_capture', return_value=b''):
                    fixture.write_project_file('.git/HEAD', 'ref: refs/heads/main')
                    result = json.loads(await rpc(session.id, encoded, 'req', 'WORKTREE'))
                self.assertEqual(result['requestId'], 'req')
                self.assertEqual(result['workspace'], identity.to_dict())
                self.assertEqual(result['files'], [])
                self.assertNotIn('absentPaths', result)
                self.assertTrue(result['complete'])
                token = _REQUEST_OWNER_ID.set('another-owner')
                try:
                    with self.assertRaises(PermissionError):
                        await rpc(session.id, encoded, 'req', 'WORKTREE')
                finally:
                    _REQUEST_OWNER_ID.reset(token)
            finally:
                _REQUEST_OWNER_ID.reset(owner_token)

    def test_cancellation_happens_before_git(self):
        stop = threading.Event()
        stop.set()
        with self.assertRaisesRegex(WorkbenchError, 'search_cancelled'):
            walkthrough_sources(WorkspaceIdentity('a', 'b', 'c', '', 'r'), 'WORKTREE', stop)


@unittest.skipUnless(os.environ.get('AWU_WALKTHROUGH_TEST_GIT') == '1' and shutil.which('git'),
                     'Set AWU_WALKTHROUGH_TEST_GIT=1 to test native Git in a temporary repository')
class WalkthroughNativeTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(prefix='awu-walkthrough-git-')
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name).resolve()
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        self.scope = self.repo / 'Application'
        self.scope.mkdir()
        self.identity = WorkspaceIdentity('owner', 'executor', 's', canonical_workspace(str(self.scope)), 'r')
        self.git('init', '-q')
        self.git('config', 'user.name', 'Fixture')
        self.git('config', 'user.email', 'fixture@example.invalid')
        self.git('config', 'core.autocrlf', 'false')
        (self.scope / '.gitignore').write_bytes(b'Ignored.java\n')
        for name in ('Stable', 'Edited', 'Removed'):
            (self.scope / (name + '.java')).write_bytes(('class ' + name + ' {}\n').encode())
        (self.repo / 'Sibling.java').write_bytes(b'class Sibling {}')
        (self.scope / 'readme.txt').write_bytes(b'skip')
        self.git('add', '.')
        # 模拟 Windows core.symlinks=false 的检出形态，索引仍登记为符号链接。
        link_oid = self.git('hash-object', '-w', '--stdin', input_data=b'../Sibling.java').decode().strip()
        self.git('update-index', '--add', '--cacheinfo', '120000,' + link_oid + ',Application/Link.java')
        self.git('commit', '-qm', 'fixture')
        self.commit = self.git('rev-parse', 'HEAD').decode().strip()
        (self.scope / 'Link.java').write_bytes(b'../Sibling.java')
        (self.scope / 'Edited.java').write_bytes(b'class Changed {}')
        (self.scope / 'Removed.java').unlink()
        (self.scope / 'Ignored.java').write_bytes(b'class Ignored {}')
        (self.scope / 'New.java').write_bytes(b'class New {}')

    def git(self, *args, input_data=None):
        env = {k: v for k, v in os.environ.items() if k.upper() in
               {'PATH', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'TMP', 'TEMP'}}
        env.update({'HOME': str(self.root), 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull})
        return subprocess.run(['git', '-C', str(self.repo), *args], input=input_data,
                              capture_output=True, env=env, check=True, timeout=8).stdout

    def read(self, ref='WORKTREE', scope='', peer=''):
        return walkthrough_sources(self.identity, ref, threading.Event(), scope_path=scope, comparison_ref=peer)

    def test_changed_production_paths_share_the_budget_before_tests_and_unchanged_files(self):
        for name in ('AAA.java', 'BBB.java', 'ZZZ.java', 'test/AAA.java'):
            target = self.scope / name
            target.parent.mkdir(exist_ok=True)
            target.write_bytes(b'class Initial {}')
            self.git('add', 'Application/' + name)
        self.git('commit', '-qm', 'more baseline files')
        base = self.git('rev-parse', 'HEAD').decode().strip()
        self.git('add', 'Application/Edited.java')
        (self.scope / 'ZZZ.java').write_bytes(b'class UnstagedChange {}')
        (self.scope / 'test/AAA.java').write_bytes(b'class TestChanged {}')
        with patch('src.backend.workspace_walkthrough.MAX_FILES', 4):
            for peer in ('WORKTREE', 'next commit'):
                if peer == 'next commit':
                    self.git('add', 'Application/Edited.java', 'Application/New.java',
                             'Application/Removed.java', 'Application/test/AAA.java', 'Application/ZZZ.java')
                    self.git('commit', '-qm', 'actual changes')
                    peer = self.git('rev-parse', 'HEAD').decode().strip()
                before = self.read(base, peer=peer)
                after = self.read(peer, peer=base)
                self.assertEqual([row['path'] for row in before['files']], ['Edited.java', 'Removed.java', 'ZZZ.java'])
                self.assertEqual([row['path'] for row in after['files']], ['Edited.java', 'New.java', 'ZZZ.java'])
                self.assertEqual(before['absentPaths'], ['New.java'])
                self.assertEqual(after['absentPaths'], ['Removed.java'])
                self.assertIn(FILE_LIMIT, before['warnings'])
                self.assertIn(FILE_LIMIT, after['warnings'])

    def test_skipped_bytes_and_racing_removal_do_not_prove_absence(self):
        from src.backend.workspace_walkthrough import _index_files
        (self.scope / 'Edited.java').write_bytes(b'\x00\xff')
        with patch('src.backend.workspace_walkthrough.MAX_FILE_BYTES', 12):
            current = self.read(peer=self.commit)
            self.assertIn(READ_ERROR, current['warnings'])
            self.assertIn(SIZE_LIMIT, current['warnings'])
            self.assertEqual(current['absentPaths'], ['Removed.java'])
        calls = 0

        def recreate(*args):
            nonlocal calls
            calls += 1
            if calls == 2:
                (self.scope / 'Removed.java').write_bytes(b'class Recreated {}')
            return _index_files(*args)

        with patch('src.backend.workspace_walkthrough._index_files', side_effect=recreate):
            current = self.read(peer=self.commit)
        self.assertIn(WORKTREE_CHANGED, current['warnings'])
        self.assertEqual(current['absentPaths'], [])

    def test_unrecognized_git_stat_format_keeps_bounded_pair_with_warning(self):
        from src.backend.workspace_walkthrough import _git_capture

        def capture(root, command, budget, **kwargs):
            data = _git_capture(root, command, budget, **kwargs)
            return data.replace(b'  ctime:', b'  timestamp:') if '--debug' in command else data

        with patch('src.backend.workspace_walkthrough._git_capture', side_effect=capture):
            current = self.read(peer=self.commit)
        self.assertIn(INDEX_LIMIT, current['warnings'])
        self.assertFalse(current['complete'])
        self.assertEqual(current['absentPaths'], ['Removed.java'])
        self.assertIn('Edited.java', [row['path'] for row in current['files']])

    def test_selected_commit_and_worktree_include_unchanged_scope_only(self):
        head = (self.repo / '.git/HEAD').read_bytes()
        index = (self.repo / '.git/index').read_bytes()
        old = self.read(self.commit)
        self.assertTrue(old['complete'], old['warnings'])
        self.assertEqual(old['version'], self.commit)
        self.assertEqual({row['path'] for row in old['files']}, {'Edited.java', 'Removed.java', 'Stable.java'})
        current = self.read()
        self.assertTrue(current['complete'], current['warnings'])
        self.assertEqual({r['path']: r['text'] for r in current['files']}, {
            'Edited.java': 'class Changed {}', 'New.java': 'class New {}', 'Stable.java': 'class Stable {}\n'})
        self.assertRegex(current['version'], r'^[a-f0-9]{64}$')
        self.assertEqual(self.read()['version'], current['version'])
        (self.scope / 'New.java').write_bytes(b'class Newer {}')
        self.assertNotEqual(self.read()['version'], current['version'])
        self.assertEqual(index, (self.repo / '.git/index').read_bytes())
        self.assertEqual(head, (self.repo / '.git/HEAD').read_bytes())
        self.assertEqual(self.read(self.commit)['files'], old['files'])
        tree = self.git('rev-parse', 'HEAD^{tree}').decode().strip()
        with self.assertRaises(WorkbenchError):
            self.read(tree)

    def test_partial_limits_and_decode(self):
        for ref in ('WORKTREE', self.commit):
            with patch('src.backend.workspace_walkthrough.MAX_FILES', 1):
                result = self.read(ref)
                self.assertEqual(len(result['files']), 1)
                self.assertIn(FILE_LIMIT, result['warnings'])
            with patch('src.backend.workspace_walkthrough.MAX_FILE_BYTES', 1):
                result = self.read(ref)
                self.assertFalse(result['complete'])
                self.assertIn(SIZE_LIMIT, result['warnings'])
            with patch('src.backend.workspace_walkthrough.MAX_SOURCE_BYTES', 15):
                result = self.read(ref)
                self.assertFalse(result['complete'])
                self.assertIn(TOTAL_LIMIT, result['warnings'])
        (self.scope / 'New.java').write_bytes(b'\x00\xff')
        result = self.read()
        self.assertFalse(result['complete'])
        self.assertIn(READ_ERROR, result['warnings'])

    def test_two_immutable_commits_at_repository_root(self):
        self.git('add', 'Application/Edited.java', 'Application/New.java', 'Application/Removed.java')
        self.git('commit', '-qm', 'second version')
        second = self.git('rev-parse', 'HEAD').decode().strip()
        self.identity = WorkspaceIdentity('owner', 'executor', 's', canonical_workspace(str(self.repo)), 'r')
        before = {r['path']: r['text'] for r in self.read(self.commit)['files']}
        after = {r['path']: r['text'] for r in self.read(second)['files']}
        self.assertIn('Sibling.java', before)
        self.assertEqual(before['Application/Stable.java'], after['Application/Stable.java'])
        self.assertNotIn('Application/New.java', before)
        self.assertNotIn('Application/Removed.java', after)
        self.assertNotEqual(before['Application/Edited.java'], after['Application/Edited.java'])

    def test_directory_scopes_git_before_budget_and_keeps_workspace_paths(self):
        for folder in ('src[one]', 'srco'):
            directory = self.scope / folder
            directory.mkdir()
            (directory / 'Target.java').write_bytes(('class Target { /* ' + folder + ' */ }').encode())
        self.git('--literal-pathspecs', 'add', 'Application/src[one]', 'Application/srco')
        self.git('commit', '-qm', 'distinct directories')
        commit = self.git('rev-parse', 'HEAD').decode().strip()
        with patch('src.backend.workspace_walkthrough.MAX_FILES', 1):
            for ref in (commit, 'WORKTREE'):
                result = self.read(ref, scope='src[one]')
                self.assertTrue(result['complete'], result['warnings'])
                self.assertEqual([r['path'] for r in result['files']], ['src[one]/Target.java'])
            self.assertEqual(self.read(self.commit, scope='src[one]')['files'], [])
            self.assertEqual(self.read(scope='does-not-exist')['files'], [])
        (self.scope / 'src[one]/Target.java').unlink()
        (self.scope / 'src[one]').rmdir()
        self.assertEqual(self.read(scope='src[one]')['files'], [])
        self.assertEqual(len(self.read(commit, scope='src[one]')['files']), 1)

    def test_membership_and_content_changes_report_partial(self):
        from src.backend.workspace_walkthrough import _index_files
        for change in ('new member', 'edit'):
            calls = 0
            def index(*args):
                nonlocal calls
                calls += 1
                if calls == 2:
                    name = 'Another.java' if change == 'new member' else 'Edited.java'
                    (self.scope / name).write_bytes(b'class ChangedAgain {}')
                return _index_files(*args)
            with patch('src.backend.workspace_walkthrough._index_files', side_effect=index):
                result = self.read()
            self.assertFalse(result['complete'])
            self.assertIn(WORKTREE_CHANGED, result['warnings'])


if __name__ == '__main__':
    unittest.main()
