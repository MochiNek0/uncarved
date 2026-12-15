// 右栏 Markdown 预览里网上的图片（README 的 logo、徽章）：窗口的 CSP 只许显示本地图片（对话里模型给的网址图片不加载），
// 预览时由这里代为下载，交给前端做成 blob: 网址。只在预览里用，对话不经过这里。
//
// - 只认 http、https；连接 5 秒、整个下载 15 秒超时；最大 MAX_BYTES，超过的不要；
// - 只收 PNG、JPEG、GIF、WebP、SVG（看内容，不信 Content-Type：出错时网站常给一张 HTML 页面）；
// - 下载的放进缓存（应用的缓存目录下的 remote-images，文件名是网址的哈希），TTL 之内再用不再下；
//   过期的在用到时、以及每次启动时（后台）删掉

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use tauri::{AppHandle, Manager};

/// 一张图片最大 5 MB
const MAX_BYTES: usize = 5 * 1024 * 1024;
/// 缓存 7 天
const TTL: Duration = Duration::from_secs(7 * 24 * 3600);

fn cache_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_cache_dir().ok().map(|d| d.join("remote-images"))
}

/// 网址的 FNV-1a 64 位哈希：做缓存的文件名（跨版本稳定，不像 DefaultHasher）
pub(crate) fn key(url: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in url.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

fn expired(path: &Path, now: SystemTime) -> bool {
    let modified = fs::metadata(path).and_then(|m| m.modified());
    modified.map_or(true, |t| now.duration_since(t).is_ok_and(|age| age > TTL))
}

/// 删掉缓存里过期的
pub fn purge(dir: &Path) {
    let now = SystemTime::now();
    let Ok(entries) = fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        if expired(&e.path(), now) {
            let _ = fs::remove_file(e.path());
        }
    }
}

/// 启动时在后台清一次过期的
pub fn purge_in_background(app: &AppHandle) {
    if let Some(dir) = cache_dir(app) {
        std::thread::spawn(move || purge(&dir));
    }
}

/// 是不是能显示的图片：PNG、JPEG、GIF、WebP 看文件头，SVG 看开头有没有 <svg（前面可以有 <?xml、注释）
fn is_image(b: &[u8]) -> bool {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") || b.starts_with(b"\xff\xd8\xff") || b.starts_with(b"GIF8") || (b.len() >= 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP") {
        return true;
    }
    let head = String::from_utf8_lossy(&b[..b.len().min(1024)]).to_lowercase();
    head.trim_start().starts_with('<') && head.contains("<svg")
}

async fn download(url: &str) -> Result<Vec<u8>, String> {
    // reqwest 和更新的插件共用（rustls 不带默认的加密实现，同 tauri-plugin-updater 装 ring 的）
    // ring 的 default_provider 标了过时（不带后量子算法），tauri-plugin-updater 装的也是它：同一个，不另带一套
    #[allow(deprecated)]
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .user_agent("jade-desktop")
        .build()
        .map_err(|e| e.to_string())?;
    let mut res = client.get(url).send().await.map_err(|e| format!("cannot download {url}: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("cannot download {url}: {}", res.status()));
    }
    let too_large = || format!("{url} is larger than {} MB", MAX_BYTES / 1024 / 1024);
    if res.content_length().is_some_and(|n| n > MAX_BYTES as u64) {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| format!("cannot download {url}: {e}"))? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > MAX_BYTES {
            return Err(too_large());
        }
    }
    if !is_image(&bytes) {
        return Err(format!("{url} is not a PNG, JPEG, GIF, WebP or SVG image"));
    }
    Ok(bytes)
}

/// 取一张网上的图片：缓存里有、没过期就用缓存的，不然下载、存进缓存
#[tauri::command]
pub async fn fetch_image(app: AppHandle, url: String) -> Result<tauri::ipc::Response, String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(format!("{url} is not an http or https address"));
    }
    let file = cache_dir(&app).map(|d| d.join(key(&url)));
    if let Some(f) = &file {
        if !expired(f, SystemTime::now()) {
            if let Ok(bytes) = fs::read(f) {
                return Ok(tauri::ipc::Response::new(bytes));
            }
        }
        let _ = fs::remove_file(f);
    }
    let bytes = download(&url).await?;
    // 存不下也照常显示；先写到临时文件再改名，同时取同一张时不会读到写了一半的
    if let Some(f) = &file {
        if let Some(dir) = f.parent() {
            let _ = fs::create_dir_all(dir);
            let tmp = f.with_extension(format!("{}.tmp", std::process::id()));
            if fs::write(&tmp, &bytes).is_ok() && fs::rename(&tmp, f).is_err() {
                let _ = fs::remove_file(&tmp);
            }
        }
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_images_are_kept() {
        assert!(is_image(b"\x89PNG\r\n\x1a\nrest"));
        assert!(is_image(b"\xff\xd8\xff\xe0"));
        assert!(is_image(b"GIF89a"));
        assert!(is_image(b"RIFF\0\0\0\0WEBPVP8 "));
        assert!(is_image(b"<?xml version=\"1.0\"?>\n<!-- logo -->\n<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"));
        assert!(!is_image(b"<!DOCTYPE html><html><body>Not found</body></html>"));
        assert!(!is_image(b"{\"error\":1}"));
    }

    #[test]
    fn the_cache_key_is_stable() {
        assert_eq!(key("https://example.com/a.svg"), key("https://example.com/a.svg"));
        assert_ne!(key("https://example.com/a.svg"), key("https://example.com/b.svg"));
        assert_eq!(key("").len(), 16);
    }

    #[test]
    fn expired_files_are_purged() {
        let dir = std::env::temp_dir().join(format!("jade-remote-images-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old");
        let new = dir.join("new");
        fs::write(&old, b"x").unwrap();
        fs::write(&new, b"x").unwrap();
        let f = fs::File::options().write(true).open(&old).unwrap();
        f.set_modified(SystemTime::now() - TTL - Duration::from_secs(60)).unwrap();
        drop(f);
        purge(&dir);
        assert!(!old.exists());
        assert!(new.exists());
        fs::remove_dir_all(&dir).unwrap();
    }
}
