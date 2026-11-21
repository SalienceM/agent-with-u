"""工具截图的展示投影；不改变送回模型的原生图像或坐标。"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import uuid
from typing import Any

from PIL import Image

from . import paths

MAX_IMAGE_BYTES = 2 * 1024 * 1024
MAX_IMAGES = 4
MARKER = re.compile(r'^AWU_SCREENSHOT:(/api/skill-images/cua-[0-9a-f]{64}\.(?:png|jpg|webp))$', re.M)


def store_screenshot(block: dict) -> str:
    mime = block.get('mimeType')
    extension = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}.get(mime)
    encoded = block.get('data')
    if not extension or not isinstance(encoded, str) or len(encoded) > (MAX_IMAGE_BYTES + 2) // 3 * 4:
        raise ValueError('截图格式不支持或超过 2 MiB')
    raw = base64.b64decode(encoded, validate=True)
    if not raw or len(raw) > MAX_IMAGE_BYTES:
        raise ValueError('截图为空或超过 2 MiB')
    with Image.open(io.BytesIO(raw)) as picture:
        if Image.MIME.get(picture.format) != mime or picture.width * picture.height > 20_000_000:
            raise ValueError('截图类型不符或像素数量超限')
        picture.verify()
    root = paths.sub('skill-images')
    root.mkdir(parents=True, exist_ok=True)
    if root.is_symlink():
        raise ValueError('截图目录不能是符号链接')
    name = 'cua-' + hashlib.sha256(raw).hexdigest() + '.' + extension
    target = root / name
    if target.is_symlink():
        raise ValueError('截图文件不能是符号链接')
    temporary = root / ('.cua-' + uuid.uuid4().hex)
    try:
        with temporary.open('xb') as handle:
            handle.write(raw)
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)
    return '/api/skill-images/' + name


def project_tool_result(value: Any) -> dict:
    """仅投影结构化工具结果，不从命令输出猜图，也不把 Base64 写进聊天历史。"""
    images: list[dict] = []
    seen: set[str] = set()

    def add(src: str) -> None:
        if src not in seen and len(images) < MAX_IMAGES:
            seen.add(src)
            images.append({'src': src, 'alt': 'Computer Use 截图'})

    def clean(item: Any, depth: int = 0) -> Any:
        if depth > 12:
            return '[工具结果嵌套过深]'
        if isinstance(item, str):
            for match in MARKER.finditer(item):
                add(match.group(1))
            return MARKER.sub('', item)[:64000]
        if isinstance(item, list):
            return [clean(part, depth + 1) for part in item[:128]]
        if isinstance(item, dict):
            if item.get('type') == 'image':
                if 'data' in item and len(images) < MAX_IMAGES:
                    try:
                        add(store_screenshot(item))
                    except (ValueError, OSError, Image.DecompressionBombError):
                        return {'type': 'image', 'notice': '截图无法展示（格式或大小不符合限制）'}
                return {'type': 'image', 'notice': '原生图片；截图见附件' if images else '原生图片引用'}
            return {str(key): clean(part, depth + 1) for key, part in list(item.items())[:128]}
        return item

    cleaned = clean(value)
    output = cleaned if isinstance(cleaned, str) else json.dumps(cleaned, ensure_ascii=False)
    return {'output': output[:64000], **({'images': images} if images else {})}
