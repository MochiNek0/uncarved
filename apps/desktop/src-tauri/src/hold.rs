// 在任何窗口里按住一个键，和屏幕底部的一行字（WebContext.onHoldKey、screenNote）。网页做不到这两样：窗口不在前面时它看不到键盘。
//
// 只看 KEY 这一个键，别的键只知道"按了别的"，不记、不传给网页。没有插件要时不装键盘钩子。现在只有 Windows。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

/// 按下之后这么久还按着、也没按别的，才算按住：右 Ctrl + C 这样的快捷键不会一闪一闪地开麦克风
#[cfg_attr(not(windows), allow(dead_code))]
const SETTLE: Duration = Duration::from_millis(150);

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum Key {
    Down,
    Up,
    /// 按了别的键
    Other,
}

/// 键盘的事件变成 down、up、cancel
#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
struct Hold {
    phase: Phase,
}
#[derive(Default, Clone, Copy, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum Phase {
    #[default]
    Idle,
    /// 按下了，到这个时刻还按着就算按住
    Pressed(Instant),
    Held,
    /// 这次按下是快捷键：松开之前都不算
    Spoiled,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Hold {
    fn key(&mut self, key: Key, now: Instant) -> Option<&'static str> {
        let (next, say) = match (self.phase, key) {
            (Phase::Idle, Key::Down) => (Phase::Pressed(now + SETTLE), None),
            (Phase::Held, Key::Up) => (Phase::Idle, Some("up")),
            (_, Key::Up) => (Phase::Idle, None),
            (Phase::Held, Key::Other) => (Phase::Spoiled, Some("cancel")),
            (Phase::Pressed(_), Key::Other) => (Phase::Spoiled, None),
            // 按住不放时自动重复的按下
            (p, _) => (p, None),
        };
        self.phase = next;
        say
    }
    fn tick(&mut self, now: Instant) -> Option<&'static str> {
        match self.phase {
            Phase::Pressed(at) if now >= at => {
                self.phase = Phase::Held;
                Some("down")
            }
            _ => None,
        }
    }
    /// 最多等多久再来 tick
    fn wait(&self, now: Instant) -> Duration {
        match self.phase {
            Phase::Pressed(at) => at.saturating_duration_since(now),
            // 看看键是不是真的还按着
            Phase::Held | Phase::Spoiled => Duration::from_millis(300),
            Phase::Idle => Duration::from_secs(3600),
        }
    }
}

/// 开始或不再看那个键
#[tauri::command]
pub async fn watch_key(app: AppHandle, on: bool) -> Result<(), String> {
    #[cfg(windows)]
    return keys::watch(app, on);
    #[cfg(not(windows))]
    {
        let _ = (app, on);
        Err("holding a key in any window is only available on Windows".into())
    }
}

#[cfg(windows)]
mod keys {
    use super::{Hold, Key, Phase};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{mpsc, Mutex};
    use std::thread;
    use std::time::Instant;
    use tauri::{AppHandle, Emitter};
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_RCONTROL};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLKHF_UP, MSG, WH_KEYBOARD_LL, WM_QUIT,
    };

    /// 网页那边叫它的名字（KeyboardEvent.code）
    const NAME: &str = "ControlRight";
    static SEND: Mutex<Option<mpsc::Sender<Key>>> = Mutex::new(None);
    /// 装着钩子的线程，0 是没有
    static THREAD: AtomicU32 = AtomicU32::new(0);

    /// 那个键没按着（按钩子送出去的算）：这时别的键不影响什么，不送，免得在哪里打字都把下面的线程叫醒一次
    static QUIET: AtomicBool = AtomicBool::new(true);

    #[derive(Clone, serde::Serialize)]
    struct Event {
        key: &'static str,
        state: &'static str,
    }

    /// 程序注入的键（jade 自己打的字也是）不算。测试时（只有调试版）可以算上
    fn ignored(flags: u32) -> bool {
        flags & LLKHF_INJECTED != 0 && !(cfg!(debug_assertions) && std::env::var_os("JADE_DESKTOP_TEST_KEYS").is_some())
    }

    /// 每个键都要经过它：只往队列里放一下就返回，慢了系统会把钩子摘掉
    unsafe extern "system" fn hook(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
        if code >= 0 {
            let k = unsafe { &*(l as *const KBDLLHOOKSTRUCT) };
            if !ignored(k.flags) {
                let up = k.flags & LLKHF_UP != 0;
                let key = match (k.vkCode == VK_RCONTROL as u32, up) {
                    (true, false) => Some(Key::Down),
                    (true, true) => Some(Key::Up),
                    (false, false) if !QUIET.load(Ordering::Relaxed) => Some(Key::Other),
                    (false, _) => None,
                };
                if let (Some(key), Ok(send)) = (key, SEND.try_lock()) {
                    if let Some(s) = send.as_ref() {
                        let _ = s.send(key);
                        // 送出去了才算：Up 之后 Hold 一定是 Idle
                        if key != Key::Other {
                            QUIET.store(key == Key::Up, Ordering::Relaxed);
                        }
                    }
                }
            }
        }
        unsafe { CallNextHookEx(std::ptr::null_mut(), code, w, l) }
    }

    pub fn watch(app: AppHandle, on: bool) -> Result<(), String> {
        let mut send = SEND.lock().unwrap();
        if !on {
            // 队列没了，下面的线程跟着结束
            *send = None;
            let id = THREAD.swap(0, Ordering::SeqCst);
            if id != 0 {
                unsafe { PostThreadMessageW(id, WM_QUIT, 0, 0) };
            }
            return Ok(());
        }
        if send.is_some() {
            return Ok(());
        }
        let (ready, started) = mpsc::channel::<bool>();
        thread::spawn(move || unsafe {
            let h = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook), GetModuleHandleW(std::ptr::null()), 0);
            if !h.is_null() {
                THREAD.store(GetCurrentThreadId(), Ordering::SeqCst);
            }
            let _ = ready.send(!h.is_null());
            if h.is_null() {
                return;
            }
            let mut m: MSG = std::mem::zeroed();
            while GetMessageW(&mut m, std::ptr::null_mut(), 0, 0) > 0 {}
            UnhookWindowsHookEx(h);
        });
        if !started.recv().unwrap_or(false) {
            return Err("Windows did not let jade watch the key".into());
        }
        let (tx, rx) = mpsc::channel::<Key>();
        QUIET.store(true, Ordering::Relaxed);
        *send = Some(tx);
        thread::spawn(move || {
            let mut hold = Hold::default();
            let say = |state: Option<&'static str>| {
                if let Some(state) = state {
                    let _ = app.emit_to("main", "hold-key", Event { key: NAME, state });
                }
            };
            loop {
                match rx.recv_timeout(hold.wait(Instant::now())) {
                    Ok(key) => say(hold.key(key, Instant::now())),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        // 松开的那一下没看到（锁屏、切到管理员权限的窗口）。先看这个：刚按下就这样的不算按住
                        if hold.phase != Phase::Idle && unsafe { GetAsyncKeyState(VK_RCONTROL as i32) } >= 0 {
                            say(hold.key(Key::Up, Instant::now()));
                            QUIET.store(true, Ordering::Relaxed);
                        } else {
                            say(hold.tick(Instant::now()));
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            }
        });
        Ok(())
    }
}

const NOTE: &str = "note";
/// 一次只做一件：第一次要建窗口，这时来的"收起"看不到它，它就一直留在屏幕上
static NOTING: Mutex<Noting> = Mutex::new(Noting { hidden: None, waiting: false });
struct Noting {
    /// 收起着，从这个时刻起
    hidden: Option<Instant>,
    /// 有线程等着关掉收起的窗口（close_when_idle）
    waiting: bool,
}
/// 收起这么久没再用就关掉窗口：它是一整个 WebView，留着一直占内存。再要时重建，慢几百毫秒
const NOTE_IDLE: Duration = Duration::from_secs(120);
/// 窗口的大小（逻辑像素）：字居中放在里面，其余透明、点得穿
const NOTE_SIZE: (f64, f64) = (760.0, 48.0);
/// 离任务栏多远：jade 操作桌面时底下还有它自己的一行字，放在那上面
const NOTE_BOTTOM: f64 = 62.0;

/// 在鼠标所在的显示器底部显示一行字；text 是空的时收起
#[tauri::command]
pub async fn screen_note(app: AppHandle, text: Option<String>) -> Result<(), String> {
    // 建窗口、等锁都可能要一会儿
    tauri::async_runtime::spawn_blocking(move || show_note(&app, text)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

/// 页面要换掉了（回启动页）：叫它收起、不再看键盘的那个页面没有了。另起一个线程：等别的先做完时不能占着主线程，建窗口要用它
pub fn reset(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        #[cfg(windows)]
        let _ = keys::watch(app.clone(), false);
        let _ = show_note(&app, None);
    });
}

/// 显示、收起，不动焦点。Windows 上 tao 的 show() 会激活窗口（只有建好时那一次不会）：jade 自己的窗口在前面时，输入框就没了焦点。
/// 收起也要自己来：tao 不知道它显示着，hide() 什么都不做
#[cfg(windows)]
fn set_shown(window: &tauri::WebviewWindow, shown: bool) -> tauri::Result<()> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE};
    let hwnd = window.hwnd()?;
    unsafe { ShowWindow(hwnd.0 as _, if shown { SW_SHOWNOACTIVATE } else { SW_HIDE }) };
    Ok(())
}
#[cfg(not(windows))]
fn set_shown(window: &tauri::WebviewWindow, shown: bool) -> tauri::Result<()> {
    if shown {
        window.show()
    } else {
        window.hide()
    }
}

/// 等收起的窗口闲够 NOTE_IDLE 就关掉；中间又显示了就不等了，下次收起时再来
fn close_when_idle(app: AppHandle) {
    let mut wait = NOTE_IDLE;
    loop {
        std::thread::sleep(wait);
        let mut noting = NOTING.lock().unwrap_or_else(|e| e.into_inner());
        let idle = noting.hidden.map(|t| t.elapsed());
        if let Some(rest) = idle.and_then(|t| NOTE_IDLE.checked_sub(t)).filter(|r| !r.is_zero()) {
            wait = rest;
            continue;
        }
        noting.waiting = false;
        if idle.is_some() {
            close_note(&app);
            // 关是交给主线程做的：拿着锁等它真的没了，不然接着来的"显示"会拿到正在关的那个
            for _ in 0..100 {
                if app.get_webview_window(NOTE).is_none() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        return;
    }
}

fn show_note(app: &AppHandle, text: Option<String>) -> tauri::Result<()> {
    let mut noting = NOTING.lock().unwrap_or_else(|e| e.into_inner());
    let window = app.get_webview_window(NOTE);
    let Some(text) = text.filter(|t| !t.trim().is_empty()) else {
        let Some(w) = window else { return Ok(()) };
        noting.hidden = Some(Instant::now());
        if !noting.waiting {
            noting.waiting = true;
            let app = app.clone();
            std::thread::spawn(move || close_when_idle(app));
        }
        return set_shown(&w, false);
    };
    noting.hidden = None;
    // 页面还没加载好时写在网址里，好了以后改字
    let line: String = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect();
    let set = format!("window.note = {0}; document.getElementById('t') && (document.getElementById('t').textContent = {0})", serde_json::to_string(&line)?);
    let window = match window {
        Some(w) => {
            w.eval(&set)?;
            w
        }
        None => {
            let w = tauri::WebviewWindowBuilder::new(app, NOTE, tauri::WebviewUrl::App("note.html".into()))
                .title("jade")
                .inner_size(NOTE_SIZE.0, NOTE_SIZE.1)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .resizable(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .focused(false)
                .focusable(false)
                .content_protected(true)
                .visible(false)
                .initialization_script(format!("{set}; addEventListener('DOMContentLoaded', () => {{ document.getElementById('t').textContent = window.note }})"))
                .build()?;
            w.set_ignore_cursor_events(true)?;
            w
        }
    };
    let at = app.cursor_position().ok().and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten());
    if let Some(m) = at.or(app.primary_monitor()?) {
        let (k, r) = (m.scale_factor(), m.work_area());
        let (w, h) = ((NOTE_SIZE.0 * k) as i32, (NOTE_SIZE.1 * k) as i32);
        window.set_position(tauri::PhysicalPosition::new(r.position.x + (r.size.width as i32 - w) / 2, r.position.y + r.size.height as i32 - h - (NOTE_BOTTOM * k) as i32))?;
    }
    set_shown(&window, true)
}

pub fn close_note(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(NOTE) {
        let _ = w.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holding_the_key_alone_is_down_then_up() {
        let (mut h, t) = (Hold::default(), Instant::now());
        assert_eq!(h.key(Key::Down, t), None);
        assert_eq!(h.tick(t + SETTLE / 2), None);
        assert_eq!(h.tick(t + SETTLE), Some("down"));
        // 自动重复
        assert_eq!(h.key(Key::Down, t + SETTLE * 2), None);
        assert_eq!(h.key(Key::Up, t + SETTLE * 3), Some("up"));
        assert_eq!(h.key(Key::Down, t + SETTLE * 4), None);
        assert_eq!(h.wait(t + SETTLE * 4), SETTLE);
    }

    #[test]
    fn a_tap_and_a_shortcut_are_not_a_hold() {
        let (mut h, t) = (Hold::default(), Instant::now());
        h.key(Key::Down, t);
        assert_eq!(h.key(Key::Up, t), None);
        assert_eq!(h.tick(t + SETTLE * 2), None);
        // 右 Ctrl + C
        h.key(Key::Down, t);
        assert_eq!(h.key(Key::Other, t), None);
        assert_eq!(h.tick(t + SETTLE * 2), None);
        assert_eq!(h.key(Key::Down, t), None);
        assert_eq!(h.tick(t + SETTLE * 4), None);
        assert_eq!(h.key(Key::Up, t), None);
        // 按住以后又按了别的
        h.key(Key::Down, t);
        assert_eq!(h.tick(t + SETTLE), Some("down"));
        assert_eq!(h.key(Key::Other, t), Some("cancel"));
        assert_eq!(h.key(Key::Up, t), None);
        // 平常打字
        assert_eq!(h.key(Key::Other, t), None);
        assert!(h.wait(t) > Duration::from_secs(60));
    }
}
