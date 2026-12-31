// web_fetch 直接下载用的传输：连接就连校验过的那些地址，不再另外解析一次主机名（DNS 重绑定换不了）。
// fetch 不能指定连哪个 IP，node:http(s) 的 lookup 可以；TLS 的证书、SNI 仍按主机名。

import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { pipeline, Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** 这些状态没有正文，Response 不接受带正文的 */
const NO_BODY = new Set([204, 205, 304]);

/** 一次 GET，不跟重定向。addresses 是 url 的主机名解析出的、已经检查过的地址 */
export function pinnedGet(url: URL, addresses: readonly string[], init: { headers: Record<string, string>; signal: AbortSignal }): Promise<Response> {
  const all = addresses.map((address) => ({ address, family: isIP(address) }));
  const lookup: LookupFunction = (hostname, options, callback) => {
    const usable = options.family === 4 || options.family === 6 ? all.filter((a) => a.family === options.family) : all;
    const first = usable[0];
    if (!first) return callback(Object.assign(new Error(`no address for ${hostname}`), { code: "ENOTFOUND" }), "");
    if (options.all) callback(null, usable);
    else callback(null, first.address, first.family);
  };
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { ...init.headers, "accept-encoding": "gzip, deflate, br" },
        lookup,
        agent: false,
        signal: init.signal,
      },
      (res) => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const x of [v ?? []].flat()) headers.append(k, x);
        const enc = (headers.get("content-encoding") ?? "").trim().toLowerCase();
        const decoder = enc === "gzip" || enc === "x-gzip" ? createGunzip() : enc === "deflate" ? createInflate() : enc === "br" ? createBrotliDecompress() : undefined;
        const status = res.statusCode ?? 0;
        try {
          if (NO_BODY.has(status)) {
            res.resume();
            return resolve(new Response(null, { status, statusText: res.statusMessage, headers }));
          }
          const body: Readable = decoder ? pipeline(res, decoder, () => {}) : res;
          resolve(new Response(Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>, { status, statusText: res.statusMessage, headers }));
        } catch (err) {
          // 状态码不在 200 到 599 之间之类
          req.destroy();
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.end();
  });
}
