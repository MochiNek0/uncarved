// 第一帧之前定下主题（同 prefs.ts 的 jade.prefs）：启动画面和窗口的底色不闪成另一种颜色。CSP 不许内联脚本，所以是个文件。
// jade --web 给页面时把它记着的主题写在 <html data-saved-theme> 上：有就照它，没有（从来没记过）才照这个 origin 的 localStorage
try {
  var root = document.documentElement;
  var saved = root.getAttribute("data-saved-theme");
  var t = saved !== null ? { theme: saved } : JSON.parse(localStorage.getItem("jade.prefs") || "null");
  if (t && (t.theme === "light" || t.theme === "dark")) root.dataset.theme = t.theme;
} catch (e) {}
// 在桌面版的窗口里：启动画面和壳的启动页对齐（web.html）
if ("__TAURI_INTERNALS__" in window) document.documentElement.dataset.shell = "";
// 启动画面的动画按钟点放，不从头开始：桌面版从壳的启动页换到 jade 的页面时接得上。4800 ms 是两种动画（1.6 s、1.2 s）的公倍数
var began = Date.now();
document.documentElement.style.setProperty("--splash-at", `-${began % 4800}ms`);
// 第一帧可能晚几百毫秒才画出来（刚启动时），动画从那时才算起：补上
document.addEventListener("animationstart", (e) => {
  if (!e.animationName.startsWith("splash-")) return;
  for (const a of e.target.getAnimations()) a.currentTime = Date.now() - began;
});
