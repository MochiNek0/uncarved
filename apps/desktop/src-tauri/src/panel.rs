// 右栏的"终端"（src/ui/Panel.tsx）：窗口自己的事，不经过 jade。用伪终端（Windows 上是 ConPTY）起一个 shell，输出经 Channel 交给前端的 xterm.js，
// 键入和窗口大小经 term_write、term_resize 交回来。shell 只能是 term_shells 列出的那几个，前端只给它的 id。
// "工作区文件"（列目录、读文件）搬到了 jade 那边（apps/jade/plugins/webui/files.ts，docs/design/web.md 4.4）；
// 这里留着 inside，HTML 预览的服务（preview.rs）用它

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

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

// ---- 终端 ----

#[derive(Serialize, Clone)]
pub struct ShellInfo {
    id: String,
    label: String,
}

struct ShellCmd {
    info: ShellInfo,
    program: PathBuf,
    args: Vec<&'static str>,
}

fn shell(id: &str, label: &str, program: PathBuf, args: Vec<&'static str>) -> ShellCmd {
    ShellCmd { info: ShellInfo { id: id.into(), label: label.into() }, program, args }
}

/// Git for Windows 的 bash：从 PATH 里的 git.exe 往上找（…\Git\cmd\git.exe → …\Git\bin\bash.exe），再找常见的安装位置。
/// 不用 System32 里的 bash.exe（那是 WSL）
#[cfg(windows)]
fn git_bash(path: &std::ffi::OsStr) -> Option<PathBuf> {
    let from_git = super::find("git.exe", path).and_then(|git| git.ancestors().skip(1).take(3).map(|d| d.join("bin").join("bash.exe")).find(|p| p.is_file()));
    let installed = [("ProgramFiles", "Git"), ("ProgramW6432", "Git"), ("LOCALAPPDATA", "Programs\\Git")];
    from_git.or_else(|| {
        installed
            .iter()
            .filter_map(|(var, sub)| std::env::var_os(var).map(|base| PathBuf::from(base).join(sub).join("bin").join("bash.exe")))
            .find(|p| p.is_file())
    })
}

/// 能起的 shell，第一个是默认的
fn shells() -> Vec<ShellCmd> {
    let path = super::search_path();
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        let system = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("C:\\Windows")).join("System32");
        let ps = system.join("WindowsPowerShell").join("v1.0").join("powershell.exe");
        if ps.is_file() {
            out.push(shell("powershell", "PowerShell", ps, vec!["-NoLogo"]));
        }
        if let Some(p) = super::find("pwsh.exe", &path) {
            out.push(shell("pwsh", "PowerShell 7", p, vec!["-NoLogo"]));
        }
        let cmd = std::env::var_os("ComSpec").map(PathBuf::from).unwrap_or_else(|| system.join("cmd.exe"));
        out.push(shell("cmd", "Command Prompt", cmd, vec![]));
        if let Some(p) = git_bash(&path) {
            out.push(shell("gitbash", "Git Bash", p, vec!["--login", "-i"]));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = &path;
        let sh = std::env::var_os("SHELL").map(PathBuf::from).filter(|p| p.is_file()).unwrap_or_else(|| PathBuf::from("/bin/sh"));
        let name = sh.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "sh".into());
        out.push(shell("login", &name, sh, vec!["-l"]));
    }
    out
}

#[tauri::command]
pub fn term_shells() -> Vec<ShellInfo> {
    shells().into_iter().map(|s| s.info).collect()
}

/// 给前端的：终端的一段输出，或者 shell 退出了
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TermEvent {
    Data { data: String },
    Exit { code: Option<u32> },
}

struct Term {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct Terms {
    next: Mutex<u32>,
    map: Arc<Mutex<HashMap<u32, Term>>>,
}

/// 读到的字节里能解码的部分：末尾不完整的 UTF-8 字符留到下一次（一个汉字可能被拆在两次读里）
fn take_utf8(pending: &mut Vec<u8>) -> String {
    let valid = match std::str::from_utf8(pending) {
        Ok(_) => pending.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        // 真的不是 UTF-8：照替换字符解出来，不卡住
        Err(_) => pending.len(),
    };
    let s = String::from_utf8_lossy(&pending[..valid]).into_owned();
    pending.drain(..valid);
    s
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 }
}

/// 在 cwd 起一个终端：shell 是 term_shells 给的 id
#[tauri::command]
pub fn term_start(terms: State<'_, Terms>, cwd: String, shell: String, cols: u16, rows: u16, on_event: Channel<TermEvent>) -> Result<u32, String> {
    let sh = shells().into_iter().find(|s| s.info.id == shell).ok_or_else(|| format!("no shell {shell}"))?;
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| format!("cannot open a terminal: {e}"))?;
    let mut cmd = CommandBuilder::new(&sh.program);
    cmd.args(&sh.args);
    cmd.cwd(&cwd);
    cmd.env("PATH", super::search_path());
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // Git Bash 的 /etc/profile 不带它时会 cd 到家目录
    cmd.env("CHERE_INVOKING", "1");
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("cannot start {}: {e}", sh.program.display()))?;
    // 留着 slave 的话 shell 退出了读端也收不到 EOF
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let killer = child.clone_killer();

    let id = {
        let mut next = terms.next.lock().unwrap();
        *next += 1;
        *next
    };
    terms.map.lock().unwrap().insert(id, Term { writer, master: pair.master, killer });

    // 等 shell 退出，然后丢掉伪终端（Windows 上读端要等它关了才收到 EOF）
    let map = terms.map.clone();
    let waiter = thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        map.lock().unwrap().remove(&id);
        code
    });
    // 读输出交给前端；读完时报告退出码。前端的通道没了（页面重新加载）就结束 shell
    let map = terms.map.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut pending = Vec::new();
        let mut open = true;
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            pending.extend_from_slice(&buf[..n]);
            let data = take_utf8(&mut pending);
            if open && !data.is_empty() && on_event.send(TermEvent::Data { data }).is_err() {
                open = false;
                if let Some(t) = map.lock().unwrap().get_mut(&id) {
                    let _ = t.killer.kill();
                }
            }
        }
        let code = waiter.join().ok().flatten();
        let _ = on_event.send(TermEvent::Exit { code });
    });
    Ok(id)
}

#[tauri::command]
pub fn term_write(terms: State<'_, Terms>, id: u32, data: String) -> Result<(), String> {
    let mut map = terms.map.lock().unwrap();
    let t = map.get_mut(&id).ok_or("the terminal has exited")?;
    t.writer.write_all(data.as_bytes()).and_then(|_| t.writer.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn term_resize(terms: State<'_, Terms>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = terms.map.lock().unwrap();
    let t = map.get(&id).ok_or("the terminal has exited")?;
    t.master.resize(size(cols, rows)).map_err(|e| e.to_string())
}

/// 关掉终端的 tab：结束它的 shell
#[tauri::command]
pub fn term_stop(terms: State<'_, Terms>, id: u32) {
    if let Some(t) = terms.map.lock().unwrap().get_mut(&id) {
        let _ = t.killer.kill();
    }
}

/// 窗口关了：结束全部终端
pub fn stop_all(terms: &Terms) {
    for t in terms.map.lock().unwrap().values_mut() {
        let _ = t.killer.kill();
    }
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

    #[test]
    fn a_character_split_between_reads_waits_for_its_rest() {
        let bytes = "中".as_bytes();
        let mut pending = bytes[..2].to_vec();
        assert_eq!(take_utf8(&mut pending), "");
        pending.extend_from_slice(&bytes[2..]);
        assert_eq!(take_utf8(&mut pending), "中");
        assert!(pending.is_empty());
    }
}
