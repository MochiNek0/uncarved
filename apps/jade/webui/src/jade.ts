// 到一个 jade --desktop 进程的连接：JSON-RPC（@uncarved/jade-api/rpc 的 Rpc）跑在一根按行收发的管道上。
// 管道怎么来由 Spawn 决定：窗口里是 Tauri 起的子进程（tauri.ts），测试里是 Node 的子进程。

import { Rpc, type RpcHandler } from "@uncarved/jade-api/rpc";
import { messages } from "./i18n.ts";

const m = messages(
  { exited: (code: number | null, last?: string) => `jade exited${code === null ? "" : ` with code ${code}`}${last ? `: ${last}` : ""}`, closed: "connection closed" },
  { exited: (code, last) => `jade 退出了${code === null ? "" : `，退出码 ${code}`}${last ? `：${last}` : ""}`, closed: "连接已关闭" },
);

/** 一根到 jade 的管道 */
export interface Pipe {
  /** 写一行（已经带着换行） */
  write(line: string): void;
  /** 不用这个 jade 了：没有别的页面在用、也没有事在做时它退出。restart：要换一个，谁在用都让它退出 */
  close(restart?: boolean): void;
}

export interface PipeEvents {
  /** jade 的一行输出（不带换行） */
  line(line: string): void;
  /** jade 退出了；stderr 是它最后几行日志。lost：只是连接断了（或者别的页面重启了它），可以再连；这时 stderr 是给人看的原因。"timeout"：一直没连上，对面没有回话 */
  exit(code: number | null, stderr: string, lost?: boolean | "timeout"): void;
}

/** 在 cwd 里起一个 jade --desktop */
export type Spawn = (cwd: string, on: PipeEvents) => Promise<Pipe>;

/** 连接断了，不是 jade 退出：没回来的请求以它拒绝 */
export class Lost extends Error {
  /** 是等久了自己断的，不是对面拒绝 */
  timedOut = false;
}

/** stderr 最后一行有字的（以换行结尾、末尾有空行时不取空的那一行）；在途请求的错误里带上它 */
export function lastLine(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]) return lines[i];
  return undefined;
}

export class Connection {
  readonly rpc: Rpc;
  readonly #pipe: Pipe;
  /** jade 退出了：退出码和它最后几行日志 */
  readonly exited: Promise<{ code: number | null; stderr: string; lost?: boolean }>;

  private constructor(pipe: Pipe, rpc: Rpc, exited: Connection["exited"]) {
    this.#pipe = pipe;
    this.rpc = rpc;
    this.exited = exited;
  }

  /** 起 jade 并接上 RPC。handle 收 jade 发来的请求（ui/select、ui/input）和通知 */
  static async start(spawn: Spawn, cwd: string, handle: RpcHandler): Promise<Connection> {
    let rpc!: Rpc;
    let pipe: Pipe | undefined;
    /** 管道接好之前就到了的行 */
    const early: string[] = [];
    let onExit!: (v: { code: number | null; stderr: string; lost?: boolean }) => void;
    const exited = new Promise<{ code: number | null; stderr: string; lost?: boolean }>((r) => (onExit = r));
    /** 管道接好之前 jade 就退出了（例如找不到 node）：Rpc 建好后马上关掉，不然 initialize 永远等不到回答 */
    let gone: Error | undefined;
    pipe = await spawn(cwd, {
      line: (line) => (rpc ? rpc.feed(`${line}\n`) : early.push(line)),
      exit: (code, stderr, lost) => {
        const last = lastLine(stderr);
        const err = lost ? Object.assign(new Lost(last), { timedOut: lost === "timeout" }) : new Error(m().exited(code, last));
        if (rpc) rpc.close(err);
        else gone = err;
        onExit({ code, stderr, ...(lost ? { lost: true } : {}) });
      },
    });
    const p = pipe;
    rpc = new Rpc((line) => p.write(line), handle, { cancelled: "cancelled by jade" });
    for (const line of early) rpc.feed(`${line}\n`);
    if (gone) rpc.close(gone);
    return new Connection(p, rpc, exited);
  }

  request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.rpc.request(method, params) as Promise<T>;
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.rpc.notify(method, params);
  }

  close(restart = false): void {
    this.#pipe.close(restart);
    this.rpc.close(new Error(m().closed));
  }
}
