"""属于单个 Session 和窗口的无头浏览器。输入只送入网页，不注入系统桌面。"""
from __future__ import annotations

import asyncio
import base64
from contextlib import AsyncExitStack
import hashlib
import os
from pathlib import Path
import shutil
import sys
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

WIDTH, HEIGHT = 1024, 680
KEYS = {'Enter', 'Tab', 'Shift+Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp',
        'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageDown', 'PageUp', 'ControlOrMeta+A'}


def web_origin(url: str) -> str:
    parts = urlsplit(url)
    if (len(url) > 4096 or parts.scheme not in ('http', 'https') or not parts.hostname
            or parts.username is not None or parts.password is not None
            or any(ord(c) < 33 or c == '\\' for c in url)):
        raise ValueError('请输入完整的 HTTP 或 HTTPS 网页地址')
    port = parts.port or (443 if parts.scheme == 'https' else 80)
    return f'{parts.scheme}://{parts.hostname.lower()}:{port}'


def browser_executable() -> str | None:
    configured = os.environ.get('AWU_BROWSER_EXECUTABLE')
    if configured:
        if not Path(configured).is_absolute() or not Path(configured).is_file():
            raise ValueError('执行节点的 AWU_BROWSER_EXECUTABLE 路径无效')
        return configured
    candidates = []
    if sys.platform == 'win32':
        for key in ('ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'):
            root = os.environ.get(key)
            if root:
                candidates.extend(Path(root) / name for name in
                                  ('Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'))
    elif sys.platform == 'darwin':
        candidates.append(Path('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
    for path in candidates:
        if path.is_file():
            return str(path)
    return next((path for name in ('chromium', 'chromium-browser', 'google-chrome', 'microsoft-edge')
                 if (path := shutil.which(name))), None)


# 向模型返回可见控件的位置和页面文字。表单内容、隐藏节点和页面脚本不属于观察接口。
OBSERVE = """() => {
  const visible = el => {
    const r = el.getBoundingClientRect(), style = getComputedStyle(el);
    return r.width && r.height && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth
      && style.visibility === 'visible' && style.display !== 'none';
  };
  const items = [];
  for (const el of document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,[role=button],[contenteditable=true]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect(), x = Math.floor((Math.max(0,r.left)+Math.min(innerWidth,r.right))/2),
      y = Math.floor((Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2);
    if (!el.contains(document.elementFromPoint(x,y))) continue;
    items.push({role: el.getAttribute('role') || el.tagName, x, y,
      label: (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.placeholder
        || (el.isContentEditable ? '' : el.innerText) || '').slice(0,120)});
    if (items.length === 80) break;
  }
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  const words = []; let length = 0, visited = 0;
  while (walker.nextNode() && visited++ < 5000 && length < 4000) {
    const el=walker.currentNode.parentElement, s=walker.currentNode.textContent.trim();
    if (!s || !el || el.closest('script,style,noscript,textarea,select,[contenteditable]') || !visible(el)) continue;
    const part=s.slice(0,4000-length); words.push(part); length+=part.length;
  }
  return {title: document.title.slice(0,200), text: words.join(' '), controls: items};
}"""


class SessionBrowser:
    def __init__(self, view: str, client: Any, on_pointer: Callable[[dict], Awaitable[None]] | None = None) -> None:
        self.view, self.client = view, client
        self.resources = AsyncExitStack()
        self.lock = asyncio.Lock()
        self.page: Any = None
        self.agent = False
        self.closed = False
        self.revision = 0
        self.pointer: dict | None = None
        self.mouse_position = {'x': 0, 'y': 0}
        self.on_pointer = on_pointer
        self.width, self.height = WIDTH, HEIGHT
        self.idle: asyncio.TimerHandle | None = None
        self.keep_on_switch = False

    async def start(self) -> None:
        try:
            from playwright.async_api import async_playwright
        except ImportError as exc:
            raise ValueError('执行节点缺少浏览器驱动，请更新 AWU 或安装项目 requirements.txt 中的 playwright') from exc
        runtime = await self.resources.enter_async_context(async_playwright())
        try:
            browser = await runtime.chromium.launch(executable_path=browser_executable(), headless=True,
                                                    chromium_sandbox=True, timeout=12000)
        except Exception as exc:
            raise ValueError('执行节点无法启动独立浏览器。请检查 Edge / Chromium 安装或 AWU_BROWSER_EXECUTABLE。') from exc
        self.resources.push_async_callback(browser.close)
        context = await browser.new_context(viewport={'width': self.width, 'height': self.height}, device_scale_factor=2,
                                            accept_downloads=False, service_workers='block')
        self.page = await context.new_page()
        self.page.set_default_timeout(4500)
        context.on('page', lambda page: asyncio.create_task(page.close()) if page != self.page else None)
        await context.route('**/*', self._route)
        self.page.on('framenavigated', self._navigated)
        await self.page.set_content('<html><head><title>会话浏览器</title></head><body></body></html>')

    async def _route(self, route: Any) -> None:
        request = route.request
        try:
            web_origin(request.url)
            if self.closed:
                await route.abort()
                return
        except ValueError:
            await route.abort()
            return
        await route.continue_()

    def _navigated(self, frame: Any) -> None:
        if frame == self.page.main_frame:
            self.revision += 1
            if self.agent:
                try:
                    web_origin(frame.url)
                except ValueError:
                    self.agent = False
                    self.pointer = None

    def state(self) -> dict:
        return {'url': self.page.url, 'agent': self.agent, 'revision': self.revision,
                'pointer': self.pointer, 'width': self.width, 'height': self.height}

    async def frame(self, previous: str, viewport: dict | None = None) -> dict:
        async with self.lock:
            if not self.page or self.closed:
                raise ValueError('会话浏览器已关闭')
            scale = 'css'
            if viewport is not None:
                if not isinstance(viewport, dict):
                    raise ValueError('网页视口无效')
                width, height = viewport.get('width'), viewport.get('height')
                if type(width) is not int or type(height) is not int or not (64 <= width <= 1920 and 64 <= height <= 1280):
                    raise ValueError('网页视口尺寸无效')
                if (width, height) != (self.width, self.height):
                    await self.page.set_viewport_size({'width': width, 'height': height})
                    self.width, self.height = width, height
                    self.revision += 1
                if viewport.get('highDensity') is True:
                    scale = 'device'
            revision = self.revision
            data = await self.page.screenshot(type='jpeg', quality=85, scale=scale, timeout=4000)
            if revision != self.revision:
                return self.state()
            digest = hashlib.sha256(data).hexdigest()
            return {**self.state(), 'hash': digest, 'image': '' if digest == previous else
                    base64.b64encode(data).decode('ascii')}

    async def act(self, action: str, args: dict, *, agent: bool, valid: Callable[[], bool]) -> dict:
        async with self.lock:
            if self.closed or not self.page or not valid():
                raise ValueError('浏览器已关闭或本轮已停止')
            if action in ('take', 'give') and not agent:
                if action == 'give':
                    if args.get('revision') != self.revision:
                        raise ValueError('网页或控制权已变化，请重新交给代理')
                    if self.page.url != 'about:blank':
                        web_origin(self.page.url)
                self.agent = action == 'give'
                self.revision += 1
                self.pointer = {**self.mouse_position, 'kind': 'position', 'seq': self.revision} if self.agent else None
                return self.state()
            if self.agent != agent:
                raise ValueError('当前由用户掌控网页，请等待交还' if agent else '请先接管网页')
            if agent and self.page.url != 'about:blank':
                web_origin(self.page.url)
            if action == 'observe' and agent:
                revision = self.revision
                observation = await self.page.evaluate(OBSERVE)
                if self.revision != revision or not self.agent or not valid():
                    raise ValueError('页面已变化，请重新观察')
                return {**self.state(), **observation}
            if args.get('revision') != self.revision:
                raise ValueError('网页或控制权已变化，请重新观察')
            self.revision += 1
            if action == 'navigate':
                url = str(args.get('url', '')).strip()
                web_origin(url)
                await self.page.goto(url, wait_until='domcontentloaded', timeout=10000)
            elif action in ('click', 'hover'):
                x, y = args.get('x'), args.get('y')
                if type(x) is not int or type(y) is not int or not (0 <= x < self.width and 0 <= y < self.height):
                    raise ValueError('指针位置超出视口')
                if action == 'hover':
                    await self.page.mouse.move(x, y)
                else:
                    await self.page.mouse.click(x, y)
                self.mouse_position = {'x': x, 'y': y}
                if agent and self.agent:
                    self.pointer = {**self.mouse_position, 'kind': action, 'seq': self.revision}
                    if self.on_pointer and not self.closed:
                        await self.on_pointer({'pointer': self.pointer, 'width': self.width, 'height': self.height})
            elif action == 'scroll':
                dy = args.get('dy')
                if type(dy) is not int or abs(dy) > 2000:
                    raise ValueError('滚动距离无效')
                await self.page.mouse.wheel(0, dy)
            elif action == 'type':
                value = args.get('text')
                if not isinstance(value, str) or len(value) > 4000:
                    raise ValueError('输入文字过长')
                await self.page.keyboard.insert_text(value)
            elif action == 'key' and args.get('key') in KEYS:
                await self.page.keyboard.press(args['key'])
            else:
                raise ValueError('不支持的浏览器动作')
            return self.state()

    async def close(self) -> None:
        self.closed = True
        if self.idle:
            self.idle.cancel()
        async with self.lock:
            await self.resources.aclose()
