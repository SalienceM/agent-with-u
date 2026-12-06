"""运行真实浏览器的检查使用临时 profile、本机测试网页与模拟模型。"""
import asyncio
import base64
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from src.backend.session_browser import SessionBrowser, web_origin
from src.backend.session_browser_bridge import browser_tools


class BrowserAccessTests(unittest.IsolatedAsyncioTestCase):
    def test_allowed_documents(self):
        for url in ('file:///secret', 'javascript:alert(1)', 'http://user:pass@example.org', 'chrome://settings'):
            with self.assertRaises(ValueError):
                web_origin(url)

    async def test_handoff_invalidates_queued_action(self):
        page = SessionBrowser('fixture', object())
        page.page = type('Page', (), {'url': 'about:blank'})()
        valid = lambda: True
        grant = {'revision': page.revision}
        await page.act('give', grant, agent=False, valid=valid)
        revision = page.revision
        await page.act('take', {}, agent=False, valid=valid)
        with self.assertRaisesRegex(ValueError, '用户'):
            await page.act('observe', {}, agent=True, valid=valid)
        with self.assertRaisesRegex(ValueError, '变化'):
            await page.act('give', grant, agent=False, valid=valid)
        await page.act('give', {'revision': page.revision}, agent=False, valid=valid)
        with self.assertRaisesRegex(ValueError, '变化'):
            await page.act('click', {'x': 1, 'y': 2, 'revision': revision}, agent=True, valid=valid)


@unittest.skipUnless(os.environ.get('AWU_TEST_SESSION_BROWSER') == '1', 'Opt-in executor browser smoke')
class NativeBrowserTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='awu-session-browser-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        env = patch.dict(os.environ, {'AGENT_WITH_U_DATA_ROOT': str(self.root / 'data')})
        env.start()
        self.addCleanup(env.stop)
        self.browser = SessionBrowser('native-smoke', object())
        self.addAsyncCleanup(self.browser.close)
        await self.browser.start()

        async def site(reader, writer):
            await reader.readuntil(b'\r\n\r\n')
            body = b'<title>Fixture</title><button onclick="this.textContent=\'clicked\'">Press here</button><input aria-label="Name">'
            writer.write(b'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: '
                         + str(len(body)).encode() + b'\r\n\r\n' + body)
            await writer.drain()
            writer.close()
        server = await asyncio.start_server(site, '127.0.0.1', 0)
        self.addCleanup(server.close)
        self.url = f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}/'
        await self.browser.act('navigate', {'url': self.url, 'revision': self.browser.revision}, agent=False, valid=lambda: True)
        await self.browser.act('give', {'revision': self.browser.revision}, agent=False, valid=lambda: True)

    async def test_codex_native_browser_and_human_takeover(self):
        from src.backend.codex_app_server import CodexAppServerProcess, local_app_server_command
        from src.backend.codex_office import resolve_codex_cli
        from src.backend.computer_use_gateway import bypass_loopback_proxy, codex_mcp_config
        home = self.root / 'codex'
        home.mkdir()
        conn = CodexAppServerProcess(launch_command=local_app_server_command(resolve_codex_cli()), cwd=str(self.root),
            env=bypass_loopback_proxy({**os.environ, 'CODEX_HOME': str(home)}), isolated_process_group=True)
        async with browser_tools(self.browser, lambda: True) as config:
            try:
                await conn.start()
                thread = await conn.request('thread/start', {'cwd': str(self.root), 'ephemeral': True, 'approvalPolicy': 'never',
                    'sandbox': 'read-only', 'config': codex_mcp_config({'awu_browser': config})}, timeout=30)
                async def tool(action, **kwargs):
                    return await conn.request('mcpServer/tool/call', {'threadId': thread['thread']['id'],
                        'server': 'awu_browser', 'tool': 'browser', 'arguments': {'action': action, **kwargs}}, timeout=15)
                result = await tool('observe')
                self.assertFalse(result.get('isError'), result)
                data = json.loads(result['content'][0]['text'])
                target = next(item for item in data['controls'] if item['label'] == 'Press here')
                hovered = await tool('hover', x=target['x'], y=target['y'], revision=data['revision'])
                self.assertFalse(hovered.get('isError'), hovered)
                self.assertTrue(await self.browser.page.locator('button:hover').count())
                clicked = await tool('click', x=target['x'], y=target['y'],
                                     revision=json.loads(hovered['content'][0]['text'])['revision'])
                self.assertFalse(clicked.get('isError'), clicked)
                clicked_revision = json.loads(clicked['content'][0]['text'])['revision']
                self.assertEqual(await self.browser.page.locator('button').inner_text(), 'clicked')
                frame = await self.browser.frame('')
                self.assertTrue(frame['image'])
                self.assertEqual(frame['pointer'], {'x': target['x'], 'y': target['y'],
                                                   'kind': 'click', 'seq': clicked_revision})
                await self.browser.act('take', {}, agent=False, valid=lambda: True)
                self.assertTrue((await tool('observe')).get('isError'))
            finally:
                await conn.close()

    async def test_zoomed_frame_uses_css_coordinates_and_navigation_keeps_click(self):
        from PIL import Image
        page = self.browser
        events = []
        async def receive(event):
            events.append(event)
        page.on_pointer = receive
        await page.page.set_content('<style>a {display:block; text-align:right} @media(max-width:400px){a {text-align:left}}</style>'
                                    '<a href="/next">Next page</a>')
        old_revision = page.revision
        viewport = {'width': 360, 'height': 280, 'highDensity': True}
        frame = await page.frame('', viewport)
        with Image.open(io.BytesIO(base64.b64decode(frame['image']))) as snapshot:
            self.assertEqual(snapshot.size, (720, 560))
        self.assertEqual(await page.page.evaluate('[innerWidth,innerHeight,getComputedStyle(document.querySelector("a")).textAlign]'),
                         [360, 280, 'left'])
        self.assertEqual((await page.frame(frame['hash'], viewport))['image'], '')
        with self.assertRaisesRegex(ValueError, '变化'):
            await page.act('click', {'revision': old_revision, 'x': 1, 'y': 1}, agent=True, valid=lambda: True)
        observed = await page.act('observe', {}, agent=True, valid=lambda: True)
        target = next(item for item in observed['controls'] if item['label'] == 'Next page')
        await page.act('click', {'revision': observed['revision'], 'x': target['x'], 'y': target['y']},
                       agent=True, valid=lambda: True)
        await page.page.wait_for_url('**/next')
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]['pointer']['kind'], 'click')
        after = await page.frame('', viewport)
        self.assertEqual(events[0]['pointer'], after['pointer'])
        self.assertEqual((after['pointer']['x'], after['pointer']['y']), (target['x'], target['y']))
        await page.act('take', {}, agent=False, valid=lambda: True)
        self.assertIsNone(page.state()['pointer'])

    async def test_dsh_native_browser_click(self):
        from src.backend.deepseek_harness import DeepSeekHarnessBackend
        from src.types import BackendType, ModelBackendConfig
        from tests.fixtures.deepseek_harness_http import LocalModel
        view = await self.browser.act('observe', {}, agent=True, valid=lambda: True)
        target = next(item for item in view['controls'] if item['label'] == 'Press here')
        replies = [('mcp__awu_browser__browser', {'action': 'observe'}),
                   ('mcp__awu_browser__browser', {'action': 'click', 'revision': view['revision'], 'x': target['x'], 'y': target['y']}), 'done']
        with LocalModel(replies) as model:
            backend = DeepSeekHarnessBackend(ModelBackendConfig(id='fixture', label='fixture', type=BackendType.DEEPSEEK_HARNESS,
                model='smoke-model', api_key='fixture', base_url=model.url, skip_permissions=True))
            async with browser_tools(self.browser, lambda: True) as config:
                deltas = []
                result = await asyncio.wait_for(backend.send_message([], 'Use the Session browser', None, 'fixture', 'm',
                    deltas.append, working_dir=str(self.root), browser_mcp=config), 45)
                self.assertTrue(result['success'], [d.error for d in deltas if d.type == 'error'])
                self.assertEqual(await self.browser.page.locator('button').inner_text(), 'clicked')
                self.assertEqual(len(model.posts), 3)

    async def test_switch_resumes_live_page_until_explicit_close(self):
        from src.backend.bridge_ws import BridgeWS
        from src.types import BackendType, ModelBackendConfig, Session
        from tests.test_session_user_isolation import _MemorySessionStore

        session = Session(id='persist', title='browser', owner_id='local', backend_id='dsh',
                          working_dir=str(self.root), messages=[], created_at=1, updated_at=1)
        bridge = BridgeWS.__new__(BridgeWS)
        client = object()
        bridge._current_request_client = lambda: client
        bridge._session_store = _MemorySessionStore([session])
        bridge._active_sessions = {session.id: session}
        bridge._backend_configs = [ModelBackendConfig(id='dsh', label='DSH', type=BackendType.DEEPSEEK_HARNESS)]
        self.addAsyncCleanup(bridge._disconnect_browsers, client)
        async def rpc(action, **args):
            return json.loads(await bridge._rpc_sessionBrowser(session.id, 'retained-browser-page', action, json.dumps(args)))

        first = await rpc('open', keepOnSwitch=True)
        await rpc('navigate', revision=first['revision'], url=self.url)
        instance = bridge._browser_pages()[('local', session.id)]
        document = instance.page
        await document.locator('input').fill('unsent draft')
        await document.evaluate("""() => { document.body.style.height='3000px'; window.scrollTo(0,820);
            document.cookie='fixture=active'; sessionStorage.setItem('draft','active'); }""")
        await rpc('give', revision=instance.revision)
        self.assertIsNone(instance.idle, 'background session must survive the legacy idle timeout')
        for _ in range(3):
            state = await rpc('resume')
            self.assertTrue(state['agent'])
            self.assertEqual(state['url'], self.url)
            self.assertIs(bridge._browser_pages()[('local', session.id)].page, document)
        self.assertEqual(await document.evaluate("[document.querySelector('input').value,scrollY,document.cookie,sessionStorage.draft]"),
                         ['unsent draft', 820, 'fixture=active', 'active'])
        await rpc('close')
        with self.assertRaisesRegex(ValueError, '已关闭'):
            await rpc('resume')
        self.assertFalse(bridge._browser_pages())

    async def test_workbench_dispatch_limits_turn_tool_to_owning_window(self):
        import httpx
        from src.backend.bridge_ws import BridgeWS, _REQUEST_CLIENT, _REQUEST_OWNER_ID
        from src.backend.deepseek_harness import DeepSeekHarnessBackend
        from src.types import BackendType, ModelBackendConfig, Session
        from tests.test_session_user_isolation import _MemorySessionStore

        session = Session(id='scope', title='test', owner_id='scope-owner', backend_id='dsh',
                          working_dir=str(self.root), messages=[], created_at=1, updated_at=1,
                          abilities={'kitToolsMode': 'off'})
        config = ModelBackendConfig(id='dsh', label='DSH', type=BackendType.DEEPSEEK_HARNESS)
        bridge = BridgeWS.__new__(BridgeWS)
        bridge._session_store = _MemorySessionStore([session])
        bridge._active_sessions = {session.id: session}
        bridge._backend_configs = [config]
        bridge._ensure_kit_scheduler = lambda: None
        bridge._loop_control_reserved = lambda _: False
        backend = DeepSeekHarnessBackend(config)
        bridge._get_backend = lambda _: backend
        viewer, second = self.browser.client, object()
        view = 'browser-scope-test'
        self.browser.view = view
        bridge._browser_pages()[(session.owner_id, session.id)] = self.browser

        async def capture(*args, browser_mcp=None, **kwargs):
            if browser_mcp is None:
                return None
            headers = {**browser_mcp['headers'], 'Accept': 'application/json, text/event-stream'}
            async with httpx.AsyncClient(trust_env=False) as client:
                response = await client.post(browser_mcp['url'], headers=headers, json={
                    'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                    'params': {'name': 'browser', 'arguments': {'action': 'observe'}}})
                response.raise_for_status()
                result = response.json()['result']
                self.assertFalse(result.get('isError'), result)
                return json.loads(result['content'][0]['text'])['title']

        bridge._async_send_with_kit_tools = capture
        async def send():
            return await bridge._async_send(session, 'read', None, 'dsh', 'message', user_message_id='user')

        owner = _REQUEST_OWNER_ID.set(session.owner_id)
        client = _REQUEST_CLIENT.set(viewer)
        try:
            await bridge._dispatch('sessionBrowser', [session.id, view, 'open'])
            self.assertEqual(await send(), 'Fixture')
            other = _REQUEST_CLIENT.set(second)
            try:
                self.assertIsNone(await send())
                with self.assertRaisesRegex(ValueError, '另一窗口'):
                    await bridge._dispatch('sessionBrowser', [session.id, view, 'take'])
                await bridge._disconnect_browsers(second)
                self.assertFalse(self.browser.closed)
            finally:
                _REQUEST_CLIENT.reset(other)
            await bridge._disconnect_browsers(viewer)
            self.assertFalse(bridge._browser_pages())
            self.assertIsNone(await send())
        finally:
            _REQUEST_CLIENT.reset(client)
            _REQUEST_OWNER_ID.reset(owner)
