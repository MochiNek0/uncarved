// 右栏的"工作区文件"和"终端"两种 tab（src/ui/Panel.tsx）：都是窗口自己的事，不经过 jade。
//
// 文件：列一层目录、读一个文本文件来预览，只读、只读工作区里面的（路径是工作区里的相对路径，不能带 ..，
// 解开链接后也要还在工作区里）。终端：用伪终端（Windows 上是 ConPTY）起一个 shell，输出经 Channel 交给前端的 xterm.js，
// 键入和窗口大小经 term_write、term_resize 交回来。shell 只能是 term_shells 列出的那几个，前端只给它的 id

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

/// 一层目录最多列这么多项，多了的不列（前端说明还有）
const MAX_ENTRIES: usize = 2000;
/// 比这大的文件不预览
const MAX_TEXT: u64 = 1024 * 1024;
/// 前面这么多字节里有 NUL 就当二进制
const SNIFF: usize = 8000;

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

/// 预览读文件、列目录用的路径：相对路径要在工作区里（inside）；绝对路径是对话里点的工作区之外的文件链接
/// （例如装好的依赖包的源码），同 dsh 只读地给看，和 read_image 一样不限目录。HTML 预览服务（preview.rs）仍只给工作区里的
pub(crate) fn resolve(cwd: &str, path: &str) -> Result<PathBuf, String> {
    if Path::new(path).is_absolute() {
        return fs::canonicalize(path).map_err(|e| format!("cannot open {path}: {e}"));
    }
    inside(cwd, path)
}

#[derive(Serialize)]
pub struct Entry {
    name: String,
    dir: bool,
    /// git 忽略了它（.gitignore 等）：文件树里显示成灰的
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    ignored: bool,
}

#[derive(Serialize)]
pub struct Listing {
    entries: Vec<Entry>,
    /// 多于 MAX_ENTRIES 项，后面的没列
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    more: bool,
}

/// 列一层目录：文件夹在前，再按名字（不分大小写）；.git 不列。
/// check_ignored 时问 git 哪些被忽略了（前端知道上一层整个被忽略了时不问：里面的肯定也是）。
/// 要起 git，不在主线程上做
#[tauri::command]
pub async fn list_dir(cwd: String, path: String, check_ignored: bool) -> Result<Listing, String> {
    tauri::async_runtime::spawn_blocking(move || list(&cwd, &path, check_ignored)).await.map_err(|e| e.to_string())?
}

/// 这一层里 git 忽略了的名字（git check-ignore：认 .gitignore、.git/info/exclude、全局的忽略规则，跟踪着的不算）。
/// 一层只起一次 git；不是 git 仓库（退出码 128）、没装 git 时都当没有
fn ignored_names(dir: &Path, names: &[&str]) -> HashSet<String> {
    if names.is_empty() {
        return HashSet::new();
    }
    let mut cmd = Command::new("git");
    cmd.args(["check-ignore", "-z", "--stdin"]).current_dir(dir).env("PATH", super::search_path()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    super::no_window(&mut cmd);
    let Ok(mut child) = cmd.spawn() else { return HashSet::new() };
    // 另一个线程写：名字多时 git 边读边写，同一个线程先写完再读会互相等住
    let input: Vec<u8> = names.iter().flat_map(|n| n.bytes().chain([0])).collect();
    let writer = child.stdin.take().map(|mut stdin| thread::spawn(move || drop(stdin.write_all(&input))));
    let out = child.wait_with_output();
    if let Some(w) = writer {
        let _ = w.join();
    }
    out.map(|o| o.stdout.split(|b| *b == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect()).unwrap_or_default()
}

fn list(cwd: &str, path: &str, check_ignored: bool) -> Result<Listing, String> {
    let dir = resolve(cwd, path)?;
    let mut entries = Vec::new();
    for e in fs::read_dir(&dir).map_err(|e| format!("cannot read {path}: {e}"))?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        // 指向文件夹的链接也算文件夹（metadata 跟着链接走）
        let dir = fs::metadata(e.path()).is_ok_and(|m| m.is_dir());
        entries.push(Entry { name, dir, ignored: false });
    }
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    let more = entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);
    if check_ignored {
        let ignored = ignored_names(&dir, &entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>());
        for e in &mut entries {
            e.ignored = ignored.contains(&e.name);
        }
    }
    Ok(Listing { entries, more })
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    binary: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    too_large: bool,
}

fn sniff_text(bytes: Vec<u8>) -> TextFile {
    if bytes[..bytes.len().min(SNIFF)].contains(&0) {
        return TextFile { binary: true, ..Default::default() };
    }
    match String::from_utf8(bytes) {
        Ok(text) => TextFile { text: Some(text), ..Default::default() },
        Err(_) => TextFile { binary: true, ..Default::default() },
    }
}

/// 读一个文件来预览：太大的、二进制的（含 NUL 或不是 UTF-8）不给内容
#[tauri::command]
pub fn read_text(cwd: String, path: String) -> Result<TextFile, String> {
    let full = resolve(&cwd, &path)?;
    let size = fs::metadata(&full).map_err(|e| format!("cannot read {path}: {e}"))?.len();
    if size > MAX_TEXT {
        return Ok(TextFile { too_large: true, ..Default::default() });
    }
    fs::read(&full).map(sniff_text).map_err(|e| format!("cannot read {path}: {e}"))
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
        // 绝对路径（工作区外的文件链接）只读地给；相对路径照样不能出工作区
        assert!(resolve(&cwd, &abs).is_ok());
        assert!(resolve(&cwd, "../x").is_err());
        assert!(list(&cwd, &abs, false).is_ok());
        let listing = list(&cwd, "a", false).unwrap();
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(read_text(cwd, "a/b.txt".into()).unwrap().text.as_deref(), Some("hi"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn what_git_ignores_is_marked() {
        let dir = std::env::temp_dir().join(format!("jade-panel-git-{}", std::process::id()));
        fs::create_dir_all(dir.join("target")).unwrap();
        fs::write(dir.join(".gitignore"), "target/\n*.log\n").unwrap();
        fs::write(dir.join("a.log"), "").unwrap();
        fs::write(dir.join("main.rs"), "").unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        // 还不是 git 仓库：都不算忽略
        assert!(list(&cwd, "", true).unwrap().entries.iter().all(|e| !e.ignored));
        let git = Command::new("git").arg("init").arg("-q").current_dir(&dir).status();
        if git.is_ok_and(|s| s.success()) {
            let listing = list(&cwd, "", true).unwrap();
            let ignored: Vec<&str> = listing.entries.iter().filter(|e| e.ignored).map(|e| e.name.as_str()).collect();
            assert_eq!(ignored, ["target", "a.log"]);
            // 不问时不标
            assert!(list(&cwd, "", false).unwrap().entries.iter().all(|e| !e.ignored));
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn binary_files_are_not_previewed() {
        assert!(sniff_text(vec![b'a', 0, b'b']).binary);
        assert!(sniff_text(vec![0xff, 0xfe, 0x41]).binary);
        assert_eq!(sniff_text("中文".as_bytes().to_vec()).text.as_deref(), Some("中文"));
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
