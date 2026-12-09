// 窗口里的 Spawn：Rust 那边（src-tauri/src/lib.rs）起 jade，经 Channel 把它的每一行交过来

import { Channel, invoke } from "@tauri-apps/api/core";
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
