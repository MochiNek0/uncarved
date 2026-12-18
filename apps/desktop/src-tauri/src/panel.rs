// 留给 HTML 预览的服务（preview.rs）用的路径检查。右栏的终端已经搬进 jade --web（apps/jade/plugins/webui/terminal.ts，node-pty），
// 这里不再起伪终端，也不再有 term_* 命令（docs/design/web.md 4.6、第 9 节第 7 步）。

use std::fs;
use std::path::{Component, Path, PathBuf};

/// rel 是工作区里的相对路径（"/" 分隔，"" 是工作区本身）：拼出完整路径，不在工作区里的不给
pub(crate) fn inside(cwd: &str, rel: &str) -> Result<PathBuf, String> {
    let r = Path::new(rel);
    if r.components().any(|c| !matches!(c, Component::Normal(_) | Component::CurDir)) {
        return Err(format!("{rel} is not a path inside the folder"));
    }
    let root = fs::canonicalize(cwd).map_err(|e| format!("cannot open {cwd}: {e}"))?;
    let full = fs::canonicalize(Path::new(cwd).join(r)).map_err(|e| format!("cannot open {rel}: {e}"))?;
    if !full.starts_with(&root) {
        return Err(format!("{rel} is outside the folder"));
    }
    Ok(full)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_paths_inside_the_folder_are_opened() {
        let dir = std::env::temp_dir().join(format!("jade-panel-{}", std::process::id()));
        fs::create_dir_all(dir.join("a")).unwrap();
        fs::write(dir.join("a").join("b.txt"), "hi").unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        assert!(inside(&cwd, "a/b.txt").is_ok());
        assert!(inside(&cwd, "").is_ok());
        assert!(inside(&cwd, "../x").is_err());
        assert!(inside(&cwd, "a/../../x").is_err());
        let abs = dir.join("a").to_string_lossy().into_owned();
        assert!(inside(&cwd, &abs).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }
}
