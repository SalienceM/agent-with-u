"""Windows/Linux/Web 共用 Harness 收集规则，缺失制品即阻止打包。"""
from __future__ import annotations

from pathlib import Path


def collect() -> tuple[list[tuple[str, str]], list[tuple[str, str]], list[str]]:
    from PyInstaller.utils.hooks import collect_all, copy_metadata
    from src.backend.deepseek_harness_distribution import CURRENT_BRIDGE_FILES, verify_adapter, current_bridge_path
    verify_adapter()
    current = current_bridge_path().parent
    root = Path(__file__).resolve().parents[1]
    data, binaries, imports = [], [], []
    for module in ("deepseek_harness",):
        rows, native, hidden = collect_all(module)
        data.extend(rows)
        binaries.extend(native)
        imports.extend(hidden)
    for distribution in ("deepseek-harness-sdk",):
        data.extend(copy_metadata(distribution))
    data.extend([(str(root / "build/deepseek-harness/bridge"), "deepseek-harness/bridge"),
                 (str(root / "build/deepseek-harness/bundle-manifest.json"), "deepseek-harness")])
    data.append((str(root / "deploy/deepseek-harness.external.json"), "deepseek-harness"))
    data.append((str(root / "deploy/deepseek-harness.current.json"), "deepseek-harness"))
    data.extend((str(current / name), "deepseek-harness/current") for name in CURRENT_BRIDGE_FILES)
    data.append((str(root / "src/vendor/dsh_rc5/LICENSE"), "deepseek-harness/current"))
    # PyInstaller 的 tuple 目标是目录，保持与源码文件一致的文件名。
    return data, binaries, imports
