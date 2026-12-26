"""开发版启动、端口与退出回归。普通单测只创建短时子进程，不启动用户桌面。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from scripts import desktop_trial as trial


class LauncherTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="AWU trial ")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        env = patch.dict(os.environ, {"HOME": tmp.name, "USERPROFILE": tmp.name,
                                     "AGENT_WITH_U_PORT": "44321", "AGENT_WITH_U_RELAY_TOKEN": "fixture",
                                     "VITE_PREVIOUS": "old", "TAURI_CONFIG": "{}"})
        env.start()
        self.addCleanup(env.stop)
        self.root = trial.profile()

    def test_new_identity_and_web_origin_never_reuse_installed_settings(self) -> None:
        env = trial.clean_environment()
        for key in ("AGENT_WITH_U_PORT", "AGENT_WITH_U_RELAY_TOKEN", "VITE_PREVIOUS", "TAURI_CONFIG"):
            self.assertNotIn(key, env)
        first = trial.runtime_environment(env, self.root, 51321)
        second = trial.runtime_environment(env, self.root, 51324)
        self.assertEqual(first["AGENT_WITH_U_DEVICE_ID"], second["AGENT_WITH_U_DEVICE_ID"])
        for key in ("AGENT_WITH_U_LOCAL_IDENTITY_TOKEN", "AGENT_WITH_U_TRIAL_RUN_ID"):
            self.assertNotEqual(first[key], second[key])
            self.assertNotIn(key, env)
        self.assertEqual(first["AGENT_WITH_U_DATA_ROOT"], str(self.home / ".agent-with-u-trial"))
        self.assertEqual(first["AGENT_WITH_U_TRIAL_ORIGIN"], trial.TAURI_CONFIG["build"]["devUrl"])
        self.assertFalse((self.home / ".agent-with-u").exists())

    def test_single_instance_lock_is_reusable_after_exit(self) -> None:
        with trial.exclusive(self.root):
            with self.assertRaises(trial.TrialError), trial.exclusive(self.root):
                self.fail("second launcher acquired the same lock")
        with trial.exclusive(self.root):
            self.assertTrue((self.root / "launcher.lock").is_file())

    def test_busy_port_never_switches_to_another_web_server(self) -> None:
        with socket.socket() as server:
            try:
                server.bind(("127.0.0.1", 45173))
                server.listen()
            except OSError:
                # 已有开发版在运行时也只能拒绝，不能探测、连接或关闭它。
                pass
            with self.assertRaisesRegex(trial.TrialError, "45173"):
                trial.local_ports()

    def test_stopping_during_start_reaps_the_owned_service(self) -> None:
        stop = threading.Event()
        with (self.root / "logs/test.log").open("wb") as log:
            group = trial.Processes(log, stop)
            try:
                child = group.service([sys.executable, "-u", "-c",
                    "import time;print('AWU_TRIAL_READY');time.sleep(120)"],
                    self.home, trial.clean_environment(), "测试服务")
                stop.set()
                with self.assertRaises(trial.Cancelled):
                    group.spawn([sys.executable, "-V"], self.home, trial.clean_environment())
            finally:
                group.close()
            self.assertIsNotNone(child.returncode)

    def test_owner_eof_cancels_before_running_user_code(self) -> None:
        stop = threading.Event()
        with patch.object(trial.os, "read", return_value=b""):
            trial.watch_owner(stop)
        self.assertTrue(stop.is_set())

    def test_failed_build_does_not_launch_services(self) -> None:
        with (self.root / "logs/test.log").open("wb") as log:
            group = trial.Processes(log, threading.Event())
            with patch.object(trial.shutil, "which", return_value="test"), \
                    patch.object(trial, "local_ports", return_value=51602), \
                    patch.object(Path, "is_file", return_value=True), patch.object(trial, "emit"), \
                    patch.object(group, "run", side_effect=trial.TrialError("build failed")) as build, \
                    patch.object(group, "service") as service:
                with self.assertRaisesRegex(trial.TrialError, "build failed"):
                    trial.launch(group, self.root)
                args, _, env, _ = build.call_args.args
                self.assertIn("--offline", args)
                self.assertIn("--locked", args)
                self.assertEqual(json.loads(env["TAURI_CONFIG"])["identifier"], "com.agentwith.u.trial")
                service.assert_not_called()

    def test_unrelated_listener_cannot_claim_readiness(self) -> None:
        with (self.root / "logs/test.log").open("wb") as log:
            group = trial.Processes(log, threading.Event())
            try:
                with self.assertRaises(trial.TrialError):
                    group.service([sys.executable, "-c", "print('not AWU_TRIAL_READY')"],
                                  self.home, trial.clean_environment(), "模拟服务")
            finally:
                group.close()


if __name__ == "__main__":
    unittest.main()
