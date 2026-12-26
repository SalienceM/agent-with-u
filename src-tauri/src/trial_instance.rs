//! 独立开发版进程。启动器和本进程都不能凭单独一个环境变量切换正式版身份。
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

const IDENTIFIER: &str = "com.agentwith.u.trial";
static INSTANCE: OnceLock<Instance> = OnceLock::new();

pub(crate) struct Instance {
    pub root: PathBuf,
    pub port: u16,
    pub device_id: String,
    pub token: String,
    origin: String,
    run_id: String,
    ready: Mutex<bool>,
}

pub(crate) fn current() -> Option<&'static Instance> {
    INSTANCE.get()
}

// 更新助手在 Tauri 初始化前分流。即使直接运行未附带试用环境的开发版二进制也拒绝升级。
pub(crate) fn trial_helper_forbidden() -> bool {
    std::env::var("AGENT_WITH_U_DESKTOP_TRIAL").as_deref() == Ok("1")
        || option_env!("TAURI_CONFIG")
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .is_some_and(|cfg| cfg["identifier"] == IDENTIFIER)
}

fn valid_ports(ws: u16, vite: u16) -> bool {
    let allowed = |port| port >= 1024 && !(44320..=44322).contains(&port);
    ws < u16::MAX && allowed(ws) && allowed(ws + 1) && allowed(vite) && vite != ws && vite != ws + 1
}

fn isolated_root(home: &Path, root: &Path) -> bool {
    if !home.is_absolute() || root != home.join(".agent-with-u-trial") || !root.is_dir() {
        return false;
    }
    // 不能跟随开发目录下的重定向进入正式版数据目录。
    matches!(
        (home.canonicalize(), root.canonicalize()),
        (Ok(home), Ok(root)) if root == home.join(".agent-with-u-trial")
    )
}

pub(crate) fn initialize(
    identifier: &str,
    dev_url: Option<&tauri::Url>,
) -> Result<(), &'static str> {
    let flag = std::env::var("AGENT_WITH_U_DESKTOP_TRIAL").as_deref() == Ok("1");
    if !flag && identifier != IDENTIFIER {
        return Ok(());
    }
    if !cfg!(debug_assertions) || !flag || identifier != IDENTIFIER {
        return Err("开发版桌面标识与启动配置不匹配");
    }
    let required = |key| std::env::var(key).map_err(|_| "缺少开发版启动参数");
    let home = required(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    let root = PathBuf::from(required("AGENT_WITH_U_DATA_ROOT")?);
    if !isolated_root(Path::new(&home), &root) {
        return Err("开发版数据目录无效");
    }
    let token = required("AGENT_WITH_U_LOCAL_IDENTITY_TOKEN")?;
    let device_id = required("AGENT_WITH_U_DEVICE_ID")?;
    let run_id = required("AGENT_WITH_U_TRIAL_RUN_ID")?;
    if token.trim().len() < 32
        || device_id.trim().is_empty()
        || run_id.len() != 32
        || !run_id.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err("开发版身份无效");
    }
    let port = required("AGENT_WITH_U_PORT")?
        .parse()
        .map_err(|_| "开发版端口无效")?;
    let origin = required("AGENT_WITH_U_TRIAL_ORIGIN")?;
    let vite = dev_url
        .and_then(tauri::Url::port)
        .ok_or("缺少开发版前端端口")?;
    if !valid_ports(port, vite)
        || origin != format!("http://127.0.0.1:{vite}")
        || dev_url.map(tauri::Url::as_str) != Some(format!("{origin}/").as_str())
    {
        return Err("开发版前后端地址不匹配");
    }
    INSTANCE
        .set(Instance {
            root,
            port,
            token,
            device_id,
            origin,
            run_id,
            ready: Mutex::new(false),
        })
        .map_err(|_| "开发版已启动")
}

#[tauri::command]
pub(crate) async fn desktop_trial_ready(window: tauri::WebviewWindow) -> Result<(), String> {
    use std::io::Write;
    let trial = current().ok_or("当前窗口不是开发版")?;
    if window.label() != "main"
        || window
            .url()
            .map_err(|_| "无法确认开发版来源")?
            .origin()
            .ascii_serialization()
            != trial.origin
    {
        return Err("仅开发版主窗口可确认启动".into());
    }
    let mut ready = trial.ready.lock().map_err(|_| "无法确认开发版状态")?;
    if !*ready {
        // 不覆盖磁盘上的已有文件，页面热更新时也不重复写入。
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(trial.root.join("trial-ready"))
            .and_then(|mut file| file.write_all(trial.run_id.as_bytes()))
            .map_err(|_| "无法确认开发版启动")?;
        *ready = true;
    }
    Ok(())
}

pub(crate) fn confirm_exit(app: &tauri::AppHandle) {
    static ASKING: AtomicBool = AtomicBool::new(false);
    if ASKING.swap(true, Ordering::SeqCst) {
        return;
    }
    let owned = app.clone();
    app.dialog()
        .message("将关闭所有隔离测试窗口，正在运行的测试任务会中断。请先保存文件。正式版会继续运行。")
        .title("退出隔离测试？")
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |confirmed| {
            if confirmed {
                super::quit_app_completely(&owned);
            }
            ASKING.store(false, Ordering::SeqCst);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn development_ports_reserve_http_and_exclude_the_installed_application() {
        assert!(valid_ports(51000, 51002));
        for port in [0, 80, 44319, 44320, 44321, 44322, 65535] {
            assert!(!valid_ports(port, 51002));
        }
        for port in [0, 44320, 44321, 44322, 51000, 51001] {
            assert!(!valid_ports(51000, port));
        }
    }

    #[test]
    fn only_the_dedicated_directory_is_accepted() {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let root = home.join(".agent-with-u-trial");
        let normal = home.join(".agent-with-u");
        std::fs::create_dir_all(&normal).unwrap();
        assert!(!isolated_root(&home, &normal));
        assert!(!isolated_root(&home, &root));
        std::fs::create_dir(&root).unwrap();
        assert!(isolated_root(&home, &root));
        std::fs::remove_dir(&root).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&normal, &root).unwrap();
            assert!(!isolated_root(&home, &root));
            std::fs::remove_file(&root).unwrap();
        }
        std::fs::remove_dir(&normal).unwrap();
        std::fs::remove_dir(&home).unwrap();
    }
}
