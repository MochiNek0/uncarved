// 第一帧之前定下主题（同 prefs.ts 的 jade.prefs）：启动画面和窗口的底色不闪成另一种颜色。CSP 不许内联脚本，所以是个文件
try {
  var t = JSON.parse(localStorage.getItem("jade.prefs") || "null");
  if (t && (t.theme === "light" || t.theme === "dark")) document.documentElement.dataset.theme = t.theme;
} catch (e) {}
