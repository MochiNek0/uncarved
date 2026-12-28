// 桌面版的外壳（docs/design/web.md 第 5 节）：窗口只显示 jade 自己提供的界面。
//
// 这里只管：找 jade、装 jade（启动页：本地的 index.html），起一个 `jade --web`、读到它的网址、给那个端口一份窄的权限
// （运行时加的 capability，只放行浏览器做不到的那几个命令），然后让窗口打开它。每个工作区的 `jade --desktop` 由 jade --web 起，
// 文件面板、图片、网上图片的缓存、"用默认程序打开"、终端（node-pty，web.md 4.6）和 HTML 预览（另一个端口的只读服务，4.7）也在 jade 那边。
// 窗口自己的标题栏按钮、选文件夹、拖进来的文件、桌面版的更新还在这里

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent};

mod hold;
mod update;

/// 关掉 stdin 之后等 jade 自己退出这么久，过了就结束它（严格大于 jade --web 的 STOP_MS + KILL_MS + server.close）
/// jade --web 最坏要 STOP_MS 3.5 s + KILL_MS 1.5 s + 0.5 s + server.close 1 s，之后还要拆掉插件，留出余量
const STOP_GRACE: Duration = Duration::from_secs(9);
/// jade 退出时带给启动页的 stderr 末尾行数：启动就失败时要告诉用户为什么
const STDERR_TAIL: usize = 20;

/// 给前端的：jade 的一行输出，或者它退出了
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum JadeEvent {
    Line { line: String },
    Exit { code: Option<i32>, stderr: String },
}

struct Proc {
    /// 给 jade 的 stdin 的行，由它自己的写线程写（写满了管道会卡住，不能在锁里、主线程上写）。
    /// 关掉（None）就是让 jade 退出：写线程写完排着的行后关掉 stdin，stdin 关闭 = 外壳没了（desktop.md 2.1）
    stdin: Option<mpsc::Sender<String>>,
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
    // 已经带着扩展名（node.exe）：先找它本身
    let lower = name.to_ascii_lowercase();
    let exts: Vec<String> = if cfg!(windows) && exts.iter().any(|e| lower.ends_with(e.as_str())) {
        std::iter::once(String::new()).chain(exts).collect()
    } else {
        exts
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

/// 找 jade、起 jade 用的 PATH，第一次用时算好（refresh_search_path 重算）
static SEARCH_PATH: RwLock<Option<OsString>> = RwLock::new(None);

/// 找 jade、起 jade 用的 PATH。Windows 上就是进程自己的。macOS、Linux 上从 Finder、Dock、桌面启动器打开的程序
/// 只有系统默认的 PATH（/usr/bin:/bin:/usr/sbin:/sbin），npm 全局装的 jade（/opt/homebrew/bin、~/.nvm/...）和它第一行要的 node
/// 都不在里面：先问用户的登录 shell 要它的 PATH，再接上进程自己的，最后补几个常见的安装位置
fn search_path() -> OsString {
    if let Some(p) = SEARCH_PATH.read().unwrap().as_ref() {
        return p.clone();
    }
    let p = compute_search_path(false);
    SEARCH_PATH.write().unwrap().get_or_insert(p).clone()
}

/// 重算 PATH：窗口开着时用户装了 Node、jade 之后（jade_status 的 refresh）
fn refresh_search_path() -> OsString {
    let p = compute_search_path(true);
    *SEARCH_PATH.write().unwrap() = Some(p.clone());
    p
}

/// fresh：Windows 上也读注册表里现在的 PATH。进程的 PATH 是启动时从资源管理器拿的，之后装的 Node 加进去的目录不在里面
fn compute_search_path(fresh: bool) -> OsString {
    let own = std::env::var_os("PATH").unwrap_or_default();
    if cfg!(windows) {
        return if fresh { merge_paths(registry_path(), &own, None) } else { own };
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    merge_paths(login_shell_path(), &own, home.as_deref())
}

/// 注册表里现在的 PATH（系统的接用户的，%USERPROFILE% 这些已经展开）
#[cfg(windows)]
fn registry_path() -> Option<OsString> {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    let dirs: Vec<PathBuf> = [
        win::registry_string(HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment", "Path"),
        win::registry_string(HKEY_CURRENT_USER, "Environment", "Path"),
    ]
    .iter()
    .flatten()
    .flat_map(std::env::split_paths)
    .filter(|d| !d.as_os_str().is_empty())
    .collect();
    if dirs.is_empty() {
        return None;
    }
    std::env::join_paths(dirs).ok()
}

#[cfg(not(windows))]
fn registry_path() -> Option<OsString> {
    None
}

/// 不要为子进程弹一个控制台窗口（Windows）
fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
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
    shell_path(&shell, SHELL_TIMEOUT).map(OsString::from)
}

/// 在 shell 里跑一次，最多等 timeout。读 stdout 的线程一行行交过来，看到标记后面那一行就停：
/// rc 文件起的后台进程会一直拿着这根管道，等读到头（EOF）可能永远等不到，所以不 join 读线程，到时间就不等了
#[cfg(unix)]
fn shell_path(shell: &str, timeout: Duration) -> Option<String> {
    let mut child = Command::new(shell)
        .args(["-ilc", &format!("echo {PATH_MARK}; printenv PATH")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        while reader.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
            if tx.send(String::from_utf8_lossy(&buf).into_owned()).is_err() {
                break;
            }
            buf.clear();
        }
    });
    let deadline = std::time::Instant::now() + timeout;
    let mut out = String::new();
    let mut found = None;
    // 超时、或者读到头（发送端没了）都停
    while let Ok(line) = rx.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
        out.push_str(&line);
        if let Some(p) = shell_path_from(&out) {
            found = Some(p.to_string());
            break;
        }
    }
    // 还在跑就结束它，已经退出的 kill 失败也没关系；wait 只收这个 shell，不等它起的后台进程
    let _ = child.kill();
    let _ = child.wait();
    found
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
        let found = find(&program, &search_path()).ok_or_else(|| format!("cannot find {program} (from JADE_DESKTOP_JADE)"))?;
        return Ok((found, parts.collect()));
    }
    let found = find("jade", &search_path()).ok_or_else(|| format!("jade is not installed, or not on PATH. Install it with: npm install -g {JADE_PACKAGE}"))?;
    Ok(direct_node(&found, &search_path()).unwrap_or((found, Vec::new())))
}

/// 旧的 jade 起不了窗口时的错误（启动页认这句话，显示成"jade 太旧"并把"更新 jade"作为主按钮，src/main.tsx）
const JADE_TOO_OLD: &str = "jade is too old for this app (it needs jade --web). Update jade, then try again.";

/// 要起的 jade 所在的 npm 包目录（里面的 package.json 是 @uncarved/jade）。认不出时 None（例如别的包装脚本）：这时不预先检查，
/// 起了再看（start_web 里看 stderr）
fn jade_package_dir(program: &Path, args: &[String]) -> Option<PathBuf> {
    let is_jade = |dir: &Path| {
        fs::read_to_string(dir.join("package.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .is_some_and(|v| v.get("name").and_then(|n| n.as_str()) == Some(JADE_PACKAGE))
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    // node <…>/bin/jade.js：脚本是第一个以 .js 结尾的参数（direct_node、JADE_DESKTOP_JADE="bun …/bin/jade.js"）
    if let Some(script) = args.iter().find(|a| a.ends_with(".js")) {
        if let Some(dir) = Path::new(script).parent().and_then(Path::parent) {
            candidates.push(dir.to_path_buf());
        }
    }
    // macOS、Linux：PATH 里的 jade 是指向 <包>/bin/jade.js 的链接
    if let Some(dir) = fs::canonicalize(program).ok().as_deref().and_then(Path::parent).and_then(Path::parent) {
        candidates.push(dir.to_path_buf());
    }
    // Windows 上认不出的 .cmd：npm 把包放在 .cmd 旁边的 node_modules 里
    if let Some(dir) = program.parent() {
        candidates.push(JADE_PACKAGE.split('/').fold(dir.join("node_modules"), |p, c| p.join(c)));
    }
    candidates.into_iter().find(|d| is_jade(d))
}

/// 这个 jade 包有没有 --web：它由内置插件 jade/webui 提供
fn has_web(package: &Path) -> bool {
    package.join("plugins").join("webui").join("plugin.json").is_file()
}

/// Windows 上 npm 装的是 jade.cmd：直接起它的话子进程是 cmd.exe，node 是孙子进程，结束 cmd.exe（jade_stop 过了时间、关窗口时）
/// 留下 node 一直跑。认得出 npm 的 .cmd（最后一行是 "%_prog%" "%dp0%\…\jade.js" %*）时改成直接起 node 跑那个脚本，
/// 和 macOS、Linux 上一样子进程就是 node；node 用 .cmd 旁边的 node.exe（npm 这样找），没有就从 PATH 找。认不出时照旧起它，结束时连同它起的 jade 一起结束（见 kill）
fn direct_node(cmd: &Path, path: &OsStr) -> Option<(PathBuf, Vec<String>)> {
    if !cmd.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd")) {
        return None;
    }
    let dir = cmd.parent()?;
    let rel = npm_shim_script(&fs::read_to_string(cmd).ok()?)?;
    let script = rel.split(['\\', '/']).filter(|c| !c.is_empty()).fold(dir.to_path_buf(), |p, c| p.join(c));
    if !script.is_file() {
        return None;
    }
    let local = dir.join("node.exe");
    let node = if local.is_file() { local } else { find("node", path)? };
    Some((node, vec![script.to_string_lossy().into_owned()]))
}

/// npm 的 .cmd 里起的脚本（相对 .cmd 所在的文件夹）："%dp0%\node_modules\@uncarved\jade\bin\jade.js"
fn npm_shim_script(text: &str) -> Option<String> {
    let start = text.rfind("\"%dp0%\\")? + "\"%dp0%\\".len();
    let rel = &text[start..start + text[start..].find('"')?];
    let lower = rel.to_ascii_lowercase();
    (lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs")).then(|| rel.to_owned())
}

/// jade 的 npm 包
const JADE_PACKAGE: &str = "@uncarved/jade";

/// 给前端的：装没装 jade，有没有 Node、npm（没装 jade 时窗口提示怎么装，src/ui/Setup.tsx）
#[derive(Serialize)]
struct JadeStatus {
    /// 找到的 jade
    jade: Option<String>,
    /// node --version，例如 v22.18.0
    node: Option<String>,
    /// 找到的 npm
    npm: Option<String>,
}

/// 跑一次 program args，返回 stdout 的第一行
fn first_line(program: &Path, args: &[&str], path: &OsStr) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args).env("PATH", path).stdin(Stdio::null()).stderr(Stdio::null());
    no_window(&mut cmd);
    let out = cmd.output().ok().filter(|o| o.status.success())?;
    String::from_utf8_lossy(&out.stdout).lines().next().map(|l| l.trim().to_string()).filter(|l| !l.is_empty())
}

/// npm 全局安装的程序所在的目录：npm prefix -g，Windows 上就是它，别处是它下面的 bin
fn npm_bin(npm: &Path, path: &OsStr) -> Option<PathBuf> {
    let prefix = PathBuf::from(first_line(npm, &["prefix", "-g"], path)?);
    Some(if cfg!(windows) { prefix } else { prefix.join("bin") })
}

fn status(refresh: bool) -> JadeStatus {
    let mut path = if refresh { refresh_search_path() } else { search_path() };
    let npm = find("npm", &path);
    let mut jade = jade_command().ok().map(|(p, _)| p);
    // npm 装好了 jade，它的目录却不在 PATH 里（改过 prefix 之类）：把那个目录接到 PATH 前面。
    // JADE_DESKTOP_JADE 给了就只看它：起的也只会是它
    if jade.is_none() && std::env::var_os("JADE_DESKTOP_JADE").is_none() {
        if let Some(dir) = npm.as_deref().and_then(|n| npm_bin(n, &path)) {
            if let Some(found) = find("jade", dir.as_os_str()) {
                let mut dirs = vec![dir];
                dirs.extend(std::env::split_paths(&path));
                if let Ok(joined) = std::env::join_paths(dirs) {
                    path = joined;
                    *SEARCH_PATH.write().unwrap() = Some(path.clone());
                }
                jade = Some(found);
            }
        }
    }
    let node = find("node", &path).and_then(|n| first_line(&n, &["--version"], &path));
    JadeStatus {
        jade: jade.map(|p| p.display().to_string()),
        node,
        npm: npm.map(|p| p.display().to_string()),
    }
}

/// 找 jade、node、npm。refresh：先重算 PATH（用户刚在别处装了什么）
#[tauri::command]
async fn jade_status(refresh: bool) -> Result<JadeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || status(refresh)).await.map_err(|e| e.to_string())
}

static INSTALLING: AtomicBool = AtomicBool::new(false);

/// 用 npm 全局装 jade（npm install -g @uncarved/jade）。它 stdout、stderr 的每一行、退出码经 on_event 交给前端；装完前端再问 jade_status
#[tauri::command]
async fn jade_install(on_event: Channel<JadeEvent>) -> Result<(), String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("jade installation is already in progress".into());
    }
    let spawn_res = tauri::async_runtime::spawn_blocking(move || {
        let path = search_path();
        let npm = find("npm", &path).ok_or_else(|| "npm is not installed, or not on PATH".to_string())?;
        let mut cmd = Command::new(&npm);
        cmd.args(["install", "-g", JADE_PACKAGE, "--no-fund", "--no-audit"])
            .env("PATH", &path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        no_window(&mut cmd);
        cmd.spawn().map_err(|e| format!("cannot start {}: {e}", npm.display()))
    })
    .await
    .map_err(|e| e.to_string())?;
    let mut child = match spawn_res {
        Ok(c) => c,
        Err(e) => {
            INSTALLING.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };
    let readers: Vec<_> = [child.stdout.take().map(|o| Box::new(o) as Box<dyn std::io::Read + Send>), child.stderr.take().map(|e| Box::new(e) as _)]
        .into_iter()
        .flatten()
        .map(|pipe| {
            let tx = on_event.clone();
            thread::spawn(move || {
                let mut reader = BufReader::new(pipe);
                let mut buf = Vec::new();
                while reader.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
                    let line = String::from_utf8_lossy(&buf).trim_end().to_string();
                    buf.clear();
                    if !line.is_empty() {
                        let _ = tx.send(JadeEvent::Line { line });
                    }
                }
            })
        })
        .collect();
    thread::spawn(move || {
        for r in readers {
            let _ = r.join();
        }
        let code = child.wait().ok().and_then(|s| s.code());
        INSTALLING.store(false, Ordering::SeqCst);
        let _ = on_event.send(JadeEvent::Exit { code, stderr: String::new() });
    });
    Ok(())
}

/// jade.log 到这么大就换一个新的，旧的留一份（jade.log.old）
const LOG_MAX: u64 = 5 * 1024 * 1024;

/// 起 jade 之前看一次：不然这个文件只增不减
fn rotate_log(dir: &Path) {
    let log = dir.join("jade.log");
    if fs::metadata(&log).is_ok_and(|m| m.len() > LOG_MAX) {
        let _ = fs::rename(&log, dir.join("jade.log.old"));
    }
}

fn log_file(app: &AppHandle) -> Option<fs::File> {
    let dir = app.path().app_log_dir().ok()?;
    fs::create_dir_all(&dir).ok()?;
    OpenOptions::new().create(true).append(true).open(dir.join("jade.log")).ok()
}

/// 起好的、正在用的那个 jade --web
#[derive(Clone)]
struct Running {
    /// Procs 里的编号：退出监听线程只收拾自己那个（停掉后又起了新的，不能误伤新的）
    id: u32,
    /// 它的网址（带令牌）
    url: String,
    /// 它的端口和 HTML 预览服务的端口：导航守卫只放行这两个
    port: u16,
    preview_port: Option<u16>,
}

#[derive(Default)]
struct Web {
    /// 正在用的 jade --web；没起、已经退出、已经让它停下时 None
    running: Mutex<Option<Running>>,
    /// 启动页的 scheme、host、port（供导航守卫放行）。不比 origin：tauri://localhost 的 origin 是不透明的 "null"，
    /// 和 data:、file: 这些一样，比 origin 会把它们全放过去
    /// 装更新失败时也要回到这里
    launcher: Mutex<Option<tauri::Url>>,
    /// 串行化 start_web，防止并发拉起多个 jade --web
    start_lock: Mutex<()>,
    /// 预先起的那次（prestart）没起来的原因，交给第一次 web_start：不为同一个错再等一遍
    early_error: Mutex<Option<String>>,
    /// 是我们让它退出的（关窗口、装更新）：退出后不当成出错，也不再跳回启动页；这时也不再起新的
    stopping: AtomicBool,
    /// 加过 capability 的端口：加上的收不回来，同一个端口不再加一份
    granted: Mutex<HashSet<u16>>,
}

/// 等 jade --web 打印网址最多这么久（第一次启动、杀毒软件扫描时可能慢）
const WEB_START: Duration = Duration::from_secs(60);

/// jade --web 打印的第一行：{"url": "http://127.0.0.1:<端口>/?token=…", "previewPort": <端口>}。
/// 别的（旧的 jade 不认 --web，起了终端界面）都不算。返回网址、端口、预览服务的端口
fn web_url(line: &str) -> Option<(String, u16, Option<u16>)> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let url = v.get("url")?.as_str()?;
    let parsed = tauri::Url::parse(url).ok()?;
    (parsed.scheme() == "http" && parsed.host_str() == Some("127.0.0.1")).then_some(())?;
    let preview = v.get("previewPort").and_then(|p| p.as_u64()).and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0);
    Some((url.to_string(), parsed.port()?, preview))
}

/// 网页（127.0.0.1:<端口> 上 jade 给的界面）能调用的命令：浏览器做不到的那几个。
/// 文件、图片、起 jade、终端、HTML 预览都不在里面（它们在 jade 那边）；HTML 预览的服务在另一个端口上，这份权限管不到它的页面
const WEB_PERMISSIONS: &[&str] = &[
    "core:app:allow-version",
    "core:event:allow-listen",
    "core:event:allow-unlisten",
    "core:window:allow-is-maximized",
    "core:window:allow-minimize",
    "core:window:allow-toggle-maximize",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-close",
    "core:window:allow-start-dragging",
    "core:window:allow-set-content-protected",
    "dialog:allow-open",
    "allow-open-url",
    "allow-open-link",
    "allow-web-restart",
    "allow-remember-prefs",
    "allow-update-pending",
    "allow-update-download",
    "allow-update-install",
    "allow-watch-key",
    "allow-screen-note",
];

/// jade --web 的 stdout 还开着时，隔这么久看一次它退出没有
const EXIT_CHECK: Duration = Duration::from_secs(5);

/// 按 UTF-8 字节上限截断，避免多字节 stderr 经百分号编码撑爆 HTTP 请求头（HTTP 431）
fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// 起 jade --web（已经起着时直接给它的网址），给它的端口加上权限，返回网址。启动页（index.html）拿到后打开它。
/// jade --web 自己退出时（不是我们让它退出的）窗口回到启动页，带着 ?exited= 和它 stderr 的最后几行
#[tauri::command]
async fn web_start(app: AppHandle, webview: tauri::Webview) -> Result<String, String> {
    let launcher = webview.url().map_err(|e| e.to_string())?;
    *app.state::<Web>().launcher.lock().unwrap() = Some(launcher);
    if let Some(r) = app.state::<Web>().running.lock().unwrap().as_ref() {
        return Ok(r.url.clone());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let web = app.state::<Web>();
        let _guard = web.start_lock.lock().unwrap();
        if let Some(r) = web.running.lock().unwrap().as_ref() {
            return Ok(r.url.clone());
        }
        // 正在预先起的话上面那把锁等的就是它：它没起来，原因就是这次的结果，重试时才真的再起
        if let Some(why) = web.early_error.lock().unwrap().take() {
            return Err(why);
        }
        start_web(&app)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 程序一打开就起 jade --web，不等 WebView 准备好、启动页加载完来要（web_start）：两边都要几百毫秒以上，同时进行。
/// 启动页来要时不管起好了没有，都由 start_lock 和 running 保证只有这一个
fn prestart(app: &AppHandle) {
    let web = app.state::<Web>();
    let _guard = web.start_lock.lock().unwrap();
    // 启动页反而先来要过了
    if web.launcher.lock().unwrap().is_some() {
        return;
    }
    if let Err(why) = start_web(app) {
        *web.early_error.lock().unwrap() = Some(why);
    }
}

fn start_web(app: &AppHandle) -> Result<String, String> {
    let (program, args) = jade_command()?;
    // 先看装的 jade 有没有 --web：旧的不认它，起了只会报一句看不懂的错
    if jade_package_dir(&program, &args).is_some_and(|dir| !has_web(&dir)) {
        return Err(JADE_TOO_OLD.into());
    }
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .args(["--web", "--no-open", "--shell"])
        .args(initial_folder())
        .current_dir(&home)
        // jade 第一行是 #!/usr/bin/env node：node 也要从这个 PATH 里找
        .env("PATH", search_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("cannot start {}: {e}", program.display()))?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let stdin = child.stdin.take().map(writer);

    let procs = app.state::<Procs>();
    let id = {
        let mut next = procs.next.lock().unwrap();
        *next += 1;
        *next
    };
    procs.map.lock().unwrap().insert(id, Proc { stdin, child });
    let web = app.state::<Web>();
    // 先放进表、再看 stopping：stop_jades 先设 stopping 再清表，两边错开时总有一边会停掉它
    if web.stopping.load(Ordering::SeqCst) {
        stop(&procs.map, id);
        return Err("jade desktop is closing".into());
    }

    if let Ok(dir) = app.path().app_log_dir() {
        rotate_log(&dir);
    }
    // stderr：记进日志，留着最后几行
    let tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let err_tail = tail.clone();
    let mut log = log_file(app);
    let err_thread = thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut buf = Vec::new();
        while reader.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
            let line = String::from_utf8_lossy(&buf).trim_end().to_string();
            buf.clear();
            if let Some(f) = log.as_mut() {
                let _ = writeln!(f, "[jade --web] {line}");
            }
            let mut t = err_tail.lock().unwrap();
            t.push_back(line);
            if t.len() > STDERR_TAIL {
                t.pop_front();
            }
        }
    });
    let tail_text = |tail: &Arc<Mutex<VecDeque<String>>>| tail.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");

    // stdout：持续扫描直到匹配 {"url": ...}（避免插件提前打日志误报"jade 太旧"），之后的照样读完防管道写满
    let (found_tx, found_rx) = mpsc::channel::<(String, u16, Option<u16>)>();
    let out_tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let out_tail_w = out_tail.clone();
    let mut out_log = log_file(app);
    // stdout 读到头时关掉：退出监听线程靠它醒来
    let (open_tx, open_rx) = mpsc::channel::<()>();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        let mut pending = Some(found_tx);
        while reader.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
            let line = String::from_utf8_lossy(&buf).trim_end().to_string();
            buf.clear();
            if line.is_empty() {
                continue;
            }
            if let Some(tx) = pending.as_ref() {
                if let Some(found) = web_url(&line) {
                    let _ = tx.send(found);
                    pending = None;
                    continue;
                }
                if let Some(f) = out_log.as_mut() {
                    let _ = writeln!(f, "[jade --web stdout] {line}");
                }
                let mut t = out_tail_w.lock().unwrap();
                t.push_back(line);
                if t.len() > 5 {
                    t.pop_front();
                }
            }
        }
        drop(open_tx);
        // 先等 stderr 读完再告诉启动等着的那边：没等到网址时要看 stderr 里说了什么（旧的 jade 把 "unknown option --web" 打在那里）
        let _ = err_thread.join();
        drop(pending);
    });

    let fail = |why: String| {
        stop(&app.state::<Procs>().map, id);
        // 刚退出的话 stderr 可能还没读完：等一下再取
        thread::sleep(Duration::from_millis(300));
        let t = tail_text(&tail);
        let o = tail_text(&out_tail);
        let extra = [o, t].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
        Err(if extra.is_empty() { why } else { format!("{why}\n{extra}") })
    };
    let (url, port, preview_port) = match found_rx.recv_timeout(WEB_START) {
        Ok(found) => found,
        Err(mpsc::RecvTimeoutError::Timeout) => return fail(format!("jade did not start its window within {} s", WEB_START.as_secs())),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            // 旧的 jade（没有 --web）：终端界面说 "unknown option --web"，或者 "…needs a terminal"（都在 stderr）；或者往 stdout 打了别的
            let err = tail_text(&tail);
            let too_old = !out_tail.lock().unwrap().is_empty() || err.contains("unknown option --web") || err.contains("needs a terminal");
            let msg = if too_old {
                JADE_TOO_OLD.into()
            } else {
                "jade exited before it started its window".into()
            };
            return fail(msg);
        }
    };

    {
        let mut granted = web.granted.lock().unwrap();
        if !granted.contains(&port) {
            let grant = WEB_PERMISSIONS.iter().fold(
                tauri::ipc::CapabilityBuilder::new(format!("jade-web-{port}")).remote(format!("http://127.0.0.1:{port}/*")).local(false).window("main"),
                |c, p| c.permission(*p),
            );
            if let Err(e) = app.add_capability(grant) {
                drop(granted);
                return fail(format!("cannot let the window use jade --web: {e}"));
            }
            granted.insert(port);
        }
    }
    {
        // 拿着 running 的锁看 stopping：stop_jades 先设 stopping 再清 running，不会留下一个已经停了的网址
        let mut running = web.running.lock().unwrap();
        if web.stopping.load(Ordering::SeqCst) {
            drop(running);
            return fail("jade desktop is closing".into());
        }
        *running = Some(Running { id, url: url.clone(), port, preview_port });
    }

    // 退出：看进程本身。主动停止（关窗口、装更新）不导航；意外退出时回启动页说原因
    // stdout 关了多半就是退出了，马上看；它起的进程也可能拿着 stdout 不放，所以隔几秒也看一次
    let app = app.clone();
    thread::spawn(move || {
        let map = app.state::<Procs>().map.clone();
        let mut closed = false;
        let code = loop {
            if let Some(p) = map.lock().unwrap().get_mut(&id) {
                if let Ok(Some(status)) = p.child.try_wait() {
                    break status.code();
                }
            } else {
                break None;
            }
            if closed {
                thread::sleep(Duration::from_millis(200));
            } else {
                closed = matches!(open_rx.recv_timeout(EXIT_CHECK), Err(mpsc::RecvTimeoutError::Disconnected));
            }
        };
        map.lock().unwrap().remove(&id);
        let web = app.state::<Web>();
        let launcher = {
            // 只收拾自己那个：stop_jades 已经清掉（主动停的），或者已经换成新起的了，就什么都不做
            let mut running = web.running.lock().unwrap();
            if running.as_ref().map(|r| r.id) != Some(id) {
                return;
            }
            *running = None;
            // 现在就取：预先起的还没人来要就退出了时没有启动页可回，它来要时会再起一个，不能过一会儿又把它带到"jade 停了"
            web.launcher.lock().unwrap().clone()
        };
        let Some(launcher) = launcher else { return };
        if web.stopping.load(Ordering::SeqCst) {
            return;
        }
        // 等 stderr 读完末尾几行再跳回启动页
        thread::sleep(Duration::from_millis(300));
        // 这期间又起了一个的话，窗口归它
        if web.stopping.load(Ordering::SeqCst) || web.running.lock().unwrap().is_some() {
            return;
        }
        let why = format!("jade exited{}\n{}", code.map(|c| format!(" with code {c}")).unwrap_or_default(), tail_text(&tail));
        back_to_launcher(&app, &launcher, &why);
    });
    Ok(url)
}

/// 主窗口回到启动页，`?exited=` 带上原因（启动页显示它，可以重新启动 jade）
fn back_to_launcher(app: &AppHandle, launcher: &tauri::Url, why: &str) {
    hold::reset(app);
    let mut back = launcher.clone();
    back.query_pairs_mut().clear().append_pair("exited", truncate_utf8(why, 3000));
    if let Some(w) = app.get_webview_window("main") {
        // 电脑操作中途 jade --web 退出时，页面来不及把截图排除关掉；回启动页时复位，用户的偏好由下次进入的页面重新设置
        let _ = w.set_content_protected(false);
        let _ = w.navigate(back);
    }
}

/// 装更新失败（Windows 上 jade --web 已经停了）：回到启动页说原因，用户可以重新启动 jade 或再装一次。
/// 不回去的话窗口停在已经没有服务的页面上，它是无边框的，连关闭按钮都在那个页面里
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn recover_after_failed_update(app: &AppHandle, why: &str) {
    let web = app.state::<Web>();
    web.stopping.store(false, Ordering::SeqCst);
    let launcher = web.launcher.lock().unwrap().clone();
    if let Some(launcher) = launcher {
        back_to_launcher(app, &launcher, why);
    }
}

/// 重启 jade --web（装好 jade 的新版本后，让窗口本身也用上它）：停掉它和它起的各个工作区，回到启动页，启动页照常再起。
/// 是我们停的：退出监听线程看 running 已经清掉，不跳回启动页说"jade 停了"
#[tauri::command]
async fn web_restart(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let web = app.state::<Web>();
        // 和 web_start 互斥：停的时候不会有一个正在起
        let _guard = web.start_lock.lock().unwrap();
        let launcher = web.launcher.lock().unwrap().clone().ok_or("the start page is not known")?;
        stop_jades(&app);
        hold::reset(&app);
        web.stopping.store(false, Ordering::SeqCst);
        let mut back = launcher;
        back.set_query(None);
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_content_protected(false);
            w.navigate(back).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 窗口的设置（jade.prefs）的一份副本，在壳的配置目录里。设置由网页（jade --web 那边）改，启动页是另一个 origin，
/// 读不到网页的 localStorage：网页改了交给壳（remember_prefs），启动页打开时取（remembered_prefs），照它定主题和语言
const PREFS_FILE: &str = "window-prefs.json";
const PREFS_MAX: usize = 64 * 1024;

fn prefs_ok(s: &str) -> bool {
    s.len() <= PREFS_MAX && serde_json::from_str::<serde_json::Value>(s).is_ok_and(|v| v.is_object())
}

#[tauri::command]
fn remember_prefs(app: AppHandle, prefs: String) -> Result<(), String> {
    if !prefs_ok(&prefs) {
        return Err("prefs must be a JSON object of at most 64 KB".into());
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{PREFS_FILE}.tmp"));
    fs::write(&tmp, prefs).map_err(|e| e.to_string())?;
    fs::rename(&tmp, dir.join(PREFS_FILE)).map_err(|e| e.to_string())
}

/// async：不排在主线程上（这时它正忙着建窗口），启动页等着它
#[tauri::command]
async fn remembered_prefs(app: AppHandle) -> Option<String> {
    let s = fs::read_to_string(app.path().app_config_dir().ok()?.join(PREFS_FILE)).ok()?;
    prefs_ok(&s).then_some(s)
}

/// jade 的 stdin 的写线程：按顺序写收到的行；发送端都没了（stop）就写完排着的行、关掉 stdin。写失败（jade 退出了）就不再写
fn writer(mut stdin: ChildStdin) -> mpsc::Sender<String> {
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        for line in rx {
            if stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).is_err() {
                break;
            }
        }
    });
    tx
}

/// 让 jade 退出：关掉它的 stdin（它会关好全部会话），等它退出、超时则结束它，并回收句柄移出 map（防僵尸进程与后续退出卡满等待）
fn stop(map: &Arc<Mutex<HashMap<u32, Proc>>>, id: u32) {
    if let Some(p) = map.lock().unwrap().get_mut(&id) {
        p.stdin = None;
    } else {
        return;
    }
    let map = map.clone();
    thread::spawn(move || {
        let steps = (STOP_GRACE.as_millis() / 100).max(1);
        for _ in 0..steps {
            let done = {
                let mut m = map.lock().unwrap();
                match m.get_mut(&id) {
                    Some(p) => match p.child.try_wait() {
                        Ok(Some(_)) | Err(_) => {
                            m.remove(&id);
                            true
                        }
                        Ok(None) => false,
                    },
                    None => true,
                }
            };
            if done {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        // 先取出来再结束：别拿着表的锁去等进程退出（2021 版里 if let 的临时锁要到块结束才放）
        let p = map.lock().unwrap().remove(&id);
        if let Some(mut p) = p {
            kill(&mut p.child);
            let _ = p.child.wait();
        }
    });
}

/// 结束 jade 的进程。macOS、Linux 上子进程就是 node（jade 是 #!/usr/bin/env node 的脚本或到它的链接，npm、pnpm 的 sh shim 用 exec），
/// 只结束它。Windows 上子进程可能是一个 shim：pnpm、yarn 的 .cmd（npm 的认得出，直接起 node，见 direct_node；别的由 cmd.exe 跑）、
/// volta 的 jade.exe 等。结束 shim 不会结束它起的 node（实测 .cmd 起的 node 在没有控制台时一直留着），所以先结束 shim 直接起的进程
/// （就是 jade 本身），再结束 shim。只往下一层：jade 自己起的进程不在这里结束，同 macOS、Linux 上只结束 node——没 detached 的随 node
/// 一起结束（libuv 把它们放进 KILL_ON_JOB_CLOSE 的 job），detached 的（自动升级的 npm install，update.ts）本来就要比 jade 活得久，
/// 不然包装了一半。所以不用 taskkill /T，也不把 jade 放进 KILL_ON_JOB_CLOSE 的 Job Object（node 的 detached 不 breakaway，也会被结束）
fn kill(child: &mut Child) {
    #[cfg(windows)]
    win::kill_launched(child);
    let _ = child.kill();
}

#[cfg(windows)]
mod win {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_MORE_DATA, ERROR_SUCCESS, FILETIME, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY, RRF_RT_REG_SZ};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE};

    /// 进程快照里的一项：进程号、父进程号、程序名（node.exe）
    pub struct Entry {
        pub pid: u32,
        pub parent: u32,
        pub name: String,
    }

    /// jade 本身跑在的程序：子进程是它们时没有 shim
    fn runtime(name: &str) -> bool {
        ["node.exe", "bun.exe"].iter().any(|n| name.eq_ignore_ascii_case(n))
    }

    /// 注册表里的一个字符串，REG_EXPAND_SZ 里的 %…% 已经展开；没有、不是字符串时 None
    pub fn registry_string(root: HKEY, key: &str, name: &str) -> Option<OsString> {
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let (key, name) = (wide(key), wide(name));
        let mut buf = vec![0u16; 4096];
        // 展开后的长度可能和先问来的不一样：放不下就加倍再读
        while buf.len() <= 1 << 20 {
            let mut bytes = (buf.len() * 2) as u32;
            let code = unsafe { RegGetValueW(root, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut bytes) };
            match code {
                ERROR_SUCCESS => {
                    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                    return Some(OsString::from_wide(&buf[..len]));
                }
                ERROR_MORE_DATA => buf = vec![0; buf.len() * 2],
                _ => return None,
            }
        }
        None
    }

    /// 要结束的、shim 起的进程：子进程 pid 不是 node、bun 时它直接起的那些（jade 本身，可能还有 conhost）
    pub fn launched_by(list: &[Entry], pid: u32) -> Vec<u32> {
        match list.iter().find(|e| e.pid == pid) {
            Some(me) if !runtime(&me.name) => list.iter().filter(|e| e.parent == pid && e.pid != pid).map(|e| e.pid).collect(),
            _ => Vec::new(),
        }
    }

    pub fn processes() -> Vec<Entry> {
        let mut out = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return out;
            }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut e) != 0;
            while ok {
                let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                out.push(Entry { pid: e.th32ProcessID, parent: e.th32ParentProcessID, name: String::from_utf16_lossy(&e.szExeFile[..len]) });
                ok = Process32NextW(snap, &mut e) != 0;
            }
            CloseHandle(snap);
        }
        out
    }

    /// 进程的创建时间（100 ns 为单位）
    fn created(h: HANDLE) -> Option<u64> {
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut c, mut x, mut k, mut u) = (zero, zero, zero, zero);
        (unsafe { GetProcessTimes(h, &mut c, &mut x, &mut k, &mut u) } != 0).then(|| (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
    }

    /// 子进程是 shim 时结束它起的进程。进程号会被重用：父进程号对得上、却比 shim 先起的不是它起的，不动
    /// （shim 的进程号在 child 的句柄关掉之前不会被重用）
    pub fn kill_launched(child: &Child) {
        let pids = launched_by(&processes(), child.id());
        let Some(born) = created(child.as_raw_handle() as HANDLE) else { return };
        for pid in pids {
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if h.is_null() {
                    continue;
                }
                if created(h).is_some_and(|t| t >= born) {
                    TerminateProcess(h, 1);
                }
                CloseHandle(h);
            }
        }
    }
}

/// 命令行上给的文件夹（jade-desktop <文件夹>）：先按当前工作目录解析成绝对路径，再交给运行在 $HOME 的 jade --web
fn initial_folder() -> Option<String> {
    let raw = std::env::args().nth(1).filter(|a| !a.starts_with('-') && Path::new(a).is_dir())?;
    let p = Path::new(&raw);
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir().ok().map(|c| c.join(p)).unwrap_or_else(|| p.to_path_buf())
    };
    let resolved = fs::canonicalize(&abs).unwrap_or(abs);
    // Windows 上 fs::canonicalize 带 \\?\ 前缀，去掉以便传给 Node / 前端显示
    Some(strip_verbatim(&resolved.to_string_lossy()))
}

/// \\?\C:\a → C:\a，\\?\UNC\server\share → \\server\share
fn strip_verbatim(s: &str) -> String {
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        s.strip_prefix(r"\\?\").unwrap_or(s).to_string()
    }
}

/// 桌面版的发布页：更新提示的"下载"只打开这下面的网址（src/updates.ts 的 RELEASES_PAGE）
const RELEASES_PAGE: &str = "https://github.com/MochiNek0/uncarved/releases/";

/// 没装 Node 时提示去的下载页（src/ui/Setup.tsx 的 NODE_DOWNLOAD）
const NODE_DOWNLOAD: &str = "https://nodejs.org/en/download";

fn is_release_url(url: &str) -> bool {
    url.strip_prefix(RELEASES_PAGE)
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || "-._/".contains(c)) && !rest.contains(".."))
}

/// 后台回收拉起的外部浏览器进程，避免 macOS/Linux 上留下僵尸进程
fn spawn_and_reap(mut cmd: Command, url: &str) -> Result<(), String> {
    let mut child = cmd.spawn().map_err(|e| format!("cannot open {url}: {e}"))?;
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// 用默认浏览器打开桌面版的下载页，或者 Node 的下载页
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !is_release_url(&url) && url != NODE_DOWNLOAD {
        return Err(format!("not a release page: {url}"));
    }
    let cmd = if cfg!(windows) {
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
    spawn_and_reap(cmd, &url)
}

/// 对话和 Markdown 预览里的链接能打开的：http、https 和 mailto，整个网址里没有空白和控制字符
fn is_web_link(url: &str) -> bool {
    let lower = url.get(..8).unwrap_or(url).to_ascii_lowercase();
    let scheme = ["https://", "http://", "mailto:"].iter().find(|s| lower.starts_with(**s));
    scheme.is_some_and(|s| url.len() > s.len() && url.len() <= 8192)
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// 用默认浏览器（mailto 是默认邮件程序）打开对话里点的链接；WebView 里 target=_blank 什么也不做
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
    if !is_web_link(&url) {
        return Err(format!("not a web link: {url}"));
    }
    let cmd = if cfg!(windows) {
        // 不用 explorer：它把参数里的逗号当分隔符，带逗号的网址会被截断
        let mut c = Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler").arg(&url);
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
    spawn_and_reap(cmd, &url)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// 导航守卫比较用的 scheme、host、port
fn url_key(url: &tauri::Url) -> (String, Option<String>, Option<u16>) {
    (url.scheme().to_string(), url.host_str().map(str::to_string), url.port_or_known_default())
}

pub fn run() {
    let nav_guard = tauri::plugin::Builder::<tauri::Wry, ()>::new("nav-guard")
        .on_navigation(|webview, url| {
            // 放行启动页（tauri://localhost / http://tauri.localhost / 开发时的 localhost:1420）和正在用的 jade --web 的两个端口：
            // 它自己的，和 HTML 预览服务的（macOS、Linux 上 wry 对 iframe 的跳转也调这里，不分主框架）。
            // 别的本机端口不放：窗口是无边框的，跳到别的页面就没有关闭按钮了
            let web = webview.app_handle().state::<Web>();
            if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
                if let (Some(port), Some(r)) = (url.port(), web.running.lock().unwrap().as_ref()) {
                    if port == r.port || Some(port) == r.preview_port {
                        return true;
                    }
                }
            }
            if web.launcher.lock().unwrap().as_ref().map(url_key) == Some(url_key(url)) {
                return true;
            }
            // 启动页首次加载前 launcher 尚未写入：只允许启动页自己的网址（tauri://localhost、http://tauri.localhost；开发时的 localhost:1420）
            (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                || url.scheme() == "about"
                || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
                || (cfg!(debug_assertions) && url.scheme() == "http" && url.host_str() == Some("localhost") && url.port() == Some(1420))
        })
        .build();
    let builder = mic(tauri::Builder::default());
    let app = builder
        // 不要原始的键盘、鼠标输入（没用到）：登记了它，jade 自己的窗口在前面时，hold.rs 的键盘钩子收不到键（2026-12-24 实测）
        .device_event_filter(tauri::DeviceEventFilter::Always)
        .plugin(nav_guard)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Procs::default())
        .manage(Web::default())
        .manage(update::Pending::default())
        .invoke_handler(tauri::generate_handler![
            jade_status,
            jade_install,
            web_start,
            web_restart,
            remember_prefs,
            remembered_prefs,
            open_url,
            open_link,
            update::update_download,
            update::update_pending,
            update::update_install,
            hold::watch_key,
            hold::screen_note
        ])
        // 窗口先不显示（tauri.conf.json 的 visible: false），页面加载完再显示：WebView 准备好之前不出现一块白的，
        // 一出现就是 index.html 里的启动画面
        .on_page_load(|webview, payload| match payload.event() {
            PageLoadEvent::Finished if webview.label() == "main" => {
                let _ = webview.window().show();
            }
            _ => {}
        })
        // 屏幕底部那行字是另一个窗口：主窗口关了它也关，不然程序不退出
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                hold::close_note(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the jade desktop app");
    // 窗口在 run 里才建：先把 jade 起上（要的 PATH 也在里面算，macOS、Linux 上问登录 shell 可能要一两秒）
    let handle = app.handle().clone();
    thread::spawn(move || prestart(&handle));
    app.run(|app, event| {
        // 窗口关了：让每个 jade 关好它的会话再退出（会话之后还能恢复）；下载好的更新这时装
        if let RunEvent::Exit = event {
            stop_jades(app);
            update::install_on_exit(&app.state::<update::Pending>());
        }
    });
}

/// 语音输入的麦克风：窗口只去 jade 自己的页面（nav-guard），麦克风直接答应，用户按了话筒或按住说话才会要。
/// Windows 上不答应时 WebView2 按网址问，端口每次不同就每次都问，而且问在 jade 的窗口里，按住说话时用户看不到。
/// Linux 的 WebKitGTK 默认可能不开 mediaDevices，没有人答应就是拒绝。macOS 另外由系统问，那句话在 Info.plist；
/// 不在这里管时 wry 在那里什么页面、摄像头也答应。
/// 只答应主窗口。嵌在里面的 HTML 预览要不到：iframe 没有 allow="microphone"，预览服务的 Permissions-Policy 也不许
fn mic(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    use tauri::webview::{PermissionKind, PermissionResponse};
    #[cfg(target_os = "linux")]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry, ()>::new("mic")
            .on_webview_ready(|webview| {
                if webview.label() != "main" {
                    return;
                }
                let _ = webview.with_webview(|w| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    if let Some(settings) = WebViewExt::settings(&w.inner()) {
                        settings.set_enable_media_stream(true);
                    }
                });
            })
            .build(),
    );
    builder.on_permission_request(|webview, kind| match kind {
        PermissionKind::Microphone if webview.label() == "main" => PermissionResponse::Allow,
        PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => PermissionResponse::Deny,
        _ => PermissionResponse::Default,
    })
}

/// 让每个 jade 关好它的会话（关掉 stdin），直接轮询 try_wait 回收，最多等 STOP_GRACE
fn stop_jades(app: &AppHandle) {
    // 是我们让它退出的：退出后不再跳回启动页，也不再起新的（start_web 看 stopping）。
    // 马上清掉 running：web_start 不会再给出已经停了的网址，退出监听线程看到不是自己的就不跳回启动页、不动新起的
    let web = app.state::<Web>();
    web.stopping.store(true, Ordering::SeqCst);
    *web.running.lock().unwrap() = None;
    let procs = app.state::<Procs>();
    {
        let mut map = procs.map.lock().unwrap();
        for p in map.values_mut() {
            p.stdin = None;
        }
    }
    let steps = (STOP_GRACE.as_millis() / 100).max(1);
    for _ in 0..steps {
        let empty = {
            let mut map = procs.map.lock().unwrap();
            map.retain(|_, p| matches!(p.child.try_wait(), Ok(None)));
            map.is_empty()
        };
        if empty {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    let leftovers: Vec<Proc> = procs.map.lock().unwrap().drain().map(|(_, p)| p).collect();
    // 等它真的退出（放掉文件句柄）再返回：Windows 上接着就要起安装包覆盖文件
    for mut p in leftovers {
        kill(&mut p.child);
        let _ = p.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_installed_jade_without_the_webui_plugin_is_too_old() {
        let root = std::env::temp_dir().join(format!("jade-pkg-{}", std::process::id()));
        let pkg = root.join("node_modules").join("@uncarved").join("jade");
        fs::create_dir_all(pkg.join("bin")).unwrap();
        fs::write(pkg.join("package.json"), r#"{"name":"@uncarved/jade","version":"0.9.2"}"#).unwrap();
        let script = pkg.join("bin").join("jade.js").to_string_lossy().into_owned();
        let node = PathBuf::from("node");

        // node <包>/bin/jade.js，和 npm 的 .cmd 旁边的 node_modules：都认得出包
        let found = jade_package_dir(&node, &[script.clone()]).unwrap();
        assert_eq!(fs::canonicalize(&found).unwrap(), fs::canonicalize(&pkg).unwrap());
        assert!(jade_package_dir(&root.join("jade.cmd"), &[]).is_some());
        assert!(!has_web(&found));

        fs::create_dir_all(pkg.join("plugins").join("webui")).unwrap();
        fs::write(pkg.join("plugins").join("webui").join("plugin.json"), "{}").unwrap();
        assert!(has_web(&found));

        // 别的包：认不出，不预先拦
        fs::write(pkg.join("package.json"), r#"{"name":"something-else"}"#).unwrap();
        assert!(jade_package_dir(&node, &[script]).is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_npm_cmd_shim_runs_its_script_with_node_directly() {
        let shim = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@uncarved\\jade\\bin\\jade.js\" %*\r\n";
        assert_eq!(npm_shim_script(shim).as_deref(), Some("node_modules\\@uncarved\\jade\\bin\\jade.js"));
        assert_eq!(npm_shim_script("@echo off\r\nbun x jade %*"), None);

        let dir = std::env::temp_dir().join(format!("jade-shim-{}", std::process::id()));
        let script = dir.join("node_modules").join("@uncarved").join("jade").join("bin");
        fs::create_dir_all(&script).unwrap();
        fs::write(script.join("jade.js"), "").unwrap();
        fs::write(dir.join("jade.cmd"), shim).unwrap();
        fs::write(dir.join("node.exe"), "").unwrap();
        let (node, args) = direct_node(&dir.join("jade.cmd"), OsStr::new("")).unwrap();
        assert_eq!(node, dir.join("node.exe"));
        assert_eq!(PathBuf::from(&args[0]), script.join("jade.js"));
        // 不是 .cmd、脚本不在：照旧起它本身
        assert!(direct_node(&dir.join("node.exe"), OsStr::new("")).is_none());
        fs::remove_file(script.join("jade.js")).unwrap();
        assert!(direct_node(&dir.join("jade.cmd"), OsStr::new("")).is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn only_the_process_a_shim_started_is_ended_not_what_jade_started() {
        use win::{launched_by, Entry};
        let e = |pid, parent, name: &str| Entry { pid, parent, name: name.into() };
        // cmd.exe 跑 .cmd → node（jade）→ 自动升级的 npm（detached，要比 jade 活得久）
        let list = [e(10, 1, "cmd.exe"), e(11, 10, "node.exe"), e(12, 11, "cmd.exe"), e(13, 10, "conhost.exe")];
        assert_eq!(launched_by(&list, 10), vec![11, 13]);
        // 子进程就是 node、bun：只结束它本身
        assert!(launched_by(&list, 11).is_empty());
        assert!(launched_by(&[e(20, 1, "BUN.EXE"), e(21, 20, "bash.exe")], 20).is_empty());
        // 已经不在了
        assert!(launched_by(&list, 99).is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn killing_a_cmd_shim_also_ends_the_program_it_runs() {
        // 同 pnpm、yarn 的 .cmd：cmd.exe 跑它，它起一个一直跑的程序。像 jade_start 一样没有控制台、管道接着
        let dir = std::env::temp_dir().join(format!("jade-kill-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let shim = dir.join("shim.cmd");
        fs::write(&shim, "@echo off\r\nping -n 60 127.0.0.1 >NUL\r\n").unwrap();
        let mut cmd = Command::new(&shim);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        no_window(&mut cmd);
        let mut child = cmd.spawn().unwrap();
        let started = |shim: u32| win::processes().into_iter().find(|p| p.parent == shim && p.name.eq_ignore_ascii_case("ping.exe")).map(|p| p.pid);
        let mut ping = None;
        for _ in 0..100 {
            ping = started(child.id());
            if ping.is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let ping = ping.expect("the shim started ping");
        kill(&mut child);
        let _ = child.wait();
        let alive = || win::processes().iter().any(|p| p.pid == ping && p.name.eq_ignore_ascii_case("ping.exe"));
        for _ in 0..40 {
            if !alive() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let left = alive();
        fs::remove_dir_all(&dir).ok();
        assert!(!left, "ping {ping} outlived its shim");
    }

    #[test]
    fn finds_a_program_on_path_and_takes_paths_as_they_are() {
        let exe = std::env::current_exe().unwrap();
        let path = std::env::var_os("PATH").unwrap();
        assert_eq!(find(exe.to_str().unwrap(), &path), Some(exe.clone()));
        assert_eq!(find("surely-no-such-program-here", &path), None);
        // cargo 一定在 PATH 里，也在算出来的 PATH 里
        assert!(find("cargo", &path).is_some());
        assert!(find("cargo", &search_path()).is_some());
        // 带着扩展名的也找得到
        if cfg!(windows) {
            assert!(find("cargo.exe", &path).is_some_and(|p| p.ends_with("cargo.exe")));
        }
    }

    /// 重算的 PATH（Windows 上接上注册表里的）照样有进程自己 PATH 里的；找得到 node，也问得出它的版本
    #[test]
    fn the_refreshed_path_keeps_the_process_path_and_finds_node() {
        let fresh = compute_search_path(true);
        assert!(find("cargo", &fresh).is_some());
        if let Some(node) = find("node", &fresh) {
            assert!(first_line(&node, &["--version"], &fresh).is_some_and(|v| v.starts_with('v')));
        }
    }

    #[cfg(windows)]
    #[test]
    fn the_registry_path_is_read_with_its_variables_expanded() {
        let started = std::time::Instant::now();
        let path = registry_path().unwrap();
        println!("registry PATH read in {:?}", started.elapsed());
        // 系统的 PATH 里是 %SystemRoot%\system32
        assert!(find("cmd", &path).is_some());
        assert_eq!(win::registry_string(windows_sys::Win32::System::Registry::HKEY_CURRENT_USER, "Environment", "surely-no-such-value"), None);
    }

    #[test]
    fn a_log_that_grew_too_big_is_put_aside() {
        let dir = std::env::temp_dir().join(format!("jade-log-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("jade.log");
        fs::write(&log, "short").unwrap();
        rotate_log(&dir);
        assert!(log.is_file());
        fs::File::create(&log).unwrap().set_len(LOG_MAX + 1).unwrap();
        rotate_log(&dir);
        assert!(!log.exists() && dir.join("jade.log.old").is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_path_comes_after_the_mark_in_the_shell_output() {
        let out = format!("Welcome!\nnvm: using node 22\n{PATH_MARK}\n/home/a/.nvm/bin:/usr/bin\n");
        assert_eq!(shell_path_from(&out), Some("/home/a/.nvm/bin:/usr/bin"));
        assert_eq!(shell_path_from("/usr/bin\n"), None);
        assert_eq!(shell_path_from(&format!("{PATH_MARK}\n\n")), None);
    }

    /// rc 文件起的后台进程拿着 stdout 不放：照样拿到 PATH，不等它；shell 一直不出声时到时间就放弃
    #[cfg(unix)]
    #[test]
    fn a_background_process_holding_the_shells_stdout_does_not_hang_the_path_lookup() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("jade-desktop-shell-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let shell = |name: &str, body: &str| {
            let f = dir.join(name);
            fs::write(&f, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&f, fs::Permissions::from_mode(0o755)).unwrap();
            f.to_string_lossy().into_owned()
        };
        let started = std::time::Instant::now();
        let daemon = shell("daemon", &format!("sleep 30 &\necho {PATH_MARK}\necho /fake/bin"));
        assert_eq!(shell_path(&daemon, Duration::from_secs(10)).as_deref(), Some("/fake/bin"));
        assert!(started.elapsed() < Duration::from_secs(5));

        let started = std::time::Instant::now();
        let silent = shell("silent", "sleep 30 &\nsleep 30");
        assert_eq!(shell_path(&silent, Duration::from_millis(300)), None);
        assert!(started.elapsed() < Duration::from_secs(5));
        let _ = fs::remove_dir_all(&dir);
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
    fn lines_reach_the_child_in_order_and_dropping_the_sender_closes_its_stdin() {
        // 子进程把 stdin 原样抄到 stdout，stdin 关了才退出（findstr 一行最多 8 KB 左右）
        let mut child = if cfg!(windows) {
            Command::new("findstr").arg("^").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap()
        } else {
            Command::new("cat").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap()
        };
        let tx = writer(child.stdin.take().unwrap());
        let big = "x".repeat(4000);
        let n = 2000;
        // 一共 8 MB，远超管道的缓冲：子进程的输出还没人读，send 也不会卡住
        for i in 0..n {
            tx.send(format!("{i} {big}\n")).unwrap();
        }
        drop(tx);
        let mut out = String::new();
        std::io::Read::read_to_string(&mut child.stdout.take().unwrap(), &mut out).unwrap();
        assert!(child.wait().unwrap().success());
        let firsts: Vec<&str> = out.lines().filter(|l| !l.is_empty()).map(|l| l.split(' ').next().unwrap()).collect();
        assert_eq!(firsts, (0..n).map(|i| i.to_string()).collect::<Vec<_>>());
    }

    #[test]
    fn the_web_line_gives_the_url_and_both_ports() {
        let line = r#"{"url":"http://127.0.0.1:4747/?token=ab","previewPort":5151}"#;
        assert_eq!(web_url(line), Some(("http://127.0.0.1:4747/?token=ab".into(), 4747, Some(5151))));
        assert_eq!(web_url(r#"{"url":"http://127.0.0.1:4747/"}"#).map(|f| f.2), Some(None));
        assert_eq!(web_url(r#"{"url":"http://127.0.0.1:4747/","previewPort":70000}"#).map(|f| f.2), Some(None));
        assert_eq!(web_url(r#"{"url":"http://example.com:4747/"}"#), None);
        assert_eq!(web_url("jade is starting"), None);
    }

    #[test]
    fn verbatim_prefixes_are_removed() {
        assert_eq!(strip_verbatim(r"\\?\C:\Users\a"), r"C:\Users\a");
        assert_eq!(strip_verbatim(r"\\?\UNC\server\share\x"), r"\\server\share\x");
        assert_eq!(strip_verbatim("/home/a"), "/home/a");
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
    fn only_web_links_are_opened_from_the_conversation() {
        assert!(is_web_link("https://example.com/a,b?q=1&r=2#x"));
        assert!(is_web_link("HTTP://example.com"));
        assert!(is_web_link("mailto:someone@example.com"));
        assert!(!is_web_link("https://"));
        assert!(!is_web_link("file:///etc/passwd"));
        assert!(!is_web_link("javascript:alert(1)"));
        assert!(!is_web_link("C:\\Windows\\System32\\calc.exe"));
        assert!(!is_web_link("https://example.com/a b"));
        assert!(!is_web_link("https://example.com/\n--flag"));
        assert!(open_link("ms-settings:".into()).is_err());
    }
}
