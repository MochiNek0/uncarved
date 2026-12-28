// 桌面版的启动页（main.tsx）把它 localStorage 里窗口的东西带在网址的 # 后面（carry）：网页换了 origin，拿不到原来那份。
// 自己还没有的键才收下，免得盖掉网页这边后来改过的。要在 prefs.ts 读 localStorage 之前执行，所以 web.tsx 第一个 import 它

/** 带来的、以前存在窗口里的文件夹（jade.folders，再早是 jade.lastFolder）：web.tsx 把它并进 jade 那边记的（只并一次，见 FOLDERS_CARRIED） */
export let carriedFolders: string[] = [];

/** 这个 origin 已经把带来的文件夹并进 jade 那边了：启动页每次都带，并过之后用户删掉的不再回来 */
export const FOLDERS_CARRIED = "jade.foldersCarried";

/** 启动页会带的键（apps/desktop/src/main.tsx 的 CARRY）。别的（例如令牌 jade.token）一律不收 */
const KEYS = new Set(["jade.prefs", "jade.updateCheck", "jade.updateCheck:prerelease", "jade.folders", "jade.lastFolder"]);

const hash = location.hash;
if (hash.startsWith("#carry=")) {
  let got: Record<string, unknown> = {};
  // 只有桌面版的窗口有启动页；浏览器里带着它的网址是别人给的链接，只从地址栏去掉
  if ("__TAURI_INTERNALS__" in window) try {
    const parsed = JSON.parse(decodeURIComponent(hash.slice("#carry=".length))) as unknown;
    if (parsed && typeof parsed === "object") got = parsed as Record<string, unknown>;
  } catch {
    // 带坏了就当没带
  }
  // 每个键各管各的：一个坏了不耽误别的
  for (const [k, v] of Object.entries(got)) {
    if (typeof v !== "string" || !KEYS.has(k)) continue;
    try {
      if (k === "jade.folders") {
        const list = JSON.parse(v) as unknown;
        if (Array.isArray(list)) carriedFolders = list.filter((f): f is string => typeof f === "string");
      } else if (k === "jade.lastFolder") {
        // 有 jade.folders（哪怕是空的）就以它为准
        if (!("jade.folders" in got)) carriedFolders = [v];
      } else if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
    } catch {
      // 这一个键坏了：跳过
    }
  }
  history.replaceState(null, "", location.pathname + location.search);
}
