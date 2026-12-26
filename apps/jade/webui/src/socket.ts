// 经 WebSocket 连到 jade --web 的 jade（plugins/webui/hub.ts）：连接断了和 jade 退出分开报（docs/design/remote.md 3.2）

import type { Spawn } from "./jade.ts";

/** 断开这么久以后还没有 $exit 就不等了：jade --web 关掉 jade 最多花 5 s */
const CLOSE_WAIT_MS = 7_000;
/** 连接这么久还没建立就当连不上（没网时浏览器自己要等很久） */
const CONNECT_MS = 10_000;
/** 问连接还通不通，这么久没有任何回音就当断了 */
const PONG_MS = 5_000;
/** 比这大的一条（带图片的消息）网慢时要传很久，排在它后面的 $ping 也要等 */
const BIG_LINE = 64 * 1024;
/** 传大的时候，这么多次 PONG_MS 里都没有进展才当断了 */
const BIG_TRIES = 4;
/** 回到前台时，已经连了这么久还没连上的不等了：多半是在后台时发出去的，网络换过 */
const STALE_MS = 1_500;

export interface SocketOptions {
  open(cwd: string): WebSocket;
  /** 连接断了时给人看的原因 */
  lost(): string;
  connectMs?: number;
  pongMs?: number;
  staleMs?: number;
}

/** probe：问一遍开着的连接还通不通，连了一会儿还没连上的断掉（断了的由 app.ts 马上再连）。手机从后台回来、换了网络时，断了的连接看上去还开着 */
export function sockets(o: SocketOptions): { spawn: Spawn; probe: () => void } {
  const probes = new Set<() => void>();
  const spawn: Spawn = async (cwd, on) => {
    const ws = o.open(cwd);
    /** 连上之前写的行 */
    const early: string[] = [];
    let exited = false;
    let pong: ReturnType<typeof setTimeout> | undefined;
    /** 发过大的，还没有等到排在它后面的 $pong */
    let big = false;
    const put = (line: string) => {
      if (line.length > BIG_LINE) big = true;
      ws.send(line);
    };
    const exit = (code: number | null, stderr: string, lost: boolean | "timeout" = false) => {
      if (exited) return;
      exited = true;
      clearTimeout(slow);
      clearTimeout(pong);
      probes.delete(probe);
      on.exit(code, stderr, lost);
    };
    // 断了的连接 close() 之后很久才有 onclose：不等它
    const cut = () => {
      exit(null, o.lost(), ws.readyState === WebSocket.CONNECTING ? "timeout" : true);
      ws.close();
    };
    const began = Date.now();
    const slow = setTimeout(cut, o.connectMs ?? CONNECT_MS);
    // 到时间没有回音：还在往外传的接着等
    const wait = (left: number, tries: number) => {
      pong = setTimeout(() => {
        const now = ws.bufferedAmount;
        if (now < left) wait(now, big ? BIG_TRIES : 1);
        else if (tries > 1) wait(now, tries - 1);
        else cut();
      }, o.pongMs ?? PONG_MS);
    };
    const probe = () => {
      if (ws.readyState === WebSocket.CONNECTING && Date.now() - began >= (o.staleMs ?? STALE_MS)) return cut();
      if (pong || ws.readyState !== WebSocket.OPEN) return;
      // 在发之前看：$ping 自己也算在 bufferedAmount 里，断了的连接上系统照样把它收走，看着就像有进展
      const left = ws.bufferedAmount;
      ws.send('{"$ping":true}');
      wait(left, big ? BIG_TRIES : 1);
    };
    probes.add(probe);
    ws.onopen = () => {
      clearTimeout(slow);
      for (const line of early.splice(0)) put(line);
    };
    ws.onmessage = (e) => {
      if (exited) return;
      clearTimeout(pong);
      pong = undefined;
      const line = String(e.data);
      if (line.startsWith('{"$pong"')) {
        big = false;
        return;
      }
      // jade 的行都是 {"jsonrpc"…}；jade --web 自己的只有 $pong 和退出
      if (line.startsWith('{"$exit"')) {
        try {
          const m = JSON.parse(line) as { $exit: number | null; stderr?: string; restart?: boolean };
          // 别的页面重启了它：当断线，连到新的
          if (m.restart) exit(null, o.lost(), true);
          else exit(m.$exit ?? null, m.stderr ?? "");
        } catch {
          exit(null, line);
        }
        return;
      }
      on.line(line);
    };
    ws.onclose = () => exit(null, o.lost(), true);
    return {
      write(line) {
        if (ws.readyState === WebSocket.OPEN) put(line);
        else if (ws.readyState === WebSocket.CONNECTING) early.push(line);
      },
      close: (restart) => {
        early.length = 0;
        if (ws.readyState !== WebSocket.OPEN) {
          ws.close();
          return;
        }
        // 告诉 jade --web 不用了，等它说退出（$exit）再算关了；别的设备还在用时 jade 留着，只是这一页走了（hub.ts）。
        // 要换一个 jade 时（restart）它真的结束。卡住时过一会儿直接断开
        ws.send(restart ? '{"$close":"restart"}' : '{"$close":true}');
        const fallback = setTimeout(() => ws.close(), CLOSE_WAIT_MS);
        ws.addEventListener("close", () => clearTimeout(fallback));
      },
    };
  };
  return {
    spawn,
    probe: () => {
      for (const p of [...probes]) p();
    },
  };
}
