"""Codex 档位是目录返回的字符串；只校验安全 token，不维护模型能力白名单。"""

import re


def normalize_reasoning_effort(value: object) -> str:
    if not isinstance(value, str):
        return ""
    effort = value.strip().lower()
    return effort if re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", effort) else ""


def normalize_service_tier(value: object) -> str:
    """保留原生目录的标识，限制可传给 CLI 的字符与长度。"""
    return value if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", value) else ""
