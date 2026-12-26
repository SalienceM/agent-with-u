"""
集中管理 AgentWithU 后端的数据根目录。

历史上各 store（SessionStore / SkillStore / BackendStore …）各自硬编码
``Path.home() / ".agent-with-u"``。现在统一从这里取，目的：

  1. 部署隔离：通过环境变量 ``AGENT_WITH_U_DATA_ROOT`` 把整个数据目录
     重定向到别处。多用户自托管场景下，可以给每个用户起一个独立的
     后端进程，各自 ``AGENT_WITH_U_DATA_ROOT=~/agent-data/<user>``，
     实现彻底的数据隔离，且业务代码零改动。
  2. 单一切换点：将来若要在同一进程内做 per-user 子目录，只需改这一处。

普通部署的日志、PID 和默认工作区仍按平台与数据目录分开。全局开发版
使用专属目录，同时隔离这些运行文件和持久数据。

数据根目录默认值（所有平台一致，与历史行为保持一致，避免 Windows 上
数据被迁移）：``~/.agent-with-u``。
"""

from __future__ import annotations

import os
from pathlib import Path

_ENV_VAR = "AGENT_WITH_U_DATA_ROOT"
_DEFAULT = Path.home() / ".agent-with-u"


def desktop_trial() -> bool:
    return os.environ.get("AGENT_WITH_U_DESKTOP_TRIAL") == "1"


def validate_trial_root() -> None:
    """试用进程不能因为环境变量缺失或目录重定向而回落到正式数据。"""
    home = Path.home()
    root = Path(os.environ.get(_ENV_VAR, ""))
    if (not root.is_absolute() or root != home / ".agent-with-u-trial"
            or root.resolve() != home.resolve() / ".agent-with-u-trial"):
        raise ValueError("开发版需要独立的 .agent-with-u-trial 数据目录")


def data_root() -> Path:
    """返回数据根目录（不创建）。受 AGENT_WITH_U_DATA_ROOT 环境变量控制。"""
    env = os.environ.get(_ENV_VAR)
    if env:
        return Path(env).expanduser()
    return _DEFAULT


def sub(*parts: str) -> Path:
    """data_root() 下的子路径，例如 sub('sessions')、sub('skill-images')。"""
    return data_root().joinpath(*parts)


def runtime_root() -> Path:
    """日志、PID 与默认工作区的父目录。普通部署保持原有平台路径。"""
    import sys

    if desktop_trial():
        return data_root()
    if sys.platform == "win32":
        return Path(os.environ.get("APPDATA", Path.home())) / "AgentWithU"
    return Path.home() / ".agent-with-u"


def log_file() -> Path:
    return runtime_root() / "logs" / "backend.log"
