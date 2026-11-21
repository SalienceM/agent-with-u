//! 本机副本的显式删除：校验相对路径、类型和重定向后，才操作绑定根目录内的对象。
use std::fs;
use std::path::{Component, Path};

fn reject_redirect(path: &Path) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let reparse = {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let reparse = false;
    if meta.file_type().is_symlink() || reparse {
        return Err("路径含符号链接或目录重定向，不能删除".into());
    }
    Ok(meta)
}

pub fn delete_entry(dir: &Path, relative: &str, directory: bool) -> Result<(), String> {
    if relative.is_empty() || relative.contains('\\') || relative.contains(':')
        || relative.chars().any(|c| c.is_control())
        || relative.split('/').any(|p| p.is_empty() || p == "." || p == ".." || p.eq_ignore_ascii_case(".git") || p.ends_with([' ', '.']))
        || Path::new(relative).components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("非法删除路径或 Git 元数据路径".into());
    }
    if !dir.is_absolute() { return Err("本机副本必须是绝对目录".into()); }
    let mut root_path = std::path::PathBuf::new();
    for part in dir.components() {
        root_path.push(part);
        if matches!(part, Component::Normal(_)) { reject_redirect(&root_path)?; }
        if matches!(part, Component::ParentDir) { return Err("副本路径不能包含 ..".into()); }
    }
    let root = fs::canonicalize(dir).map_err(|e| e.to_string())?;
    if !root.is_dir() { return Err("副本根目录无效".into()); }
    let mut target = root.clone();
    for part in relative.split('/') { target.push(part); reject_redirect(&target)?; }
    let canonical = fs::canonicalize(&target).map_err(|e| e.to_string())?;
    if canonical == root || !canonical.starts_with(&root) { return Err("删除目标越过副本目录".into()); }
    let meta = reject_redirect(&target)?;
    if meta.is_dir() != directory || (!directory && !meta.is_file()) {
        return Err("条目类型已变化，请刷新后重试".into());
    }
    if directory { fs::remove_dir_all(&target) } else { fs::remove_file(&target) }.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let id = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let root = std::env::temp_dir().join(format!("awu-local-delete-{}-{id}", std::process::id()));
            fs::create_dir(&root).unwrap(); Self(root)
        }
    }
    impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
    #[test]
    fn deletes_selected_file_or_directory_only() {
        let f = Fixture::new();
        fs::create_dir(f.0.join("dir")).unwrap();
        fs::write(f.0.join("dir/.hidden"), b"inside").unwrap();
        fs::write(f.0.join("keep"), b"keep").unwrap();
        assert!(delete_entry(&f.0, "dir", false).is_err());
        delete_entry(&f.0, "dir", true).unwrap();
        assert!(f.0.join("keep").exists());
        delete_entry(&f.0, "keep", false).unwrap();
        assert!(f.0.exists());
        assert!(delete_entry(&f.0, "keep", false).is_err());
    }
    #[test]
    fn refuses_root_traversal_git_and_platform_paths() {
        let f = Fixture::new();
        for path in ["", ".", "../outside", "/absolute", "C:/outside", "dir\\file", ".git/config", "nested/.GIT", "dir/../file", "file."] {
            assert!(delete_entry(&f.0, path, true).is_err(), "{path}");
        }
        assert!(f.0.exists());
    }
    #[test]
    fn refuses_link_to_another_directory() {
        let f = Fixture::new();
        fs::create_dir(f.0.join("outside")).unwrap();
        fs::write(f.0.join("outside/keep"), b"keep").unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(f.0.join("outside"), f.0.join("link")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(f.0.join("outside"), f.0.join("link")).unwrap();
        assert!(delete_entry(&f.0, "link/keep", false).is_err());
        assert!(delete_entry(&f.0, "link", true).is_err());
        assert!(f.0.join("outside/keep").exists());
    }
    #[test]
    fn deleting_directory_does_not_follow_nested_links() {
        let f = Fixture::new();
        let other = Fixture::new();
        fs::write(other.0.join("keep"), b"keep").unwrap();
        fs::create_dir(f.0.join("selected")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&other.0, f.0.join("selected/link")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other.0, f.0.join("selected/link")).unwrap();
        delete_entry(&f.0, "selected", true).unwrap();
        assert!(!f.0.join("selected").exists());
        assert_eq!(fs::read(other.0.join("keep")).unwrap(), b"keep");
    }
}
