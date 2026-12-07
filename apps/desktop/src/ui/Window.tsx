// 窗口自己画的标题栏的按钮（tauri.conf.json 里 decorations: false）：最小化、最大化 / 还原、关闭，固定在窗口右上角。
// 拖动和双击最大化靠标题栏上的 data-tauri-drag-region。不用 @tauri-apps/api/window：它要带上整个窗口模块，这里直接调 window 插件的命令

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createSignal, onCleanup } from "solid-js";
import { I } from "./icons.tsx";

const win = <T,>(command: string) => invoke<T>(`plugin:window|${command}`, { label: "main" });

export function WindowControls() {
  const [maximized, setMaximized] = createSignal(false);
  const check = () => void win<boolean>("is_maximized").then(setMaximized, () => {});
  check();
  let off: (() => void) | undefined;
  let gone = false;
  void listen("tauri://resize", check).then(
    (f) => (gone ? f() : (off = f)),
    () => {},
  );
  onCleanup(() => {
    gone = true;
    off?.();
  });
  return (
    <div class="window-controls">
      <button title="Minimize" onClick={() => void win("minimize").catch(() => {})}>
        <I.minimize size={16} />
      </button>
      <button title={maximized() ? "Restore" : "Maximize"} onClick={() => void win("toggle_maximize").then(check, () => {})}>
        {maximized() ? <I.restore size={13} /> : <I.maximize size={13} />}
      </button>
      <button class="close" title="Close" onClick={() => void win("close").catch(() => {})}>
        <I.close size={16} />
      </button>
    </div>
  );
}
