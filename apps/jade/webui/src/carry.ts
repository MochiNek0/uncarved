// 桌面版的启动页（main.tsx）把它 localStorage 里窗口的东西带在网址的 # 后面（carry）：网页换了 origin，拿不到原来那份。
// 自己还没有的键才收下，免得盖掉网页这边后来改过的。要在 prefs.ts 读 localStorage 之前执行，所以 web.tsx 第一个 import 它

/** 带来的、以前存在窗口里的文件夹（jade.folders，再早是 jade.lastFolder）：web.tsx 把它并进 jade 那边记的 */
export let carriedFolders: string[] = [];

const hash = location.hash;
if (hash.startsWith("#carry=")) {
  try {
    const got = JSON.parse(decodeURIComponent(hash.slice("#carry=".length))) as Record<string, unknown>;
    for (const [k, v] of Object.entries(got)) {
      if (typeof v !== "string") continue;
      if (k === "jade.folders") {
        const list = JSON.parse(v) as unknown;
        if (Array.isArray(list)) carriedFolders = list.filter((f): f is string => typeof f === "string");
      } else if (k === "jade.lastFolder") {
        if (!carriedFolders.length) carriedFolders = [v];
      } else if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
    }
  } catch {
    // 带坏了就当没带
  }
  history.replaceState(null, "", location.pathname + location.search);
}
