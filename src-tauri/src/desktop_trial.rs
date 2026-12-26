//! 同窗切换只编译可信目录的前端。继续使用当前执行端和登录，不启动第二个后端。
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use uuid::Uuid;

const LAUNCHER: &str = "frontend/scripts/desktop-switch.mjs";
const MIB: usize = 1024 * 1024;
const BUILD_FAILED: &str = "开发版编译失败，请检查源码和 frontend 依赖。当前窗口未切换。";
const EXPIRED: &str = "切换已过期，已保留正式版。";

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    #[default]
    Idle,
    Building,
    Ready,
    Failed,
}

#[derive(Clone, Default, Serialize)]
pub struct Status {
    phase: Phase,
    root: String,
    message: String,
    revision: String,
    // 老桌面端只有隔离启动器，不允许前端退回旧命令。
    #[serde(rename = "sameWindow")]
    same_window: bool,
}

#[derive(Default)]
struct Control {
    status: Status,
    loaded: bool,
    choosing: bool,
    child: Option<Child>,
    pending: Option<Handoff>,
}

// 同一主窗口一次切换。只在内存中保留到挂载确认，加载中断可用同一票据回到内置界面。
struct Handoff {
    ticket: String,
    created: Instant,
    boot: Boot,
}

#[derive(Clone, Serialize)]
pub struct Boot {
    revision: String,
    drafts: String,
    recovery: bool,
}

#[derive(Clone, Default)]
pub struct TrialManager(Arc<Mutex<Control>>);

fn settings(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|p| p.join("desktop-switch-source.json"))
        .map_err(|_| "无法读取桌面端配置目录".into())
}

fn check_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" || crate::is_desktop_trial() {
        return Err("请在 AWU 桌面主窗口切换版本".into());
    }
    Ok(())
}

fn canonical_root(selected: &Path) -> Result<PathBuf, String> {
    let path = selected
        .canonicalize()
        .map_err(|_| "源码目录不存在，请重新选择")?;
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(std::path::Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::VerbatimDisk(_) | std::path::Prefix::Disk(_)))
    {
        return Err("请选择本机磁盘上的源码目录".into());
    }
    for marker in [
        LAUNCHER,
        "src/ws_main.py",
        "src-tauri/tauri.conf.json",
        "frontend/package.json",
        "frontend/src/main.tsx",
    ] {
        let file = path.join(marker);
        if !file.is_file() || !file.canonicalize().is_ok_and(|p| p.starts_with(&path)) {
            return Err(
                "请选择包含 frontend/scripts/desktop-switch.mjs 的完整 AWU 源码根目录".into(),
            );
        }
    }
    Ok(path)
}

fn displayed(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(|s| s.trim_start_matches(r"\\?\").to_owned())
        .ok_or("源码路径不是有效文本".into())
}

impl Control {
    fn load(&mut self, app: &AppHandle) -> Result<(), String> {
        if !self.loaded {
            let file = settings(app)?;
            if let Ok(raw) = std::fs::read(file) {
                if let Ok(path) = serde_json::from_slice::<String>(&raw) {
                    self.status.root = path;
                }
            }
            self.status.same_window = true;
            self.loaded = true;
        }
        Ok(())
    }

    fn handoff(&mut self, revision: String, drafts: String) -> Result<String, String> {
        if self.choosing || self.status.phase == Phase::Building {
            return Err("请等待开发版准备完成".into());
        }
        if !revision.is_empty()
            && (self.status.phase != Phase::Ready || revision != self.status.revision)
        {
            return Err("开发版已变化，请重新准备".into());
        }
        if drafts.len() > 16 * MIB {
            return Err("草稿和附件过大，未切换版本".into());
        }
        let ticket = Uuid::new_v4().to_string();
        self.pending = Some(Handoff {
            ticket: ticket.clone(),
            created: Instant::now(),
            boot: Boot {
                revision,
                drafts,
                recovery: false,
            },
        });
        Ok(ticket)
    }

    fn boot(&mut self, ticket: &str) -> Result<Boot, String> {
        let Some(pending) = self.pending.as_mut().filter(|h| h.ticket == ticket) else {
            return Err(EXPIRED.into());
        };
        if pending.created.elapsed() > Duration::from_secs(120) {
            self.pending = None;
            return Err(EXPIRED.into());
        }
        let boot = pending.boot.clone();
        // 第一次启动失败或未确认就刷新时，只能恢复到内置界面，避免加载循环。
        if boot.revision.is_empty() {
            self.pending = None;
        } else {
            pending.boot.revision.clear();
            pending.boot.recovery = true;
        }
        Ok(boot)
    }

    fn forget(&mut self, ticket: &str) {
        if self.pending.as_ref().is_some_and(|h| h.ticket == ticket) {
            self.pending = None;
        }
    }
}

#[tauri::command]
pub fn desktop_trial_status(
    window: WebviewWindow,
    state: State<'_, TrialManager>,
) -> Result<Status, String> {
    check_main(&window)?;
    if tauri::is_dev() && window.config().build.dev_url.is_some() {
        return Err("当前窗口已直接运行开发源码，请从更新后的正式桌面端切换。".into());
    }
    let mut control = state.0.lock().map_err(|_| "开发版状态不可用")?;
    control.load(window.app_handle())?;
    Ok(control.status.clone())
}

fn choose_root(app: &AppHandle) -> Result<Option<String>, String> {
    let Some(folder) = app
        .dialog()
        .file()
        .set_title("选择可信的本机 AWU 源码根目录")
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let path = canonical_root(&folder.into_path().map_err(|_| "需要本机目录")?)?;
    let root = displayed(&path)?;
    let confirmed = app.dialog().message(format!(
        "将运行以下目录中的 Node.js 代码，并在当前窗口加载开发版界面。\n\n{root}\n\n它能使用当前账号，查看和修改真实会话与文件。仅确认可信源码。以后切换将沿用此目录。"
    )).title("信任此 AWU 源码目录？").buttons(MessageDialogButtons::OkCancel).blocking_show();
    if !confirmed {
        return Ok(None);
    }
    let file = settings(app)?;
    std::fs::create_dir_all(file.parent().ok_or("找不到配置目录")?)
        .map_err(|_| "无法创建配置目录")?;
    std::fs::write(file, serde_json::to_vec(&root).map_err(|_| "无法保存路径")?)
        .map_err(|_| "无法保存源码目录")?;
    Ok(Some(root))
}

#[tauri::command]
pub async fn desktop_trial_choose(
    window: WebviewWindow,
    state: State<'_, TrialManager>,
) -> Result<Status, String> {
    check_main(&window)?;
    let app = window.app_handle().clone();
    {
        let mut control = state.0.lock().map_err(|_| "开发版状态不可用")?;
        control.load(&app)?;
        if control.status.phase == Phase::Building || control.choosing {
            return Err("请等待编译或目录选择完成".into());
        }
        control.choosing = true;
    }
    let result = tauri::async_runtime::spawn_blocking(move || choose_root(&app)).await;
    let mut control = state.0.lock().map_err(|_| "开发版状态不可用")?;
    control.choosing = false;
    if let Some(root) = result.map_err(|_| "目录选择失败")?? {
        crate::desktop_assets::clear();
        control.status = Status {
            root,
            same_window: true,
            ..Default::default()
        };
    }
    Ok(control.status.clone())
}

fn launch(root: &str) -> Result<std::process::Child, String> {
    if root.is_empty() {
        return Err("请先选择可信的 AWU 源码根目录".into());
    }
    let checked = canonical_root(Path::new(root))?;
    if displayed(&checked)? != root {
        return Err("源码目录已改变，请重新选择".into());
    }
    let root = Path::new(root);
    let mut command = Command::new(if cfg!(windows) { "node.exe" } else { "node" });
    command
        .current_dir(root)
        .arg(root.join(LAUNCHER))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (name, _) in std::env::vars_os() {
        let key = name.to_string_lossy().to_ascii_uppercase();
        if key.starts_with("AGENT_WITH_U_")
            || key.starts_with("VITE_")
            || key.starts_with("TAURI_")
            || key.starts_with("AGENTWITHU_")
            || key.starts_with("NODE_")
        {
            command.env_remove(name);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
        .spawn()
        .map_err(|_| "无法启动 Node.js，请检查本机 Node.js 环境".into())
}

type Bundle = HashMap<String, Vec<u8>>;

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Frame {
    File { path: String, base64: String },
    End { ready: bool },
}

// 仅接收固定格式、有限大小的资源。未收齐、任意路径或构建程序异常退出均不能切换。
fn read_bundle(mut reader: impl BufRead) -> Result<Bundle, String> {
    let mut bundle = Bundle::new();
    let mut bytes = 0;
    let mut ready = false;
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = (&mut reader)
            .take((64 * MIB) as u64)
            .read_until(b'\n', &mut line)
            .map_err(|_| BUILD_FAILED)?;
        if n == 0 {
            break;
        }
        if ready || n == 64 * MIB || line.last() != Some(&b'\n') {
            return Err(BUILD_FAILED.into());
        }
        match serde_json::from_slice::<Frame>(&line).map_err(|_| BUILD_FAILED)? {
            Frame::End { ready: true } => ready = true,
            Frame::File { path, base64 }
                if crate::desktop_assets::valid_path(&path) && bundle.len() < 2048 =>
            {
                let data = STANDARD.decode(base64).map_err(|_| BUILD_FAILED)?;
                bytes += data.len();
                if data.is_empty() || bytes > 80 * MIB || bundle.insert(path, data).is_some() {
                    return Err(BUILD_FAILED.into());
                }
            }
            _ => return Err(BUILD_FAILED.into()),
        }
    }
    if !ready || !bundle.contains_key("assets/main.js") {
        return Err(BUILD_FAILED.into());
    }
    Ok(bundle)
}

fn finish_build(
    manager: &TrialManager,
    output: std::process::ChildStdout,
) -> Result<String, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(read_bundle(BufReader::new(output)));
    });
    let start = Instant::now();
    let budget = Duration::from_secs(180);
    let assets = rx.recv_timeout(budget).map_err(|_| "开发版编译超时")??;
    loop {
        let mut control = manager.0.lock().map_err(|_| BUILD_FAILED)?;
        let child = control.child.as_mut().ok_or(BUILD_FAILED)?;
        if let Some(status) = child.try_wait().map_err(|_| BUILD_FAILED)? {
            control.child = None;
            if !status.success() {
                return Err(BUILD_FAILED.into());
            }
            let revision = Uuid::new_v4().to_string();
            crate::desktop_assets::publish(revision.clone(), assets)?;
            return Ok(revision);
        }
        drop(control);
        if start.elapsed() >= budget {
            return Err("开发版编译超时".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn stop_build(control: &mut Control) {
    if let Some(mut child) = control.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[tauri::command]
pub async fn desktop_trial_prepare(
    window: WebviewWindow,
    state: State<'_, TrialManager>,
) -> Result<Status, String> {
    check_main(&window)?;
    if tauri::is_dev() && window.config().build.dev_url.is_some() {
        return Err("请在正式桌面端切换版本".into());
    }
    let output = {
        let mut control = state.0.lock().map_err(|_| BUILD_FAILED)?;
        control.load(window.app_handle())?;
        if control.choosing || control.status.phase == Phase::Building {
            return Err("正在准备开发版，请稍候".into());
        }
        let mut child = launch(&control.status.root)?;
        let output = child.stdout.take().ok_or(BUILD_FAILED)?;
        control.child = Some(child);
        control.status.phase = Phase::Building;
        control.status.revision.clear();
        control.status.message.clear();
        output
    };
    let manager = state.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || finish_build(&manager, output))
        .await
        .unwrap_or_else(|_| Err(BUILD_FAILED.into()));
    let mut control = state.0.lock().map_err(|_| BUILD_FAILED)?;
    stop_build(&mut control);
    match result {
        Ok(revision) => {
            control.status.phase = Phase::Ready;
            control.status.revision = revision;
        }
        Err(message) => {
            control.status.phase = Phase::Failed;
            control.status.message = message;
        }
    }
    Ok(control.status.clone())
}

#[tauri::command]
pub fn desktop_trial_switch(
    window: WebviewWindow,
    state: State<'_, TrialManager>,
    revision: String,
    drafts: String,
) -> Result<String, String> {
    check_main(&window)?;
    let ticket = state
        .0
        .lock()
        .map_err(|_| EXPIRED)?
        .handoff(revision, drafts)?;
    let expiry = ticket.clone();
    let manager = state.inner().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(120));
        if let Ok(mut c) = manager.0.lock() {
            c.forget(&expiry);
        }
    });
    Ok(ticket)
}

#[tauri::command]
pub fn desktop_trial_boot(
    window: WebviewWindow,
    state: State<'_, TrialManager>,
    ticket: String,
) -> Result<Boot, String> {
    check_main(&window)?;
    let mut c = state.0.lock().map_err(|_| EXPIRED)?;
    let boot = c.boot(&ticket)?;
    if boot.revision.is_empty() {
        crate::desktop_assets::clear();
        c.status.phase = Phase::Idle;
        c.status.revision.clear();
    }
    Ok(boot)
}

#[tauri::command]
pub fn desktop_trial_done(
    window: WebviewWindow,
    state: State<'_, TrialManager>,
    ticket: String,
) -> Result<(), String> {
    check_main(&window)?;
    state.0.lock().map_err(|_| EXPIRED)?.forget(&ticket);
    Ok(())
}

pub fn shutdown(app: &AppHandle) {
    if let Ok(mut c) = app.state::<TrialManager>().0.lock() {
        stop_build(&mut c);
        c.pending = None;
    }
    crate::desktop_assets::clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    // 单独执行，使用可信的当前仓库和已安装的前端依赖。无需启动 AWU 或连接后端。
    #[test]
    #[ignore = "requires Node.js and the frontend development dependencies"]
    fn compile_workspace_with_the_native_launcher() {
        let root = canonical_root(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()).unwrap();
        let mut child = launch(&displayed(&root).unwrap()).unwrap();
        let output = child.stdout.take().unwrap();
        let manager = TrialManager::default();
        manager.0.lock().unwrap().child = Some(child);
        let result = finish_build(&manager, output);
        stop_build(&mut manager.0.lock().unwrap());
        assert!(Uuid::parse_str(&result.unwrap()).is_ok());
        crate::desktop_assets::clear();
    }

    #[test]
    fn only_accept_a_complete_bounded_bundle() {
        let entry = "{\"path\":\"assets/main.js\",\"base64\":\"YQ==\"}\n";
        let end = "{\"ready\":true}\n";
        assert_eq!(
            read_bundle(format!("{entry}{end}").as_bytes()).unwrap()["assets/main.js"],
            b"a"
        );
        for data in [
            entry.to_owned(),
            end.to_owned(),
            format!("{entry}{entry}{end}"),
            format!("{entry}{end}{entry}"),
            format!("{entry}{}{end}", entry.replace("main", "../x")),
            format!(
                "{entry}{}{end}",
                entry.replace("main", "other").replace("YQ==", "?")
            ),
        ] {
            assert!(read_bundle(data.as_bytes()).is_err());
        }
    }

    #[test]
    fn handoff_requires_current_build_and_is_consumed_on_mount_or_recovery() {
        let mut c = Control::default();
        assert!(c.handoff("R".into(), "".into()).is_err());
        c.status.phase = Phase::Ready;
        c.status.revision = "R".into();
        assert!(c.handoff("old".into(), "".into()).is_err());
        let t = c.handoff("R".into(), "draft".into()).unwrap();
        assert!(c.boot("other").is_err());
        let first = c.boot(&t).unwrap();
        assert_eq!(first.revision, "R");
        assert_eq!(first.drafts, "draft");
        assert!(!first.recovery);
        let retry = c.boot(&t).unwrap();
        assert!(retry.revision.is_empty() && retry.recovery);
        assert_eq!(retry.drafts, "draft");
        assert!(c.boot(&t).is_err());
        let t = c.handoff("R".into(), "".into()).unwrap();
        c.boot(&t).unwrap();
        c.forget(&t);
        assert!(c.boot(&t).is_err());
        let back = c.handoff("".into(), "edited".into()).unwrap();
        assert_eq!(c.boot(&back).unwrap().drafts, "edited");
        assert!(c.boot(&back).is_err());
    }

    #[test]
    fn reject_expired_tickets_and_overlarge_payloads() {
        let mut c = Control::default();
        assert!(c.handoff("".into(), "a".repeat(16 * MIB + 1)).is_err());
        let t = c.handoff("".into(), "".into()).unwrap();
        c.pending.as_mut().unwrap().created -= Duration::from_secs(121);
        assert!(c.boot(&t).is_err());
        assert!(c.pending.is_none());
        assert!(canonical_root(&std::env::temp_dir()).is_err());
        assert!(launch("").is_err());
    }
}
