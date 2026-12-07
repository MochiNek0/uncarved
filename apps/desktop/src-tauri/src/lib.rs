// 桌面版的外壳：窗口，加上一根到 `jade --desktop` 的管道（docs/design/desktop.md 第 2 节）。
//
// 这里只管进程：找到 jade、按工作区起一个 `jade --desktop`、把它 stdout 的每一行原样交给前端、把前端给的行写进它的 stdin、
// stderr 记进日志。JSON-RPC 全在前端（TypeScript，复用 @uncarved/jade-api/rpc 的 Rpc），这里不解析协议。

use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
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

/// 在 PATH 里找一个程序。Windows 上 npm 装的是 jade.cmd，不带扩展名的那个是给 sh 用的，跳过
fn find(name: &str) -> Option<PathBuf> {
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
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for ext in &exts {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 要执行的 jade：环境变量 JADE_DESKTOP_JADE 给的命令（开发时用仓库里的，例如 "bun C:/src/uncarved/apps/jade/bin/jade.js"，按空白分开），
/// 否则是 PATH 里的 jade（desktop.md 2.3）
fn jade_command() -> Result<(PathBuf, Vec<String>), String> {
    if let Ok(cmd) = std::env::var("JADE_DESKTOP_JADE") {
        let mut parts = cmd.split_whitespace().map(String::from);
        let program = parts.next().ok_or("JADE_DESKTOP_JADE is empty")?;
        let found = find(&program).ok_or_else(|| format!("cannot find {program} (from JADE_DESKTOP_JADE)"))?;
        return Ok((found, parts.collect()));
    }
    find("jade")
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Procs::default())
        .invoke_handler(tauri::generate_handler![jade_start, jade_send, jade_stop, initial_folder])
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
        assert_eq!(find(exe.to_str().unwrap()), Some(exe.clone()));
        assert_eq!(find("surely-no-such-program-here"), None);
        // cargo 一定在 PATH 里
        assert!(find("cargo").is_some());
    }
}
