"""隔离的 rc.5 外部 CLI；通过正常发送入口和 loopback 模型验证，不续跑用户会话。"""
import os
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from src.backend.deepseek_harness import DeepSeekHarnessBackend
from src.backend import deepseek_harness_cli as cli
from src.backend.deepseek_harness_config import CURRENT_COMMIT, CURRENT_PYTHON_VERSION
from src.backend.deepseek_harness_state import HarnessLayout
from src.types import BackendType, ModelBackendConfig
from tests.fixtures.harness_images import FIXTURE_KEY, ImageWorkspace, LocalImageModel, image_block
from tests.test_harness_image_native_contract import image_sources


class HarnessReleaseSelectionTests(unittest.TestCase):
    def test_existing_binding_and_new_session_select_compatible_release(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            package = Path(directory) / "node_modules/@deepseek-ai/dsh"
            entry = package / "lib/bin.js"
            entry.parent.mkdir(parents=True)
            entry.touch()
            manifest = package / "package.json"
            manifest.write_text(json.dumps({"version": cli.CURRENT_VERSION}), encoding="utf-8")
            env = {"PATH": "", "AGENT_WITH_U_HARNESS_EXTERNAL": "1"}
            with patch.object(cli, "verify_external_package") as verify, \
                    patch.object(cli, "_node_for", return_value=Path(directory) / "node"):
                self.assertIsNone(cli.current_external_cli(None, bound_version=cli.RUNTIME_VERSION, environment=env))
                verify.assert_not_called()
                for bound in (None, cli.CURRENT_VERSION):
                    runtime = cli.current_external_cli(str(entry), bound_version=bound, environment=env)
                    self.assertEqual((runtime.version, runtime.entry), (cli.CURRENT_VERSION, entry))
                self.assertEqual(verify.call_count, 2)
                manifest.write_text(json.dumps({"version": cli.RUNTIME_VERSION}), encoding="utf-8")
                self.assertIsNone(cli.current_external_cli(str(entry), bound_version=None, environment=env))
                with self.assertRaises(cli.HarnessDependencyError) as mismatch:
                    cli.current_external_cli(str(entry), bound_version=cli.CURRENT_VERSION, environment=env)
                self.assertEqual(mismatch.exception.reason, "version_mismatch")
            with self.assertRaises(cli.HarnessDependencyError) as missing:
                cli.current_external_cli(str(package / "missing"), bound_version=None, environment=env)
            self.assertEqual(missing.exception.reason, "path_invalid")


@unittest.skipUnless(os.environ.get("AWU_TEST_CURRENT_DSH_CLI"), "Requires an isolated rc.5 npm CLI")
class CurrentHarnessTests(unittest.IsolatedAsyncioTestCase):
    async def test_normal_send_and_native_resume(self) -> None:
        await self.check_turns(images=False)

    async def test_image_admission_and_native_resume(self) -> None:
        await self.check_turns(images=True)

    async def check_turns(self, *, images: bool) -> None:
        entry = str(Path(os.environ["AWU_TEST_CURRENT_DSH_CLI"]).resolve(strict=True))
        with ImageWorkspace() as work, LocalImageModel() as model:
            environment = {key: str(work.root / key) for key in ("APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME")}
            for directory in environment.values():
                Path(directory).mkdir()
            environment["PATH"] = os.pathsep.join([str(Path(os.environ["AWU_TEST_DSH_NODE"]).parent), os.environ["PATH"]])
            with patch.dict(os.environ, environment):
                backend = DeepSeekHarnessBackend(ModelBackendConfig(id="rc5", label="rc5", type=BackendType.DEEPSEEK_HARNESS,
                    model="deepseek-flash", api_key=FIXTURE_KEY, base_url=model.url, cli_path=entry,
                    harness_permission_mode="read-only", allowed_tools=[], env={"HTTP_PROXY": "", "HTTPS_PROXY": "",
                    "ALL_PROXY": "", "NO_PROXY": "127.0.0.1"}))
                native = None
                block = image_block()
                for index in range(2):
                    result = await backend.send_message([], f"local fixture {index}",
                        [{"base64": block["data"], "mime_type": block["mimeType"]}] if images and index == 0 else [], "current", str(index), lambda _: None,
                        native, str(work.project))
                    self.assertTrue(result.get("success"), result.get("error"))
                    if native:
                        self.assertEqual(result["agentSessionId"], native)
                    native = result["agentSessionId"]
                self.assertEqual(len(model.posts), 2)
                self.assertIn("local fixture 0", str(model.posts[1]))
                if images:
                    sources = image_sources(model.posts[0])
                    self.assertEqual(len(sources), 1)
                    self.assertEqual(sources[0].get("type"), "base64")
                    self.assertTrue(sources[0].get("data"))
                    self.assertEqual(image_sources(model.posts[1]), sources)
                self.assertEqual(model.deleted, [])
                layout = HarnessLayout.for_session(owner="local", executor="local", backend="rc5", session="current")
                binding = layout.read_metadata(cwd=str(work.project), native_id=native)
                self.assertEqual((binding["version"], binding["commit"]), (CURRENT_PYTHON_VERSION, CURRENT_COMMIT))
