import asyncio
import base64
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from PIL import Image
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from src.backend.computer_use_consent import form_questions, request_consent
from src.backend.computer_use_gateway import ComputerUseGateway, TOOLS, bypass_loopback_proxy, codex_mcp_config, split_servers
from src.backend.computer_use_media import project_tool_result, store_screenshot
from src.backend.codex_office import CodexOfficeBackend
from src.backend.deepseek_harness_events import HarnessProjection
from src.types import BackendType, ChatMessage, ModelBackendConfig, Session, ToolCallInfo
from tests.test_codex_remote import _FakeAppServer


class ComputerUseTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='awu-cua-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        env = patch.dict(os.environ, {'AGENT_WITH_U_DATA_ROOT': str(self.root / 'data')})
        env.start()
        self.addCleanup(env.stop)
        self.requests = []
        self.answer = 'Allow once'

    async def consent(self, request):
        self.requests.append(request)
        return {'kind': 'answers', 'answers': {'decision': [self.answer]}}

    def gateway(self, **env):
        return ComputerUseGateway(('desktop', {'computerUse': True, 'command': sys.executable,
            'args': ['-u', str(Path(__file__).parent / 'fixtures/computer_use_server.py'), '--profile', 'cua-mcp'],
            'env': {'DSH_HOME': str(self.root / 'native'), **env}}), cwd=str(self.root),
            session_id='s', message_id='m', callback=self.consent, cancelled=lambda: False)

    async def test_real_mcp_roundtrip_consent_screenshot_and_denial(self):
        gateway = self.gateway()
        config = await gateway.start()
        try:
            async with httpx.AsyncClient(trust_env=False, headers=config['headers']) as http:
                async with streamable_http_client(config['url'], http_client=http) as streams:
                    async with ClientSession(streams[0], streams[1]) as client:
                        await client.initialize()
                        self.assertEqual(len((await client.list_tools()).tools), 3)
                        self.assertFalse(self.requests)  # 发现工具不能授权或操作桌面。
                        result = await client.call_tool('cua_run_code', {'code': 'fixture'})
                        self.assertFalse(result.isError)
                        rendered = project_tool_result(result.model_dump())
                        self.assertEqual(len(rendered['images']), 1)
                        self.assertNotIn('iVBOR', rendered['output'])
                        self.assertTrue((self.root / 'data/skill-images' / rendered['images'][0]['src'].split('/')[-1]).is_file())
                        self.assertIsNone(self.requests[0].skip_response)
                        self.assertEqual(self.requests[0].session_id, 's')
                        self.answer = 'Deny'
                        denied = await client.call_tool('cua_run_code', {'code': 'fixture'})
                        self.assertTrue(denied.isError)
                        self.assertFalse(any(part.type == 'image' for part in denied.content))
            async with httpx.AsyncClient(trust_env=False) as outsider:
                self.assertEqual((await outsider.post(config['url'], json={})).status_code, 403)
        finally:
            await gateway.close()
        self.assertTrue(gateway.task.done())
        self.assertTrue(gateway.closed)

    async def test_incomplete_provider_fails_before_any_call_and_releases_owner(self):
        bad = self.gateway(FIXTURE_INCOMPLETE='1')
        with self.assertRaisesRegex(ValueError, 'provider'):
            await bad.start()
        good = self.gateway()
        await good.start()
        await good.close()
        self.assertFalse(self.requests)

    async def test_no_parallel_desktop_and_closed_endpoint_not_reused(self):
        first, second = self.gateway(), self.gateway()
        await first.start()
        try:
            with self.assertRaisesRegex(ValueError, '已有'):
                await second.start()
        finally:
            await first.close()
        await second.start()
        await second.close()
        self.assertNotEqual(first.token, second.token)

    async def test_stop_while_waiting_for_consent_cancels_without_replay(self):
        waiting = asyncio.Event()
        async def pending(_request):
            waiting.set()
            await asyncio.Event().wait()
        gateway = self.gateway()
        gateway.callback = pending
        config = await gateway.start()
        async def caller():
            try:
                async with httpx.AsyncClient(trust_env=False, headers=config['headers']) as http:
                    async with streamable_http_client(config['url'], http_client=http) as streams:
                        async with ClientSession(streams[0], streams[1]) as client:
                            await client.initialize()
                            await client.call_tool('cua_run_code', {})
            except BaseException:
                return 'closed'
        call = asyncio.create_task(caller())
        try:
            await asyncio.wait_for(waiting.wait(), 5)
            await asyncio.wait_for(gateway.close(), 16)
            await asyncio.wait_for(call, 5)
            self.assertTrue(gateway.task.done())
            self.assertFalse(list((self.root / 'data').rglob('cua-*.png')))
        finally:
            call.cancel()
            await asyncio.gather(call, return_exceptions=True)
            await gateway.close()

    async def test_skip_or_cancel_never_grants_application(self):
        params = {'requestedSchema': {'type': 'object', 'properties': {'decision': {
            'type': 'string', 'enum': ['Allow once', 'Deny']}}}}
        for kind in ['skipped', 'cancelled']:
            result, request = await request_consent(params, callback=AsyncMock(return_value={'kind': kind}),
                session_id='s', message_id='m', request_id=kind, cancelled=lambda: False)
            self.assertEqual(result, {'action': 'cancel'})
            self.assertIsNone(request.skip_response)
        with self.assertRaises(ValueError):
            form_questions({'mode': 'url', 'url': 'https://example.com'})

    async def test_missing_callback_and_unattended_mode_fail(self):
        gateway = self.gateway()
        gateway.callback = None
        with self.assertRaisesRegex(ValueError, '授权'):
            await gateway.start()
        with self.assertRaisesRegex(ValueError, 'elicit'):
            await self.gateway(DSH_CUA_CONSENT='allow').start()

    async def test_codex_receives_backend_mcp_without_mutating_configuration(self):
        config = ModelBackendConfig(id='c', type=BackendType.CODEX_OFFICIAL, label='C',
            mcp_servers={'fixture': {'type': 'http', 'url': 'https://example.invalid/mcp', 'headers': {'X-Test': 'test'}}})
        original = json.dumps(config.mcp_servers)
        backend = CodexOfficeBackend(config)
        with patch('src.backend.codex_office.CodexAppServerProcess', _FakeAppServer):
            await backend.send_message(messages=[], content='test', images=None, session_id='s', message_id='m',
                on_delta=lambda _: None, app_server_local=True)
        start = next(params for method, params in _FakeAppServer.instances[-1].requests if method == 'thread/start')
        self.assertEqual(start['config']['mcp_servers.fixture']['http_headers'], {'X-Test': 'test'})
        self.assertEqual(json.dumps(config.mcp_servers), original)

    async def test_codex_cua_lifecycle_and_unsupported_transports(self):
        class AppServer(_FakeAppServer):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.env = kwargs.get('env')

        gateway = self.gateway()
        backend = CodexOfficeBackend(ModelBackendConfig(id='c', type=BackendType.CODEX_OFFICIAL, label='C',
            mcp_servers={'desktop': gateway.source}))
        deltas = []
        with patch('src.backend.codex_office.CodexAppServerProcess', AppServer), \
                patch('src.backend.computer_use_gateway.ComputerUseGateway', return_value=gateway):
            await backend.send_message(messages=[], content='fixture', images=None, session_id='s', message_id='m',
                on_delta=deltas.append, app_server_local=True, sandbox_enabled=False,
                working_dir=str(self.root), on_user_interaction=self.consent)
        self.assertFalse([d.error for d in deltas if d.type == 'error'])
        config = next(p for method, p in _FakeAppServer.instances[-1].requests if method == 'thread/start')['config']
        self.assertTrue(config['mcp_servers.desktop']['required'])
        self.assertEqual(set(config['mcp_servers.desktop']['enabled_tools']), TOOLS)
        self.assertTrue(gateway.closed)
        self.assertTrue(gateway.task.done())
        for extra in ({'remote_host': 'fixture'}, {'app_server_local': True, 'execution_access': 'read-only'}):
            deltas = []
            with patch('src.backend.codex_office.CodexAppServerProcess', _FakeAppServer), \
                    patch('src.backend.computer_use_gateway.ComputerUseGateway') as create:
                await backend.send_message(messages=[], content='blocked', images=None, session_id='s', message_id='m',
                    on_delta=deltas.append, sandbox_enabled=False, **extra)
            create.assert_not_called()
            self.assertTrue(any(d.type == 'error' for d in deltas))
        with self.assertRaisesRegex(ValueError, 'app-server'):
            await backend.send_message(messages=[], content='blocked', images=None, session_id='s', message_id='m',
                on_delta=lambda _: None)

    @unittest.skipUnless(os.environ.get('AWU_TEST_NATIVE_CODEX_CUA') == '1', 'Isolated native Codex handshake is opt-in')
    async def test_native_codex_discovers_gateway_without_model_or_desktop(self):
        from src.backend.codex_app_server import CodexAppServerProcess, local_app_server_command
        from src.backend.codex_office import resolve_codex_cli
        gateway = self.gateway()
        settings = await gateway.start()
        home = self.root / 'codex-test-home'
        home.mkdir()
        connection = CodexAppServerProcess(
            launch_command=local_app_server_command(resolve_codex_cli()), cwd=str(self.root),
            env=bypass_loopback_proxy({**os.environ, 'CODEX_HOME': str(home)}), isolated_process_group=True)
        try:
            await connection.start()
            config = codex_mcp_config({'desktop': settings})
            config['mcp_servers.desktop'].update(required=True, enabled_tools=sorted(TOOLS),
                tools={'cua_run_code': {'approval_mode': 'approve', 'output_token_limit': 25000}})
            started = await connection.request('thread/start', {'cwd': str(self.root), 'ephemeral': True,
                'approvalPolicy': 'never', 'sandbox': 'read-only', 'config': config}, timeout=30)
            status = await connection.request('mcpServerStatus/list', {'threadId': started['thread']['id'], 'limit': 100}, timeout=30)
            servers = status.get('data', [])
            desktop = next(row for row in servers if row.get('name') == 'desktop')
            self.assertEqual({tool['name'] for tool in desktop['tools'].values()}, TOOLS)
            self.assertFalse(self.requests)
        finally:
            await connection.close()
            await gateway.close()

    def test_images_survive_harness_projection_and_storage_dto(self):
        out = io.BytesIO()
        Image.new('RGB', (2, 2)).save(out, 'PNG')
        block = {'type': 'image', 'mimeType': 'image/png', 'data': base64.b64encode(out.getvalue()).decode()}
        src = store_screenshot(block)
        deltas = []
        project = HarnessProjection('s', 'g', 'f', lambda kind, **data: deltas.append(data))
        project.committed('s', {'type': 'tool/call', 'data': {'callId': 'c', 'name': 'cua', 'arguments': '{}'}})
        project.committed('s', {'type': 'tool/result', 'data': {'message': {'toolCallId': 'c', 'content': [
            {'type': 'image', 'attachment': {'id': 'native-image'}}, {'type': 'text', 'text': 'AWU_SCREENSHOT:' + src}]}}})
        images = deltas[-1]['tool_call']['images']
        self.assertEqual(images[0]['src'], src)
        self.assertEqual(ToolCallInfo(name='cua', images=images).to_dict()['images'], images)
        from src.backend.session_store import SessionStore
        store = SessionStore()
        try:
            session = Session(id='screenshots', title='fixture', created_at=1, updated_at=1,
                working_dir=str(self.root), backend_id='fixture', messages=[
                ChatMessage(id='message', role='assistant', content='', timestamp=1,
                    tool_calls=[ToolCallInfo(name='cua', images=images)])])
            store.save(session, async_=False)
            loaded = store.load(session.id)
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded.messages[0].tool_calls[0].images, images)
        finally:
            if store._index_save_timer:
                store._index_save_timer.cancel()
                store._index_save_timer.join()
            store._io_running = False
            store._io_thread.join(timeout=1)

    def test_codex_transport_conflicts_do_not_silently_change_meaning(self):
        for row in ({'type': 'sse', 'url': 'https://example.invalid'},
                    {'type': 'stdio', 'url': 'https://example.invalid'},
                    {'command': 'fixture', 'disabled': 'true'},
                    {'command': 'fixture', 'toolCallTimeoutMs': True}):
            with self.assertRaises(ValueError):
                codex_mcp_config({'fixture': row})
        self.assertFalse(codex_mcp_config({'fixture': {'command': 'fixture', 'enabled': False}})['mcp_servers.fixture']['enabled'])

    def test_invalid_screenshots_do_not_leak_base64_and_disabled_does_not_start(self):
        result = project_tool_result([{'type': 'image', 'mimeType': 'image/png', 'data': 'secret-invalid'}])
        self.assertNotIn('secret-invalid', result['output'])
        self.assertNotIn('images', result)
        self.assertEqual(split_servers({'desktop': {'computerUse': True, 'disabled': True}}), ({}, None))


if __name__ == '__main__':
    unittest.main()
