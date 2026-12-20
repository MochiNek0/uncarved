// 第一帧之前定下主题（同 prefs.ts 的 jade.prefs）：启动画面和窗口的底色不闪成另一种颜色。CSP 不许内联脚本，所以是个文件。
// jade --web 给页面时把它记着的主题写在 <html data-saved-theme> 上：有就照它，没有（从来没记过）才照这个 origin 的 localStorage
try {
  var root = document.documentElement;
  var saved = root.getAttribute("data-saved-theme");
  var t = saved !== null ? { theme: saved } : JSON.parse(localStorage.getItem("jade.prefs") || "null");
  if (t && (t.theme === "light" || t.theme === "dark")) root.dataset.theme = t.theme;
} catch (e) {}
