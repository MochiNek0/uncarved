// 桌面版的外壳：窗口，加上一根到 `jade --desktop` 的管道（docs/design/desktop.md 第 2 节）。
//
// 这里只管进程：找到 jade、按工作区起一个 `jade --desktop`、把它 stdout 的每一行原样交给前端、把前端给的行写进它的 stdin、
// stderr 记进日志。JSON-RPC 全在前端（TypeScript，复用 @uncarved/jade-api/rpc 的 Rpc），这里不解析协议。

use std::collections::{HashMap, VecDeque};
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, State};

/// 关掉 stdin 之后等 jade 自己退出这么久，过了就结束它
const STOP_GRACE: Duration = Duration::from_secs(5);
/// jade 退出时带给前端的 stderr 末尾行数：启动就失败时要告诉用户为什么
const STDERR_TAIL: usize = 20;

/// 给前端的：jade 的一行输出，或者它退出了
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum JadeEvent {
    Line { line: String },
    Exit { code: Option<i32>, stderr: String },
}

struct Proc {
    /// 关掉（None）就是让 jade 退出：stdin 关闭 = 外壳没了（desktop.md 2.1）
    stdin: Option<ChildStdin>,
    child: Child,
}

#[derive(Default)]
struct Procs {
    next: Mutex<u32>,
    map: Arc<Mutex<HashMap<u32, Proc>>>,
}

/// 在 path（PATH 的格式）里找一个程序。Windows 上 npm 装的是 jade.cmd，不带扩展名的那个是给 sh 用的，跳过
fn find(name: &str, path: &OsStr) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.components().count() > 1 || p.is_absolute() {
        return p.is_file().then(|| p.to_path_buf());
    }
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT".into())
            .split(';')
            .filter(|e| !e.is_empty())
            .map(|e| e.to_ascii_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(path) {
        for ext in &exts {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 找 jade、起 jade 用的 PATH，第一次用时算好。Windows 上就是进程自己的。macOS、Linux 上从 Finder、Dock、桌面启动器打开的程序
/// 只有系统默认的 PATH（/usr/bin:/bin:/usr/sbin:/sbin），npm 全局装的 jade（/opt/homebrew/bin、~/.nvm/...）和它第一行要的 node
/// 都不在里面：先问用户的登录 shell 要它的 PATH，再接上进程自己的，最后补几个常见的安装位置
fn search_path() -> &'static OsString {
    static PATH: OnceLock<OsString> = OnceLock::new();
    PATH.get_or_init(|| {
        let own = std::env::var_os("PATH").unwrap_or_default();
        if cfg!(windows) {
            return own;
        }
        let home = std::env::var_os("HOME").map(PathBuf::from);
        merge_paths(login_shell_path(), &own, home.as_deref())
    })
}

/// 常见的、登录 shell 可能没给的安装位置（只留存在的）
const FALLBACK_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin"];
const FALLBACK_HOME_DIRS: &[&str] = &[".volta/bin", ".bun/bin", ".local/bin", ".npm-global/bin", "Library/pnpm", ".local/share/pnpm"];

/// 登录 shell 的 PATH、进程自己的 PATH、存在的常见位置，按这个顺序去掉重复的
fn merge_paths(shell: Option<OsString>, own: &OsStr, home: Option<&Path>) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut add = |d: PathBuf| {
        if !d.as_os_str().is_empty() && !dirs.contains(&d) {
            dirs.push(d);
        }
    };
    if let Some(s) = &shell {
        std::env::split_paths(s).for_each(&mut add);
    }
    std::env::split_paths(own).for_each(&mut add);
    let fallbacks = FALLBACK_DIRS
        .iter()
        .map(PathBuf::from)
        .chain(home.into_iter().flat_map(|h| FALLBACK_HOME_DIRS.iter().map(move |d| h.join(d))));
    for d in fallbacks {
        if d.is_dir() {
            add(d);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| own.to_os_string())
}

/// 登录 shell 的输出里标记后面那一行就是 PATH：rc 文件自己也可能往 stdout 打东西
#[cfg_attr(not(unix), allow(dead_code))]
const PATH_MARK: &str = "__JADE_DESKTOP_PATH__";
/// shell 的 rc 文件慢或者卡住时最多等这么久
#[cfg_attr(not(unix), allow(dead_code))]
const SHELL_TIMEOUT: Duration = Duration::from_secs(5);

/// 以交互的登录 shell（读 .zprofile、.zshrc、.bash_profile 这些，nvm、Homebrew 的设置在里面）跑一次 printenv PATH。
/// 用 printenv 不用 $PATH：fish 的 "$PATH" 是空格分开的列表
#[cfg(unix)]
fn login_shell_path() -> Option<OsString> {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/sh" }.into());
    let mut child = Command::new(&shell)
        .args(["-ilc", &format!("echo {PATH_MARK}; printenv PATH")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut out = Vec::new();
        let _ = std::io::Read::read_to_end(&mut stdout, &mut out);
        out
    });
    let deadline = std::time::Instant::now() + SHELL_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    let out = reader.join().ok()?;
    shell_path_from(&String::from_utf8_lossy(&out)).map(OsString::from)
}

#[cfg(not(unix))]
fn login_shell_path() -> Option<OsString> {
    None
}

/// shell 输出里标记之后的第一行
#[cfg_attr(not(unix), allow(dead_code))]
fn shell_path_from(out: &str) -> Option<&str> {
    let mut lines = out.lines().skip_while(|l| l.trim() != PATH_MARK);
    lines.next()?;
    lines.next().map(str::trim).filter(|p| !p.is_empty())
}

/// 要执行的 jade：环境变量 JADE_DESKTOP_JADE 给的命令（开发时用仓库里的，例如 "bun C:/src/uncarved/apps/jade/bin/jade.js"，按空白分开），
/// 否则是 PATH 里的 jade（desktop.md 2.3）
fn jade_command() -> Result<(PathBuf, Vec<String>), String> {
    if let Ok(cmd) = std::env::var("JADE_DESKTOP_JADE") {
        let mut parts = cmd.split_whitespace().map(String::from);
        let program = parts.next().ok_or("JADE_DESKTOP_JADE is empty")?;
        let found = find(&program, search_path()).ok_or_else(|| format!("cannot find {program} (from JADE_DESKTOP_JADE)"))?;
        return Ok((found, parts.collect()));
    }
    find("jade", search_path())
        .map(|p| (p, Vec::new()))
        .ok_or_else(|| "jade is not installed, or not on PATH. Install it with: npm install -g @uncarved/jade".into())
}

fn log_file(app: &AppHandle) -> Option<fs::File> {
    let dir = app.path().app_log_dir().ok()?;
    fs::create_dir_all(&dir).ok()?;
    OpenOptions::new().create(true).append(true).open(dir.join("jade.log")).ok()
}

/// 在 cwd 里起一个 `jade --desktop`，返回它的编号。它的每一行输出、退出都经 on_event 交给前端
#[tauri::command]
fn jade_start(app: AppHandle, procs: State<'_, Procs>, cwd: String, on_event: Channel<JadeEvent>) -> Result<u32, String> {
    let (program, args) = jade_command()?;
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .arg("--desktop")
        .current_dir(&cwd)
        // jade 第一行是 #!/usr/bin/env node：node 也要从这个 PATH 里找
        .env("PATH", search_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 不要为 jade 弹一个控制台窗口
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start {}: {e}", program.display()))?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let stdin = child.stdin.take();

    let id = {
        let mut next = procs.next.lock().unwrap();
        *next += 1;
        *next
    };
    procs.map.lock().unwrap().insert(id, Proc { stdin, child });

    // stderr：记进日志，留着最后几行
    let tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let err_tail = tail.clone();
    let mut log = log_file(&app);
    let err_thread = thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut buf = Vec::new();
        while reader.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
            let line = String::from_utf8_lossy(&buf).trim_end().to_string();
            buf.clear();
            if let Some(f) = log.as_mut() {
                let _ = writeln!(f, "[jade {id}] {line}");
            }
            let mut t = err_tail.lock().unwrap();
            t.push_back(line);
            if t.len() > STDERR_TAIL {
                t.pop_front();
            }
        }
    });

    // stdout：一行一条协议消息，原样交给前端；读完（jade 退出）时报告退出码
    let map = procs.map.clone();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        while reader.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
            let line = String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n']).to_string();
            buf.clear();
            if !line.is_empty() && on_event.send(JadeEvent::Line { line }).is_err() {
                break;
            }
        }
        let _ = err_thread.join();
        let proc = map.lock().unwrap().remove(&id);
        let code = proc.and_then(|mut p| p.child.wait().ok()).and_then(|s| s.code());
        let stderr = tail.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");
        let _ = on_event.send(JadeEvent::Exit { code, stderr });
    });
    Ok(id)
}

/// 写一行给 jade（line 已经带着换行）
#[tauri::command]
fn jade_send(procs: State<'_, Procs>, id: u32, line: String) -> Result<(), String> {
    let mut map = procs.map.lock().unwrap();
    let stdin = map.get_mut(&id).and_then(|p| p.stdin.as_mut()).ok_or("jade is not running")?;
    stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
}

/// 让 jade 退出：关掉它的 stdin（它会关好全部会话），过一会儿还在就结束它
#[tauri::command]
fn jade_stop(procs: State<'_, Procs>, id: u32) {
    stop(&procs.map, id);
}

fn stop(map: &Arc<Mutex<HashMap<u32, Proc>>>, id: u32) {
    if let Some(p) = map.lock().unwrap().get_mut(&id) {
        p.stdin = None;
    } else {
        return;
    }
    let map = map.clone();
    thread::spawn(move || {
        thread::sleep(STOP_GRACE);
        if let Some(p) = map.lock().unwrap().get_mut(&id) {
            let _ = p.child.kill();
        }
    });
}

/// 命令行上给的文件夹（jade-desktop <文件夹>）：打开时直接打开它
#[tauri::command]
fn initial_folder() -> Option<String> {
    std::env::args().nth(1).filter(|a| !a.starts_with('-') && Path::new(a).is_dir())
}

/// 用"默认程序打开"会执行它的文件类型（Windows 上 .js、.vbs 也是脚本宿主执行的）：只在文件夹里选中它
const RUNS_CODE: &[&str] = &[
    "exe", "com", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msi", "msp", "lnk", "scr", "hta", "cpl", "reg", "jar", "url", "pif",
    "application", "appref-ms", "gadget", "msc", "app", "command", "tool", "workflow", "desktop", "sh",
];

fn runs_code(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| RUNS_CODE.contains(&e.to_ascii_lowercase().as_str()))
}

/// diff 审阅的"用默认程序打开"（desktop.md 5.5）：path 是工作区里的相对路径（也可能是绝对的）。会执行代码的文件只在文件夹里选中
#[tauri::command]
fn open_file(cwd: String, path: String) -> Result<(), String> {
    let full = Path::new(&cwd).join(&path);
    if !full.exists() {
        return Err(format!("{path} does not exist"));
    }
    let reveal = runs_code(&full);
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("explorer.exe");
        // explorer 只认反斜杠
        let p = full.to_string_lossy().replace('/', "\\");
        if reveal {
            c.arg(format!("/select,{p}"));
        } else {
            c.arg(p);
        }
        c
    } else if cfg!(target_os = "macos") {
        let mut c = Command::new("open");
        if reveal {
            c.arg("-R");
        }
        c.arg(&full);
        c
    } else {
        let mut c = Command::new("xdg-open");
        c.arg(if reveal { full.parent().unwrap_or(&full) } else { &full });
        c
    };
    // explorer 的退出码不可靠（成功也常是 1），不看
    cmd.spawn().map(|_| ()).map_err(|e| format!("cannot open {path}: {e}"))
}

/// 桌面版的发布页：更新提示的"下载"只打开这下面的网址（src/updates.ts 的 RELEASES_PAGE）
const RELEASES_PAGE: &str = "https://github.com/MochiNek0/uncarved/releases/";

fn is_release_url(url: &str) -> bool {
    url.strip_prefix(RELEASES_PAGE)
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || "-._/".contains(c)) && !rest.contains(".."))
}

/// 用默认浏览器打开桌面版的下载页
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !is_release_url(&url) {
        return Err(format!("not a release page: {url}"));
    }
    let mut cmd = if cfg!(windows) {
        // explorer 收到网址就交给默认浏览器
        let mut c = Command::new("explorer.exe");
        c.arg(&url);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = Command::new("open");
        c.arg(&url);
        c
    } else {
        let mut c = Command::new("xdg-open");
        c.arg(&url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("cannot open {url}: {e}"))
}

/// 附件的图片最大这么大：再大的模型一般也不收，读进窗口还占内存
const MAX_IMAGE: u64 = 20 * 1024 * 1024;

/// 图片的 mediaType（session/submit 的 images 只收这几种，desktop.md 第 13 节）
fn image_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// 读一张图片当附件（选的、拖进来的）：原样的字节，不经 JSON。只读这几种图片
#[tauri::command]
fn read_image(path: String) -> Result<tauri::ipc::Response, String> {
    let p = Path::new(&path);
    image_type(p).ok_or_else(|| format!("{path} is not a PNG, JPEG, GIF or WebP image"))?;
    let size = fs::metadata(p).map_err(|e| format!("cannot read {path}: {e}"))?.len();
    if size > MAX_IMAGE {
        return Err(format!("{path} is larger than {} MB", MAX_IMAGE / 1024 / 1024));
    }
    fs::read(p).map(tauri::ipc::Response::new).map_err(|e| format!("cannot read {path}: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 登录 shell 可能要一两秒：先在后台算好，第一个 jade 起的时候多半已经有了
    thread::spawn(|| {
        search_path();
    });
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Procs::default())
        .invoke_handler(tauri::generate_handler![jade_start, jade_send, jade_stop, initial_folder, open_file, open_url, read_image])
        // 窗口先不显示（tauri.conf.json 的 visible: false），页面加载完再显示：WebView 准备好之前不出现一块白的，
        // 一出现就是 index.html 里的启动画面
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = webview.window().show();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the jade desktop app");
    app.run(|app, event| {
        // 窗口关了：让每个 jade 关好它的会话再退出（会话之后还能恢复）
        if let RunEvent::Exit = event {
            let procs = app.state::<Procs>();
            let ids: Vec<u32> = procs.map.lock().unwrap().keys().copied().collect();
            for id in &ids {
                if let Some(p) = procs.map.lock().unwrap().get_mut(id) {
                    p.stdin = None;
                }
            }
            // 等一会儿，不等太久
            for _ in 0..50 {
                if procs.map.lock().unwrap().is_empty() {
                    break;
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_program_on_path_and_takes_paths_as_they_are() {
        let exe = std::env::current_exe().unwrap();
        let path = std::env::var_os("PATH").unwrap();
        assert_eq!(find(exe.to_str().unwrap(), &path), Some(exe.clone()));
        assert_eq!(find("surely-no-such-program-here", &path), None);
        // cargo 一定在 PATH 里，也在算出来的 PATH 里
        assert!(find("cargo", &path).is_some());
        assert!(find("cargo", search_path()).is_some());
    }

    #[test]
    fn the_path_comes_after_the_mark_in_the_shell_output() {
        let out = format!("Welcome!\nnvm: using node 22\n{PATH_MARK}\n/home/a/.nvm/bin:/usr/bin\n");
        assert_eq!(shell_path_from(&out), Some("/home/a/.nvm/bin:/usr/bin"));
        assert_eq!(shell_path_from("/usr/bin\n"), None);
        assert_eq!(shell_path_from(&format!("{PATH_MARK}\n\n")), None);
    }

    #[test]
    fn the_shell_path_comes_first_without_duplicates() {
        let a = std::env::temp_dir().join("jade-desktop-path-a");
        let b = std::env::temp_dir().join("jade-desktop-path-b");
        let shell = std::env::join_paths([&a, &b]).unwrap();
        let own = std::env::join_paths([&b, &a]).unwrap();
        let merged: Vec<PathBuf> = std::env::split_paths(&merge_paths(Some(shell), &own, None)).collect();
        assert_eq!(&merged[..2], &[a.clone(), b.clone()]);
        assert_eq!(merged.iter().filter(|d| **d == a).count(), 1);
        // 没有登录 shell 的 PATH 时就是进程自己的
        let merged: Vec<PathBuf> = std::env::split_paths(&merge_paths(None, &own, None)).collect();
        assert_eq!(&merged[..2], &[b, a]);
    }

    #[test]
    fn files_that_would_run_are_only_shown_in_their_folder() {
        assert!(runs_code(Path::new("build.BAT")));
        assert!(runs_code(Path::new("src/tool.js")));
        assert!(!runs_code(Path::new("src/tool.ts")));
        assert!(!runs_code(Path::new("README")));
    }

    #[test]
    fn only_release_pages_are_opened() {
        assert!(is_release_url("https://github.com/MochiNek0/uncarved/releases/tag/desktop-v0.1.1"));
        assert!(!is_release_url("https://github.com/MochiNek0/uncarved/releases/"));
        assert!(!is_release_url("https://example.com/MochiNek0/uncarved/releases/tag/x"));
        assert!(!is_release_url("https://github.com/MochiNek0/uncarved/releases/tag/x y"));
        assert!(!is_release_url("https://github.com/MochiNek0/uncarved/releases/../../evil"));
        assert!(open_url("file:///etc/passwd".into()).is_err());
    }

    #[test]
    fn only_the_four_image_types_are_read() {
        assert_eq!(image_type(Path::new("a/shot.PNG")), Some("image/png"));
        assert_eq!(image_type(Path::new("photo.jpeg")), Some("image/jpeg"));
        assert_eq!(image_type(Path::new("icon.svg")), None);
        assert!(read_image("notes.txt".into()).is_err());
    }
}
