import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from src.backend.bridge_ws import BridgeWS


class VisualizationReadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="awu-viz-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "visualizations"
        self.root.mkdir(parents=True, exist_ok=True)
        self.bridge = BridgeWS.__new__(BridgeWS)
        environment = patch.dict(os.environ, {"CODEX_HOME": self.temporary.name})
        environment.start()
        self.addCleanup(environment.stop)

    def _write(self, rel: str, text: str) -> Path:
        target = self.root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
        return target

    def _read(self, path) -> dict:
        return json.loads(self.bridge._rpc_visualizationRead(str(path)))

    def test_reads_html_inside_visualization_root(self) -> None:
        target = self._write("2026/11/14/session/receipt-flow-diff.html", "<section>对照图</section>")
        result = self._read(target)
        self.assertEqual(result["status"], "ok")
        self.assertIn("对照图", result["text"])
        self.assertEqual(result["size"], len("<section>对照图</section>".encode("utf-8")))

    def test_rejects_paths_outside_the_visualization_root(self) -> None:
        outside = Path(self.temporary.name) / "secret.html"
        outside.write_text("secret", encoding="utf-8")
        result = self._read(outside)
        self.assertEqual(result["status"], "error")
        self.assertIn("Codex 可视化目录", result["message"])

    def test_rejects_non_html_files(self) -> None:
        target = self._write("2026/11/14/session/data.js", "alert(1)")
        result = self._read(target)
        self.assertEqual(result["status"], "error")
        self.assertIn("HTML", result["message"])

    def test_rejects_missing_file(self) -> None:
        result = self._read(self.root / "2026/11/14/missing/view.html")
        self.assertEqual(result["status"], "error")
        self.assertIn("不存在", result["message"])

    def test_rejects_relative_paths(self) -> None:
        result = self.bridge._rpc_visualizationRead("visualizations/view.html")
        payload = json.loads(result)
        self.assertEqual(payload["status"], "error")
        self.assertIn("绝对路径", payload["message"])

    def test_rejects_oversized_visualization(self) -> None:
        target = self.root / "2026/11/14/big.html"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"x" * (4 * 1024 * 1024 + 1))
        result = self._read(target)
        self.assertEqual(result["status"], "error")
        self.assertIn("4 MB", result["message"])


if __name__ == "__main__":
    unittest.main()
