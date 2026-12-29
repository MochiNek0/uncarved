// jade/models 请求模型的 fetch：Node 的 fetch 自带的时限（等响应头、两段数据之间各 5 分钟）不起作用，代理照旧。
// 在真的 Node 里跑；5 分钟太久，把全局 dispatcher 的时限换成 1 秒来代替。

import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FETCH = pathToFileURL(path.join(import.meta.dir, "../plugins/models/fetch.ts")).href;

const SCRIPT = `
import http from "node:http";
import net from "node:net";
const { modelFetch } = await import(${JSON.stringify(FETCH)});
const out = {};
// 3 秒后才回应；/body 先给一段，再停 3 秒
const srv = http.createServer((q, r) => {
  if (q.url === "/body") { r.write("a"); setTimeout(() => r.end("b"), 3000); }
  else setTimeout(() => r.end("ab"), q.url === "/quick" ? 0 : 3000);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
let tunnels = 0;
const proxy = http.createServer((q, r) => { tunnels++; http.get(q.url, (x) => x.pipe(r)); });
proxy.on("connect", (q, s, head) => {
  tunnels++;
  const u = net.connect(port, "127.0.0.1", () => { s.write("HTTP/1.1 200 OK\\r\\n\\r\\n"); u.write(head); s.pipe(u).pipe(s); });
  u.on("error", () => s.destroy());
  s.on("error", () => u.destroy());
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const KEYS = [1, 2].map((n) => Symbol.for("undici.globalDispatcher." + n));
await fetch("data:,");
const Kind = (globalThis[KEYS[1]] ?? globalThis[KEYS[0]]).constructor;
const use = (d) => { for (const k of KEYS) if (globalThis[k]) globalThis[k] = d; };
use(new Kind({ headersTimeout: 1000, bodyTimeout: 1000 }));
const get = (f, p) => f("http://127.0.0.1:" + port + p).then((r) => r.text()).catch(() => "cut off");
[out.plainHead, out.plainBody, out.head, out.body] = await Promise.all([get(fetch, "/head"), get(fetch, "/body"), get(modelFetch, "/head"), get(modelFetch, "/body")]);
out.direct = tunnels;
// 和 bin/jade.js 一样
process.env.HTTP_PROXY = "http://127.0.0.1:" + proxy.address().port;
http.setGlobalProxyFromEnv?.();
if (http.setGlobalProxyFromEnv) {
  await get(modelFetch, "/quick");
  out.proxied = tunnels > 0;
}
// 用户的插件换上的：同名，但不能这样建
class Agent extends Kind { constructor(o) { if (!o?.mine) throw new Error("needs mine"); super({}); } }
use(new Agent({ mine: true }));
out.odd = await get(modelFetch, "/quick");
console.log(JSON.stringify(out));
process.exit(0);
`;

test("on Node, a model request is not cut off by the time limits of fetch itself, and still goes through the proxy", async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?_proxy|no_proxy|node_use_env_proxy)$/i.test(k)));
  const child = spawn("node", ["--input-type=module", "-e", SCRIPT], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: env as NodeJS.ProcessEnv });
  let text = "";
  let err = "";
  child.stdout.on("data", (d) => (text += d));
  child.stderr.on("data", (d) => (err += d));
  await new Promise((r) => child.on("close", r));
  if (!text) throw new Error(err);
  const { proxied, ...rest } = JSON.parse(text);
  expect(rest).toEqual({ plainHead: "cut off", plainBody: "cut off", head: "ab", body: "ab", direct: 0, odd: "ab" });
  if (proxied !== undefined) expect(proxied).toBe(true);
}, 30_000);
