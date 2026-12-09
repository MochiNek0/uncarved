// 发布版在 Windows 上不要多开一个控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    jade_desktop_lib::run()
}
