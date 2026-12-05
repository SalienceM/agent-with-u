"""读取当前 Codex Backend 的 ChatGPT 额度，只向前端投影用量窗口。"""

import asyncio
from datetime import datetime, timezone
from typing import Any

from .codex_app_server import local_app_server_command
from .codex_model_catalog import CatalogError, CatalogProcess


_CHATGPT_CODEX_URL = "https://chatgpt.com/backend-api/codex"
_ERROR_MESSAGES = {
    "auth": "当前 Codex Backend 未登录可读取额度的 ChatGPT 账号。",
    "unsupported": "此 Codex 版本或当前模型提供方不支持 ChatGPT 额度查询。",
    "empty": "Codex 未返回此账号的用量窗口。",
    "timeout": "Codex 账号额度查询超时。",
    "invalid": "Codex 返回的额度数据格式无效。",
    "unavailable": "无法读取 Codex 账号额度，请检查执行节点的网络和登录状态。",
}


def _uses_chatgpt_provider(snapshot: object) -> bool:
    config = snapshot.get("config") if isinstance(snapshot, dict) else None
    if not isinstance(config, dict):
        return False
    provider = config.get("model_provider") or "openai"
    providers = config.get("model_providers") or {}
    if not isinstance(providers, dict) or provider not in ("openai", "agentwithu_http"):
        return False
    # 默认 openai 或 AgentWithU 生成的 ChatGPT HTTP-only 路由。替代站点或独立
    # API 认证也可能与本机 ChatGPT 登录并存，后者的额度不能代表前者。
    if config.get("openai_base_url") and config["openai_base_url"].rstrip("/") != _CHATGPT_CODEX_URL:
        return False
    settings = providers.get(provider)
    if settings is None:
        return provider == "openai"
    return (isinstance(settings, dict)
            and str(settings.get("base_url", "")).rstrip("/") == _CHATGPT_CODEX_URL
            and settings.get("requires_openai_auth") is True
            and not any(settings.get(key) for key in (
                "env_key", "experimental_bearer_token", "auth", "http_headers", "env_http_headers",
            )))


def _label(value: object) -> str:
    return value.strip() if isinstance(value, str) and len(value) <= 128 and value.isprintable() else ""


def _quota_windows(value: object) -> list[dict[str, Any]]:
    if not isinstance(value, dict):
        raise CatalogError("invalid", _ERROR_MESSAGES["invalid"])
    buckets = value.get("rateLimitsByLimitId")
    if buckets is None or buckets == {}:
        buckets = {"": value.get("rateLimits")}
    if not isinstance(buckets, dict) or len(buckets) > 100:
        raise CatalogError("invalid", _ERROR_MESSAGES["invalid"])
    windows: list[dict[str, Any]] = []
    for bucket_id, bucket in buckets.items():
        if not isinstance(bucket, dict):
            raise CatalogError("invalid", _ERROR_MESSAGES["invalid"])
        for kind in ("primary", "secondary"):
            window = bucket.get(kind)
            if window is None:
                continue
            percent = window.get("usedPercent") if isinstance(window, dict) else None
            if type(percent) is not int or not 0 <= percent <= 100:
                raise CatalogError("invalid", _ERROR_MESSAGES["invalid"])
            duration = window.get("windowDurationMins")
            resets = window.get("resetsAt")
            windows.append({
                "kind": kind, "limitId": _label(bucket_id) or _label(bucket.get("limitId")),
                "limitName": _label(bucket.get("limitName")), "usedPercent": percent,
                "windowDurationMins": duration if type(duration) is int and duration > 0 else None,
                "resetsAt": resets if type(resets) is int and 0 < resets <= 253402300799 else None,
            })
    if not windows:
        raise CatalogError("empty", _ERROR_MESSAGES["empty"])
    return windows


async def query_codex_rate_limits(
    codex_cli: str, env: dict[str, str], global_args: list[str], cwd: str | None,
) -> dict[str, Any]:
    if env.get("OPENAI_BASE_URL") and env["OPENAI_BASE_URL"].rstrip("/") != _CHATGPT_CODEX_URL:
        return {"status": "error", "code": "unsupported", "message": _ERROR_MESSAGES["unsupported"]}
    conn = CatalogProcess(
        launch_command=local_app_server_command(codex_cli, global_args), env=env, cwd=cwd,
        stream_limit=1024 * 1024, isolated_process_group=True,
    )

    async def read_windows() -> list[dict[str, Any]]:
        await conn.start()
        settings = await conn.request("config/read", {"includeLayers": False, **({"cwd": cwd} if cwd else {})})
        if not _uses_chatgpt_provider(settings):
            raise CatalogError("unsupported", _ERROR_MESSAGES["unsupported"])
        account = await conn.request("account/read", {"refreshToken": False})
        auth = account.get("account") if isinstance(account, dict) else None
        if not (isinstance(auth, dict) and auth.get("type") == "chatgpt" and account.get("requiresOpenaiAuth") is True):
            code = "auth" if auth is None else "unsupported"
            raise CatalogError(code, _ERROR_MESSAGES[code])
        result = await conn.request("account/rateLimits/read", {"excludeResetCreditDetails": True})
        return _quota_windows(result)

    try:
        try:
            windows = await asyncio.wait_for(read_windows(), 25)
        finally:
            await conn.close()
        return {"status": "ok", "windows": windows, "fetchedAt": datetime.now(timezone.utc).isoformat()}
    except asyncio.TimeoutError:
        code = "timeout"
    except CatalogError as exc:
        code = exc.code if exc.code in _ERROR_MESSAGES else "unavailable"
    except Exception:
        code = "unavailable"
    return {"status": "error", "code": code, "message": _ERROR_MESSAGES[code]}
