"""Exercise the real desktop trial listeners using a disposable user profile."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

import websockets
from websockets.exceptions import InvalidHandshake

from src import ws_main
from src.backend import paths
from src.backend.bridge_ws import BridgeWS
from src.backend.update_manager import UpdateError, UpdateManager


def trial_env(home: Path) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_WITH_U_")}
    env.update({
        "HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home / "appdata"),
        "LOCALAPPDATA": str(home / "local"), "PYTHONUTF8": "1", "NO_PROXY": "127.0.0.1",
        "AGENT_WITH_U_DESKTOP_TRIAL": "1", "AGENT_WITH_U_DEVICE_ID": "trial-test-device",
        "AGENT_WITH_U_DATA_ROOT": str(home / ".agent-with-u-trial"),
        "AGENT_WITH_U_TRIAL_ORIGIN": "http://127.0.0.1:15277",
        "AGENT_WITH_U_LOCAL_IDENTITY_TOKEN": secrets.token_urlsafe(48),
    })
    return env


class TrialSettings(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        env = patch.dict(os.environ, trial_env(self.home), clear=True)
        env.start()
        self.addCleanup(env.stop)

    def test_local_data_identity_and_runtime(self) -> None:
        args = ws_main.parse_args(["--port", "18850"])
        self.assertEqual(os.environ["AGENT_WITH_U_TRIAL_ORIGIN"], ws_main._trial_origin(args))
        self.assertTrue(ws_main.build_auth_config(args).require_local_identity_token)
        root = self.home / ".agent-with-u-trial"
        self.assertEqual(root, paths.data_root())
        self.assertEqual(root / "logs" / "backend.log", paths.log_file())
        self.assertEqual(root / "workspaces", BridgeWS._default_workspace_root())
        with patch.object(ws_main, "_get_pid_file") as pid, patch.object(ws_main, "_kill_pid") as kill:
            ws_main._ensure_single_instance(args.port)
            pid.assert_not_called()
            kill.assert_not_called()

    def test_no_fallback_to_regular_profile_or_credentials(self) -> None:
        for key, value in (
            ("DATA_ROOT", ""), ("DATA_ROOT", ".agent-with-u-trial"),
            ("DATA_ROOT", str(self.home / ".agent-with-u")),
            ("LOCAL_IDENTITY_TOKEN", ""), ("DEVICE_ID", ""), ("DESKTOP_TRIAL", ""),
            ("TRIAL_ORIGIN", ""), ("TRIAL_ORIGIN", "http://localhost:15277"),
            ("TRIAL_ORIGIN", "http://127.0.0.1:15277/"),
            ("TRIAL_ORIGIN", "http://127.0.0.1:18851"),
            ("TRIAL_ORIGIN", "http://127.0.0.1:44322"),
        ):
            with self.subTest(key=key), patch.dict(os.environ, {"AGENT_WITH_U_" + key: value}):
                with self.assertRaises(ValueError):
                    ws_main._trial_origin(ws_main.parse_args(["--port", "18850"]))
        self.assertEqual([], list(self.home.iterdir()))

    def test_reject_shared_ports_web_and_relay(self) -> None:
        for flag in (["--bind", "0.0.0.0"], ["--relay-url", "ws://127.0.0.1:8181"],
                     ["--web"], ["--auth-token", "other"], ["--trust-forward-auth"],
                     *(["--port", str(n)] for n in (44319, 44320, 44321, 44322, 65535, 0))):
            with self.subTest(flag=flag), self.assertRaises(ValueError):
                ws_main._trial_origin(ws_main.parse_args(["--port", "18850", *flag]))

    def test_normal_configuration_preserves_existing_defaults(self) -> None:
        del os.environ["AGENT_WITH_U_DESKTOP_TRIAL"], os.environ["AGENT_WITH_U_TRIAL_ORIGIN"]
        args = ws_main.parse_args([])
        self.assertIsNone(ws_main._trial_origin(args))
        self.assertFalse(ws_main.build_auth_config(args).require_local_identity_token)
        expected = self.home / ("appdata/AgentWithU" if sys.platform == "win32" else ".agent-with-u")
        self.assertEqual(expected / "logs" / "backend.log", paths.log_file())
        self.assertEqual(expected / "workspaces", BridgeWS._default_workspace_root())

    def test_default_workspaces_cannot_fall_back_to_source_checkout(self) -> None:
        bridge = object.__new__(BridgeWS)
        base = self.home / ".agent-with-u-trial" / "workspaces"
        folder = Path(bridge._resolve_working_dir(""))
        self.assertTrue(folder.is_dir())
        self.assertEqual(base, folder.parent)
        with patch.object(Path, "mkdir", side_effect=OSError("read-only")):
            with self.assertRaisesRegex(RuntimeError, "开发版无法创建独立工作目录"):
                bridge._resolve_working_dir(".")

    def test_source_instance_cannot_fall_back_to_headless_installer(self) -> None:
        manager = UpdateManager()
        with patch.object(manager, "_prepare_apply") as prepare:
            with self.assertRaisesRegex(UpdateError, "开发版不支持安装更新"):
                manager.prepare_apply()
            prepare.assert_not_called()


def free_pair() -> int:
    for _ in range(100):
        with socket.socket() as first, socket.socket() as second:
            first.bind(("127.0.0.1", 0))
            port = first.getsockname()[1]
            if port >= 65535 or 44319 <= port <= 44322 or port in (15276, 15277):
                continue
            try:
                second.bind(("127.0.0.1", port + 1))
            except OSError:
                continue
            return port
    raise RuntimeError("No free loopback port pair")


class TrialListener(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        # 新版 websockets 默认读取系统代理，客户端和子进程必须同时指定直连。
        direct = patch.dict(os.environ, {"NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"})
        direct.start()
        self.addCleanup(direct.stop)
        self.env = trial_env(self.home)
        self.port = free_pair()

    async def launch(self) -> asyncio.subprocess.Process:
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-m", "src.ws_main", "--bind", "127.0.0.1", "--port", str(self.port),
            env=self.env, cwd=Path(__file__).resolve().parents[1],
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )

        async def stop() -> None:
            if proc.returncode is None:
                proc.terminate()
            await asyncio.wait_for(proc.wait(), timeout=10)

        self.addAsyncCleanup(stop)
        return proc

    async def test_trial_requires_both_its_origin_and_secret(self) -> None:
        proc = await self.launch()
        assert proc.stdout is not None
        self.assertEqual(b"AWU_TRIAL_READY", (await asyncio.wait_for(proc.stdout.readline(), 30)).strip())
        origin = self.env["AGENT_WITH_U_TRIAL_ORIGIN"]
        token = self.env["AGENT_WITH_U_LOCAL_IDENTITY_TOKEN"]
        url = f"ws://127.0.0.1:{self.port}/"
        for claimed, supplied in ((origin, ""), (origin, "bad"), (None, token), (origin + "0", token)):
            with self.assertRaises(InvalidHandshake):
                async with websockets.connect(url + "?localIdentityToken=" + supplied, origin=claimed):
                    self.fail("untrusted connection accepted")
        async with websockets.connect(url + "?localIdentityToken=" + token, origin=origin) as client:
            async def call(method: str) -> str:
                await client.send(json.dumps({"id": method, "method": method, "params": []}))
                while True:
                    reply = json.loads(await asyncio.wait_for(client.recv(), 5))
                    if reply.get("id") == method:
                        return reply["result"]

            self.assertEqual("pong", await call("ping"))
            self.assertEqual([], json.loads(await call("listSessions")))
            self.assertEqual(self.port + 1, json.loads(await call("assetList"))["httpPort"])
            self.assertFalse(json.loads(await call("relayNodeStatus"))["supported"])
        root = self.home / ".agent-with-u-trial"
        self.assertTrue((root / "session-schedules" / "state.sqlite3").is_file())
        self.assertEqual("trial-test-device", (root / "device-id").read_text().strip())
        self.assertNotIn(token, (root / "logs" / "backend.log").read_text(encoding="utf-8"))
        self.assertFalse((self.home / ".agent-with-u").exists())
        self.assertFalse((self.home / "appdata" / "AgentWithU").exists())
        self.assertFalse(list(root.glob("*.pid")))

    async def test_busy_callback_port_fails_without_readiness(self) -> None:
        await self.check_busy_listener(self.port + 1)

    async def test_clipboard_cleanup_is_scoped_to_the_trial(self) -> None:
        for profile in (".agent-with-u", ".agent-with-u-trial"):
            folder = self.home / profile / "tmp"
            folder.mkdir(parents=True)
            file = folder / "expired.png"
            file.write_bytes(b"test")
            os.utime(file, (1, 1))
        proc = await self.launch()
        assert proc.stdout is not None
        self.assertEqual(b"AWU_TRIAL_READY", (await asyncio.wait_for(proc.stdout.readline(), 30)).strip())
        self.assertFalse((self.home / ".agent-with-u-trial" / "tmp" / "expired.png").exists())
        self.assertEqual(b"test", (self.home / ".agent-with-u" / "tmp" / "expired.png").read_bytes())

    async def test_busy_ws_port_fails_without_readiness(self) -> None:
        await self.check_busy_listener(self.port)

    async def check_busy_listener(self, port: int) -> None:
        with socket.socket() as occupied:
            occupied.bind(("127.0.0.1", port))
            occupied.listen()
            proc = await self.launch()
            output, _ = await asyncio.wait_for(proc.communicate(), 30)
            self.assertNotEqual(0, proc.returncode)
            self.assertNotIn(b"AWU_TRIAL_READY", output)
            self.assertEqual(1, occupied.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN))
