// 窗口里的 Spawn：Rust 那边（src-tauri/src/lib.rs）起 jade，经 Channel 把它的每一行交过来

import { Channel, invoke } from "@tauri-apps/api/core";
import type { JadeSetup, JadeStatus } from "./app.ts";
import type { Spawn } from "./jade.ts";

type JadeEvent = { type: "line"; line: string } | { type: "exit"; code: number | null; stderr: string };

export const tauriSpawn: Spawn = async (cwd, on) => {
  const events = new Channel<JadeEvent>();
  events.onmessage = (e) => (e.type === "line" ? on.line(e.line) : on.exit(e.code, e.stderr));
  const id = await invoke<number>("jade_start", { cwd, onEvent: events });
  return {
    write: (line) => void invoke("jade_send", { id, line }).catch(() => {}),
    close: () => void invoke("jade_stop", { id }).catch(() => {}),
  };
};

/** 找 jade、用 npm 装 jade（Rust 那边的 jade_status、jade_install） */
export const tauriSetup: JadeSetup = {
  status: (refresh) => invoke<JadeStatus>("jade_status", { refresh }),
  async install(line) {
    const events = new Channel<JadeEvent>();
    const done = new Promise<number | null>((resolve) => {
      events.onmessage = (e) => (e.type === "line" ? line(e.line) : resolve(e.code));
    });
    await invoke("jade_install", { onEvent: events });
    return done;
  },
};
