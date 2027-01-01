// jade/webui：PR #13 review 的几处加固——FIFO 不卡、NTFS ADS、插件 id 的形状、CSP、stdout 拆行、终端输出缓冲

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { isUnsafeHostPath, openFile, readText } from "../plugins/webui/files.ts";
import { fileApi, startWebServer, type WebServer } from "../plugins/webui/server.ts";
import { listShells, openTerminal, type TerminalSink } from "../plugins/webui/terminal.ts";

let tmp: string[] = [];
let servers: WebServer[] = [];
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
});

async function dir(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), "jade-webui-files-"));
  tmp.push(d);
  return d;
}

const authed = (server: WebServer) => {
  const base = `http://127.0.0.1:${server.port}`;
  const token = new URL(server.url).searchParams.get("token")!;
  return { base, wsBase: base.replace("http", "ws"), token, protocols: ["jade", `bearer.${token}`] };
};

describe("files hardening", () => {
  test.skipIf(process.platform === "win32" || !Bun.which("mkfifo"))("a FIFO is refused without blocking", async () => {
    const root = await dir();
    expect(spawnSync("mkfifo", [path.join(root, "pipe")]).status).toBe(0);
    const started = Date.now();
    await expect(readText(root, "pipe")).rejects.toThrow("not a regular file");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test.skipIf(process.platform !== "win32")("NTFS alternate data streams are unsafe paths", async () => {
    expect(isUnsafeHostPath("C:\\x\\a.txt:secret")).toBe(true);
    expect(isUnsafeHostPath("a.txt::$DATA")).toBe(true);
    expect(isUnsafeHostPath("C:\\x\\a.txt")).toBe(false);
    const root = await dir();
    await writeFile(path.join(root, "a.txt"), "hi");
    await expect(readText(root, "a.txt:s")).rejects.toThrow();
    await expect(readText(root, path.join(root, "a.txt:s"))).rejects.toThrow("unsupported path");
  });
});

describe("server hardening", () => {
  test("plugin ids follow manifest.ts: one or three segments are served, dot segments are not", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html>");
    const pdir = await dir();
    await writeFile(path.join(pdir, "client.js"), "export {}");
    const plugin = (id: string) => ({ id, layer: "user" as const, dir: pdir, client: "client.js" });
    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      jade: { command: process.execPath, args: [] },
      plugins: [plugin("my-theme"), plugin("a/b/c"), plugin("x/.."), plugin("../x"), plugin(".hidden")],
    });
    servers.push(server);
    const { base, token } = authed(server);
    const res = await fetch(`${base}/api/plugins`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
    const { result } = (await res.json()) as { result: { id: string }[] };
    expect(result.map((p) => p.id)).toEqual(["my-theme", "a/b/c"]);
    expect((await fetch(`${base}/plugins/my-theme/client.js`)).status).toBe(200);
  });

  test("browser mode CSP loads no remote images and leaves out the shell's IPC and GitHub", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html>");
    const browser = await startWebServer({ ui, port: 0, api: fileApi, jade: { command: process.execPath, args: [] } });
    const shell = await startWebServer({ ui, port: 0, shell: true, api: fileApi, jade: { command: process.execPath, args: [] } });
    servers.push(browser, shell);
    const csp = async (s: WebServer) => String((await fetch(`${authed(s).base}/`)).headers.get("content-security-policy"));
    const b = await csp(browser);
    expect(b).toContain("img-src 'self' data: blob:;");
    expect(b).not.toContain("api.github.com");
    expect(b).not.toContain("ipc:");
    const sh = await csp(shell);
    expect(sh).toContain("img-src 'self' data: blob:;");
    expect(sh).toContain("ipc: http://ipc.localhost https://api.github.com");
  });

  test("the page carries the theme jade --web has saved, and nothing that could break out of the attribute", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), '<!doctype html>\n<html lang="en"><head></head></html>');
    let theme: unknown = "dark";
    const server = await startWebServer({ ui, port: 0, api: fileApi, jade: { command: process.execPath, args: [] }, pageTheme: async () => theme });
    servers.push(server);
    const page = async () => (await fetch(`${authed(server).base}/`)).text();
    expect(await page()).toContain('<html data-saved-theme="dark" lang="en">');
    theme = 'dark" onload="x';
    expect(await page()).toContain('<html lang="en">');
    theme = undefined;
    expect(await page()).toContain('<html lang="en">');
  });

  test("the page is compressed, and its theme.js can be kept until it changes", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), `<!doctype html>\n<html lang="en"><head><script src="/theme.js"></script></head>${"<p>filler</p>".repeat(200)}</html>`);
    await writeFile(path.join(ui, "theme.js"), "one");
    const server = await startWebServer({ ui, port: 0, api: fileApi, jade: { command: process.execPath, args: [] }, pageTheme: async () => "dark" });
    servers.push(server);
    const { base } = authed(server);
    const src = async () => {
      const res = await fetch(`${base}/`);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-encoding")).toBe("gzip");
      const html = await res.text();
      expect(html).toContain('<html data-saved-theme="dark" lang="en">');
      return /src="(\/theme\.js\?v=[\w-]+)"/.exec(html)![1]!;
    };
    const first = await src();
    const kept = await fetch(base + first);
    expect(kept.headers.get("cache-control")).toContain("immutable");
    expect(await kept.text()).toBe("one");
    await writeFile(path.join(ui, "theme.js"), "changed");
    expect(await src()).not.toBe(first);
    // 不带摘要、摘要是旧的：不留
    for (const at of ["/theme.js", first]) expect((await fetch(base + at)).headers.get("cache-control")).toBe("no-store");
    expect(await (await fetch(`${base}/`, { headers: { "accept-encoding": "identity" } })).text()).toContain("filler");
  });

  test("binary /api results carry a sandbox CSP", async () => {
    const ui = await dir();
    const server = await startWebServer({ ui, port: 0, api: { pic: () => ({ bytes: new TextEncoder().encode("<svg/>"), mediaType: "image/svg+xml" }) }, jade: { command: process.execPath, args: [] } });
    servers.push(server);
    const { base, token } = authed(server);
    const res = await fetch(`${base}/api/pic`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("/ws forwards a big line split across many chunks, and lines after it", async () => {
    const ui = await dir();
    const cwd = await dir();
    const script = path.join(cwd, "big.js");
    // 一行 3 MB，分很多次小块写出，再跟一行短的
    await writeFile(
      script,
      `const big = "x".repeat(3 * 1024 * 1024);
       for (let i = 0; i < big.length; i += 4096) process.stdout.write(big.slice(i, i + 4096));
       process.stdout.write("\\r\\nshort\\n");
       process.stdin.resume();`,
    );
    const server = await startWebServer({ ui, port: 0, api: fileApi, jade: { command: process.execPath, args: [script] } });
    servers.push(server);
    const { base, wsBase, protocols } = authed(server);
    const ws = new WebSocket(`${wsBase}/ws?cwd=${encodeURIComponent(cwd)}`, protocols, { headers: { Origin: base } });
    const got = await new Promise<string[]>((resolve, reject) => {
      const lines: string[] = [];
      ws.on("message", (raw) => {
        // jade --web 自己发的，不是从管道来的
        if (String(raw).includes('"sessions/open"')) return;
        lines.push(String(raw));
        if (lines.length === 2) resolve(lines);
      });
      ws.on("error", reject);
    });
    ws.close();
    expect(got[0]!.length).toBe(3 * 1024 * 1024);
    expect(got[1]).toBe("short");
  });

  test("terminal: output sent while the shell starts is kept, ids are 128-bit, replay is bounded", async () => {
    const ui = await dir();
    const cwd = await dir();
    let sink: TerminalSink | undefined;
    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      termDetachMs: 60_000,
      openTerminal: (_o, on) => {
        sink = on;
        // 同步来的输出：会话要已经建好才不丢
        on.data("banner\n");
        return { ok: true, term: { write() {}, resize() {}, pause() {}, resume() {}, close() {} } };
      },
      jade: { command: process.execPath, args: [] },
    });
    servers.push(server);
    const { base, wsBase, protocols } = authed(server);
    const collect = (ws: WebSocket, count: number) =>
      new Promise<Record<string, unknown>[]>((resolve) => {
        const msgs: Record<string, unknown>[] = [];
        ws.on("message", (raw) => {
          msgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
          if (msgs.length === count) resolve(msgs);
        });
      });
    const ws1 = new WebSocket(`${wsBase}/ws/term?cwd=${encodeURIComponent(cwd)}&shell=sh&cols=80&rows=24`, protocols, { headers: { Origin: base } });
    const [ready, early] = await collect(ws1, 2);
    expect(ready).toMatchObject({ type: "ready", reattached: false });
    expect(String(ready!.id)).toMatch(/^[a-f0-9]{32}$/);
    expect(early).toEqual({ type: "data", data: "banner\n" });
    ws1.close();
    await new Promise((r) => setTimeout(r, 40));
    // 断开期间输出远超 256K 字符，最后一个字符是代理对
    for (let i = 0; i < 100; i++) sink!.data("y".repeat(4096));
    sink!.data("😀");
    const ws2 = new WebSocket(`${wsBase}/ws/term?cwd=${encodeURIComponent(cwd)}&shell=sh&cols=80&rows=24&id=${String(ready!.id)}`, protocols, { headers: { Origin: base } });
    const [, replay] = await collect(ws2, 2);
    ws2.close();
    const data = String(replay!.data);
    expect(replay!.type).toBe("replay");
    expect(data.length).toBeLessThanOrEqual(256 * 1024);
    expect(data.endsWith("😀")).toBe(true);
    expect(data).not.toContain("banner");
  });

  test("terminal: closeTerm ends a shell whose connection is gone, and is fine with one that already ended", async () => {
    const ui = await dir();
    const cwd = await dir();
    let closed = 0;
    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      termDetachMs: 60_000,
      openTerminal: () => ({ ok: true, term: { write() {}, resize() {}, pause() {}, resume() {}, close: () => void closed++ } }),
      jade: { command: process.execPath, args: [] },
    });
    servers.push(server);
    const { base, wsBase, token, protocols } = authed(server);
    const ws = new WebSocket(`${wsBase}/ws/term?cwd=${encodeURIComponent(cwd)}&shell=sh&cols=80&rows=24`, protocols, { headers: { Origin: base } });
    const id = await new Promise<string>((r) => ws.once("message", (raw) => r((JSON.parse(String(raw)) as { id: string }).id)));
    ws.terminate();
    await new Promise((r) => setTimeout(r, 40));
    expect(closed).toBe(0);
    const end = (auth: Record<string, string>) => fetch(`${base}/api/closeTerm`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify({ id }) });
    expect((await end({})).status).toBe(401);
    expect(closed).toBe(0);
    for (let i = 0; i < 2; i++) expect(await (await end({ Authorization: `Bearer ${token}` })).json()).toEqual({ result: null });
    expect(closed).toBe(1);
  });

  test("terminal: output comes in binary frames, small pieces together, and a page that reconnects gets only what it missed", async () => {
    const ui = await dir();
    const cwd = await dir();
    let sink!: TerminalSink;
    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      termDetachMs: 60_000,
      openTerminal: (_o, on) => {
        sink = on;
        return { ok: true, term: { write() {}, resize() {}, pause() {}, resume() {}, close() {} } };
      },
      jade: { command: process.execPath, args: [] },
    });
    servers.push(server);
    const { base, wsBase, protocols } = authed(server);
    /** 一个页面：control 是 JSON 消息，text 是收到的输出 */
    const page = async (extra = "") => {
      const ws = new WebSocket(`${wsBase}/ws/term?cwd=${encodeURIComponent(cwd)}&shell=sh&cols=80&rows=24&bin=1${extra}`, protocols, { headers: { Origin: base } });
      const p = { ws, control: [] as Record<string, unknown>[], text: "", frames: 0 };
      ws.on("message", (raw, binary) => {
        if (!binary) return void p.control.push(JSON.parse(String(raw)));
        p.frames++;
        // 每一帧自己就是完整的 UTF-8
        p.text += new TextDecoder("utf-8", { fatal: true }).decode(raw as Buffer);
      });
      for (let i = 0; i < 200 && !p.control.length; i++) await new Promise((r) => setTimeout(r, 10));
      return p;
    };
    const wait = () => new Promise((r) => setTimeout(r, 80));
    const a = await page();
    expect(a.control).toEqual([{ type: "ready", id: expect.any(String), reattached: false, at: 0 }]);
    for (let i = 0; i < 500; i++) sink.data(`\x1b[32m${i}\x1b[0m `);
    // 一个字分两块到
    sink.data("\ud83d");
    await wait();
    sink.data("\ude00!");
    await wait();
    expect(a.text).toBe(`${Array.from({ length: 500 }, (_, i) => `\x1b[32m${i}\x1b[0m `).join("")}😀!`);
    expect(a.frames).toBeLessThan(10);
    a.ws.close();
    await wait();
    sink.data("missed");
    const id = String(a.control[0]!.id);
    const b = await page(`&id=${id}&after=${a.text.length}`);
    await wait();
    expect(b.control).toEqual([{ type: "ready", id, reattached: true, at: a.text.length }]);
    expect(b.text).toBe("missed");
    // 说得不对（比输出过的还多）：整个重放
    const c = await page(`&id=${id}&after=99999999`);
    await wait();
    expect(c.control).toEqual([{ type: "ready", id, reattached: true, at: 0 }, { type: "replay", data: `${a.text}missed` }]);
    // 错过的比记着的多：重放最近的，at 对得上
    c.ws.close();
    await wait();
    for (let i = 0; i < 100; i++) sink.data("z".repeat(4096));
    const total = a.text.length + 6 + 409_600;
    const d = await page(`&id=${id}&after=${a.text.length}`);
    await wait();
    expect(d.control[0]).toMatchObject({ at: total - 256 * 1024 });
    expect(String(d.control[1]!.data)).toHaveLength(256 * 1024);
    // 退出之前的输出先到
    sink.data("bye");
    sink.data("!");
    sink.exit(0);
    await wait();
    expect(d.text).toBe("bye!");
    expect(d.control.at(-1)).toEqual({ type: "exit", code: 0 });
  }, 30_000);

  test("terminal: a page that no longer answers counts as disconnected", async () => {
    const ui = await dir();
    const cwd = await dir();
    let closed = 0;
    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      termDetachMs: 0,
      termPingMs: 40,
      openTerminal: () => ({ ok: true, term: { write() {}, resize() {}, pause() {}, resume() {}, close: () => void closed++ } }),
      jade: { command: process.execPath, args: [] },
    });
    servers.push(server);
    const { base, wsBase, protocols } = authed(server);
    const query = `/ws/term?cwd=${encodeURIComponent(cwd)}&shell=sh&cols=80&rows=24`;
    const ws = new WebSocket(wsBase + query, protocols, { headers: { Origin: base } });
    await new Promise((r) => ws.once("message", r));
    await new Promise((r) => setTimeout(r, 400));
    expect(closed).toBe(0);
    // 握手之后什么都不回的
    const raw = connect(server.port, "127.0.0.1", () =>
      raw.write(`GET ${query} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nOrigin: ${base}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from("0123456789abcdef").toString("base64")}\r\nSec-WebSocket-Protocol: ${protocols.join(", ")}\r\n\r\n`),
    );
    raw.on("data", () => {});
    raw.on("error", () => {});
    for (let i = 0; i < 100 && !closed; i++) await new Promise((r) => setTimeout(r, 20));
    raw.destroy();
    expect(closed).toBe(1);
  });
});

test("in the desktop app the startup screen of the page is where the shell's was: the icon does not jump when one replaces the other", async () => {
  const read = (f: string) => readFile(path.join(import.meta.dir, "../..", f), "utf8");
  const [shell, page, theme] = await Promise.all([read("desktop/index.html"), read("jade/webui/web.html"), read("jade/webui/public/theme.js")]);
  const room = /#splash \{ position: fixed; top: (\d+px); right: 0; bottom: 0;/.exec(shell)?.[1];
  expect(room).toBeDefined();
  expect(page).toContain(`html[data-shell] #splash { padding-top: ${room}; }`);
  expect(theme).toContain("dataset.shell");
  // 动画按同一个钟放
  const clock = (js: string) => js.slice(js.indexOf("var began"));
  expect(clock(theme).replaceAll("\r", "")).toBe(clock(await read("desktop/public/theme.js")).replaceAll("\r", ""));
  for (const html of [shell, page]) expect(html.match(/--splash-at/g)?.length).toBeGreaterThanOrEqual(4);
});

test.skipIf(process.platform !== "linux")("opening a file says so when no program could open it, and does not wait for one that stays open", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jade-open-"));
  const saved = process.env.PATH;
  try {
    await writeFile(path.join(dir, "a.zzz"), "x");
    const opener = (body: string) => writeFile(path.join(dir, "xdg-open"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    process.env.PATH = `${dir}:${saved}`;
    await opener("exit 3");
    await expect(openFile(dir, "a.zzz")).rejects.toThrow("cannot open a.zzz: no program could open it (xdg-open exit 3)");
    await opener("exit 0");
    await openFile(dir, "a.zzz");
    await opener("exec sleep 6");
    const t = Date.now();
    await openFile(dir, "a.zzz");
    expect(Date.now() - t).toBeLessThan(5000);
  } finally {
    process.env.PATH = saved;
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("under Bun a terminal stays open, takes input and a new size, holds output while paused, and gives the exit code", async () => {
  let out = "";
  let code: number | null | undefined;
  const saved = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  try {
    const opened = openTerminal({ cwd: os.tmpdir(), shell: listShells()[0]!.id, cols: 80, rows: 24 }, { data: (d) => (out += d), exit: (c) => (code = c) });
    if (!opened.ok) throw new Error(opened.error);
    const { term } = opened;
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
      expect({ ok: ok(), out }).toEqual({ ok: true, out: expect.any(String) });
    };
    term.resize(100, 30);
    term.write("stty size; echo 中$((1+1))文\r");
    await until(() => out.includes("30 100") && out.includes("中2文"));
    // Ctrl+C 到得了前台的程序
    term.write("sleep 60\r");
    await new Promise((r) => setTimeout(r, 300));
    term.write("\x03");
    term.write("echo back$((2+2))\r");
    await until(() => out.includes("back4"));
    term.pause();
    term.write("echo held$((3+3))\r");
    await new Promise((r) => setTimeout(r, 300));
    expect(out).not.toContain("held6");
    term.resume();
    await until(() => out.includes("held6"));
    expect(out).not.toContain("output dropped");
    // 停住时攒得太多：丢最早的，写明丢了，从一行的开头接着
    term.pause();
    out = "";
    term.write("yes 中文行 | head -n 600000; echo end$((4+4))\r");
    await new Promise((r) => setTimeout(r, 5000));
    expect(out).toBe("");
    term.resume();
    await until(() => out.includes("end8"));
    expect(out).toStartWith("\x18\x1b[0m\x0f\r\n[jade: output dropped, the connection was too slow]\r\n中文行\r\n");
    expect(out).not.toContain("\ufffd");
    expect(out.length).toBeLessThan(4 * 1024 * 1024);
    term.write("exit 3\r");
    await until(() => code !== undefined);
    expect(code).toBe(3);
  } finally {
    if (saved === undefined) delete process.env.SHELL;
    else process.env.SHELL = saved;
  }
}, 30_000);
