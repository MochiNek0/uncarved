// 右栏预览 HTML 文件（src/ui/Files.tsx）：iframe 从 127.0.0.1 上的一个只读静态文件服务取文件，网址是
// http://127.0.0.1:<端口>/<令牌>/<工作区的 id>/<工作区里的相对路径>，页面里相对路径的 css、js、图片照常加载。
// 照 ZCode 的 loopback lease、dsh-desktop 的 127.0.0.1：
//
// - Tauri 把自己注册的协议（以前用的 preview://）当成本地页面、可以调命令，WebView2 又把 Tauri 的脚本注进每个 iframe；
//   127.0.0.1 对 Tauri 是外面的网址，没有 capability 放行它，调命令一律被 ACL 拒绝。再加上前端的 sandbox（不给
//   allow-same-origin，origin 是 null）和这里每个页面带的 CSP（connect-src 里没有 ipc），一共三层；
// - 端口随机，网址里带一个 128 位的随机令牌（每次启动换一个），只认 Host 是 127.0.0.1:<端口> 的请求（DNS rebinding）：
//   电脑上别的网页猜不到网址，读不到工作区的文件；
// - 工作区的 id 也是随机的（每次启动、每个文件夹各一个 128 位的），不是文件夹路径的哈希：运行脚本的页面知道自己工作区的网址，
//   但猜不到别的工作区的，读不到它们的文件（desktop.md：页面只能读同一个工作区里的文件）。所以 ACAO 可以是 *（页面的 origin 是 null）；
// - 只给 preview_root 登记过的工作区里的文件（同 panel::inside 的检查，解开链接后也要在里面），.git 下的不给；只读，只认 GET、HEAD。
//
// 两种模式，看网址的 ?mode=：
// - static（默认）：前端的 iframe 是 sandbox=""，脚本不跑；CSP 只许这个服务上的 css、图片、字体，网上的什么都不加载；
// - run：iframe 是 sandbox="allow-scripts"；网上的 css、js、图片照常加载，页面能 fetch 同一个工作区里的文件（同本地起个静态服务器看）

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Component, Path};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::State;

/// 一个文件最大 50 MB
const MAX_BYTES: u64 = 50 * 1024 * 1024;

/// 登记了的工作区：id → 文件夹
type Roots = Arc<Mutex<HashMap<String, String>>>;

/// 起好的服务：端口和令牌
struct Server {
    port: u16,
    token: String,
    roots: Roots,
    /// 文件夹 → 它的 id（随机的，同一个文件夹这次启动里一直是同一个）
    ids: Mutex<HashMap<String, String>>,
}

#[derive(Default)]
pub struct Preview {
    server: OnceLock<Result<Server, String>>,
}

#[derive(Serialize)]
pub struct Root {
    /// 这个工作区的网址前缀：http://127.0.0.1:<端口>/<令牌>/<id>/，后面接相对路径
    base: String,
}

/// 128 位随机数：两个 RandomState（系统的随机数做种子）各出 64 位。不为它引新依赖
fn random_token() -> String {
    let half = || RandomState::new().build_hasher().finish();
    format!("{:016x}{:016x}", half(), half())
}

fn start() -> Result<Server, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("cannot start the preview server: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let server = Server { port, token: random_token(), roots: Roots::default(), ids: Mutex::default() };
    let (token, roots) = (server.token.clone(), server.roots.clone());
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (token, roots) = (token.clone(), roots.clone());
            thread::spawn(move || {
                let _ = answer(stream, port, &token, &roots);
            });
        }
    });
    Ok(server)
}

/// 登记一个工作区，给它的网址前缀（同一个文件夹总是同一个 id）；第一次用时起服务
#[tauri::command]
pub fn preview_root(preview: State<'_, Preview>, cwd: String) -> Result<Root, String> {
    let server = preview.server.get_or_init(start).as_ref().map_err(Clone::clone)?;
    let id = server.register(cwd);
    Ok(Root { base: format!("http://127.0.0.1:{}/{}/{id}/", server.port, server.token) })
}

impl Server {
    /// 登记一个文件夹，给它的 id：第一次登记时随机取一个，之后同一个文件夹（同 remote_image::key 认的写法）还是它
    fn register(&self, cwd: String) -> String {
        let id = self.ids.lock().unwrap().entry(super::remote_image::key(&cwd)).or_insert_with(random_token).clone();
        self.roots.lock().unwrap().insert(id.clone(), cwd);
        id
    }
}

fn mime(path: &Path) -> &'static str {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "txt" | "md" | "csv" => "text/plain; charset=utf-8",
        "xml" => "application/xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

/// 页面的 CSP。两种都：不许连 Tauri 的 ipc（connect-src 里没有它）、不许嵌窗口自己（frame-src）、不许提交表单
fn csp(port: u16, run: bool) -> String {
    let me = format!("http://127.0.0.1:{port}");
    if run {
        format!("default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src https: wss: data: blob: {me}; frame-src https: {me}; form-action 'none'")
    } else {
        format!("default-src 'none'; style-src {me} 'unsafe-inline'; img-src {me} data: blob:; font-src {me} data:; media-src {me}; form-action 'none'")
    }
}

#[derive(Debug, PartialEq)]
struct Reply {
    status: u16,
    mime: &'static str,
    body: Vec<u8>,
}

fn not_found(why: String) -> Reply {
    Reply { status: 404, mime: "text/plain; charset=utf-8", body: why.into_bytes() }
}

/// 网址的路径（"/<令牌>/<id>/<相对路径>"，百分号编码，不带 ?）→ 文件的内容
fn serve(token: &str, roots: &Mutex<HashMap<String, String>>, uri_path: &str) -> Reply {
    let rest = uri_path.trim_start_matches('/');
    let Some(rest) = rest.strip_prefix(token).and_then(|r| r.strip_prefix('/')) else {
        return not_found("not found".into());
    };
    let (id, rel) = rest.split_once('/').unwrap_or((rest, ""));
    let Some(cwd) = roots.lock().unwrap().get(id).cloned() else {
        return not_found(format!("unknown folder {id}"));
    };
    let rel = match percent_encoding::percent_decode_str(rel).decode_utf8() {
        Ok(r) => r.into_owned(),
        Err(_) => return not_found("bad path".into()),
    };
    if Path::new(&rel).components().any(|c| matches!(c, Component::Normal(n) if n == ".git")) {
        return not_found(format!("{rel} is not served"));
    }
    let mut full = match super::panel::inside(&cwd, &rel) {
        Ok(f) => f,
        Err(e) => return not_found(e),
    };
    if full.is_dir() {
        full = full.join("index.html");
    }
    match fs::metadata(&full) {
        Ok(m) if m.len() > MAX_BYTES => return not_found(format!("{rel} is larger than {} MB", MAX_BYTES / 1024 / 1024)),
        Err(e) => return not_found(format!("cannot read {rel}: {e}")),
        _ => {}
    }
    match fs::read(&full) {
        Ok(body) => Reply { status: 200, mime: mime(&full), body },
        Err(e) => not_found(format!("cannot read {rel}: {e}")),
    }
}

/// 答一个连接：读请求行和头（不认请求体），回一个响应就关掉
fn answer(stream: TcpStream, port: u16, token: &str, roots: &Mutex<HashMap<String, String>>) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let mut host = String::new();
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h)? == 0 || h.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.trim().eq_ignore_ascii_case("host") {
                host = v.trim().to_owned();
            }
        }
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let reply = if host != format!("127.0.0.1:{port}") {
        Reply { status: 403, mime: "text/plain; charset=utf-8", body: b"forbidden".to_vec() }
    } else if method != "GET" && method != "HEAD" {
        Reply { status: 405, mime: "text/plain; charset=utf-8", body: b"read only".to_vec() }
    } else {
        serve(token, roots, path)
    };
    let run = query.split('&').any(|kv| kv == "mode=run");
    let reason = match reply.status {
        200 => "OK",
        403 => "Forbidden",
        405 => "Method Not Allowed",
        _ => "Not Found",
    };
    let head = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Type: {}\r\nContent-Length: {}\r\nContent-Security-Policy: {}\r\nCache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
        reply.status,
        reply.mime,
        reply.body.len(),
        csp(port, run),
    );
    let mut out = stream;
    out.write_all(head.as_bytes())?;
    if method != "HEAD" {
        out.write_all(&reply.body)?;
    }
    out.flush()?;
    // 写完马上发 FIN，不等句柄全部关掉：Windows 上 accept 来的连接会被这期间启动的子进程（git、jade）继承，
    // 本进程关了自己的句柄，连接也还开着；子进程退出时系统强行重置它，浏览器可能连已经收到的响应一起丢掉。
    // shutdown 作用在连接本身，不管句柄在谁手里（去掉句柄的继承标志在装了分层网络驱动的机器上不管用）
    out.shutdown(Shutdown::Write)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn only_files_of_a_registered_folder_are_served() {
        let dir = std::env::temp_dir().join(format!("jade-preview-{}", std::process::id()));
        fs::create_dir_all(dir.join("site").join(".git")).unwrap();
        fs::write(dir.join("site").join("index.html"), "<h1>hi</h1>").unwrap();
        fs::write(dir.join("site").join("a b.css"), "h1{}").unwrap();
        fs::write(dir.join("site").join(".git").join("config"), "secret").unwrap();
        let roots = Mutex::new(HashMap::new());
        let cwd = dir.to_string_lossy().into_owned();
        roots.lock().unwrap().insert("w".to_owned(), cwd);
        let t = "tok";

        let page = serve(t, &roots, "/tok/w/site/index.html");
        assert_eq!((page.status, page.mime, page.body.as_slice()), (200, "text/html; charset=utf-8", b"<h1>hi</h1>".as_slice()));
        // 文件夹给它的 index.html；名字里的空格是百分号编码的
        assert_eq!(serve(t, &roots, "/tok/w/site").body, b"<h1>hi</h1>");
        assert_eq!(serve(t, &roots, "/tok/w/site/a%20b.css").mime, "text/css; charset=utf-8");

        // 没有令牌、令牌不对、没登记、出了工作区、.git 下的：都不给
        assert_eq!(serve(t, &roots, "/w/site/index.html").status, 404);
        assert_eq!(serve(t, &roots, "/tok2/w/site/index.html").status, 404);
        assert_eq!(serve(t, &roots, "/tok/x/site/index.html").status, 404);
        assert_eq!(serve(t, &roots, "/tok/w/site/.git/config").status, 404);
        assert_eq!(serve(t, &roots, "/tok/w/../x").status, 404);
        assert_eq!(serve(t, &roots, "/tok/w/site/%2e%2e/%2e%2e/x").status, 404);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn neither_mode_lets_a_page_reach_tauri() {
        for run in [false, true] {
            let p = csp(4000, run);
            assert!(!p.contains("ipc"));
            assert!(!p.contains("tauri.localhost"));
            assert!(p.contains("form-action 'none'"));
        }
        // 静态模式：网上的一概不加载，没有脚本
        assert!(!csp(4000, false).contains("https:"));
        assert!(!csp(4000, false).contains("script-src"));
    }

    #[test]
    fn the_server_answers_only_its_own_host() {
        let server = start().unwrap();
        let dir = std::env::temp_dir().join(format!("jade-preview-http-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.html"), "<p>ok</p>").unwrap();
        server.roots.lock().unwrap().insert("w".to_owned(), dir.to_string_lossy().into_owned());
        let get = |host: &str, path: &str| {
            let mut s = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
            write!(s, "GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out
        };
        let me = format!("127.0.0.1:{}", server.port);
        let ok = get(&me, &format!("/{}/w/a.html?mode=run", server.token));
        assert!(ok.starts_with("HTTP/1.1 200"));
        assert!(ok.ends_with("<p>ok</p>"));
        assert!(ok.contains("connect-src https:"));
        let still = get(&me, &format!("/{}/w/a.html", server.token));
        assert!(still.contains("default-src 'none'"));
        // 别的 Host（DNS rebinding）
        assert!(get("evil.example:80", &format!("/{}/w/a.html", server.token)).starts_with("HTTP/1.1 403"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_workspace_id_cannot_be_derived_from_its_folder() {
        let server = start().unwrap();
        let (a, b) = (server.register("C:/one".into()), server.register("C:/two".into()));
        assert_ne!(a, b);
        assert_eq!(server.register("C:/one".into()), a);
        // 不是路径的哈希：一个工作区里的页面算不出别的工作区的网址
        assert_ne!(a, super::super::remote_image::key("C:/one"));
        assert_eq!(a.len(), 32);
    }

    #[test]
    fn tokens_differ() {
        assert_ne!(random_token(), random_token());
        assert_eq!(random_token().len(), 32);
    }
}
