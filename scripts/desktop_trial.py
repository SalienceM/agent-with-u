"""从可信源码运行一个独立的 AgentWithU 桌面开发版。无需安装或替换正式包。"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from typing import BinaryIO, Iterator
import uuid

ROOT = Path(__file__).resolve().parents[1]
if __name__ == "__main__":
    sys.path.insert(0, str(ROOT))  # 正式端通过 Python -I 启动，只引入用户已选择的工程。
from src.backend.owned_process_tree import OwnedProcessTree

FRONTEND = ROOT / "frontend"
NATIVE = ROOT / "src-tauri"
ORIGIN = "http://127.0.0.1:45173"
TAURI_CONFIG = {"identifier": "com.agentwith.u.trial", "build": {"devUrl": ORIGIN}, "bundle": {"externalBin": []}}
EXE = "agent-with-u.exe" if os.name == "nt" else "agent-with-u"
LOG_HINT = "详见 ~/.agent-with-u-trial/logs/launcher.log"


class TrialError(Exception):
    pass


class Cancelled(Exception):
    pass


def profile() -> Path:
    home = Path.home()
    root = home / ".agent-with-u-trial"
    for path in (root, root / "logs"):
        if path.resolve() != home.resolve() / path.relative_to(home):
            raise TrialError("开发版数据目录不能重定向到其他位置")
        path.mkdir(exist_ok=True, mode=0o700)
    return root


@contextlib.contextmanager
def exclusive(root: Path) -> Iterator[None]:
    # 系统锁随进程退出释放。不通过 PID 文件判断，更不会结束同端口的其他进程。
    with (root / "launcher.lock").open("a+b") as lock:
        lock.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise TrialError("本机已有开发版正在启动或运行，请先关闭原开发版。") from exc
        yield


def local_ports() -> int:
    # 固定前端源站可保留试用窗口自身的浏览器配置。执行端与 HTTP 回调取一对可用端口。
    with socket.socket() as web:
        try:
            web.bind(("127.0.0.1", 45173))
        except OSError as exc:
            raise TrialError("开发版前端端口 45173 被占用，请关闭占用程序后重试。") from exc
        for _ in range(64):
            with socket.socket() as ws, socket.socket() as http:
                ws.bind(("127.0.0.1", 0))
                port = ws.getsockname()[1]
                if port >= 65535 or port in range(44319, 44323) or port in (45172, 45173):
                    continue
                try:
                    http.bind(("127.0.0.1", port + 1))
                except OSError:
                    continue
                return port
    raise TrialError("找不到开发版可用的本机端口。")


def clean_environment() -> dict[str, str]:
    # 不把正式版连接信息、开发工具注入参数或本轮回执交给新进程。
    env = {k: v for k, v in os.environ.items()
            if not k.upper().startswith(("AGENT_WITH_U_", "TAURI_", "VITE_", "WEBVIEW2_", "PYINSTALLER_", "_PYI_"))
            and k.upper() not in {"NODE_OPTIONS", "PYTHONPATH", "PYTHONHOME", "CARGO_BUILD_TARGET",
                                  "CARGO_TARGET_DIR", "RUSTC_WRAPPER"}}
    direct = env.get("NO_PROXY") or env.get("no_proxy")
    env["NO_PROXY"] = env["no_proxy"] = ",".join(filter(None, [direct, "127.0.0.1", "localhost"]))
    return env


def runtime_environment(base: dict[str, str], root: Path, port: int) -> dict[str, str]:
    identity = root / "device-id"
    if not identity.exists():
        with identity.open("x", encoding="ascii") as stream:
            stream.write(uuid.uuid4().hex[:16])
    return dict(base, AGENT_WITH_U_DESKTOP_TRIAL="1", AGENT_WITH_U_TRIAL_ORIGIN=ORIGIN,
                AGENT_WITH_U_DATA_ROOT=str(root), AGENT_WITH_U_PORT=str(port),
                AGENT_WITH_U_DEVICE_ID=identity.read_text(encoding="ascii").strip(),
                AGENT_WITH_U_LOCAL_IDENTITY_TOKEN=secrets.token_urlsafe(48),
                AGENT_WITH_U_TRIAL_RUN_ID=uuid.uuid4().hex)


def watch_owner(stop: threading.Event) -> None:
    # 桌面端停止、彻底退出或崩溃都会关闭 stdin 管道。
    try:
        os.read(0, 1)
    finally:
        stop.set()


class Processes:
    def __init__(self, log: BinaryIO, stop: threading.Event) -> None:
        self.log = log
        self.stop = stop
        self.children: list[subprocess.Popen[bytes]] = []
        self.jobs: dict[int, OwnedProcessTree] = {}
        self.readers: list[threading.Thread] = []

    def spawn(self, args: list[str], cwd: Path, env: dict[str, str], pipe: bool = False) -> subprocess.Popen[bytes]:
        if self.stop.is_set():
            raise Cancelled()
        child = subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE if pipe else self.log, stderr=self.log,
                                 creationflags=(subprocess.CREATE_NO_WINDOW | 0x4) if os.name == "nt" else 0,
                                 start_new_session=os.name != "nt")
        if os.name == "nt":
            # 先以 CREATE_SUSPENDED 创建，再绑定工程已有的独立 Job，避免孙进程抢先启动。
            import ctypes
            from ctypes import wintypes
            try:
                tree = OwnedProcessTree(child, suspended_root=True)
                self.jobs[child.pid] = tree
                if not tree.complete or not tree.job:
                    raise TrialError("无法管理开发版子进程，已中止启动。")
                resume = ctypes.WinDLL("ntdll").NtResumeProcess
                resume.argtypes, resume.restype = [wintypes.HANDLE], ctypes.c_long
                if resume(int(child._handle)) != 0:
                    raise TrialError("无法启动独立进程组。")
            except BaseException:
                child.kill()
                child.wait(timeout=3)
                if child.stdout:
                    child.stdout.close()
                raise
        self.children.append(child)
        return child

    def check_stop(self) -> None:
        if self.stop.wait(0.15):
            raise Cancelled()

    def run(self, args: list[str], cwd: Path, env: dict[str, str], error: str) -> None:
        child = self.spawn(args, cwd, env)
        while child.poll() is None:
            self.check_stop()
        if child.returncode:
            raise TrialError(error + LOG_HINT)
        self.children.remove(child)
        if os.name == "nt":
            self.jobs.pop(child.pid).release()

    def service(self, args: list[str], cwd: Path, env: dict[str, str], name: str) -> subprocess.Popen[bytes]:
        child = self.spawn(args, cwd, env, pipe=True)
        ready = threading.Event()

        def drain() -> None:
            assert child.stdout is not None
            with child.stdout:
                for line in child.stdout:
                    if line.strip() == b"AWU_TRIAL_READY":
                        ready.set()
                    else:
                        self.log.write(line)

        reader = threading.Thread(target=drain, daemon=True)
        self.readers.append(reader)
        reader.start()
        deadline = time.monotonic() + 90
        while not ready.is_set():
            if child.poll() is not None or time.monotonic() > deadline:
                raise TrialError(name + "未能启动。" + LOG_HINT)
            self.check_stop()
        return child

    def close(self) -> None:
        if os.name == "nt":
            for tree in reversed(self.jobs.values()):
                tree.release()
            self.jobs.clear()
        else:
            for child in reversed(self.children):
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGTERM)
        for child in reversed(self.children):
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                if os.name == "nt":
                    child.kill()
                else:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
                child.wait(timeout=3)
        for reader in self.readers:
            reader.join(timeout=1)


def emit(phase: str, message: str) -> None:
    print(json.dumps({"phase": phase, "message": message}, ensure_ascii=False)
          if "--managed" in sys.argv else message, flush=True)


def launch(group: Processes, root: Path) -> None:
    node, cargo = shutil.which("node"), shutil.which("cargo")
    if sys.version_info < (3, 10) or not node or not cargo:
        raise TrialError("需要 Python 3.10+、Node.js 18+ 和 Rust/Cargo，请检查本机开发环境。")
    if not (FRONTEND / "node_modules/vite/package.json").is_file():
        raise TrialError("缺少前端依赖。请在可信源码的 frontend 目录准备 npm 依赖后重试。")
    base = clean_environment()
    port = local_ports()
    emit("building", "正在编译桌面窗口，首次启动需要一些时间…")
    group.run([cargo, "build", "--bin", "agent-with-u", "--locked", "--offline", "--target-dir", "target/desktop-trial"],
              NATIVE, dict(base, TAURI_CONFIG=json.dumps(TAURI_CONFIG, separators=(",", ":"))),
              "桌面编译失败，请检查本机 Rust 工具链及 Cargo 依赖缓存。")
    emit("starting", "正在启动独立执行端和前端…")
    env = runtime_environment(base, root, port)
    ready = root / "trial-ready"
    ready.unlink(missing_ok=True)
    backend = group.service([sys.executable, "-u", "-X", "utf8", "-m", "src.ws_main", "--bind", "127.0.0.1",
                             "--port", str(port)], ROOT, env, "Python 执行端")
    if not (FRONTEND / "public/vendor/pdfjs/LICENSE").exists():
        group.run([node, "scripts/copy-preview-assets.mjs"], FRONTEND, base, "预览资源准备失败。")
    vite = group.service([node, "scripts/desktop-trial-vite.mjs"], FRONTEND,
                         dict(base, VITE_AGENT_WITH_U_WS_PORT=str(port), VITE_AWU_DESKTOP_TRIAL="1"), "Vite 前端")
    emit("starting", "正在打开开发版窗口并验证连接…")
    desktop = group.spawn([str(NATIVE / "target/desktop-trial/debug" / EXE)], ROOT, env)
    deadline = time.monotonic() + 120
    connected = False
    while True:
        group.check_stop()
        if desktop.poll() is not None:
            if desktop.returncode or not connected:
                raise TrialError("开发版窗口未正常启动或意外退出。" + LOG_HINT)
            return
        if backend.poll() is not None or vite.poll() is not None:
            raise TrialError("开发版执行端或前端意外退出。" + LOG_HINT)
        if not connected:
            if ready.is_file() and ready.read_text(encoding="ascii") == env["AGENT_WITH_U_TRIAL_RUN_ID"]:
                connected = True
                emit("running", "窗口与独立执行端已连接。")
            elif time.monotonic() > deadline:
                raise TrialError("未能确认开发版窗口连接。" + LOG_HINT)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--managed", action="store_true")
    args = parser.parse_args()
    stop = threading.Event()
    if args.managed:
        threading.Thread(target=watch_owner, args=(stop,), daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    try:
        root = profile()
        with exclusive(root), (root / "logs/launcher.log").open("wb", buffering=0) as log:
            group = Processes(log, stop)
            try:
                launch(group, root)
            finally:
                group.close()
    except (KeyboardInterrupt, Cancelled):
        return 0
    except TrialError as exc:
        emit("failed", str(exc))
        return 1
    except OSError as exc:
        emit("failed", f"无法访问开发环境，请核对源码、依赖和目录权限（{exc.errno}）。" + LOG_HINT)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
