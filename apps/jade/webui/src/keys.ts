// 插件的键（keys@1）：窗口里的按键换成 keys@1 的写法（ctrl+x、alt+x、shift+tab，jade/keys 的 KEY_SPEC）

/** 窗口编辑文字要用的键，插件登记了也不接（粘贴、剪切、撤销、重做） */
const EDITING_KEYS = new Set(["ctrl+v", "ctrl+x", "ctrl+z", "ctrl+y"]);

/** 按键 → keys@1 的写法；不是这几种、或者是编辑文字要用的键时 undefined */
export function keySpec(e: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): string | undefined {
  if (e.metaKey) return undefined;
  const k = e.key.toLowerCase();
  let spec: string | undefined;
  if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.altKey) spec = "shift+tab";
  else if (e.ctrlKey && !e.altKey && !e.shiftKey && /^[a-z]$/.test(k)) spec = `ctrl+${k}`;
  else if (e.altKey && !e.ctrlKey && !e.shiftKey && /^[a-z0-9]$/.test(k)) spec = `alt+${k}`;
  return spec && !EDITING_KEYS.has(spec) ? spec : undefined;
}
