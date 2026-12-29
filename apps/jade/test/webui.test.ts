// jade/webui（jade --web）：文件面板的路径规则、HTTP 服务的鉴权，和 /ws 管道（子进程换成回声脚本）。docs/design/web.md

import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { inside, listDir, readText, resolve, revealOnly, setRunGitCheckIgnoreForTest, sniffText } from "../plugins/webui/files.ts";
import { childJadeArgs, workspaceNodeArgs } from "../plugins/webui/index.ts";
import { previewCsp, startPreviewServer } from "../plugins/webui/preview.ts";
import { fetchRemoteImage, imageMediaType, purgeRemoteImages, remoteImageKey, REMOTE_IMAGE_TTL_MS } from "../plugins/webui/remote-image.ts";
import { fileApi, startWebServer, type WebServer } from "../plugins/webui/server.ts";
import { listShells, openTerminal } from "../plugins/webui/terminal.ts";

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
    // 混用斜杠的写法 Windows 也当 UNC
    await expect(resolve(root, "/\\attacker.example\\share\\x")).rejects.toThrow("unsupported path");
    await expect(resolve(root, "\\/attacker.example/share/x")).rejects.toThrow("unsupported path");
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

/** 代替 jade --desktop：每收到一行回一行 echo:<行>；收到带 quit 的时退出码 3 */
const ECHO = `process.stderr.write("started\\n");
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  const lines = (rest + d).split("\\n");
  rest = lines.pop();
  for (const l of lines) {
    if (l.includes("quit")) process.exit(3);
    process.stdout.write("echo:" + l + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));`;

/** 网址里的令牌，换成 /api 的请求头 */
const authOf = (server: WebServer) => ({ Authorization: `Bearer ${new URL(server.url).searchParams.get("token")}` });

async function start(): Promise<{ server: WebServer; base: string; auth: Record<string, string>; token: string; cwd: string }> {
  const ui = await dir();
  await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
  const script = path.join(ui, "echo.cjs");
  await writeFile(script, ECHO);
  const server = await startWebServer({ ui, port: 0, api: { ...fileApi, hello: (p) => ({ hi: p.name }) }, jade: { command: process.execPath, args: [script] } });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  const token = new URL(server.url).searchParams.get("token")!;
  return { server, base, auth: authOf(server), token, cwd: await dir() };
}

const post = (base: string, method: string, body: unknown, headers: Record<string, string>) =>
  fetch(`${base}/api/${method}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

test("jade --web starts each workspace's jade --desktop with --safe when this process is in safe mode", () => {
  // 核心把 --safe 从前端 argv 里拿掉了，要经 Frontend.run 的 safe 传下来，再原样带给子进程
  expect(childJadeArgs("/opt/jade/bin/jade.js", true, [])).toEqual(["/opt/jade/bin/jade.js", "--safe"]);
  expect(childJadeArgs("/opt/jade/bin/jade.js", false, [])).toEqual(["/opt/jade/bin/jade.js"]);
  expect(childJadeArgs("/opt/jade/bin/jade.js", true, ["--import", "tsx"])).toEqual(["--import", "tsx", "/opt/jade/bin/jade.js", "--safe"]);
});

test("a workspace's jade gets a small young generation under Node, unless the user set its size; Bun gets nothing", () => {
  expect(workspaceNodeArgs([], {}, false)).toEqual(["--max-semi-space-size=2"]);
  expect(workspaceNodeArgs(["--max_semi_space_size=8"], {}, false)).toEqual([]);
  expect(workspaceNodeArgs([], { NODE_OPTIONS: "--max-semi-space-size=32" }, false)).toEqual([]);
  expect(workspaceNodeArgs([], {}, true)).toEqual([]);
});

/** 直接发 HTTP（不改写网址路径，测 %2e%2e 和别的 Host） */
const rawRequest = (port: number, method: string, rawPath: string, host = `127.0.0.1:${port}`) =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: rawPath, headers: { Host: host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });

test("the preview server serves only registered workspace files, read-only, with a CSP per mode", async () => {
  const root = await dir();
  await mkdir(path.join(root, "site", ".git"), { recursive: true });
  await writeFile(path.join(root, "site", "index.html"), "<h1>hi</h1>");
  await writeFile(path.join(root, "site", "a b.css"), "h1{}");
  await writeFile(path.join(root, "site", ".git", "config"), "secret");
  await writeFile(path.join(root, "outside.txt"), "outside");
  const preview = await startPreviewServer();
  try {
    const url = preview.urlFor(root, "site/index.html");
    const u = new URL(url);
    const [, token, id] = u.pathname.split("/");
    expect(token).toHaveLength(32);
    expect(id).toHaveLength(32);

    const page = await rawRequest(preview.port, "GET", u.pathname);
    expect(page.status).toBe(200);
    expect(page.body).toBe("<h1>hi</h1>");
    expect(page.headers["content-type"]).toContain("text/html");
    expect(String(page.headers["content-security-policy"])).toContain("default-src 'none'");
    expect(page.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await rawRequest(preview.port, "HEAD", u.pathname)).body).toBe("");

    // 文件夹给它的 index.html；名字里的空格是百分号编码的；资源能按相对路径取
    const dirUrl = new URL(preview.urlFor(root, "site"));
    expect((await rawRequest(preview.port, "GET", dirUrl.pathname)).body).toBe("<h1>hi</h1>");
    const css = await rawRequest(preview.port, "GET", new URL(preview.urlFor(root, "site/a b.css")).pathname);
    expect(css.status).toBe(200);
    expect(css.headers["content-type"]).toContain("text/css");

    // 运行脚本模式给宽一些的 CSP，但仍不许连 Tauri 的 ipc / 嵌窗口
    const run = await rawRequest(preview.port, "GET", `${u.pathname}?mode=run`);
    expect(String(run.headers["content-security-policy"])).toContain("connect-src https:");
    expect(String(run.headers["content-security-policy"])).not.toContain("ipc");
    expect(String(page.headers["content-security-policy"])).not.toContain("ipc");

    // 没有令牌、令牌不对、没登记、出了工作区、.git 下的：都不给
    expect((await rawRequest(preview.port, "GET", `/x/${id}/site/index.html`)).status).toBe(404);
    expect((await rawRequest(preview.port, "GET", `/${token}/x/site/index.html`)).status).toBe(404);
    expect((await rawRequest(preview.port, "GET", `/${token}/${id}/site/.git/config`)).status).toBe(404);
    expect((await rawRequest(preview.port, "GET", `/${token}/${id}/site/%2e%2e/%2e%2e/outside.txt`)).status).toBe(404);
    // 别的 Host（DNS rebinding）、非只读方法
    expect((await rawRequest(preview.port, "GET", u.pathname, "evil.example:80")).status).toBe(403);
    expect((await rawRequest(preview.port, "POST", u.pathname)).status).toBe(405);

    // 每个工作区的 id 是随机的，同一个文件夹一直是同一个，也不能从路径算出来
    const otherId = new URL(preview.urlFor(path.join(root, "other"), "site/index.html")).pathname.split("/")[2];
    expect(otherId).not.toBe(id);
    expect(new URL(preview.urlFor(root, "site/index.html")).pathname.split("/")[2]).toBe(id);
  } finally {
    await preview.close();
  }
  for (const run of [false, true]) {
    const csp = previewCsp(4000, run);
    expect(csp).not.toContain("ipc");
    expect(csp).not.toContain("tauri.localhost");
    expect(csp).toContain("form-action 'none'");
  }
  expect(previewCsp(4000, false)).not.toContain("https:");
  expect(previewCsp(4000, false)).not.toContain("script-src");
});

describe("server", () => {
  test("the page is open, the api needs the bearer token, no cookie is set; only JSON posts reach the api", async () => {
    const { server, base, auth, token } = await start();
    expect((await fetch(`${base}/?token=nope`, { redirect: "manual" })).status).toBe(403);
    expect(server.url).toContain("token=");
    const opened = await fetch(server.url, { redirect: "manual" });
    expect(opened.status).toBe(200);
    expect(opened.headers.get("set-cookie")).toBeNull();
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("content-security-policy")).toContain("frame-src 'none'");
    expect(page.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await page.text()).toContain("jade");
    expect((await post(base, "hello", {}, { Authorization: `Bearer ${token}x` })).status).toBe(401);
    expect(await (await post(base, "hello", { name: "x" }, auth)).json()).toEqual({ result: { hi: "x" } });
    expect((await post(base, "hello", {}, {})).status).toBe(401);
    expect((await post(base, "nothing", {}, auth)).status).toBe(404);
    const form = await fetch(`${base}/api/hello`, { method: "POST", headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" }, body: "a=1" });
    expect(form.status).toBe(415);
    // 跨站 Origin 被拒绝
    const badOrigin = await post(base, "hello", {}, { ...auth, Origin: "http://evil.example" });
    expect(badOrigin.status).toBe(403);
    // 非 ASCII 的 32 字符 token 不触发 RangeError 500
    expect((await fetch(`${base}/?token=${encodeURIComponent("中".repeat(32))}`, { redirect: "manual" })).status).toBe(403);
    // 方法出错：回 error，不是 500
    expect(await (await post(base, "readText", { cwd: os.tmpdir(), path: "../x" }, auth)).json()).toHaveProperty("error");
  });

  test("shell mode tightens CSP img-src and static files reject bad encoding / traversal cache bypass", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
    const server = await startWebServer({ ui, port: 0, shell: true, previewPort: 4321, api: fileApi, jade: { command: process.execPath, args: [] } });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const page = await fetch(`${base}/`);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("img-src 'self' data: blob:;");
    expect(csp).not.toContain("img-src 'self' data: blob: https:");
    expect(csp).toContain("frame-src http://127.0.0.1:4321");
    expect(csp).not.toContain("frame-src http://127.0.0.1:*");
    expect((await fetch(`${base}/%ZZ`)).status).toBe(400);
    const normalized = await fetch(`${base}/assets/%2e%2e/web.html`);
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
    const { base } = await start();
    expect((await fetch(`${base}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/echo.cjs`)).status).toBe(200);
  });

  const connect = (url: string, headers: Record<string, string>, protocols: string[] = []) =>
    new Promise<WebSocket | string>((done) => {
      const ws = new WebSocket(url, protocols, { headers });
      ws.on("open", () => done(ws));
      ws.on("error", (e) => done(e.message));
    });

  test("/ws wants the token as a subprotocol, this origin and a folder", async () => {
    const { base, token, cwd } = await start();
    const url = `${base.replace("http", "ws")}/ws?cwd=${encodeURIComponent(cwd)}`;
    const protocols = ["jade", `bearer.${token}`];
    expect(await connect(url, {}, protocols)).toBeString();
    expect(await connect(url, { Origin: "http://evil.example" }, protocols)).toBeString();
    expect(await connect(url, { Origin: base })).toBeString();
    expect(await connect(url, { Origin: base }, ["jade", "bearer.nope"])).toBeString();
    expect(await connect(`${base.replace("http", "ws")}/ws?cwd=relative`, { Origin: base }, protocols)).toBeString();
    const ws = await connect(url, { Origin: base }, protocols);
    expect(ws).toBeInstanceOf(WebSocket);
    expect((ws as WebSocket).protocol).toBe("jade");
    (ws as WebSocket).close();
  });

  const termShells = listShells();
  test.skipIf(termShells.length === 0)("/ws/term wants auth and reports an unknown shell", async () => {
    const { base, token, cwd } = await start();
    const wsBase = base.replace("http", "ws");
    const protocols = ["jade", `bearer.${token}`];
    const query = (shell: string, dir: string) => new URLSearchParams({ cwd: dir, shell, cols: "80", rows: "24" });
    const badShell = `${wsBase}/ws/term?${query("no-such-shell", cwd)}`;
    expect(await connect(`${wsBase}/ws/term?${query(termShells[0]!.id, "relative")}`, { Origin: base }, protocols)).toBeString();
    expect(await connect(badShell, { Origin: "http://evil.example" }, protocols)).toBeString();
    expect(await connect(badShell, { Origin: base }, ["jade", "bearer.nope"])).toBeString();
    expect(await connect(`${wsBase}/ws/term?${new URLSearchParams({ cwd, shell: "x", cols: "0", rows: "24" })}`, { Origin: base }, protocols)).toBeString();

    const ws = new WebSocket(badShell, protocols, { headers: { Origin: base } });
    const msg = await new Promise<{ type: string; message?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("terminal handshake timed out")), 5000);
      ws.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      ws.on("message", (raw) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(raw)) as { type: string; message?: string });
      });
    });
    expect(msg).toEqual({ type: "error", message: "no shell no-such-shell" });
    await new Promise<void>((done) => {
      if (ws.readyState === ws.CLOSED) done();
      else ws.once("close", () => done());
    });
  });

  test.skipIf(termShells.length === 0 || !Bun.which("node"))("node-pty terminals run a shell in the Node runtime that jade uses", async () => {
    // bun test 里的 node-pty 写端在 Windows 上会报 Socket is closed；jade --web 跑在 Node 下，这里用 node 起一遍终端模块
    const mod = pathToFileURL(path.resolve(import.meta.dir, "../plugins/webui/terminal.ts")).href;
    const script = `
      import { openTerminal, listShells } from ${JSON.stringify(mod)};
      const shell = listShells()[0];
      let out = "";
      let term;
      const timer = setTimeout(() => { term?.close(); console.error("timed out: " + JSON.stringify(out.slice(-200))); process.exit(1); }, 10000);
      const opened = openTerminal({ cwd: ${JSON.stringify(os.tmpdir())}, shell: shell.id, cols: 80, rows: 24 }, {
        data: (d) => {
          out += d;
          if (out.includes("JADE_TERM_OK")) {
            clearTimeout(timer);
            term.resize(100, 30);
            term.close();
            console.log("ok");
            setTimeout(() => process.exit(0), 100);
          }
        },
        exit: () => {},
      });
      if (!opened.ok) { clearTimeout(timer); console.error(opened.error); process.exit(1); }
      term = opened.term;
      setTimeout(() => term.write("echo JADE_TERM_OK\\r\\n"), 150);
    `;
    // 不用 spawnSync：Bun 1.3.9 的超时从事件循环上次记下的时间算起，前面的测试等得久时它一起来就算超时
    const r = await new Promise<{ status: number | null; signal: string | null; error?: string; stdout: string; stderr: string }>((done) => {
      const child = spawn("node", ["--input-type=module", "-e", script], { timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e) => done({ status: null, signal: null, error: e.message, stdout, stderr }));
      child.on("close", (status, signal) => done({ status, signal, stdout, stderr }));
    });
    // 一起比：偶尔失败时看得出是超时、起不来还是崩溃
    expect(r).toEqual({ status: 0, signal: null, stdout: expect.stringContaining("ok"), stderr: "" });
  }, 20000);

  test.skipIf(termShells.length === 0)("an unknown shell id is refused", () => {
    expect(openTerminal({ cwd: os.tmpdir(), shell: "no-such-shell", cols: 80, rows: 24 }, { data() {}, exit() {} })).toEqual({
      ok: false,
      error: "no shell no-such-shell",
    });
  });

  test("a pipe carries lines both ways and reports the exit with the last stderr lines", async () => {
    const { base, token, cwd } = await start();
    const ws = (await connect(`${base.replace("http", "ws")}/ws?cwd=${encodeURIComponent(cwd)}`, { Origin: base }, ["jade", `bearer.${token}`])) as WebSocket;
    const got: string[] = [];
    // 等退出这一条，不等 close：Bun 自带的 ws 客户端收到服务端的关闭后不发 close 事件
    let exited!: () => void;
    const closed = new Promise<void>((done) => (exited = done));
    ws.on("message", (d) => {
      // jade --web 自己发的，不是从管道来的
      if (String(d).includes('"sessions/open"')) return;
      got.push(String(d));
      if (got.length === 2) ws.send('{"method":"quit"}');
      if (String(d).startsWith('{"$exit"')) exited();
    });
    // 子进程起来之前写的也不丢；没带换行的补上
    ws.send('{"method":"one"}\n');
    ws.send('{"method":"two"}');
    await closed;
    expect(got[0]).toBe('echo:{"method":"one"}');
    expect(got[1]).toBe('echo:{"method":"two"}');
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
    const auth = authOf(server);

    const listed = (await (await post(base, "plugins", {}, auth)).json()) as { result: { id: string; layer: string; url: string; replaces?: string[] }[] };
    expect(listed.result).toEqual([
      { id: "jade/schedule", layer: "bundled", url: "/plugins/jade/schedule/client.js" },
      { id: "acme/custom", layer: "user", url: "/plugins/acme/custom/client.js", replaces: ["jade/schedule"] },
    ]);

    // client.js 不要令牌（不是用户的数据），但拿不到插件目录里别的文件，也拿不到项目层插件；别的网站不能当脚本加载它
    const js = await fetch(`${base}/plugins/jade/schedule/client.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(js.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await js.text()).toContain("export default");
    expect((await fetch(`${base}/plugins/acme/custom/client.js`)).status).toBe(200);
    expect((await fetch(`${base}/plugins/jade/schedule/secret.ts`)).status).toBe(404);
    expect((await fetch(`${base}/plugins/repo/evil/client.js`)).status).toBe(404);
    expect((await fetch(`${base}/plugins/acme/escape/client.js`)).status).toBe(404);
  });

  test("static assets and plugin clients support gzip compression, ETag 304 revalidation, and HEAD", async () => {
    const ui = await dir();
    const bigJs = `export const payload = ${JSON.stringify("jade-webui-compressible-".repeat(200))};\n`;
    await mkdir(path.join(ui, "assets"), { recursive: true });
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
    await writeFile(path.join(ui, "assets", "app.js"), bigJs);
    const pluginDir = await dir();
    await writeFile(path.join(pluginDir, "client.js"), bigJs);

    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      jade: { command: process.execPath, args: [] },
      plugins: [{ id: "jade/test", layer: "bundled", dir: pluginDir, client: "./client.js" }],
    });
    servers.push(server);

    const rawReq = (rawPath: string, method = "GET", extra: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port: server.port, method, path: rawPath, headers: { Host: `127.0.0.1:${server.port}`, ...extra } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on("error", reject);
        req.end();
      });

    // 插件 client.js：带 Accept-Encoding: gzip 时压缩，带 ETag 且 Cache-Control 为 private, no-cache
    const gz = await rawReq("/plugins/jade/test/client.js", "GET", { "Accept-Encoding": "gzip" });
    expect(gz.status).toBe(200);
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gz.headers["cache-control"]).toBe("private, no-cache");
    expect(gz.headers["vary"]).toBe("Accept-Encoding");
    expect(gz.body.length).toBeLessThan(Buffer.byteLength(bigJs));
    const etag = String(gz.headers["etag"]);
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);

    // If-None-Match 命中返回 304 空体
    const cached = await rawReq("/plugins/jade/test/client.js", "GET", { "If-None-Match": etag, "Accept-Encoding": "gzip" });
    expect(cached.status).toBe(304);
    expect(cached.body.length).toBe(0);

    // HEAD 不返回响应体，但带上正确的 Content-Length 与 ETag
    const head = await rawReq("/assets/app.js", "HEAD", { "Accept-Encoding": "gzip" });
    expect(head.status).toBe(200);
    expect(head.headers["content-encoding"]).toBe("gzip");
    expect(head.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(head.body.length).toBe(0);
    expect(Number(head.headers["content-length"])).toBe(gz.body.length);
  });

  test("a page keeps its files after an update or a rebuild replaced them; a new page gets the new ones", async () => {
    const ui = await dir();
    const assets = path.join(ui, "assets");
    /** 换成第 n 版界面：旧的 assets 全部删掉（构建、npm 升级都这样） */
    const build = async (n: number) => {
      await rm(assets, { recursive: true, force: true });
      await mkdir(assets, { recursive: true });
      await writeFile(path.join(assets, `Panel-${n}.js`), `export const panel = ${n};\n`);
      await writeFile(path.join(ui, "web.html"), `<!doctype html><p>build ${n}</p>`);
    };
    await build(1);
    const server = await startWebServer({ ui, port: 0, api: fileApi, jade: { command: process.execPath, args: [] } });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    expect(await (await fetch(`${base}/`)).text()).toContain("build 1");
    await build(2);
    // 开着的旧页面这时才第一次打开右栏
    const old = await fetch(`${base}/assets/Panel-1.js`);
    expect(old.status).toBe(200);
    expect(old.headers.get("content-type")).toContain("text/javascript");
    expect(await old.text()).toBe("export const panel = 1;\n");
    expect(await (await fetch(`${base}/`)).text()).toContain("build 2");
    await build(3);
    expect((await fetch(`${base}/assets/Panel-2.js`)).status).toBe(200);
    expect((await fetch(`${base}/assets/Panel-3.js`)).status).toBe(200);
    expect((await fetch(`${base}/assets/Panel-9.js`)).status).toBe(404);
    // 页面写好了、assets/ 还空着的时候有人打开：之后写好的也要留下
    await rm(assets, { recursive: true, force: true });
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>build four</p>");
    await fetch(`${base}/`);
    await mkdir(assets);
    await writeFile(path.join(assets, "Panel-4.js"), "4");
    await fetch(`${base}/`);
    await rm(assets, { recursive: true, force: true });
    for (const n of [2, 4]) expect((await fetch(`${base}/assets/Panel-${n}.js`)).status).toBe(200);
  });

  test("prewarm spawns the initial workspace process ahead of /ws and hands it off, or stops it when idle", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
    const cwd = await dir();
    const logFile = path.join(ui, "spawns.log");
    const script = path.join(ui, "track.cjs");
    // 每次启动记一行自己的 pid，收到 ping 回 pong:<pid>
    await writeFile(
      script,
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logFile)}, process.pid + "\\n");
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  const lines = (rest + d).split("\\n");
  rest = lines.pop();
  for (const l of lines) {
    if (l.includes("ping")) process.stdout.write("pong:" + process.pid + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));`,
    );

    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      prewarm: cwd,
      prewarmIdleMs: 5000,
      jade: { command: process.execPath, args: [script] },
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const token = new URL(server.url).searchParams.get("token")!;

    // 等预热子进程先写完启动日志
    const waitLog = async (count: number) => {
      for (let i = 0; i < 60; i++) {
        try {
          const lines = (await Bun.file(logFile).text()).trim().split("\n").filter(Boolean);
          if (lines.length >= count) return lines;
        } catch {}
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`expected ${count} spawn log lines`);
    };
    const before = await waitLog(1);
    const prewarmPid = before[0]!;

    // 浏览器连上 /ws?cwd=<cwd> 应直接认领预热的子进程，不重起新进程
    const ws = (await connect(`${base.replace("http", "ws")}/ws?cwd=${encodeURIComponent(cwd)}`, { Origin: base }, ["jade", `bearer.${token}`])) as WebSocket;
    const reply = await new Promise<string>((resolve) => {
      ws.on("message", (d) => !String(d).includes('"sessions/open"') && resolve(String(d)));
      ws.send('{"method":"ping"}');
    });
    expect(reply).toBe(`pong:${prewarmPid}`);
    expect((await waitLog(1)).length).toBe(1);
    ws.close();

    // 无人认领时按 prewarmIdleMs 自动回收
    const idleLog = path.join(ui, "idle.log");
    const idleScript = path.join(ui, "idle.cjs");
    await writeFile(
      idleScript,
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(idleLog)}, "start\\n");
process.stdin.resume();
process.stdin.on("end", () => { fs.appendFileSync(${JSON.stringify(idleLog)}, "end\\n"); process.exit(0); });`,
    );
    const idleServer = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      prewarm: cwd,
      prewarmIdleMs: 120,
      jade: { command: process.execPath, args: [idleScript] },
    });
    servers.push(idleServer);
    for (let i = 0; i < 60; i++) {
      try {
        if ((await Bun.file(idleLog).text()).includes("end")) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(await Bun.file(idleLog).text()).toContain("end");
  });

  test("remoteImage validates magic bytes, rejects oversized/non-image/non-http URLs, caches and purges expired entries", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const svg = Buffer.from('<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(imageMediaType(png)).toBe("image/png");
    expect(imageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(imageMediaType(Buffer.from("GIF89a"))).toBe("image/gif");
    expect(imageMediaType(Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 "))).toBe("image/webp");
    expect(imageMediaType(svg)).toBe("image/svg+xml");
    expect(imageMediaType(Buffer.from("<!DOCTYPE html><html><body>Not found</body></html>"))).toBeUndefined();
    expect(imageMediaType(Buffer.from('{"error":1}'))).toBeUndefined();
    expect(remoteImageKey("https://example.com/a.svg")).toBe(remoteImageKey("https://example.com/a.svg"));
    expect(remoteImageKey("https://example.com/a.svg")).not.toBe(remoteImageKey("https://example.com/b.svg"));

    const cacheDir = await dir();
    let fetches = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      fetches++;
      const url = String(input);
      if (url.endsWith(".png")) return new Response(png, { status: 200 });
      if (url.endsWith(".svg")) return new Response(svg, { status: 200 });
      if (url.endsWith(".html")) return new Response("<html>err</html>", { status: 200 });
      if (url.endsWith(".big")) return new Response(Buffer.alloc(2048, 0x41), { status: 200 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await expect(fetchRemoteImage("file:///etc/passwd", { cacheDir, fetch: mockFetch })).rejects.toThrow("http or https");
    await expect(fetchRemoteImage("https://example.com/err.html", { cacheDir, fetch: mockFetch })).rejects.toThrow("not a PNG");
    await expect(fetchRemoteImage("https://example.com/x.big", { cacheDir, maxBytes: 1024, fetch: mockFetch })).rejects.toThrow("larger than");

    // 首次下载写入缓存，第二次命中缓存不再 fetch
    const first = await fetchRemoteImage("https://example.com/a.png", { cacheDir, fetch: mockFetch });
    expect(first.mediaType).toBe("image/png");
    expect(Buffer.compare(first.bytes, png)).toBe(0);
    const afterFirst = fetches;
    const second = await fetchRemoteImage("https://example.com/a.png", { cacheDir, fetch: mockFetch });
    expect(second.mediaType).toBe("image/png");
    expect(fetches).toBe(afterFirst);

    // 过期清理
    const oldFile = path.join(cacheDir, "expired-entry");
    const freshFile = path.join(cacheDir, "fresh-entry");
    await writeFile(oldFile, png);
    await writeFile(freshFile, svg);
    const { utimes } = await import("node:fs/promises");
    const past = new Date(Date.now() - REMOTE_IMAGE_TTL_MS - 60_000);
    await utimes(oldFile, past, past);
    await purgeRemoteImages(cacheDir);
    expect(await Bun.file(oldFile).exists()).toBe(false);
    expect(await Bun.file(freshFile).exists()).toBe(true);

    // 经 /api/remoteImage 返回原样字节与正确的 Content-Type（含 SVG）
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
    const server = await startWebServer({
      ui,
      port: 0,
      api: {
        ...fileApi,
        remoteImage: (p) => fetchRemoteImage(String(p.url), { cacheDir, fetch: mockFetch }),
      },
      jade: { command: process.execPath, args: [] },
    });
    servers.push(server);
    const res = await post(`http://127.0.0.1:${server.port}`, "remoteImage", { url: "https://example.com/badge.svg" }, authOf(server));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(await res.text()).toContain("<svg");
  });

  test("listDir skips git check-ignore outside git repos, batches concurrent subdirectories, and caches per .gitignore mtime", async () => {
    const calls: { root: string; paths: string[] }[] = [];
    const restore = setRunGitCheckIgnoreForTest(async (root, paths) => {
      calls.push({ root, paths: [...paths] });
      return new Set(paths.filter((p) => p.endsWith("ignored.log") || p.endsWith("dist")));
    });
    try {
      // 非 git 目录：不调用 git check-ignore
      const plain = await dir();
      await writeFile(path.join(plain, "ignored.log"), "x");
      const plainList = await listDir(plain, "", true);
      expect(plainList.entries[0]?.ignored).toBeUndefined();
      expect(calls.length).toBe(0);

      // git 仓库：同时展开两个子目录应合并为一次 git check-ignore 调用
      const repo = await dir();
      await mkdir(path.join(repo, ".git"));
      await mkdir(path.join(repo, "a", "dist"), { recursive: true });
      await mkdir(path.join(repo, "b"), { recursive: true });
      await writeFile(path.join(repo, "a", "keep.ts"), "1");
      await writeFile(path.join(repo, "b", "ignored.log"), "2");
      await writeFile(path.join(repo, "b", "ok.ts"), "3");

      const [la, lb] = await Promise.all([listDir(repo, "a", true), listDir(repo, "b", true)]);
      expect(calls.length).toBe(1);
      expect(la.entries.find((e) => e.name === "dist")?.ignored).toBe(true);
      expect(la.entries.find((e) => e.name === "keep.ts")?.ignored).toBeUndefined();
      expect(lb.entries.find((e) => e.name === "ignored.log")?.ignored).toBe(true);
      expect(lb.entries.find((e) => e.name === "ok.ts")?.ignored).toBeUndefined();

      // 再次列同一个目录命中缓存，不再调用 git
      await listDir(repo, "a", true);
      expect(calls.length).toBe(1);

      // 修改 .gitignore 后立即失效重查
      await writeFile(path.join(repo, ".gitignore"), "dist\n*.log\n");
      const { utimes } = await import("node:fs/promises");
      const future = new Date(Date.now() + 5000);
      await utimes(path.join(repo, ".gitignore"), future, future);
      await listDir(repo, "a", true);
      expect(calls.length).toBe(2);
    } finally {
      restore();
    }
  });

  test("/ws/term supports reattaching with buffered screen replay on disconnect, and explicit close kills the PTY immediately", async () => {
    const ui = await dir();
    await writeFile(path.join(ui, "web.html"), "<!doctype html><p>jade</p>");
    const cwd = await dir();
    let spawns = 0;
    let closedCount = 0;
    let sink: { data(d: string): void; exit(code: number | null): void } | undefined;

    const server = await startWebServer({
      ui,
      port: 0,
      api: fileApi,
      termDetachMs: 2000,
      openTerminal: (_opts, on) => {
        spawns++;
        sink = on;
        return {
          ok: true,
          term: {
            write(d) {
              on.data(`echo:${d}`);
            },
            resize() {},
            pause() {},
            resume() {},
            close() {
              closedCount++;
            },
          },
        };
      },
      jade: { command: process.execPath, args: [] },
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const wsBase = base.replace("http", "ws");
    const token = new URL(server.url).searchParams.get("token")!;
    const protocols = ["jade", `bearer.${token}`];

    const collect = (ws: WebSocket, count: number) =>
      new Promise<Record<string, unknown>[]>((resolve) => {
        const msgs: Record<string, unknown>[] = [];
        const onMsg = (raw: WebSocket.RawData) => {
          msgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
          if (msgs.length >= count) {
            ws.off("message", onMsg);
            resolve(msgs);
          }
        };
        ws.on("message", onMsg);
      });

    // 1. 首次连接：拿到 ready + id，写入产生输出
    const ws1 = new WebSocket(`${wsBase}/ws/term?cwd=${encodeURIComponent(cwd)}&shell=sh&cols=80&rows=24`, protocols, { headers: { Origin: base } });
    const firstMsgs = collect(ws1, 2);
    ws1.once("open", () => ws1.send(JSON.stringify({ type: "data", data: "ls\n" })));
    const [ready1, out1] = await firstMsgs;
    expect(ready1).toMatchObject({ type: "ready", reattached: false });
    const termId = String(ready1!.id);
    expect(termId.length).toBeGreaterThanOrEqual(16);
    expect(out1).toEqual({ type: "data", data: "echo:ls\n" });
    expect(spawns).toBe(1);

    // 2. 模拟页面刷新断开（不发 close 消息）：PTY 保留，断开期间的输出继续记进环形缓冲
    ws1.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(closedCount).toBe(0);
    sink!.data("while-detached\n");

    // 3. 携带 id 重连：不新起 PTY，收到 reattached: true + replay（包含断连前和断连期间的输出）
    const ws2 = new WebSocket(`${wsBase}/ws/term?cwd=${encodeURIComponent(cwd)}&shell=sh&cols=100&rows=30&id=${termId}`, protocols, { headers: { Origin: base } });
    const [ready2, replay2] = await collect(ws2, 2);
    expect(ready2).toEqual({ type: "ready", id: termId, reattached: true });
    expect(replay2).toEqual({ type: "replay", data: "echo:ls\nwhile-detached\n" });
    expect(spawns).toBe(1);

    // 4. 主动发送 close 消息：立即结束 PTY
    ws2.send(JSON.stringify({ type: "close" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(closedCount).toBe(1);
  });
});
