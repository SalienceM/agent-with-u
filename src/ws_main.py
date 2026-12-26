"""
AgentWithU — WebSocket server 入口。

两种部署形态：
  1. Tauri sidecar（桌面）—— 默认 loopback 模式，与本机 Tauri 客户端互连。
  2. 自托管远端服务（v2.1+）—— 配合 nginx/Traefik/Caddy + Authelia 反代，
     启用 --trust-forward-auth，后端只信反代盖章过的 Remote-User 头。

CLI / 环境变量同义：
  --bind / AGENT_WITH_U_BIND                 默认 127.0.0.1
  --port / AGENT_WITH_U_PORT                 默认 44321
  --auth-token / AGENT_WITH_U_AUTH_TOKEN     启用 token 模式
  --trust-forward-auth / AGENT_WITH_U_TRUST_FORWARD_AUTH=1
                                             启用 Authelia 反代信任模式
  --trusted-proxies / AGENT_WITH_U_TRUSTED_PROXIES
                                             逗号分隔 CIDR 列表，默认 127.0.0.0/8,::1/128

独立运行（开发调试）：
    python -m src.ws_main
反代模式（生产）：
    python -m src.ws_main --bind 127.0.0.1 --trust-forward-auth
"""

import argparse
import asyncio
import json
import logging
import os
import re
import secrets
import sys
from pathlib import Path
from typing import Optional

import websockets

from .backend import paths
from .backend.auth import AuthConfig, AuthGuard
from .backend.bridge_ws import BridgeWS
from .backend.clipboard import ClipboardHandler

try:
    from ._version import __version__ as APP_VERSION
except Exception:
    APP_VERSION = "0.0.0-dev"

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 44321


def setup_logging() -> Path:
    """
    把日志同时输出到文件和 stderr。
    日志文件：%APPDATA%/AgentWithU/logs/backend.log（Windows）
              ~/.agent-with-u/logs/backend.log（其他平台）
    只保留最近 1 MB，超出后轮转 3 份。
    """
    log_file = paths.log_file()
    log_file.parent.mkdir(parents=True, exist_ok=True)

    from logging.handlers import RotatingFileHandler

    fmt = logging.Formatter(
        "%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    root = logging.getLogger()
    root.setLevel(logging.INFO)

    # 第三方库日志降噪
    for noisy in ("websockets", "httpx", "httpcore", "urllib3", "asyncio"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    fh = RotatingFileHandler(log_file, maxBytes=1_000_000, backupCount=3, encoding="utf-8")
    fh.setFormatter(fmt)
    root.addHandler(fh)

    sh = logging.StreamHandler(sys.stderr)
    sh.setFormatter(fmt)
    root.addHandler(sh)

    # 把裸 print(..., file=sys.stderr) 也重定向到 logging
    class _StderrToLog:
        def write(self, msg: str):
            msg = msg.rstrip()
            if msg:
                logging.info(msg)
        def flush(self): pass

    sys.stderr = _StderrToLog()  # type: ignore[assignment]

    return log_file


def find_bundled_claude() -> Optional[str]:
    """
    自动寻找可用的 claude CLI 路径，优先级：
    1. PyInstaller 打包环境：sys._MEIPASS 下的 claude/claude.exe
    2. claude_agent_sdk 内置路径（SDK 自带 CLI）
    3. None（交给 SDK 自己去 PATH 里找）
    """
    exe = "claude.exe" if sys.platform == "win32" else "claude"

    # ── 1. PyInstaller frozen 环境 ──
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidate = Path(meipass) / exe
        if candidate.exists():
            print(f"[ws_main] Using bundled claude: {candidate}", file=sys.stderr)
            return str(candidate)

    # ── 2. claude_agent_sdk 包内置路径 ──
    try:
        import claude_agent_sdk
        sdk_dir = Path(claude_agent_sdk.__file__).parent
        # 常见子目录：bin/, cli/, _bin/
        for sub in ("bin", "cli", "_bin", "."):
            candidate = sdk_dir / sub / exe
            if candidate.exists():
                print(f"[ws_main] Using SDK-bundled claude: {candidate}", file=sys.stderr)
                return str(candidate)
        # SDK 可能通过 __path__ 暴露多个目录
        for sdk_path in getattr(claude_agent_sdk, "__path__", []):
            for sub in ("bin", "cli", "_bin", "."):
                candidate = Path(sdk_path) / sub / exe
                if candidate.exists():
                    print(f"[ws_main] Using SDK-bundled claude: {candidate}", file=sys.stderr)
                    return str(candidate)
    except Exception:
        pass

    # ── 3. 让 SDK 自己从 PATH 找 ──
    return None


def load_claude_settings():
    """从 ~/.claude/settings.json 自动加载环境变量（与 main.py 相同逻辑）。"""
    settings_path = Path.home() / ".claude" / "settings.json"
    if not settings_path.exists():
        return
    try:
        data = json.loads(settings_path.read_text(encoding="utf-8"))
        for key, value in data.get("env", {}).items():
            if key not in os.environ:
                os.environ[key] = str(value)
        if "ANTHROPIC_API_KEY" not in os.environ and "ANTHROPIC_AUTH_TOKEN" in os.environ:
            os.environ["ANTHROPIC_API_KEY"] = os.environ["ANTHROPIC_AUTH_TOKEN"]
    except Exception as e:
        print(f"[ws_main] Failed to load settings.json: {e}", file=sys.stderr)


def patch_npm_path():
    """Windows 下补全 npm 全局路径（与 main.py 相同逻辑）。"""
    if sys.platform == "win32":
        npm_bin = os.path.join(os.environ.get("APPDATA", ""), "npm")
        if npm_bin and npm_bin not in os.environ.get("PATH", ""):
            os.environ["PATH"] = npm_bin + os.pathsep + os.environ.get("PATH", "")


def _get_pid_file(port: int) -> Path:
    base = paths.runtime_root()
    base.mkdir(parents=True, exist_ok=True)
    return base / f"backend_{port}.pid"


def _kill_pid(pid: int, reason: str) -> bool:
    """发送强制终止信号，返回是否成功。"""
    try:
        if sys.platform == "win32":
            import subprocess
            ret = subprocess.call(
                ["taskkill", "/F", "/PID", str(pid)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            if ret == 0:
                logging.warning(f"[ws_main] Killed PID {pid} ({reason})")
                return True
        else:
            import signal as _signal
            os.kill(pid, _signal.SIGTERM)
            logging.warning(f"[ws_main] Sent SIGTERM to PID {pid} ({reason})")
            return True
    except (ProcessLookupError, PermissionError):
        pass  # 进程已经不存在
    except Exception as e:
        logging.warning(f"[ws_main] Failed to kill PID {pid}: {e}")
    return False


def _is_pid_alive(pid: int) -> bool:
    """检查进程是否还活着。"""
    try:
        if sys.platform == "win32":
            # `tasklist /FI ...` returns exit code 0 even when no matching PID
            # exists, so the old implementation treated every stale PID file
            # as a live process and added the full startup delay every time.
            import ctypes
            from ctypes import wintypes

            process_query_limited_information = 0x1000
            still_active = 259
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            kernel32.GetExitCodeProcess.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            handle = kernel32.OpenProcess(
                process_query_limited_information, False, int(pid),
            )
            if not handle:
                return False
            try:
                exit_code = wintypes.DWORD()
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return False
                return exit_code.value == still_active
            finally:
                kernel32.CloseHandle(handle)
        else:
            os.kill(pid, 0)  # 发送 signal 0 仅检查存在性
            return True
    except (ProcessLookupError, PermissionError):
        return False
    except Exception:
        return True  # 不确定时保守处理


def _ensure_single_instance(port: int) -> None:
    """
    单实例锁（PID 文件）：
    1. 读旧 PID 文件 → 如果旧进程仍在运行则杀掉，等待端口释放
    2. 写入当前 PID
    3. 注册 atexit 自动清理
    """
    import atexit
    import time

    from .package_readiness import probe_root
    if paths.desktop_trial() or probe_root() is not None:
        return  # 验证和试用实例从不读取旧 PID 或终止其他实例；端口占用直接绑定失败。

    pid_file = _get_pid_file(port)

    if pid_file.exists():
        try:
            old_pid = int(pid_file.read_text(encoding="utf-8").strip())
            if old_pid != os.getpid() and _is_pid_alive(old_pid):
                logging.info(f"[ws_main] Found running instance PID={old_pid}, terminating it…")
                _kill_pid(old_pid, f"old instance on port {port}")
                # 等待端口真正释放（最多 3s）
                for _ in range(6):
                    time.sleep(0.5)
                    if not _is_pid_alive(old_pid):
                        break
                logging.info(f"[ws_main] Old instance gone, proceeding.")
        except ValueError:
            pass  # PID 文件损坏，直接覆盖
        except Exception as e:
            logging.warning(f"[ws_main] Could not process stale PID file: {e}")

    pid_file.write_text(str(os.getpid()), encoding="utf-8")
    atexit.register(lambda: pid_file.unlink(missing_ok=True))
    logging.info(f"[ws_main] Single-instance lock acquired (PID={os.getpid()}, port={port})")


def _envbool(name: str) -> bool:
    return (os.environ.get(name, "") or "").strip().lower() in ("1", "true", "yes", "on")


def _default_local_identity_token() -> Optional[str]:
    """读取或创建本机身份密钥，兼容先启动 Python 的开发顺序。"""
    explicit = (os.environ.get("AGENT_WITH_U_LOCAL_IDENTITY_TOKEN") or "").strip()
    if explicit or paths.desktop_trial() or os.environ.get("AGENT_WITH_U_TRIAL_ORIGIN"):
        return explicit or None
    path = Path.home() / ".agent-with-u" / "local-identity-token"
    try:
        token = path.read_text(encoding="utf-8").strip()
        if len(token) >= 32:
            return token
    except OSError:
        pass
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        token = secrets.token_urlsafe(48)
        path.write_text(token, encoding="utf-8")
        try:
            path.chmod(0o600)
        except OSError:
            pass
        return token
    except OSError:
        return None


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    """CLI 参数；任何参数缺省时回落到 AGENT_WITH_U_* 环境变量，再回落到内置默认。"""
    p = argparse.ArgumentParser(prog="agent-with-u-backend", add_help=True)
    p.add_argument("--bind", default=os.environ.get("AGENT_WITH_U_BIND", DEFAULT_HOST),
                   help=f"bind address (default {DEFAULT_HOST}; use 0.0.0.0 for remote, only with --auth-token or --trust-forward-auth)")
    p.add_argument("--port", type=int,
                   default=int(os.environ.get("AGENT_WITH_U_PORT", str(DEFAULT_PORT))),
                   help=f"WebSocket port (default {DEFAULT_PORT})")
    p.add_argument("--auth-token", default=os.environ.get("AGENT_WITH_U_AUTH_TOKEN") or None,
                   help="enable token mode; clients must send Authorization: Bearer <token> or ?token=…")
    p.add_argument("--trust-forward-auth", action="store_true",
                   default=_envbool("AGENT_WITH_U_TRUST_FORWARD_AUTH"),
                   help="trust upstream reverse proxy headers (Remote-User/-Email/-Groups)")
    p.add_argument("--trusted-proxies",
                   default=os.environ.get("AGENT_WITH_U_TRUSTED_PROXIES", ""),
                   help="comma-separated CIDRs allowed to set Remote-* headers (default: 127.0.0.0/8,::1/128)")
    p.add_argument("--local-identity-token",
                   default=_default_local_identity_token(),
                   help=argparse.SUPPRESS)
    # ── 中继（C–C/S）：本执行节点主动拨出到公网中继 S，供远程 UI 经 S 访问 ──
    p.add_argument("--relay-url", default=os.environ.get("AGENT_WITH_U_RELAY_URL") or None,
                   help="connect out to a relay server (e.g. wss://relay.example.com) "
                        "so remote UI clients can reach this executor node")
    p.add_argument("--relay-token", default=os.environ.get("AGENT_WITH_U_RELAY_TOKEN") or None,
                   help="shared token for the relay server")
    p.add_argument("--device-id", default=os.environ.get("AGENT_WITH_U_DEVICE_ID") or None,
                   help="stable id for this executor node (default: auto-generated & persisted)")
    p.add_argument("--device-name", default=os.environ.get("AGENT_WITH_U_DEVICE_NAME") or None,
                   help="human-readable name for this executor node shown in the UI device list")
    p.add_argument("--web", action="store_true", default=_envbool("AGENT_WITH_U_WEB"),
                   help="serve the bundled browser UI with rotating device-code authentication")
    p.add_argument("--web-port", type=int,
                   default=int(os.environ.get("AGENT_WITH_U_WEB_PORT", "44320")),
                   help="portable web UI port (default 44320)")
    p.add_argument("--web-root", default=os.environ.get("AGENT_WITH_U_WEB_ROOT") or None,
                   help="frontend dist directory (normally bundled into the executable)")
    p.add_argument("--public-ws-url", default=os.environ.get("AGENT_WITH_U_PUBLIC_WS_URL", ""),
                   help="optional externally visible ws:// or wss:// URL injected into the web UI")
    p.add_argument("--device-session-hours", type=float,
                   default=float(os.environ.get("AGENT_WITH_U_DEVICE_SESSION_HOURS", "12")),
                   help="browser device-login lifetime in hours (default 12)")
    p.add_argument("--device-block-hours", type=float,
                   default=float(os.environ.get("AGENT_WITH_U_DEVICE_BLOCK_HOURS", "12")),
                   help="IP block duration after three failures in hours (default 12)")
    p.add_argument("--web-trust-loopback-proxy", action="store_true",
                   default=_envbool("AGENT_WITH_U_WEB_TRUST_LOOPBACK_PROXY"),
                   help="trust X-Real-IP/X-Forwarded-For only when the direct peer is loopback")
    return p.parse_args(argv)


def resolve_device_identity(args: argparse.Namespace) -> tuple[str, str]:
    """确定本执行节点的设备 ID 与名称。

    device-id 缺省时自动生成并持久化到数据目录，保证重启后 ID 稳定——
    远程 UI 才能始终认得同一个节点。
    """
    import socket
    data_root = paths.data_root()
    id_file = data_root / "device-id"
    relay_config_file = data_root / "relay-node.json"
    device_id = (args.device_id or "").strip()
    persisted_id = ""
    if not device_id:
        try:
            if id_file.exists():
                persisted_id = id_file.read_text(encoding="utf-8").strip()
                device_id = persisted_id
        except OSError as error:
            logging.warning("[ws_main] Cannot read persistent device id %s: %s", id_file, error)

    # relay-node.json 与 device-id 位于同一个持久卷。旧部署若曾丢失独立的
    # device-id，仍可从 Relay 配置中的冗余身份恢复，避免被当成全新节点。
    if not device_id:
        try:
            relay_config = json.loads(relay_config_file.read_text(encoding="utf-8"))
            if isinstance(relay_config, dict):
                device_id = str(relay_config.get("deviceId") or "").strip()
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            pass

    if not device_id:
        import uuid
        device_id = uuid.uuid4().hex[:16]

    # 显式 AGENT_WITH_U_DEVICE_ID 以前不会落盘；升级器一旦没有再次注入环境变量，
    # 容器就会生成新 ID。现在无论身份来自环境、旧文件还是恢复路径，都统一写回。
    if persisted_id != device_id:
        try:
            id_file.parent.mkdir(parents=True, exist_ok=True)
            temporary = id_file.with_suffix(f".tmp.{os.getpid()}.{secrets.token_hex(4)}")
            temporary.write_text(device_id + "\n", encoding="utf-8")
            try:
                temporary.chmod(0o600)
            except OSError:
                pass
            os.replace(temporary, id_file)
            try:
                id_file.chmod(0o600)
            except OSError:
                pass
        except OSError as error:
            logging.warning(
                "[ws_main] Device id %s is not persistent; Relay management may be lost after restart: %s",
                device_id, error,
            )

    device_name = (args.device_name or "").strip()
    if not device_name:
        try:
            device_name = socket.gethostname() or device_id
        except Exception:
            device_name = device_id
    return device_id, device_name


def build_auth_config(args: argparse.Namespace) -> AuthConfig:
    proxies: list[str] = []
    if args.trusted_proxies:
        proxies = [s.strip() for s in args.trusted_proxies.split(",") if s.strip()]
    return AuthConfig(
        bind_host=args.bind,
        auth_token=args.auth_token,
        trust_forward_auth=bool(args.trust_forward_auth),
        trusted_proxies=proxies,
        local_identity_token=args.local_identity_token,
        require_local_identity_token=paths.desktop_trial(),
    )


def _trial_origin(args: argparse.Namespace) -> Optional[str]:
    """必须在读取任何旧身份、初始化日志或启动自动任务前完成校验。"""
    if not paths.desktop_trial():
        if os.environ.get("AGENT_WITH_U_TRIAL_ORIGIN"):
            raise ValueError("开发版启动标识缺失")
        return None
    paths.validate_trial_root()
    if (args.bind != DEFAULT_HOST or args.web or args.trust_forward_auth or args.auth_token
            or args.trusted_proxies or args.relay_url or args.relay_token):
        raise ValueError("开发版仅支持独立的本机直连")
    token = args.local_identity_token or ""
    if len(token) < 32 or not token.isascii() or not (args.device_id or "").strip():
        raise ValueError("开发版缺少独立身份")
    origin = os.environ.get("AGENT_WITH_U_TRIAL_ORIGIN", "")
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{3,4})", origin)
    ports = {args.port, args.port + 1, int(match[1]) if match else 0}
    if (len(ports) != 3 or min(ports) < 1024 or max(ports) > 65535
            or ports.intersection({DEFAULT_PORT - 1, DEFAULT_PORT, DEFAULT_PORT + 1})):
        raise ValueError("开发版前端、执行端和回调需要独立的本机端口")
    return origin


def _portable_runtime_dir() -> Path:
    """Directory beside the portable executable; audit JSON lives here."""
    from .package_readiness import probe_root
    isolated = probe_root()
    if isolated is not None:
        return isolated / "data"
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path.cwd().resolve()


def _resolve_web_root(explicit: Optional[str]) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        return (Path(meipass) / "frontend_dist").resolve()
    return (Path(__file__).resolve().parents[1] / "frontend" / "dist").resolve()


def _validate_auth_for_bind(cfg: AuthConfig) -> None:
    """非 loopback 绑定 + 无任何访问控制 = 拒绝启动，避免裸跑暴露到局域网。

    loopback 模式下若显式设置了 trusted_proxies，则 peer-IP 白名单本身就是
    访问控制（典型：docker 内网部署，只允许 awu-web 容器连入），允许绑定。
    """
    is_loopback_bind = cfg.bind_host in ("127.0.0.1", "::1", "localhost")
    if is_loopback_bind:
        return
    if cfg.mode() == "loopback" and not cfg.trusted_proxies:
        logging.error(
            "[ws_main] refusing to bind on %s without access control. "
            "Pass --auth-token / --trust-forward-auth, set --trusted-proxies "
            "to an explicit CIDR list, or bind on 127.0.0.1.",
            cfg.bind_host,
        )
        sys.exit(2)


async def main() -> None:
    args = parse_args()
    try:
        trial_origin = _trial_origin(args)
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc
    device_auth = None
    if args.web:
        from .backend.device_auth import DeviceAuthStore
        device_auth = DeviceAuthStore(
            _portable_runtime_dir() / "agent-with-u-web-auth.json",
            session_seconds=int(max(1 / 60, args.device_session_hours) * 3600),
            max_failures=3,
            block_seconds=int(max(1 / 60, args.device_block_hours) * 3600),
            trust_loopback_proxy=bool(args.web_trust_loopback_proxy),
        )
    auth_cfg = build_auth_config(args)
    auth_cfg.device_auth = device_auth

    # 开发版用单独的 stdout 行通知监督进程。初次建立配置时，若干 store
    # 也会向 stdout 写入日志，将这些输出送到原始 stderr，避免混进握手。
    ready_stream = sys.stdout
    if trial_origin:
        sys.stdout = sys.stderr

    # 初始化日志系统
    log_file = setup_logging()
    logging.info(f"[ws_main] AgentWithU backend v{APP_VERSION} starting")
    logging.info(f"[ws_main] Log file: {log_file}")
    logging.info(f"[ws_main] Auth mode: {auth_cfg.describe()}")

    if device_auth is not None:
        access_host = "127.0.0.1" if args.bind in ("0.0.0.0", "::") else args.bind
        try:
            import socket
            lan_host = socket.gethostbyname(socket.gethostname())
        except Exception:
            lan_host = access_host
        banner = (
            "\n"
            "============================================================\n"
            " AgentWithU Portable Web\n"
            f" Device code : {device_auth.device_code}\n"
            f" Local URL   : http://{access_host}:{args.web_port}\n"
            f" LAN URL     : http://{lan_host}:{args.web_port}\n"
            f" Session     : {args.device_session_hours:g} hours\n"
            f" IP guard    : 3 wrong attempts => blocked {args.device_block_hours:g} hours\n"
            f" Audit JSON  : {device_auth.state_path}\n"
            "============================================================\n"
        )
        print(banner, flush=True)

    _validate_auth_for_bind(auth_cfg)

    patch_npm_path()
    if trial_origin:
        # 避免共享客户端密钥进入工具进程；也不从用户配置间接注入运行目录和 Relay 参数。
        os.environ.pop("AGENT_WITH_U_LOCAL_IDENTITY_TOKEN", None)
    else:
        load_claude_settings()

    # 单实例保证：杀旧实例 → 写 PID → 绑定端口
    _ensure_single_instance(args.port)

    ClipboardHandler.cleanup_old_temp_files()

    cli_path = find_bundled_claude()
    auth_guard = AuthGuard(auth_cfg)
    bridge = BridgeWS(cli_path=cli_path, auth_guard=auth_guard)
    # Keep the historical default (44321 -> 44322) while allowing isolated
    # portable instances and tests to move the complete port triplet together.
    bridge._HTTP_API_PORT = args.port + 1
    if trial_origin:
        from .backend.dashscope_image import DashScopeImageBackend
        DashScopeImageBackend._LOCAL_IMAGE_HTTP_PORT = bridge._HTTP_API_PORT

    logging.info(f"[ws_main] Starting WebSocket server on ws://{args.bind}:{args.port}")
    try:
        server = await websockets.serve(
            bridge.handle_client, args.bind, args.port,
            process_request=bridge.process_request,
            origins=[trial_origin] if trial_origin else None,
            max_size=50 * 1024 * 1024,   # 50MB，支持大图片 base64
            ping_interval=30,             # 每 30 秒发送 ping
            ping_timeout=300,             # 允许 5 分钟无 pong（系统休眠/后台标签页节流）
        )
        # ★ Backend Skill HTTP API（供 SKILL.md 通过 curl 回调、图片/素材服务）
        # 绑定地址与 WS 一致：反代与后端不同容器/主机时也能连到。
        # Portable web mode exposes /api only through the authenticated web
        # listener. The raw skill callback port remains loopback-only.
        http_api_bind = "127.0.0.1" if device_auth is not None else args.bind
        http_server = await bridge.start_http_api(http_api_bind)
        web_http_server = None
        if device_auth is not None:
            from .web_server import PortableWebServer
            web_http_server = await PortableWebServer(
                bind_host=args.bind,
                port=args.web_port,
                ws_port=args.port,
                web_root=_resolve_web_root(args.web_root),
                auth=device_auth,
                bridge=bridge,
                public_ws_url=args.public_ws_url,
            ).start()
    except OSError as e:
        logging.error(f"[ws_main] Cannot bind server: {e}")
        sys.exit(1)
    except RuntimeError as e:
        logging.error("[ws_main] Web UI startup failed: %s", e)
        sys.exit(1)

    # ★ 当前 Backend 自身就是一个执行节点。桌面端可继续通过启动环境变量纳管；
    #   Web/Docker 部署还可从连接面板把配置写入 data/relay-node.json 并热重连。
    #   本地 /ws 连接始终保留，不因注册到 Relay 而失去自执行能力。
    from .backend.relay import RelayRuntimeManager
    device_id, device_name = resolve_device_identity(args)
    relay_manager = None
    if not trial_origin:
        relay_manager = RelayRuntimeManager(
            bridge,
            device_id=device_id,
            device_name=device_name,
            initial_url=args.relay_url or "",
            initial_token=args.relay_token or "",
        )
        bridge.set_relay_runtime_manager(relay_manager)
        relay_status = await relay_manager.start()
        if relay_status.get("enabled"):
            logging.info(
                "[ws_main] Relay node enabled: device=%s (%s) -> %s; connected=%s",
                relay_status.get("deviceId"), relay_status.get("deviceName"),
                relay_status.get("url"), relay_status.get("connected"),
            )
            if relay_status.get("lastError"):
                logging.error("[ws_main] Relay node pending: %s", relay_status["lastError"])

    await bridge._session_prompt_scheduler.start()
    await bridge._sequence_scheduler.start()
    logging.info("[ws_main] Ready.")
    if trial_origin:
        print("AWU_TRIAL_READY", file=ready_stream, flush=True)
    try:
        async with server:
            await asyncio.Future()  # 永久运行直到进程被终止
    finally:
        await bridge._sequence_scheduler.stop()
        await bridge._session_prompt_scheduler.stop()
        if relay_manager is not None:
            await relay_manager.stop()
        await asyncio.to_thread(bridge._session_store.close)


if __name__ == "__main__":
    asyncio.run(main())
