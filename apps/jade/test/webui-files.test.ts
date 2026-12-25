// jade/webui：PR #13 review 的几处加固——FIFO 不卡、NTFS ADS、插件 id 的形状、CSP、stdout 拆行、终端输出缓冲

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { isUnsafeHostPath, readText } from "../plugins/webui/files.ts";
import { fileApi, startWebServer, type WebServer } from "../plugins/webui/server.ts";
import type { TerminalSink } from "../plugins/webui/terminal.ts";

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
