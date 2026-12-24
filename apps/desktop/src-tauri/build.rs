// 命令清单：有了它，每个命令都要 capability 放行才能调用（tauri 为每个命令生成 allow-<命令> 的权限）。
// 本地的启动页只用 capabilities/default.json 里的那几个；jade --web 的网页（远程网址）的那份在运行时加（lib.rs 的 WEB_PERMISSIONS）
const COMMANDS: &[&str] = &[
    "jade_status",
    "jade_install",
    "web_start",
    "web_restart",
    "remember_prefs",
    "remembered_prefs",
    "open_url",
    "open_link",
    "update_download",
    "update_pending",
    "update_install",
    "watch_key",
    "screen_note",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))).expect("failed to run the tauri build script")
}
