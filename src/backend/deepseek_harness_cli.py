"""所属执行节点的外部 Harness 定位；只读检查，不运行 npm/npx 或安装脚本。"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
from typing import Mapping, Any

from .deepseek_harness_config import COMMIT, RUNTIME_VERSION, CURRENT_COMMIT, CURRENT_VERSION

INSTALL_COMMAND = f"npm install -g @deepseek-ai/dsh@{CURRENT_VERSION}"
DEPENDENCY_REASONS = frozenset({"cli_missing", "path_invalid", "node_missing", "node_version",
                              "version_mismatch", "installation_invalid", "contract_invalid"})


class HarnessDependencyError(RuntimeError):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        descriptions = {"cli_missing": "未找到外部 Harness CLI", "path_invalid": "指定的 Harness cliPath 无效，不自动回退",
            "node_missing": "缺少 Node.js", "node_version": "Node.js 不兼容，需要 Node 24（至少 24.10）",
            "version_mismatch": "Harness CLI 版本不匹配", "installation_invalid": "Harness CLI 安装不完整或关键资源已变化",
            "contract_invalid": "AWU 外部 Harness 资源契约缺失或不匹配"}
        super().__init__(f"{descriptions[reason]}。请在本 Session 所属执行节点准备 Node 24。新版安装命令为 `{INSTALL_COMMAND}`。"
                         f"已绑定 {RUNTIME_VERSION} 的会话需要保留对应 CLI，可在 Backend 中指定其入口。")


def external_contract_path(*, current: bool = False) -> Path:
    filename = "deepseek-harness.current.json" if current else "deepseek-harness.external.json"
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS) / "deepseek-harness" / filename
    return Path(__file__).resolve().parents[2] / "deploy" / filename


def load_external_contract(*, current: bool = False) -> dict[str, Any]:
    try:
        path = external_contract_path(current=current)
        if path.stat().st_size > 256 * 1024:
            raise ValueError("oversize")
        data = json.loads(path.read_text(encoding="utf-8"))
        version = CURRENT_VERSION if current else RUNTIME_VERSION
        if (not isinstance(data, dict) or data.get("schema") != 1 or data.get("version") != version
                or data.get("commit") != (CURRENT_COMMIT if current else COMMIT)
                or data.get("nodeMajor") != 24 or data.get("nodeMinimum") != [24, 10, 0]
                or not isinstance(data.get("packages"), dict)
                or not isinstance(data["packages"].get("@deepseek-ai/dsh"), dict)
                or data["packages"]["@deepseek-ai/dsh"].get("version") != version):
            raise ValueError("identity")
        return data
    except (OSError, ValueError, TypeError):
        raise HarnessDependencyError("contract_invalid") from None


@dataclass(frozen=True)
class ExternalHarness:
    node: Path
    entry: Path
    source: str
    version: str = RUNTIME_VERSION

    def argv(self, profile: str, patches: tuple[str, ...]) -> tuple[str, ...]:
        result = [str(self.node), str(self.entry), "--profile", profile]
        for overlay in patches:
            result.extend(("--patch", str(overlay)))
        return tuple(result)


def _package_from_entry(candidate: Path) -> Path:
    """不执行/解释 shim 文本；只接纳 npm 标准同目录布局或真实包入口。"""
    if not candidate.is_file():
        raise HarnessDependencyError("path_invalid")
    resolved = candidate.resolve()
    if resolved.name == "bin.js" and resolved.parent.name == "lib":
        return resolved.parent.parent
    if candidate.name.lower() not in {"dsh", "dsh.cmd", "dsh.ps1"}:
        raise HarnessDependencyError("path_invalid")
    folder = candidate.parent / "node_modules/@deepseek-ai/dsh"
    if not (folder / "lib/bin.js").is_file():
        raise HarnessDependencyError("installation_invalid")
    return folder.resolve()


def verify_external_package(package: Path, contract: dict[str, Any]) -> None:
    try:
        meta = json.loads((package / "package.json").read_text(encoding="utf-8"))
        if meta.get("name") != "@deepseek-ai/dsh" or meta.get("version") != contract["packages"]["@deepseek-ai/dsh"]["version"]:
            raise HarnessDependencyError("version_mismatch")
        if meta.get("bin") != {"dsh": "lib/bin.js"} or package.parent.name != "@deepseek-ai":
            raise ValueError("package layout")
        modules = package.parent.parent
        for name, record in contract["packages"].items():
            if not re.fullmatch(r"@deepseek-ai/dsh(?:-[a-z0-9-]+)?", name):
                raise ValueError("package identity")
            folder = modules / name
            manifest = json.loads((folder / "package.json").read_text(encoding="utf-8"))
            if manifest.get("name") != name or manifest.get("version") != record["version"]:
                raise HarnessDependencyError("version_mismatch")
            for relative, expected in record["resources"].items():
                member = PurePosixPath(relative)
                if member.is_absolute() or ".." in member.parts or "\\" in relative or ":" in relative:
                    raise ValueError("resource path")
                file = folder.joinpath(*member.parts)
                if not file.resolve().is_relative_to(folder.resolve()) or file.stat().st_size > 16 * 1024 * 1024:
                    raise ValueError("resource boundary")
                if hashlib.sha256(file.read_bytes()).hexdigest() != expected:
                    raise ValueError("resource digest")
    except (OSError, ValueError, TypeError, KeyError):
        raise HarnessDependencyError("installation_invalid") from None


def _node_for(candidate: Path, environment: Mapping[str, str]) -> Path:
    sibling = candidate.parent / ("node.exe" if os.name == "nt" else "node")
    if (os.name == "nt" and candidate.name == "bin.js" and not sibling.is_file()
            and environment.get("APPDATA") and environment.get("LOCALAPPDATA")
            and candidate.is_relative_to(Path(environment["LOCALAPPDATA"]) / "AgentWithU/runtimes")):
        sibling = Path(environment["APPDATA"]) / "npm/node.exe"
    found = str(sibling) if sibling.is_file() else shutil.which("node", path=environment.get("PATH", ""))
    if not found:
        raise HarnessDependencyError("node_missing")
    node = Path(found).resolve()
    # 在校验 Node 版本时也不接受宿主注入，且不打印原始环境/输出。
    env = {key: value for key, value in environment.items() if key.upper() not in {"NODE_OPTIONS", "NODE_PATH"}}
    try:
        output = subprocess.run([str(node), "--version"], env=env, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, timeout=5, check=True,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0).stdout.strip()
        match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", output)
        version = tuple(map(int, match.groups())) if match else ()
        if not version or version[0] != 24 or version < (24, 10, 0):
            raise ValueError("unsupported Node")
    except (OSError, ValueError, subprocess.SubprocessError):
        raise HarnessDependencyError("node_version") from None
    return node


def _candidates(explicit: str | None, env: Mapping[str, str]) -> list[tuple[Path, str]]:
    candidates: list[tuple[Path, str]] = []
    if explicit:
        path = Path(explicit)
        if not path.is_absolute():
            raise HarnessDependencyError("path_invalid")
        candidates.append((path, "explicit"))
    else:
        if os.name == "nt" and env.get("APPDATA"):
            candidates.append((Path(env["APPDATA"]) / "npm/dsh.cmd", "npm-global"))
        # 查找标准 npm 入口，不执行碰巧同名的 Python dsh.exe。
        for folder in env.get("PATH", "").split(os.pathsep):
            if folder and Path(folder).is_absolute():
                for name in (("dsh.cmd", "dsh.ps1", "dsh") if os.name == "nt" else ("dsh",)):
                    candidates.append((Path(folder) / name, "PATH"))
    return candidates


def resolve_external_cli(explicit: str | None = None, *, environment: Mapping[str, str] | None = None) -> ExternalHarness:
    env = os.environ if environment is None else environment
    contract = load_external_contract()
    candidates = _candidates(explicit, env)
    if not explicit and os.name == "nt" and env.get("LOCALAPPDATA"):
        prefix = Path(env["LOCALAPPDATA"]) / "AgentWithU/runtimes" / ("harness-" + RUNTIME_VERSION)
        # 旧绑定与新版全局 CLI 并存时，直接选用已保留的配套旧版。
        candidates.insert(0, (prefix / "node_modules/@deepseek-ai/dsh/lib/bin.js", "managed"))
    for candidate, source in candidates:
        if not candidate.is_file() and not explicit:
            continue
        package = _package_from_entry(candidate)
        verify_external_package(package, contract)
        return ExternalHarness(_node_for(candidate, env), package / "lib/bin.js", source)
    raise HarnessDependencyError("cli_missing")


def current_external_cli(explicit: str | None, *, bound_version: str | None,
                         environment: Mapping[str, str]) -> ExternalHarness | None:
    """先按已提交绑定选版本；元数据只选契约，启动前仍须校验完整资源。"""
    if bound_version == RUNTIME_VERSION:
        return None
    if bound_version not in (None, CURRENT_VERSION):
        raise HarnessDependencyError("version_mismatch")
    required = bound_version == CURRENT_VERSION
    bundled = explicit and Path(explicit).name.startswith("deepseek-harness-sdk-runtime-")
    source_default = not explicit and not getattr(sys, "frozen", False) and environment.get("AGENT_WITH_U_HARNESS_EXTERNAL") != "1"
    if not required and (bundled or source_default):
        return None
    candidates = _candidates(explicit, environment)
    if not explicit:
        if os.name == "nt" and environment.get("LOCALAPPDATA"):
            prefix = Path(environment["LOCALAPPDATA"]) / "AgentWithU/runtimes" / ("harness-" + CURRENT_VERSION)
        else:
            prefix = Path("/opt/awu-harness-current")
        candidates.insert(0, (prefix / "node_modules/@deepseek-ai/dsh/lib/bin.js", "managed"))
    for candidate, source in candidates:
        if not explicit and not candidate.is_file():
            continue
        folder = _package_from_entry(candidate)
        try:
            version = json.loads((folder / "package.json").read_bytes())["version"]
        except (OSError, ValueError, KeyError, TypeError):
            raise HarnessDependencyError("installation_invalid") from None
        if version == RUNTIME_VERSION and not required and source != "managed":
            return None
        if version != CURRENT_VERSION:
            raise HarnessDependencyError("version_mismatch")
        verify_external_package(folder, load_external_contract(current=True))
        return ExternalHarness(_node_for(candidate, environment), folder / "lib/bin.js", source, CURRENT_VERSION)
    if required:
        raise HarnessDependencyError("cli_missing")
    return None
