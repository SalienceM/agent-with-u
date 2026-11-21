"""仅测试 MCP 协议；没有桌面驱动、真实窗口或模型。"""
import anyio
import base64
import io
import os
from PIL import Image
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from mcp.types import CallToolResult, ImageContent, TextContent, Tool

server = Server('fixture-cua')


@server.list_tools()
async def tools():
    names = ['cua_get_api_reference', 'cua_run_code', 'cua_reset']
    if os.environ.get('FIXTURE_INCOMPLETE'):
        names.remove('cua_run_code')
    return [Tool(name=name, inputSchema={'type': 'object'}, description='Fixture only') for name in names]


@server.call_tool()
async def call(name, arguments):
    if name != 'cua_run_code':
        return [TextContent(type='text', text='fixture API reference')]
    decision = await server.request_context.session.elicit_form('Allow the fixture application?', {
        'type': 'object', 'properties': {'decision': {'type': 'string', 'enum': ['Allow once', 'Deny']}},
        'required': ['decision'],
    })
    if decision.action != 'accept' or decision.content.get('decision') != 'Allow once':
        return CallToolResult(isError=True, content=[TextContent(type='text', text='Denied; no operation')])
    out = io.BytesIO()
    Image.new('RGB', (8, 8), 'white').save(out, 'PNG')
    return [TextContent(type='text', text='fixture observed'),
            ImageContent(type='image', mimeType='image/png', data=base64.b64encode(out.getvalue()).decode())]


async def main():
    async with stdio_server() as streams:
        await server.run(*streams, server.create_initialization_options())


if __name__ == '__main__':
    anyio.run(main)
