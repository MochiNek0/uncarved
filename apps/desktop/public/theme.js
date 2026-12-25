// 第一帧之前定下主题（同 prefs.ts 的 jade.prefs）：启动画面和窗口的底色不闪成另一种颜色。CSP 不许内联脚本，所以是个文件
try {
  var t = JSON.parse(localStorage.getItem("jade.prefs") || "null");
  if (t && (t.theme === "light" || t.theme === "dark")) document.documentElement.dataset.theme = t.theme;
} catch (e) {}
// 启动画面的动画按钟点放，不从头开始：桌面版从壳的启动页换到 jade 的页面时接得上。4800 ms 是两种动画（1.6 s、1.2 s）的公倍数
var began = Date.now();
document.documentElement.style.setProperty("--splash-at", `-${began % 4800}ms`);
// 第一帧可能晚几百毫秒才画出来（刚启动时），动画从那时才算起：补上
document.addEventListener("animationstart", (e) => {
  if (!e.animationName.startsWith("splash-")) return;
  for (const a of e.target.getAnimations()) a.currentTime = Date.now() - began;
});
