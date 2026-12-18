// jade/webui（jade --web）：文件面板的路径规则、HTTP 服务的鉴权，和 /ws 管道（子进程换成回声脚本）。docs/design/web.md

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { inside, listDir, readText, resolve, revealOnly, sniffText } from "../plugins/webui/files.ts";
import { fileApi, startWebServer, type WebServer } from "../plugins/webui/server.ts";

let tmp: string[] = [];
let servers: WebServer[] = [];
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
});

async function dir(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), "jade-webui-"));
  tmp.push(d);
  return d;
}

describe("files", () => {
  test("relative paths stay inside the folder; absolute ones are read as they are", async () => {
    const root = await dir();
    await mkdir(path.join(root, "a"));
    await writeFile(path.join(root, "a", "b.txt"), "hi");
    await expect(inside(root, "a/b.txt")).resolves.toEndWith(path.join("a", "b.txt"));
    await expect(inside(root, "")).resolves.toBeString();
    await expect(inside(root, "../x")).rejects.toThrow("not a path inside");
    await expect(inside(root, "a/../../x")).rejects.toThrow("not a path inside");
    await expect(inside(root, path.join(root, "a"))).rejects.toThrow("not a path inside");
    await expect(resolve(root, path.join(root, "a"))).resolves.toBeString();
    expect((await readText(root, "a/b.txt")).text).toBe("hi");
    // 以 ".." 开头的合法文件名不被误拒
    await writeFile(path.join(root, "..env"), "ok");
    expect((await readText(root, "..env")).text).toBe("ok");
    // UNC 路径一律拒绝
    await expect(resolve(root, "\\\\attacker.example\\share\\x")).rejects.toThrow("unsupported path");
    await expect(resolve(root, "//attacker.example/share/x")).rejects.toThrow("unsupported path");
  });

  test("revealOnly rejects symlinks and executable extensions", async () => {
    const root = await dir();
    await writeFile(path.join(root, "note.txt"), "hi");
    await writeFile(path.join(root, "run.cmd"), "echo 1");
    expect(await revealOnly(root, path.join(root, "note.txt"))).toBe(false);
    expect(await revealOnly(root, path.join(root, "run.cmd"))).toBe(true);
    try {
      await symlink(path.join(root, "note.txt"), path.join(root, "link.txt"));
      expect(await revealOnly(root, path.join(root, "link.txt"))).toBe(true);
    } catch {
      // 机器不让建文件链接时跳过
    }
  });

  test("a link out of the folder is refused", async () => {
    const root = await dir();
    const outside = await dir();
    await writeFile(path.join(outside, "secret.txt"), "s");
    try {
      await symlink(outside, path.join(root, "out"), "junction");
    } catch {
      return; // 这台机器不让建链接
    }
    await expect(readText(root, "out/secret.txt")).rejects.toThrow("outside the folder");
  });

  test("listing: folders first, .git left out", async () => {
    const root = await dir();
    await mkdir(path.join(root, ".git"));
    await mkdir(path.join(root, "zdir"));
    await writeFile(path.join(root, "A.txt"), "");
    await writeFile(path.join(root, "b.txt"), "");
    const { entries } = await listDir(root, "", false);
    expect(entries.map((e) => e.name)).toEqual(["zdir", "A.txt", "b.txt"]);
  });

  test("binary files are not previewed", () => {
    expect(sniffText(new Uint8Array([97, 0, 98])).binary).toBe(true);
    expect(sniffText(new Uint8Array([0xff, 0xfe, 0x41])).binary).toBe(true);
    expect(sniffText(new TextEncoder().encode("中文")).text).toBe("中文");
  });
});

/** 代替 jade --desktop：每收到一行回一行 echo:<行>；收到 quit 时退出码 3 */
const ECHO = `process.stderr.write("started\\n");
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  const lines = (rest + d).split("\\n");
  rest = lines.pop();
  for (const l of lines) {
    if (l === "quit") process.exit(3);
    process.stdout.write("echo:" + l + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));`;

async function start(): Promise<{ server: WebServer; base: string; cookie: string; cwd: string }> {
  const ui = await dir();
  await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
  const script = path.join(ui, "echo.cjs");
  await writeFile(script, ECHO);
  const server = await startWebServer({ ui, port: 0, api: { ...fileApi, hello: (p) => ({ hi: p.name }) }, jade: { command: process.execPath, args: [script] } });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  const res = await fetch(server.url, { redirect: "manual" });
  expect(res.status).toBe(302);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return { server, base, cookie, cwd: await dir() };
}

const post = (base: string, method: string, body: unknown, headers: Record<string, string>) =>
  fetch(`${base}/api/${method}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("server", () => {
  test("needs the token, then the cookie; only JSON posts reach the api", async () => {
    const { server, base, cookie } = await start();
    expect((await fetch(`${base}/`)).status).toBe(401);
    expect((await fetch(`${base}/?token=nope`, { redirect: "manual" })).status).toBe(403);
    expect(server.url).toContain("token=");
    const page = await fetch(`${base}/`, { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(await page.text()).toContain("jade");
    expect(await (await post(base, "hello", { name: "x" }, { Cookie: cookie })).json()).toEqual({ result: { hi: "x" } });
    expect((await post(base, "hello", {}, {})).status).toBe(401);
    expect((await post(base, "nothing", {}, { Cookie: cookie })).status).toBe(404);
    const form = await fetch(`${base}/api/hello`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: "a=1" });
    expect(form.status).toBe(415);
    // 跨站 Origin 被拒绝
    const badOrigin = await post(base, "hello", {}, { Cookie: cookie, Origin: "http://evil.example" });
    expect(badOrigin.status).toBe(403);
    // 非 ASCII 的 32 字符 token 不触发 RangeError 500
    expect((await fetch(`${base}/?token=${encodeURIComponent("中".repeat(32))}`, { redirect: "manual" })).status).toBe(403);
    // Cookie 带端口号，避免多实例冲突
    expect(cookie.startsWith(`jade_web_${server.port}=`)).toBe(true);
    // 方法出错：回 error，不是 500
    expect(await (await post(base, "readText", { cwd: os.tmpdir(), path: "../x" }, { Cookie: cookie })).json()).toHaveProperty("error");
  });

  test("shell mode tightens CSP img-src and static files reject bad encoding / traversal cache bypass", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
    const server = await startWebServer({ ui, port: 0, shell: true, api: fileApi, jade: { command: process.execPath, args: [] } });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const auth = await fetch(server.url, { redirect: "manual" });
    const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
    const page = await fetch(`${base}/`, { headers: { Cookie: cookie } });
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("img-src 'self' data: blob:;");
    expect(csp).not.toContain("img-src 'self' data: blob: https:");
    expect((await fetch(`${base}/%ZZ`, { headers: { Cookie: cookie } })).status).toBe(400);
    const normalized = await fetch(`${base}/assets/%2e%2e/web.html`, { headers: { Cookie: cookie } });
    expect(normalized.status).toBe(200);
    expect(normalized.headers.get("cache-control")).toBe("no-store");
  });

  test("a request for another host name is refused (DNS rebinding)", async () => {
    const { server } = await start();
    const res = await new Promise<number>((done) => {
      // fetch 不让改 Host，用 http 模块
      void import("node:http").then((http) =>
        http.get({ host: "127.0.0.1", port: server.port, path: "/", headers: { Host: `evil.example:${server.port}` } }, (r) => done(r.statusCode ?? 0)),
      );
    });
    expect(res).toBe(403);
  });

  test("static files do not leave the ui folder", async () => {
    const { base, cookie } = await start();
    expect((await fetch(`${base}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await fetch(`${base}/echo.cjs`, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  const connect = (url: string, headers: Record<string, string>) =>
    new Promise<WebSocket | string>((done) => {
      const ws = new WebSocket(url, { headers });
      ws.on("open", () => done(ws));
      ws.on("error", (e) => done(e.message));
    });

  test("/ws wants the cookie, this origin and a folder", async () => {
    const { base, cookie, cwd } = await start();
    const url = `${base.replace("http", "ws")}/ws?cwd=${encodeURIComponent(cwd)}`;
    expect(await connect(url, { Cookie: cookie })).toBeString();
    expect(await connect(url, { Cookie: cookie, Origin: "http://evil.example" })).toBeString();
    expect(await connect(url, { Origin: base })).toBeString();
    expect(await connect(`${base.replace("http", "ws")}/ws?cwd=relative`, { Cookie: cookie, Origin: base })).toBeString();
    const ws = await connect(url, { Cookie: cookie, Origin: base });
    expect(ws).toBeInstanceOf(WebSocket);
    (ws as WebSocket).close();
  });

  test("a pipe carries lines both ways and reports the exit with the last stderr lines", async () => {
    const { base, cookie, cwd } = await start();
    const ws = (await connect(`${base.replace("http", "ws")}/ws?cwd=${encodeURIComponent(cwd)}`, { Cookie: cookie, Origin: base })) as WebSocket;
    const got: string[] = [];
    // 等退出这一条，不等 close：Bun 自带的 ws 客户端收到服务端的关闭后不发 close 事件
    let exited!: () => void;
    const closed = new Promise<void>((done) => (exited = done));
    ws.on("message", (d) => {
      got.push(String(d));
      if (got.length === 2) ws.send("quit");
      if (String(d).startsWith('{"$exit"')) exited();
    });
    // 子进程起来之前写的也不丢；没带换行的补上
    ws.send("one\n");
    ws.send("two");
    await closed;
    expect(got[0]).toBe("echo:one");
    expect(got[1]).toBe("echo:two");
    const exit = JSON.parse(got[2]!) as { $exit: number; stderr: string };
    expect(exit.$exit).toBe(3);
    expect(exit.stderr).toContain("started");
  });

  test("plugin clients are listed by /api/plugins and served at /plugins/<id>/client.js; project plugins and escaping paths are refused", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
    const bundledDir = await dir();
    await writeFile(path.join(bundledDir, "client.js"), "export default function () {}");
    await writeFile(path.join(bundledDir, "secret.ts"), "// server only");
    const userDir = await dir();
    await writeFile(path.join(userDir, "web.mjs"), "export default function () { return 1; }");
    const projectDir = await dir();
    await writeFile(path.join(projectDir, "client.js"), "export default function () { alert(1); }");
    const escapeDir = await dir();
    const outside = await dir();
    await writeFile(path.join(outside, "evil.js"), "evil");

    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      jade: { command: process.execPath, args: [] },
      plugins: [
        { id: "jade/schedule", layer: "bundled", dir: bundledDir, client: "./client.js" },
        { id: "acme/custom", layer: "user", dir: userDir, client: "./web.mjs", replaces: ["jade/schedule"] },
        // 项目层（运行时就算误传也会被挡住）
        { id: "repo/evil", layer: "project" as unknown as "user", dir: projectDir, client: "./client.js" },
        // 越界路径
        { id: "acme/escape", layer: "user", dir: escapeDir, client: "../outside/evil.js" },
      ],
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const auth = await fetch(server.url, { redirect: "manual" });
    const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;

    const listed = (await (await post(base, "plugins", {}, { Cookie: cookie })).json()) as { result: { id: string; layer: string; url: string; replaces?: string[] }[] };
    expect(listed.result).toEqual([
      { id: "jade/schedule", layer: "bundled", url: "/plugins/jade/schedule/client.js" },
      { id: "acme/custom", layer: "user", url: "/plugins/acme/custom/client.js", replaces: ["jade/schedule"] },
    ]);

    // 鉴权后可以取 client.js，但拿不到插件目录里别的文件，也拿不到项目层插件
    expect((await fetch(`${base}/plugins/jade/schedule/client.js`)).status).toBe(401);
    const js = await fetch(`${base}/plugins/jade/schedule/client.js`, { headers: { Cookie: cookie } });
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(await js.text()).toContain("export default");
    expect((await fetch(`${base}/plugins/acme/custom/client.js`, { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await fetch(`${base}/plugins/jade/schedule/secret.ts`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await fetch(`${base}/plugins/repo/evil/client.js`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await fetch(`${base}/plugins/acme/escape/client.js`, { headers: { Cookie: cookie } })).status).toBe(404);
  });
});
