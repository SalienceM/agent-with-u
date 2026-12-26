//! 在原来的 Tauri 源内提供一次完整编译的开发版资源。入口 HTML、正式版和
//! 其他窗口仍由内置资源提供，开发目录不映射到 WebView。
use std::{borrow::Cow, collections::HashMap, sync::RwLock};
use tauri::{
    utils::assets::{AssetKey, AssetsIter, CspHash},
    App, Assets, Runtime,
};

const PREFIX: &str = "/__awu_trial/";

struct Bundle {
    revision: String,
    files: HashMap<String, Vec<u8>>,
}

static CURRENT: RwLock<Option<Bundle>> = RwLock::new(None);

pub(crate) fn valid_path(path: &str) -> bool {
    let Some(file) = path.strip_prefix("assets/") else {
        return false;
    };
    file.len() <= 255
        && !file.starts_with('.')
        && !file.contains("..")
        && file
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        && matches!(
            file.rsplit_once('.').map(|(_, ext)| ext),
            Some("js" | "mjs" | "css")
        )
}

pub(crate) fn publish(revision: String, assets: HashMap<String, Vec<u8>>) -> Result<(), String> {
    if !uuid::Uuid::parse_str(&revision)
        .is_ok_and(|id| id.get_version_num() == 4 && id.to_string() == revision)
        || !assets
            .get("assets/main.js")
            .is_some_and(|entry| !entry.is_empty())
        || !assets.keys().all(|path| valid_path(path))
    {
        return Err("开发版资源不完整或路径无效".into());
    }
    *CURRENT.write().map_err(|_| "开发版资源不可用")? = Some(Bundle {
        revision,
        files: assets,
    });
    Ok(())
}

pub(crate) fn clear() {
    if let Ok(mut current) = CURRENT.write() {
        *current = None;
    }
}

struct DesktopAssets<R: Runtime>(Box<dyn Assets<R>>);

pub(crate) fn wrap<R: Runtime>(original: Box<dyn Assets<R>>) -> Box<dyn Assets<R>> {
    Box::new(DesktopAssets(original))
}

impl<R: Runtime> Assets<R> for DesktopAssets<R> {
    fn setup(&self, app: &App<R>) {
        self.0.setup(app);
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let Some(request) = key.as_ref().strip_prefix(PREFIX) else {
            return self.0.get(key);
        };
        // 只按已校验的键精确取值。Tauri 继续根据资源后缀处理模块和 Worker 的 MIME。
        let (revision, path) = request.split_once('/')?;
        let current = CURRENT.read().ok()?;
        let bundle = current.as_ref().filter(|b| b.revision == revision)?;
        Some(Cow::Owned(bundle.files.get(path)?.clone()))
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.0.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.0.csp_hashes(html_path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::utils::{
        assets::{phf, EmbeddedAssets},
        mime_type::MimeType,
    };

    #[test]
    fn only_accept_vite_files_under_assets() {
        for path in [
            "index.html",
            "/assets/main.js",
            "assets/index.html",
            "assets/../main.js",
            "assets/a/./main.js",
            "assets/a//main.js",
            "assets/%2e%2e/main.js",
            "assets/a\\b.js",
            "assets/a:main.js",
            "assets/main.js?x.js",
            "assets/.env.js",
        ] {
            assert!(!valid_path(path), "{path}");
        }
        assert!(!valid_path("assets/lazy/chunk-9_Z.js"));
        assert!(valid_path("assets/chunk-9_Z.js"));
        assert!(valid_path("assets/pdf.worker-abc.mjs"));
        assert!(valid_path("assets/app.css"));
    }

    #[test]
    fn tauri_recognizes_module_worker_and_styles() {
        for (file, body, mime) in [
            ("main.js", "export default 1", "text/javascript"),
            (
                "pdf.worker.mjs",
                "self.onmessage = () => {}",
                "text/javascript",
            ),
            ("main.css", "body { margin: 0; }", "text/css"),
        ] {
            let path = format!("{PREFIX}{}/assets/{file}", uuid::Uuid::new_v4());
            assert_eq!(MimeType::parse(body.as_bytes(), &path), mime);
        }
    }

    #[test]
    fn serves_only_active_revision_and_keeps_embedded_entry() {
        let embedded = EmbeddedAssets::new(
            phf::phf_map! { "/index.html" => b"original" },
            &[CspHash::Script("original")],
            phf::phf_map! {},
        );
        let provider = wrap::<tauri::Wry>(Box::new(embedded));
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let key = |rev: &str| AssetKey::from(format!("{PREFIX}{rev}/assets/main.js"));
        let files = HashMap::from([("assets/main.js".into(), b"export default 1".to_vec())]);
        assert!(publish("invalid".into(), files.clone()).is_err());
        publish(first.clone(), files.clone()).unwrap();
        assert_eq!(
            provider.get(&key(&first)).unwrap().as_ref(),
            b"export default 1"
        );
        assert!(provider.get(&key(&second)).is_none());
        assert!(provider.get(&AssetKey::from("assets/main.js")).is_none());
        assert!(publish(second.clone(), HashMap::new()).is_err());
        assert!(provider.get(&key(&first)).is_some());
        publish(second.clone(), files).unwrap();
        assert!(provider.get(&key(&first)).is_none());
        assert!(provider.get(&key(&second)).is_some());
        let html = AssetKey::from("index.html");
        assert_eq!(provider.iter().next().unwrap().0, "/index.html");
        assert_eq!(
            provider.csp_hashes(&html).next().unwrap().hash(),
            "original"
        );
        clear();
        assert!(provider.get(&key(&second)).is_none());
    }
}
