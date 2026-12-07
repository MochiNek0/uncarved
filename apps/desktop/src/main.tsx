// 窗口的入口：用 Tauri 起 jade。打开命令行上给的文件夹，没给就接着打开上次的

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { render } from "solid-js/web";
import { createApp } from "./app.ts";
import { tauriSpawn } from "./tauri.ts";
import { Shell } from "./ui/Shell.tsx";
import "./styles.css";

const LAST_FOLDER = "jade.lastFolder";

const app = createApp(tauriSpawn);

const pickFolder = async () => {
  const dir = await open({ directory: true, multiple: false, title: "Open a folder" });
  if (typeof dir !== "string") return undefined;
  localStorage.setItem(LAST_FOLDER, dir);
  return dir;
};

render(() => <Shell app={app} pickFolder={pickFolder} />, document.getElementById("root")!);

const first = (await invoke<string | null>("initial_folder").catch(() => null)) ?? localStorage.getItem(LAST_FOLDER);
if (first) void app.openFolder(first);
window.addEventListener("beforeunload", () => app.shutdown());
