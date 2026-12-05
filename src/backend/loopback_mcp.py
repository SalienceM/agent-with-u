"""在执行节点的回环地址托管带有短期凭证的 MCP 服务。"""
import asyncio
from contextlib import ExitStack, asynccontextmanager, contextmanager
import hmac
import socket
from typing import Any, AsyncIterator

@asynccontextmanager
async def serve_loopback_mcp(server: Any, token: str) -> AsyncIterator[str]:
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
    import uvicorn

    with ExitStack() as stack:
        manager = StreamableHTTPSessionManager(server, json_response=True, stateless=True)

        async def app(scope: dict, receive: Any, send: Any) -> None:
            headers = dict(scope.get('headers', []))
            valid = scope.get('path') == '/mcp' and hmac.compare_digest(
                headers.get(b'authorization', b''), ('Bearer ' + token).encode())
            if not valid:
                await send({'type': 'http.response.start', 'status': 403, 'headers': []})
                await send({'type': 'http.response.body', 'body': b'Forbidden'})
                return
            await manager.handle_request(scope, receive, send)

        sock = stack.enter_context(socket.socket())
        sock.bind(('127.0.0.1', 0))
        sock.listen(16)
        url = f'http://127.0.0.1:{sock.getsockname()[1]}/mcp'
        class EmbeddedServer(uvicorn.Server):
            @contextmanager
            def capture_signals(self):
                # 嵌入现有 Backend，不接管宿主的退出信号。
                yield

        http_server = EmbeddedServer(uvicorn.Config(app, lifespan='off', log_config=None,
            access_log=False, ws='none', http='h11', loop='asyncio', timeout_graceful_shutdown=3))
        async with manager.run():
            serving = asyncio.create_task(http_server.serve(sockets=[sock]))
            try:
                while not http_server.started:
                    if serving.done():
                        await serving
                        raise RuntimeError('Computer Use 网关启动失败')
                    await asyncio.sleep(.01)
                yield url
            finally:
                http_server.should_exit = True
                await serving
