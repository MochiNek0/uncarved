// 命令清单：有了它，每个命令都要 capability 放行才能调用（tauri 为每个命令生成 allow-<命令> 的权限）。
// 本地的启动页只用 capabilities/default.json 里的那几个；jade --web 的网页（远程网址）的那份在运行时加（lib.rs 的 WEB_PERMISSIONS）
const COMMANDS: &[&str] = &[
    "jade_status",
    "jade_install",
    "web_start",
    "open_url",
    "open_link",
    "fetch_image",
    "preview_root",
    "term_shells",
    "term_start",
    "term_write",
    "term_resize",
    "term_stop",
    "update_download",
    "update_pending",
    "update_install",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))).expect("failed to run the tauri build script")
}
