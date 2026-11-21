"""按轮次持有的 Computer Use MCP 网关。

两种原生后端共用外部 CUA provider；应用授权由 AWU 问答承接，不依赖
dsh rc.3 缺失的 elicitation。这里只搬运协议，不实现或猜测桌面操作。
"""
from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, contextmanager
from copy import deepcopy
from datetime import timedelta
import hmac
import os
import re
from pathlib import Path
import secrets
import socket
from typing import Any
import uuid

from .computer_use_consent import request_consent
from .computer_use_media import MAX_IMAGES, store_screenshot

TOOLS = frozenset({'cua_get_api_reference', 'cua_run_code', 'cua_reset'})
_owner: object | None = None


class ComputerUseError(ValueError):
    """只含适配器定义的可展示诊断，不包含服务商异常正文。"""


def bypass_loopback_proxy(env: dict) -> dict:
    result = dict(env)
    for key in ('NO_PROXY', 'no_proxy'):
        previous = result.get(key, os.environ.get(key, ''))
        result[key] = ','.join(part for part in (previous, '127.0.0.1', 'localhost') if part)
    return result


def split_servers(raw: Any) -> tuple[dict, tuple[str, dict] | None]:
    """显式标记才启用；普通 MCP 配置保持原行为。"""
    if raw is None:
        return {}, None
    if not isinstance(raw, dict):
        raise ComputerUseError('MCP 配置必须为对象')
    ordinary, selected = {}, None
    for name, value in raw.items():
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', name):
            raise ComputerUseError('MCP 服务器名称无效')
        if not isinstance(value, dict) or value.get('computerUse') is not True:
            if isinstance(value, dict) and 'computerUse' in value:
                raise ComputerUseError('computerUse 必须为 true，关闭时使用 disabled')
            ordinary[name] = deepcopy(value)
            continue
        if value.get('disabled') is True:
            continue
        if selected:
            raise ComputerUseError('一个 Backend 只能选择一个 Computer Use provider')
        selected = (name, deepcopy(value))
    return ordinary, selected


class ComputerUseGateway:
    def __init__(self, source: tuple[str, dict], *, cwd: str, session_id: str,
                 message_id: str, callback: Any, cancelled: Any) -> None:
        self.name, self.source = source
        self.cwd, self.session_id, self.message_id = cwd, session_id, message_id
        self.callback, self.cancelled = callback, cancelled
        self.token = secrets.token_urlsafe(32)
        self.task: asyncio.Task | None = None
        self.stop = asyncio.Event()
        self.ready: asyncio.Future | None = None
        self.server: Any = None
        self.url = ''
        self.calls = asyncio.Lock()
        self.closed = False

    async def start(self) -> dict:
        global _owner
        if self.closed or self.task is not None:
            raise ComputerUseError('Computer Use 网关不能重放；请发起新的聊天轮次')
        if self.callback is None:
            raise ComputerUseError('Computer Use 需要当前聊天的应用授权通道；自动/纯文本调用不可用')
        if _owner is not None:
            raise ComputerUseError('此执行节点已有 Computer Use 轮次；请结束或停止后再使用')
        _owner = self
        self.ready = asyncio.get_running_loop().create_future()
        self.task = asyncio.create_task(self._run())
        self.task.add_done_callback(lambda task: None if task.cancelled() else task.exception())
        try:
            deadline = asyncio.get_running_loop().time() + 120
            while not self.ready.done():
                if self.cancelled():
                    raise ComputerUseError('Computer Use 已取消，未提交模型请求')
                if asyncio.get_running_loop().time() >= deadline:
                    raise ComputerUseError('Computer Use 启动超时，未提交模型请求')
                try:
                    await asyncio.wait_for(asyncio.shield(self.ready), .1)
                except asyncio.TimeoutError:
                    pass
            await self.ready
            return {'type': 'http', 'url': self.url,
                    'headers': {'Authorization': 'Bearer ' + self.token}, 'toolCallTimeoutMs': 600000}
        except BaseException:
            await self.close()
            raise

    async def _elicit(self, context: Any, params: Any) -> Any:
        from mcp.types import ElicitResult
        request = None
        answer = None
        stopped = None
        try:
            answer = asyncio.create_task(request_consent(params.model_dump(by_alias=True, exclude_none=True),
                callback=self.callback, session_id=self.session_id, message_id=self.message_id,
                request_id='cua-' + uuid.uuid4().hex, cancelled=lambda: self.closed or self.cancelled()))
            stopped = asyncio.create_task(self.stop.wait())
            await asyncio.wait((answer, stopped), return_when=asyncio.FIRST_COMPLETED)
            if self.closed or self.stop.is_set() or self.cancelled():
                return ElicitResult(action='cancel')
            result, request = await answer
            if request:
                # MCP SDK 写响应在 callback 返回之后；明确这只是交回适配器的回执。
                request.receipt_level = 'adapter_return'
                await request.delivered(True)
            return ElicitResult(**result)
        except asyncio.CancelledError:
            if request:
                await request.delivered(False)
            raise
        except Exception:
            if request:
                await request.delivered(False)
            return ElicitResult(action='cancel')
        finally:
            tasks = [task for task in (answer, stopped) if task is not None]
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _run(self) -> None:
        global _owner
        try:
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            from mcp.server.lowlevel import Server
            from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
            from mcp.types import TextContent
            import uvicorn

            source = self.source
            if set(source) - {'computerUse', 'disabled', 'type', 'command', 'args', 'env', 'cwd'}:
                raise ComputerUseError('Computer Use 仅接受显式 stdio command、args、env、cwd 配置')
            command, args, env = source.get('command'), source.get('args', []), source.get('env', {})
            if source.get('type', 'stdio') != 'stdio' or not isinstance(command, str) or not Path(command).is_absolute() or not Path(command).is_file():
                raise ComputerUseError('Computer Use command 必须是执行节点上的可执行文件绝对路径')
            if not isinstance(args, list) or len(args) > 100 or any(not isinstance(v, str) or '\0' in v for v in args):
                raise ComputerUseError('Computer Use args 必须为参数数组')
            if not isinstance(env, dict) or any(not isinstance(k, str) or not isinstance(v, str) or '\0' in k + v for k, v in env.items()):
                raise ComputerUseError('Computer Use env 无效')
            if env.get('DSH_CUA_CONSENT', 'elicit') != 'elicit':
                raise ComputerUseError('AWU Computer Use 必须保留应用授权：DSH_CUA_CONSENT=elicit')
            directory = source.get('cwd', self.cwd)
            if not isinstance(directory, str) or not Path(directory).is_absolute() or not Path(directory).is_dir():
                raise ComputerUseError('Computer Use cwd 必须是执行节点上的现有绝对目录')
            # 独立 CUA profile 与原 dsh 模型 runner 的 home 不共用。
            if '--profile' not in args or args[args.index('--profile') + 1:][:1] != ['cua-mcp']:
                raise ComputerUseError('Computer Use 使用独立的 --profile cua-mcp；不启动第二个模型')
            if not isinstance(env.get('DSH_HOME'), str) or not Path(env['DSH_HOME']).is_absolute():
                raise ComputerUseError('Computer Use 必须显式指定独立的 DSH_HOME')
            async with AsyncExitStack() as stack:
                errlog = stack.enter_context(open(os.devnull, 'w'))
                streams = await stack.enter_async_context(stdio_client(StdioServerParameters(
                    command=command, args=args, env={**env, 'DSH_CUA_CONSENT': 'elicit'}, cwd=directory), errlog=errlog))
                client = await stack.enter_async_context(ClientSession(*streams, elicitation_callback=self._elicit,
                    read_timeout_seconds=timedelta(seconds=600)))
                await client.initialize()
                catalog = await client.list_tools()
                definitions = [tool for tool in catalog.tools if tool.name in TOOLS]
                if {tool.name for tool in definitions} != TOOLS or len(definitions) != 3:
                    raise ComputerUseError('CUA provider 未就绪：缺少完整的三个工具；请核对版本、平台和 Windows helperPath')
                server = Server('awu-computer-use', instructions='先调用 cua_get_api_reference 阅读当前平台 API；操作后观察验证。')

                @server.list_tools()
                async def list_tools() -> list:
                    return definitions

                @server.call_tool()
                async def call_tool(name: str, arguments: dict) -> Any:
                    if name not in TOOLS or self.closed or self.cancelled():
                        raise ComputerUseError('Computer Use 已停止或工具不可用')
                    async with self.calls:
                        if self.closed or self.cancelled():
                            raise ComputerUseError('Computer Use 已停止，未执行排队操作')
                        result = await client.call_tool(name, arguments, read_timeout_seconds=timedelta(seconds=600))
                        if sum(len(getattr(part, 'text', '')) for part in result.content) > 100000:
                            raise ComputerUseError('Computer Use 输出过长；操作可能已发生，请缩小观察范围，勿重复操作')
                        images = [part for part in result.content if part.type == 'image']
                        if len(images) > MAX_IMAGES:
                            raise ComputerUseError('Computer Use 单次截图超过 4 张；操作可能已发生，请重新观察')
                        for part in images:
                            src = await asyncio.to_thread(store_screenshot, part.model_dump())
                            result.content.append(TextContent(type='text', text='AWU_SCREENSHOT:' + src))
                        return result

                manager = StreamableHTTPSessionManager(server, json_response=True, stateless=True)

                async def app(scope: dict, receive: Any, send: Any) -> None:
                    headers = dict(scope.get('headers', []))
                    valid = scope.get('path') == '/mcp' and hmac.compare_digest(
                        headers.get(b'authorization', b''), ('Bearer ' + self.token).encode())
                    if not valid:
                        await send({'type': 'http.response.start', 'status': 403, 'headers': []})
                        await send({'type': 'http.response.body', 'body': b'Forbidden'})
                        return
                    await manager.handle_request(scope, receive, send)

                sock = socket.socket()
                sock.bind(('127.0.0.1', 0))
                sock.listen(16)
                stack.callback(sock.close)
                self.url = f'http://127.0.0.1:{sock.getsockname()[1]}/mcp'
                class EmbeddedServer(uvicorn.Server):
                    @contextmanager
                    def capture_signals(self):
                        # 嵌入现有 Backend，不接管宿主的退出信号。
                        yield

                self.server = EmbeddedServer(uvicorn.Config(app, lifespan='off', log_config=None,
                    access_log=False, ws='none', http='h11', loop='asyncio', timeout_graceful_shutdown=3))
                async with manager.run():
                    serving = asyncio.create_task(self.server.serve(sockets=[sock]))
                    try:
                        while not self.server.started:
                            if serving.done():
                                await serving
                                raise RuntimeError('Computer Use 网关启动失败')
                            await asyncio.sleep(.01)
                        self.ready.set_result(None)
                        while not self.stop.is_set() and not self.cancelled():
                            try:
                                await asyncio.wait_for(self.stop.wait(), .1)
                            except asyncio.TimeoutError:
                                pass
                    finally:
                        self.closed = True
                        self.stop.set()
                        self.server.should_exit = True
                        await serving
        except BaseException as exc:
            if self.ready is not None and not self.ready.done():
                leaf = exc
                while len(getattr(leaf, 'exceptions', [])) == 1:
                    leaf = leaf.exceptions[0]
                self.ready.set_exception(leaf if isinstance(leaf, ComputerUseError) else ComputerUseError(
                    'Computer Use 启动失败；请检查独立 CUA 安装、profile 和原生 helper，不会回退或自动重试'))
            elif not isinstance(exc, asyncio.CancelledError):
                raise ComputerUseError('Computer Use 服务异常结束；操作结果可能未知，请重新观察，不自动重试') from None
        finally:
            self.closed = True
            if _owner is self:
                _owner = None

    async def close(self) -> None:
        self.closed = True
        self.stop.set()
        if self.task:
            done, _ = await asyncio.wait({self.task}, timeout=12)
            if not done:
                self.task.cancel()
                done, _ = await asyncio.wait({self.task}, timeout=3)
            if not done:
                # 不释放进程内互斥：退出未确认时不能让另一轮进入桌面。
                raise ComputerUseError('Computer Use 退出尚未确认，当前进程中的桌面入口保持占用')
            if not self.task.cancelled():
                self.task.result()
        if self.ready is not None and self.ready.done() and not self.ready.cancelled():
            self.ready.exception()  # 启动被取消时仍消费准备结果，避免遗留未处理异常。


def codex_mcp_config(servers: dict) -> dict:
    """Backend MCP 配置转为本轮 Codex config 覆盖，不写 ~/.codex。"""
    result = {}
    for name, source in servers.items():
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', name) or not isinstance(source, dict):
            raise ComputerUseError('Codex MCP 名称或配置无效')
        row = deepcopy(source)
        disabled = row.pop('disabled', False)
        if type(disabled) is not bool:
            raise ComputerUseError('Codex MCP disabled 必须是布尔值')
        kind = row.pop('type', None)
        transport = row.pop('transport', None)
        if kind and transport and kind != transport:
            raise ComputerUseError('Codex MCP transport/type 冲突')
        kind = kind or transport or ('stdio' if row.get('command') else 'http')
        if kind not in {'stdio', 'http', 'streamable-http'}:
            raise ComputerUseError('Codex MCP 仅支持 stdio/streamable-http')
        if kind == 'stdio' and any(key in row for key in ('url', 'headers', 'http_headers')):
            raise ComputerUseError('Codex MCP stdio 不能混入 HTTP 字段')
        if kind != 'stdio' and any(key in row for key in ('command', 'args', 'env', 'cwd')):
            raise ComputerUseError('Codex MCP HTTP 不能混入 stdio 字段')
        if 'headers' in row:
            if 'http_headers' in row or not isinstance(row['headers'], dict):
                raise ComputerUseError('Codex MCP headers 配置冲突或格式错误')
            row['http_headers'] = row.pop('headers')
        if 'toolCallTimeoutMs' in row:
            timeout = row.pop('toolCallTimeoutMs')
            if type(timeout) is not int or not 100 <= timeout <= 600000 or 'tool_timeout_sec' in row:
                raise ComputerUseError('Codex MCP toolCallTimeoutMs 必须在 100–600000 之间且不能重复指定')
            row['tool_timeout_sec'] = timeout / 1000
        row['enabled'] = False if disabled else row.get('enabled', True)
        result['mcp_servers.' + name] = row
    return result
