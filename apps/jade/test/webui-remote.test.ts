// 从别的设备用 jade（docs/design/remote.md 第 4 节）：配对、两种来源的令牌不混用、撤销、远程时少给的。
// 反向代理用直接写 Host、Origin 头代替

import { afterEach, expect, test } from "bun:test";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { Devices, parseRemoteOrigin } from "../plugins/webui/devices.ts";
import { mergeFolders, webState } from "../plugins/webui/index.ts";
import { pickLan } from "../plugins/webui/lan.ts";
import { saveUpload, UploadTooLarge, uploadName } from "../plugins/webui/uploads.ts";
import { browse } from "../plugins/webui/files.ts";
import { fileApi, startWebServer, type WebServer, type WebServerOptions } from "../plugins/webui/server.ts";

let tmp: string[] = [];
let servers: WebServer[] = [];
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
});
const dir = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), "jade-remote-"));
  tmp.push(d);
  return d;
};

const ORIGIN = "https://pc.tail1234.ts.net";
const HOST = "pc.tail1234.ts.net";
const TOKEN = "ab".repeat(32);

async function serve(o: Partial<WebServerOptions> & { terminal?: boolean; on?: boolean } = {}) {
  const home = await dir();
  await writeFile(path.join(home, "web.html"), "<!doctype html><p>page</p>");
  await writeFile(path.join(home, "echo.cjs"), `process.stdin.on("data", (d) => { for (const l of String(d).split("\\n").filter(Boolean)) { const m = JSON.parse(l); if (m.id) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { ok: 1 } }) + "\\n"); } }); process.stdin.on("end", () => process.exit(0));`);
  const devices = new Devices(home);
  const { terminal, on = true, ...rest } = o;
  const server = await startWebServer({
    ui: home,
    port: 0,
    api: { ...fileApi, openFile: () => "opened", previewUrl: () => "url", shells: () => [{ id: "sh", label: "sh" }], info: () => "info" },
    jade: { command: process.execPath, args: [path.join(home, "echo.cjs")] },
    ...(on ? { remote: { origin: ORIGIN, devices, ...(terminal ? { terminal } : {}) } } : {}),
    ...rest,
  });
  servers.push(server);
  const token = new URL(server.url).searchParams.get("token")!;
  const local = `127.0.0.1:${server.port}`;
  const http = (p: string, method: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; text: string; headers: Record<string, unknown> }>((done, fail) => {
      const r = request({ host: "127.0.0.1", port: server.port, path: p, method, headers }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => done({ status: res.statusCode!, text, headers: res.headers }));
      });
      r.on("error", fail);
      r.end(body);
    });
  const api = async (side: "local" | "remote", name: string, params: object = {}, bearer: string | undefined = side === "local" ? token : undefined, origin: string | null = side === "local" ? `http://${local}` : ORIGIN) => {
    const r = await http(`/api/${name}`, "POST", { Host: side === "local" ? local : HOST, "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, JSON.stringify(params));
    return { status: r.status, result: r.status === 200 ? (JSON.parse(r.text) as { result: any }).result : undefined };
  };
  /** 连上了给 WebSocket，被拒绝时给 "refused"（Bun 里拒绝升级的状态行到不了对端，只看得到断开） */
  const socket = async (side: "local" | "remote", bearer: string, where = "/ws", origin = side === "local" ? `http://${local}` : ORIGIN): Promise<WebSocket | "refused"> => {
    const target = `${where}${where.includes("?") ? "&" : "?"}cwd=${encodeURIComponent(home)}`;
    const headers = { Host: side === "local" ? local : HOST, Origin: origin };
    const ok = await new Promise<boolean>((done, fail) => {
      const raw = connect(server.port, "127.0.0.1", () =>
        raw.write(`GET ${target} HTTP/1.1\r\nHost: ${headers.Host}\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from("0123456789abcdef").toString("base64")}\r\nSec-WebSocket-Protocol: jade, bearer.${bearer}\r\n\r\n`),
      );
      raw.once("data", (d) => {
        raw.destroy();
        done(String(d).startsWith("HTTP/1.1 101"));
      });
      raw.once("close", () => done(false));
      raw.once("error", fail);
    });
    if (!ok) return "refused";
    const ws = new WebSocket(`ws://${local}${target}`, ["jade", `bearer.${bearer}`], { headers });
    await new Promise<void>((done, fail) => {
      ws.once("open", () => done());
      ws.once("error", fail);
    });
    ws.on("error", () => {});
    return ws;
  };
  /** 用一次性码配对，得到设备令牌 */
  const pair = async (name = "phone") => {
    const { result } = await api("local", "remoteCode");
    const code = /#pair=(.+)$/.exec(result.url)![1];
    return (await api("remote", "pair/claim", { code, name })).result.token as string;
  };
  return { home, server, token, http, api, socket, pair, devices };
}

test("without remoteOrigin every other host is refused, and there is nothing to pair with", async () => {
  const { http, api, token } = await serve({ on: false });
  expect((await http("/", "GET", { Host: HOST })).status).toBe(403);
  expect((await api("remote", "info", {}, token)).status).toBe(403);
  expect((await api("remote", "pair/request", { token: TOKEN, name: "x" })).status).toBe(403);
  expect((await api("local", "remote")).result).toMatchObject({ up: false, devices: [], requests: [] });
  expect((await api("local", "pair/claim", {})).status).toBe(404);
});

test("a one-time code pairs a device; its token and the local one are not interchangeable", async () => {
  const { home, http, api, socket, pair, token } = await serve();
  const page = await http("/", "GET", { Host: HOST });
  expect(page.status).toBe(200);
  expect(page.headers["content-security-policy"]).toContain(`wss://${HOST}`);
  expect(page.headers["content-security-policy"]).toContain("frame-src 'none'");
  expect((await http("/", "GET", { Host: "evil.example" })).status).toBe(403);
  // 本机令牌在远程来源上不认，也不能从网址带进来
  expect((await api("remote", "info", {}, token)).status).toBe(401);
  expect((await http(`/?token=${token}`, "GET", { Host: HOST })).status).toBe(403);
  expect(await socket("remote", token)).toBe("refused");

  const { result } = await api("local", "remoteCode");
  expect(result.url).toStartWith(`${ORIGIN}/#pair=`);
  const code = result.url.split("=")[1];
  expect((await api("remote", "pair/claim", { code, name: "x" }, undefined, "https://evil.example")).status).toBe(403);
  expect((await api("remote", "pair/claim", { code, name: "x" }, undefined, null)).status).toBe(403);
  const device = (await api("remote", "pair/claim", { code, name: "my\u202e phone\n" })).result.token;
  expect(device).toMatch(/^[a-f0-9]{64}$/);
  // 用过就作废
  expect((await api("remote", "pair/claim", { code, name: "again" })).result.token).toBeNull();

  expect((await api("remote", "info", {}, device)).result).toBe("info");
  expect((await api("local", "info", {}, device)).status).toBe(401);
  expect(await socket("local", device)).toBe("refused");
  // 来源和 Host 要是同一边的
  expect(await socket("remote", device, "/ws", "https://evil.example")).toBe("refused");
  const ws = await socket("remote", device);
  expect(ws).toBeInstanceOf(WebSocket);

  // 文件里没有令牌本身
  const saved = await readFile(path.join(home, "state", "devices.json"), "utf8");
  expect(saved).not.toContain(device);
  expect(JSON.parse(saved).devices).toHaveLength(1);
  expect((await api("local", "remote")).result.devices[0]).toMatchObject({ name: "my phone", online: true });
  // 重启以后还认得
  expect(new Devices(home).check(device)).toMatchObject({ name: "my phone" });
  expect(await pair("second")).not.toBe(device);
});

test("a device that asks waits for the approval on the computer; the short code is of no use to others", async () => {
  const { api } = await serve();
  const asked = (await api("remote", "pair/request", { token: TOKEN, name: "laptop" })).result;
  expect(asked.short).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
  expect((await api("remote", "pair/outcome", { token: TOKEN })).result).toBe("pending");
  expect((await api("remote", "info", {}, TOKEN)).status).toBe(401);
  expect((await api("remote", "pair/claim", { code: asked.short, name: "x" })).result.token).toBeNull();
  // 自己批准不了自己
  const { requests } = (await api("local", "remote")).result;
  expect(requests).toMatchObject([{ name: "laptop", short: asked.short }]);
  expect(JSON.stringify(requests)).not.toContain(TOKEN);
  expect((await api("remote", "remoteDecide", { id: requests[0].id, approve: true }, TOKEN)).status).toBe(401);
  expect((await api("local", "remoteDecide", { id: requests[0].id, approve: true })).result).toBe(true);
  expect((await api("remote", "pair/outcome", { token: TOKEN })).result).toBe("approved");
  expect((await api("remote", "info", {}, TOKEN)).result).toBe("info");

  const other = "cd".repeat(32);
  await api("remote", "pair/request", { token: other, name: "other" });
  const id = (await api("local", "remote")).result.requests[0].id;
  await api("local", "remoteDecide", { id, approve: false });
  expect((await api("remote", "pair/outcome", { token: other })).result).toBe("denied");
  expect((await api("remote", "info", {}, other)).status).toBe(401);
});

test("removing a device ends its connections at once, and others stay", async () => {
  const { api, socket, pair } = await serve();
  const [a, b] = [await pair("a"), await pair("b")];
  const wsA = (await socket("remote", a)) as WebSocket;
  const wsB = (await socket("remote", b)) as WebSocket;
  const closed = new Promise((r) => wsA.once("close", r));
  const { devices } = (await api("local", "remote")).result;
  await api("local", "remoteRevoke", { id: devices.find((d: any) => d.name === "a").id });
  await closed;
  expect(await socket("remote", a)).toBe("refused");
  expect((await api("remote", "info", {}, a)).status).toBe(401);
  expect(wsB.readyState).toBe(WebSocket.OPEN);
  expect((await api("remote", "info", {}, b)).status).toBe(200);
});

test("a remote device gets no terminal when it is off, no programs opened on the computer, no preview and no device management", async () => {
  const { api, socket, pair } = await serve();
  const t = await pair();
  for (const name of ["openFile", "previewUrl", "remote", "remoteCode", "remoteDecide", "remoteRevoke"]) expect((await api("remote", name, {}, t)).status).toBe(403);
  expect((await api("remote", "shells", {}, t)).result).toEqual([]);
  expect(await socket("remote", t, "/ws/term?shell=sh&cols=80&rows=24")).toBe("refused");
  expect((await api("local", "openFile")).result).toBe("opened");

  const open = await serve({ terminal: true, openTerminal: () => ({ ok: true, term: { write() {}, resize() {}, pause() {}, resume() {}, close() {} } }) as never });
  const u = await open.pair();
  expect((await open.api("remote", "shells", {}, u)).result).toHaveLength(1);
  const term = await open.socket("remote", u, "/ws/term?shell=sh&cols=80&rows=24");
  if (term === "refused") throw new Error("refused");
  // 从后台回来时问通不通
  const pong = new Promise((done) => term.on("message", (d) => String(d).includes("pong") && done(true)));
  term.send('{"type":"ping"}');
  expect(await pong).toBe(true);
});

test("when the port is taken, jade runs on another one and remote access stays off", async () => {
  const busy = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => busy.once("listening", r));
  const { port } = busy.address() as { port: number };
  const s = await serve({ port });
  busy.close();
  expect(s.server.remote).toBe(false);
  expect(s.server.port).not.toBe(port);
  expect((await s.http("/", "GET", { Host: HOST })).status).toBe(403);
  expect((await s.api("local", "remote")).result).toMatchObject({ up: false, origin: ORIGIN });
});

test("codes and requests expire, wrong codes use the code up, and waiting requests are limited", async () => {
  let now = 1_000_000;
  const d = new Devices(await dir(), () => now);
  let { code } = d.newCode();
  now += 5 * 60_000;
  expect(d.claim(code, "late")).toBeUndefined();
  ({ code } = d.newCode());
  for (let i = 0; i < 9; i++) expect(d.claim("0".repeat(32), "x")).toBeUndefined();
  expect(d.claim(code, "ok")).toBeString();
  ({ code } = d.newCode());
  for (let i = 0; i < 10; i++) d.claim("0".repeat(32), "x");
  expect(d.claim(code, "x")).toBeUndefined();
  const old = d.newCode().code;
  d.newCode();
  expect(d.claim(old, "x")).toBeUndefined();

  const key = (i: number) => i.toString(16).padStart(64, "0");
  for (let i = 0; i < 32; i++) expect(d.request(key(i), "x")).toBeDefined();
  expect(d.request(key(99), "x")).toBeUndefined();
  // 拒绝了的不占名额，对方还问得到结果
  expect(d.decide(d.requests()[1]!.id, false)).toBe(true);
  expect(d.request(key(98), "x")).toBeDefined();
  expect(d.outcome(key(1))).toBe("denied");
  expect(d.request("short", "x")).toBeUndefined();
  now += 5 * 60_000;
  expect(d.outcome(key(0))).toBe("gone");
  expect(d.request(key(99), "x")).toBeDefined();
});

test("remoteOrigin is one https origin", () => {
  expect(parseRemoteOrigin(undefined)).toBeUndefined();
  expect(parseRemoteOrigin("")).toBeUndefined();
  expect(parseRemoteOrigin("https://PC.tail1234.ts.net/")).toEqual({ origin: ORIGIN });
  expect(parseRemoteOrigin("https://pc.example:8443")).toEqual({ origin: "https://pc.example:8443" });
  for (const bad of ["http://pc.example", "https://*.ts.net", "https://pc.example/x", "https://u:p@pc.example", "https://localhost", "https://127.0.0.1", "pc.example", 5, ["https://a.b"]]) expect(parseRemoteOrigin(bad)).toHaveProperty("error");
});

// 127.0.0.2 当作局域网的地址：macOS 上没有它
test.skipIf(process.platform === "darwin")("the local network: off until turned on, its own devices, and only on the network it was turned on in", async () => {
  let saved: { on: boolean; iface?: string; net?: string } = { on: false };
  let nets = [{ iface: "wifi", address: "127.0.0.2" }];
  const home = await dir();
  const devices = new Devices(home);
  const lan = { load: async () => saved, save: async (v: typeof saved) => void (saved = v), choices: async () => nets, checkMs: 50 };
  const s = await serve({ remote: { devices, origin: ORIGIN, lan } });
  const { port } = s.server;
  const at = (address: string) => `${address}:${port}`;
  const call = (address: string, name: string, params: object = {}, bearer?: string, host = at(address), origin = `http://${host}`) =>
    new Promise<{ status: number; result?: any }>((done) => {
      const r = request({ host: address, port, path: `/api/${name}`, method: "POST", headers: { Host: host, Origin: origin, "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) } }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => done({ status: res.statusCode!, ...(res.statusCode === 200 ? { result: JSON.parse(text).result } : {}) }));
      });
      r.on("error", () => done({ status: 0 }));
      r.end(JSON.stringify(params));
    });
  const until = async (ok: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await ok()) return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("timed out");
  };
  expect((await call("127.0.0.2", "info")).status).toBe(0);
  expect((await s.api("local", "remote")).result.lan).toEqual({ on: false, choices: nets });

  expect((await s.api("local", "remoteLan", { on: true })).result.lan).toMatchObject({ on: true, iface: "wifi", origin: `http://${at("127.0.0.2")}` });
  expect(saved).toEqual({ on: true, iface: "wifi", net: "127.0.0" });
  // 本机令牌在那边不认；假装本机、假装代理的 Host 都不行
  expect((await call("127.0.0.2", "info", {}, s.token)).status).toBe(401);
  expect((await call("127.0.0.2", "info", {}, s.token, at("127.0.0.1"))).status).toBe(403);
  expect((await call("127.0.0.2", "info", {}, s.token, HOST, ORIGIN)).status).toBe(403);
  expect((await call("127.0.0.2", "pair/claim", {}, undefined, at("127.0.0.2"), "http://evil.example")).status).toBe(403);

  const { result } = await s.api("local", "remoteCode", { lan: true });
  expect(result.url).toStartWith(`http://${at("127.0.0.2")}/#pair=`);
  // 局域网里的码可能被截到：拿到代理那边换不了令牌
  expect((await s.api("remote", "pair/claim", { code: result.url.split("=")[1], name: "thief" })).result.token).toBeNull();
  expect((await s.api("local", "remote")).result.codeExpires).toBe(result.expiresAt);
  const token = (await call("127.0.0.2", "pair/claim", { code: result.url.split("=")[1], name: "phone" })).result.token;
  expect((await s.api("local", "remote")).result.codeExpires).toBeUndefined();
  expect((await call("127.0.0.2", "info", {}, token)).result).toBe("info");
  expect((await call("127.0.0.2", "openFile", {}, token)).status).toBe(403);
  expect((await call("127.0.0.2", "remoteLan", { on: false }, token)).status).toBe(403);
  // 局域网里配对的不能走代理，反过来也不行
  expect((await s.api("remote", "info", {}, token)).status).toBe(401);
  expect((await call("127.0.0.2", "info", {}, await s.pair())).status).toBe(401);
  expect((await s.api("local", "remote")).result.devices).toMatchObject([{ name: "phone", lan: true }, { name: "phone" }]);

  // 换到别的网络：自己停，回来又开
  nets = [{ iface: "wifi", address: "127.9.9.9" }];
  await until(async () => (await call("127.0.0.2", "info", {}, token)).status === 0);
  expect((await s.api("local", "remote")).result.lan).toMatchObject({ on: true, problem: "network" });
  expect((await call("127.9.9.9", "info", {}, token)).status).toBe(0);
  // 同一个网络里换了地址：跟着换
  nets = [{ iface: "wifi", address: "127.0.0.3" }];
  await until(async () => (await call("127.0.0.3", "info", {}, token)).status === 200);
  nets = [];
  await until(async () => (await s.api("local", "remote")).result.lan.problem === "none");
  nets = [{ iface: "wifi", address: "127.0.0.2" }];
  await until(async () => (await call("127.0.0.2", "info", {}, token)).status === 200);

  expect((await s.api("local", "remoteLan", { on: false })).result.lan).toEqual({ on: false, choices: nets });
  expect((await call("127.0.0.2", "info", {}, token)).status).toBe(0);
  expect(saved.on).toBe(false);
  // Windows 上连一个没人听的 127.x 要约 2 s 才被拒绝
}, 60_000);

test("the address offered is a private one of a real adapter, the one used for the internet first", () => {
  const v4 = (address: string, internal = false) => [{ address, family: "IPv4", internal }];
  const all = { "vEthernet (WSL)": v4("172.20.0.1"), "VMware Network Adapter VMnet8": v4("192.168.80.1"), Tailscale: v4("100.64.0.1"), 以太网: v4("10.0.0.5"), WLAN: v4("192.168.1.7"), Public: v4("8.8.4.4"), lo: v4("127.0.0.1", true), six: [{ address: "fe80::1", family: "IPv6", internal: false }] };
  expect(pickLan(all, "192.168.1.7")).toEqual([{ iface: "WLAN", address: "192.168.1.7" }, { iface: "以太网", address: "10.0.0.5" }]);
  expect(pickLan({})).toEqual([]);
});

test("picking a folder: goes down and up, lists folders only", async () => {
  const root = await dir();
  await mkdir(path.join(root, "b", "inner"), { recursive: true });
  await mkdir(path.join(root, "A"));
  await mkdir(path.join(root, ".hidden"));
  await writeFile(path.join(root, "file.txt"), "");
  const list = await browse(root);
  expect(list).toEqual({ path: root, parent: path.dirname(root), dirs: [{ name: "A", path: path.join(root, "A") }, { name: "b", path: path.join(root, "b") }] });
  expect((await browse(list.dirs[1]!.path)).dirs.map((d) => d.name)).toEqual(["inner"]);
  expect((await browse()).path).toBe(os.homedir());
  for (const bad of ["relative", "\\\\server\\share", path.join(root, "gone"), path.join(root, "file.txt")]) await expect(browse(bad)).rejects.toThrow();
  const top = path.parse(root).root;
  if (process.platform === "win32") {
    expect((await browse(top)).parent).toBe("");
    expect((await browse("")).dirs.map((d) => d.path)).toContain(top);
    expect((await browse(top.slice(0, 2))).path).toBe(top);
  } else expect((await browse(top)).parent).toBeUndefined();
});

test("folders changed on two devices at once: neither undoes what the other did", () => {
  // 手机加了 c，电脑手里还是旧的 [a, b]，加了 d
  expect(mergeFolders(["a", "b", "c"], ["a", "b"], ["a", "b", "d"])).toEqual(["a", "b", "d", "c"]);
  // 手机去掉了 b，电脑加 d：b 不回来
  expect(mergeFolders(["a"], ["a", "b"], ["a", "b", "d"])).toEqual(["a", "d"]);
  expect(mergeFolders(["a", "b", "c"], ["a", "b"], ["b"])).toEqual(["b", "c"]);
});

test("a file sent from a page is saved byte for byte under its own name; only paired devices can send one", async () => {
  const uploads = path.join(await dir(), "uploads");
  const { server } = await serve({ uploads });
  const token = new URL(server.url).searchParams.get("token")!;
  const post = (name: string, body: Buffer, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${server.port}/api/upload?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Origin: `http://127.0.0.1:${server.port}`, Authorization: `Bearer ${token}`, ...headers },
      body: new Uint8Array(body),
    });
  const bytes = Buffer.from(Array.from({ length: 3_000_000 }, (_, i) => (i * 7) % 256));
  const { result } = (await (await post("../../季度 报告.xlsx", bytes)).json()) as { result: { path: string; size: number } };
  expect(path.basename(result.path)).toBe("季度 报告.xlsx");
  expect(path.dirname(path.dirname(result.path))).toBe(uploads);
  expect(bytes.equals(await readFile(result.path))).toBe(true);
  // 同名的不互相盖掉
  const again = (await (await post("季度 报告.xlsx", Buffer.from("2"))).json()) as { result: { path: string } };
  expect(again.result.path).not.toBe(result.path);

  expect((await post("a", bytes.subarray(0, 9), { Authorization: "Bearer nope" })).status).toBe(401);
  expect((await post("a", bytes.subarray(0, 9), { Origin: "https://evil.example" })).status).toBe(403);
  expect((await post("a", bytes.subarray(0, 9), { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await readdir(uploads)).length).toBe(2);
});

test("uploads: names a file system refuses are changed, and a file that is too large leaves nothing behind", async () => {
  expect(uploadName('a<b>:"c".txt')).toBe("a_b___c_.txt");
  expect(uploadName("C:\\x\\..")).toBe("file");
  expect(uploadName("con.txt")).toBe("_con.txt");
  expect(uploadName("")).toBe("file");
  // 截短的地方正好是空格、点
  expect(uploadName(`${"a".repeat(79)} ${"b".repeat(20)}`)).toBe("a".repeat(79));
  expect(uploadName(`x.${"b".repeat(18)} c`)).toBe(`x.${"b".repeat(18)}`);
  expect(uploadName("e\u0301.txt")).toBe("\u00e9.txt");
  expect(uploadName(`${"长".repeat(300)}.pdf`)).toBe(`${"长".repeat(80)}.pdf`);
  const d = await dir();
  await expect(saveUpload(d, "big", Readable.from([Buffer.alloc(8), Buffer.alloc(8)]), 10)).rejects.toThrow(UploadTooLarge);
  expect(await readdir(d)).toEqual([]);
});

test("big /api results are compressed for other devices only, and never the ones with a token", async () => {
  const big = "line\n".repeat(2000);
  const { http, token, pair, server } = await serve({ api: { text: () => big, tiny: () => "x", svg: () => ({ bytes: Buffer.from(`<svg>${big}</svg>`), mediaType: "image/svg+xml" }), png: () => ({ bytes: Buffer.alloc(5000), mediaType: "image/png" }) } });
  const device = await pair();
  const encoding = async (name: string, remote = true, accept = "gzip") => {
    const headers = { "Content-Type": "application/json", "Accept-Encoding": accept, ...(remote ? { Host: HOST, Origin: ORIGIN, Authorization: `Bearer ${device}` } : { Host: `127.0.0.1:${server.port}`, Authorization: `Bearer ${token}` }) };
    const r = await http(`/api/${name}`, "POST", headers, "{}");
    expect(r.status).toBe(200);
    return r.headers["content-encoding"];
  };
  expect(await encoding("text")).toBe("gzip");
  expect(await encoding("svg")).toBe("gzip");
  expect(await encoding("text", true, "br")).toBeUndefined();
  expect(await encoding("tiny")).toBeUndefined();
  expect(await encoding("png")).toBeUndefined();
  expect(await encoding("text", false)).toBeUndefined();
  const { result } = JSON.parse((await http("/api/remoteCode", "POST", { "Content-Type": "application/json", Host: `127.0.0.1:${server.port}`, Authorization: `Bearer ${token}` }, "{}")).text);
  const claimed = await http("/api/pair/claim", "POST", { "Content-Type": "application/json", "Accept-Encoding": "gzip", Host: HOST, Origin: ORIGIN }, JSON.stringify({ code: result.url.split("=")[1], name: "x" }));
  expect(claimed.headers["content-encoding"]).toBeUndefined();
  expect(JSON.parse(claimed.text).result.token).toBeString();
});

test("devices.json that cannot be read or written for a moment: no device is lost, and a failed change changes nothing", async () => {
  const home = await dir();
  const file = path.join(home, "state", "devices.json");
  const d = new Devices(home);
  const a = d.claim(d.newCode().code, "a")!;
  // 读不了：换成同名的文件夹，stat 得到，读不出来
  const text = await readFile(file, "utf8");
  await rm(file);
  await mkdir(file);
  expect(d.check(a)).toBeDefined();
  const { code } = d.newCode();
  expect(() => d.claim(code, "b")).toThrow();
  expect(() => new Devices(home).claim("", "x")).not.toThrow();
  await rm(file, { recursive: true });
  await writeFile(file, text);
  // 能读了：同一个码还能用，原来的设备还在
  expect(d.claim(code, "b")).toBeString();
  expect(new Devices(home).list().map((x) => x.name)).toEqual(["a", "b"]);

  // 写不了：还在列表里，能再移除一次
  const blocked = `${file}.${process.pid}.tmp`;
  await mkdir(blocked);
  const { id } = d.list()[0]!;
  expect(() => d.revoke(id)).toThrow();
  expect(d.list().map((x) => x.name)).toEqual(["a", "b"]);
  await rm(blocked, { recursive: true });
  expect(d.revoke(id)).toBe(true);
  expect(new Devices(home).check(a)).toBeUndefined();
});

test("removing a device ends its connections even when that could not be written down", async () => {
  const { home, api, socket, pair } = await serve();
  const ws = (await socket("remote", await pair())) as WebSocket;
  const closed = new Promise((r) => ws.once("close", r));
  const blocked = path.join(home, "state", `devices.json.${process.pid}.tmp`);
  await mkdir(blocked);
  const { id } = (await api("local", "remote")).result.devices[0];
  expect((await api("local", "remoteRevoke", { id })).result).toBeUndefined();
  await closed;
  expect((await api("local", "remote")).result.devices).toHaveLength(1);
});

test("a paired device can be removed while remote access is off", async () => {
  const devices = new Devices(await dir());
  const token = devices.claim(devices.newCode().code, "lost phone")!;
  const { api } = await serve({ remote: { devices } });
  const { result } = await api("local", "remote");
  expect(result).toMatchObject({ up: false, devices: [{ name: "lost phone", online: false }] });
  expect((await api("local", "remoteRevoke", { id: result.devices[0].id })).result).toBe(true);
  expect(devices.check(token)).toBeUndefined();
  // 没开时照旧不能配对新的
  expect((await api("local", "remoteCode")).result).toBeUndefined();
});

test("devices.json with a hash that is not ASCII does not break the others", async () => {
  const home = await dir();
  const token = new Devices(home).claim(undefined, "x");
  expect(token).toBeUndefined();
  const d = new Devices(home);
  const good = d.claim(d.newCode().code, "good")!;
  const file = path.join(home, "state", "devices.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.devices.unshift({ ...saved.devices[0], id: "bad", hash: "中".repeat(64) });
  await writeFile(file, JSON.stringify(saved));
  expect(new Devices(home).check(good)).toMatchObject({ name: "good" });
});

test("removing a device ends its terminals and the file it is sending; other terminals stay", async () => {
  const ended: string[] = [];
  const opened: string[] = [];
  const uploads = path.join(await dir(), "uploads");
  const s = await serve({
    uploads,
    terminal: true,
    openTerminal: ((o: { shell: string }) => (opened.push(o.shell), { ok: true, term: { write() {}, resize() {}, pause() {}, resume() {}, close: () => void ended.push(o.shell) } })) as never,
  });
  const t = await s.pair();
  const phone = (await s.socket("remote", t, "/ws/term?shell=phone&cols=80&rows=24")) as WebSocket;
  await s.socket("local", s.token, "/ws/term?shell=desk&cols=80&rows=24");
  phone.terminate();
  // 传到一半
  const sending = request({ host: "127.0.0.1", port: s.server.port, path: "/api/upload?name=a.bin", method: "POST", headers: { Host: HOST, Origin: ORIGIN, "Content-Type": "application/octet-stream", Authorization: `Bearer ${t}`, "Content-Length": 1000 } });
  const cut = new Promise((r) => sending.once("error", r).once("close", r));
  sending.write("half");
  for (let i = 0; i < 100 && !(await readdir(uploads).catch(() => [])).length; i++) await new Promise((r) => setTimeout(r, 20));
  expect(await readdir(uploads)).toHaveLength(1);
  await s.api("local", "remoteRevoke", { id: (await s.api("local", "remote")).result.devices[0].id });
  await cut;
  expect(opened).toContain("desk");
  expect(ended).toContain("phone");
  expect(ended.filter((x) => x === "desk").length).toBeLessThan(opened.filter((x) => x === "desk").length);
  for (let i = 0; i < 100 && (await readdir(uploads)).length; i++) await new Promise((r) => setTimeout(r, 20));
  expect(await readdir(uploads)).toEqual([]);
});

test("a device removed by another jade --web is cut off here too, and others stay", async () => {
  const ended: string[] = [];
  const s = await serve({
    terminal: true,
    deviceCheckMs: 50,
    openTerminal: ((o: { shell: string }) => ({ ok: true, term: { write() {}, resize() {}, pause() {}, resume() {}, close: () => void ended.push(o.shell) } })) as never,
  });
  const [a, b] = [await s.pair("a"), await s.pair("b")];
  const wsA = (await s.socket("remote", a)) as WebSocket;
  const wsB = (await s.socket("remote", b)) as WebSocket;
  // 断了线、留着等重连的终端也算
  const term = (await s.socket("remote", a, "/ws/term?shell=phone&cols=80&rows=24")) as WebSocket;
  term.terminate();
  await new Promise((r) => setTimeout(r, 200));
  expect([wsA.readyState, wsB.readyState]).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
  expect(ended).toEqual([]);
  const closed = new Promise((r) => wsA.once("close", r));
  // 另一个进程：同一个 devices.json
  const other = new Devices(s.home);
  expect(other.revoke(other.list().find((d) => d.name === "a")!.id)).toBe(true);
  await closed;
  await new Promise((r) => setTimeout(r, 200));
  expect(ended).toContain("phone");
  expect(wsB.readyState).toBe(WebSocket.OPEN);
});

test("a request body that never finishes does not hold the connection; a file being sent may take longer", async () => {
  const uploads = path.join(await dir(), "uploads");
  const { server, token } = await serve({ uploads, bodyMs: 200 });
  const slow = (head: string) =>
    new Promise<"closed" | "open">((done) => {
      const raw = connect(server.port, "127.0.0.1", () => raw.write(`${head}Content-Length: 1000\r\n\r\nx`));
      raw.on("error", () => {});
      raw.on("data", () => {});
      raw.once("close", () => done("closed"));
      setTimeout(() => (done("open"), raw.destroy()), 1000);
    });
  const [pairing, page, upload] = await Promise.all([
    slow(`POST /api/pair/claim HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\n`),
    slow(`POST /api/info HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\n`),
    slow(`POST /api/upload?name=a HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/octet-stream\r\n`),
  ]);
  expect({ pairing, page, upload }).toEqual({ pairing: "closed", page: "closed", upload: "open" });
});

test("turning the local network off right after turning it on leaves it off", async () => {
  let saved = { on: false };
  const choices = async () => {
    await new Promise((r) => setTimeout(r, 50));
    return [{ iface: "wifi", address: "127.0.0.1" }];
  };
  const s = await serve({ remote: { devices: new Devices(await dir()), lan: { load: async () => saved, save: async (v) => void (saved = v), choices, checkMs: 60_000 } } });
  const on = s.api("local", "remoteLan", { on: true });
  await new Promise((r) => setTimeout(r, 10));
  await Promise.all([on, s.api("local", "remoteLan", { on: false })]);
  expect(saved.on).toBe(false);
  expect((await s.api("local", "remote")).result.lan.on).toBe(false);
});

test("web.json that cannot be read for a moment is not written over", async () => {
  const home = await dir();
  const file = path.join(home, "state", "web.json");
  const state = webState(home);
  expect(await state.prefs()).toBeNull();
  await state.setFolders(["/a"]);
  const text = await readFile(file, "utf8");
  // 读不了：换成同名的文件夹
  await rm(file);
  await mkdir(file);
  await expect(state.patchPrefs({ theme: "dark" })).rejects.toThrow();
  await expect(state.prefs()).rejects.toThrow();
  await rm(file, { recursive: true });
  await writeFile(file, text);
  await state.patchPrefs({ theme: "dark" });
  expect(await state.folders()).toEqual(["/a"]);
});
