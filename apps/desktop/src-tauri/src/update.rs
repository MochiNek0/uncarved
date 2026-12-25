// 桌面版自己的更新（tauri-plugin-updater）：窗口里的 src/updates.ts 照旧查 GitHub 上最新的 desktop-v* 发布，
// 查到了交给这里，从那个发布下载 latest.json 和对应这个系统的安装包，用 tauri.conf.json 里的公钥验签名。
// 下载完先放着：窗口里点"重启并更新"马上装、重启；没点的话窗口关掉时装（Windows 上 NSIS 被动安装，不重启）。
// 发布有正式版也有预发布，GitHub 的 releases/latest 指的是 jade 的发布，所以端点每次按版本拼（desktop-release.yml 传 latest.json）

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

/// 发布的下载地址，后面接版本号（同 src/updates.ts 的 REPO、TAG_PREFIX）
const RELEASE_DOWNLOAD: &str = "https://github.com/MochiNek0/uncarved/releases/download/desktop-v";

/// 下载进度隔这么久报一次：一块数据报一次的话几十 MB 就是几千条消息
const PROGRESS_EVERY: Duration = Duration::from_millis(100);

/// 下载好、验过签名的更新，等着装
#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Vec<u8>)>>);

#[derive(Clone, Serialize)]
pub struct DownloadProgress {
    downloaded: u64,
    total: Option<u64>,
}

/// 版本号只能是 1.2.3、1.2.3-beta.1 这样的：它要拼进网址
fn valid_version(v: &str) -> bool {
    v.len() <= 64 && semver::Version::parse(v).is_ok()
}

fn endpoint(version: &str) -> Result<Url, String> {
    if !valid_version(version) {
        return Err(format!("not a version: {version}"));
    }
    Url::parse(&format!("{RELEASE_DOWNLOAD}{version}/latest.json")).map_err(|e| e.to_string())
}

/// 下载 version 这个桌面版、验签名，放着等装。已经下好同一个版本时什么都不做
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    pending: State<'_, Pending>,
    version: String,
    on_progress: Channel<DownloadProgress>,
) -> Result<(), String> {
    if pending
        .0
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|(u, _)| u.version == version)
    {
        return Ok(());
    }
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint(&version)?])
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("cannot check desktop {version}: {e}"))?
        .ok_or_else(|| format!("desktop {version} is not newer than this one"))?;
    let mut downloaded = 0u64;
    let mut told: Option<Instant> = None;
    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                if total == Some(downloaded) || told.is_none_or(|t| t.elapsed() >= PROGRESS_EVERY) {
                    told = Some(Instant::now());
                    let _ = on_progress.send(DownloadProgress { downloaded, total });
                }
            },
            || {},
        )
        .await
        .map_err(|e| format!("cannot download desktop {version}: {e}"))?;
    *pending.0.lock().unwrap() = Some((update, bytes));
    Ok(())
}

/// 已经下载好、验过签名的版本；重开设置也能显示“立即重启”
#[tauri::command]
pub fn update_pending(pending: State<'_, Pending>) -> Option<String> {
    pending
        .0
        .lock()
        .unwrap()
        .as_ref()
        .map(|(u, _)| u.version.clone())
}

/// 装下载好的更新并重启。Windows 上安装包接手、这个进程马上退出；别的系统装好后重启。
/// 停 jade 最多要等 STOP_GRACE、装包也要时间：不在主线程上做（同步的命令跑在主线程，窗口会卡住）
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    let installer = app.clone();
    tauri::async_runtime::spawn_blocking(move || install_now(&installer))
        .await
        .map_err(|e| e.to_string())??;
    // 重启回到主线程上做
    let restarter = app.clone();
    app.run_on_main_thread(move || restarter.restart()).map_err(|e| e.to_string())
}

/// 停 jade、装更新；装好了返回 Ok，由调用的那边重启（Windows 上 install 自己就退出了，到不了那里）
fn install_now(app: &AppHandle) -> Result<(), String> {
    let pending = app.state::<Pending>();
    let (update, bytes) = pending
        .0
        .lock()
        .unwrap()
        .take()
        .ok_or("no update has been downloaded")?;
    let version = update.version.clone();
    // Windows 上 install 启动安装包后直接 exit(0)，不经过 RunEvent::Exit：只能先让 jade 关好会话
    // 别的系统装好才停，装不上时 jade 照常在跑
    #[cfg(windows)]
    {
        crate::stop_jades(app);
    }
    if let Err(e) = update.install(&bytes) {
        // 安装失败别丢掉已经验签的包，用户可以直接重试；Windows 上 jade --web 已被停掉：回到启动页说原因，从那里重新启动
        *pending.0.lock().unwrap() = Some((update, bytes));
        let why = format!("cannot install desktop {version}: {e}");
        #[cfg(windows)]
        crate::recover_after_failed_update(app, &why);
        return Err(why);
    }
    #[cfg(not(windows))]
    {
        crate::stop_jades(app);
    }
    Ok(())
}

/// 窗口关掉时：下载好了还没装的这时装，装完不重启
pub fn install_on_exit(pending: &Pending) {
    let Some((update, bytes)) = pending.0.lock().unwrap().take() else {
        return;
    };
    let _ = update.restart_after_install(false).install(&bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_is_the_release_of_that_version() {
        assert_eq!(
            endpoint("0.2.0").unwrap().as_str(),
            "https://github.com/MochiNek0/uncarved/releases/download/desktop-v0.2.0/latest.json"
        );
        assert_eq!(endpoint("0.2.0-beta.1").unwrap().as_str(), "https://github.com/MochiNek0/uncarved/releases/download/desktop-v0.2.0-beta.1/latest.json");
        for bad in [
            "",
            "v1.0.0",
            "1.0.0/../../x",
            "1.0.0?x=1",
            "1.0.0#",
            "1.0 .0",
            "1...",
            "1-",
        ] {
            assert!(endpoint(bad).is_err(), "{bad}");
        }
    }
}
