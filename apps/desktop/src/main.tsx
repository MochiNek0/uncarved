// 窗口的入口：用 Tauri 起 jade。侧栏列出用户加过的文件夹；先看命令行上给的文件夹，没给就看上次加的第一个

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { render } from "solid-js/web";
import { createApp, type Storage } from "./app.ts";
import { tauriSpawn } from "./tauri.ts";
import { Shell } from "./ui/Shell.tsx";
import "./styles.css";

const FOLDERS = "jade.folders";
/** 6a 只记一个文件夹：第一次启动时接过来 */
const LAST_FOLDER = "jade.lastFolder";

const storage: Storage = {
  folders() {
    try {
      const list = JSON.parse(localStorage.getItem(FOLDERS) ?? "null") as unknown;
      if (Array.isArray(list)) return list.filter((f): f is string => typeof f === "string");
    } catch {
      // 坏了就当没有
    }
    const last = localStorage.getItem(LAST_FOLDER);
    return last ? [last] : [];
  },
  setFolders(folders) {
    localStorage.setItem(FOLDERS, JSON.stringify(folders));
  },
};

const app = createApp(tauriSpawn, { storage });

const pickFolder = async () => {
  const dir = await open({ directory: true, multiple: false, title: "Add a folder" });
  return typeof dir === "string" ? dir : undefined;
};

const openFile = (cwd: string, path: string) => invoke<void>("open_file", { cwd, path });

render(() => <Shell app={app} pickFolder={pickFolder} openFile={openFile} />, document.getElementById("root")!);

const first = (await invoke<string | null>("initial_folder").catch(() => null)) ?? undefined;
void app.boot(first);
window.addEventListener("beforeunload", () => app.shutdown());
