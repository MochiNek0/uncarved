// 右栏 Markdown 预览代下载网上图片（plugins/webui/remote-image.ts）：只连公网地址、重定向每跳校验、SVG 识别与过滤、下载的收尾
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchRemoteImage, imageMediaType, isPublicAddress, publicLookup, remoteImageKey, svgIsActive } from "../plugins/webui/remote-image.ts";

const dirs: string[] = [];
const dir = async () => {
  const d = await mkdtemp(path.join(tmpdir(), "jade-remote-image-"));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const svgOf = (s: string) => Buffer.from(s);

test("isPublicAddress: loopback, private, link-local, CGNAT, multicast, reserved and their IPv6 forms are not public", () => {
  for (const ip of [
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::127.0.0.1",
    "64:ff9b::10.0.0.1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1%eth0",
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    "2001::1",
    "2002:7f00:1::1",
    "100::1",
    "not-an-ip",
    "1.2.3",
    "1:2:3:4:5:6:7:8:9",
  ]) {
    expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
  }
  for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8", "2002:808:808::1"]) {
    expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
  }
});

test("publicLookup refuses names that resolve to non-public addresses", async () => {
  const err = await new Promise<Error | null>((resolve) => publicLookup("localhost", { all: true }, (e) => resolve(e)));
  expect(err?.message).toContain("not a public address");
});

test("SVG sniffing wants an <svg> root; HTML pages with inline icons are not images", () => {
  expect(imageMediaType(svgOf('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe("image/svg+xml");
  expect(imageMediaType(svgOf('﻿<?xml version="1.0"?>\n<!-- a > b -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<svg>'))).toBe("image/svg+xml");
  expect(imageMediaType(svgOf("<!doctype html><html><body><svg></svg></body></html>"))).toBeUndefined();
  expect(imageMediaType(svgOf("<html><svg></svg></html>"))).toBeUndefined();
  expect(imageMediaType(svgOf("<div><svg></svg></div>"))).toBeUndefined();
  expect(imageMediaType(svgOf('<!DOCTYPE svg [<!ENTITY x "y">]><svg/>'))).toBeUndefined();
  expect(imageMediaType(svgOf("<!-- unterminated <svg>"))).toBeUndefined();
  expect(imageMediaType(svgOf("<svgfoo/>"))).toBeUndefined();
});

test("SVGs with scripts, handlers, foreignObject or external references are refused", () => {
  const ok = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient id="g"/></defs><use xlink:href="#g"/><text>build &amp; test</text></svg>';
  expect(svgIsActive(svgOf(ok))).toBe(false);
  expect(svgIsActive(svgOf('<svg><image href="data:image/png;base64,AAAA"/></svg>'))).toBe(false);
  // shields.io 的徽章：logo 是内嵌的 SVG，带链接的有 <a href="https://...">
  expect(svgIsActive(svgOf('<svg role="img"><image x="5" href="data:image/svg+xml;base64,PHN2Zz4="/><a target="_blank" href="https://x.com"><rect/></a></svg>'))).toBe(false);
  for (const bad of [
    "<svg><script>alert(1)</script></svg>",
    "<svg><svg:script>alert(1)</svg:script></svg>",
    '<svg onload="alert(1)"/>',
    "<svg><rect\nonclick='x'/></svg>",
    "<svg><foreignObject><iframe/></foreignObject></svg>",
    '<svg><a href="javascript:alert(1)"><text>x</text></a></svg>',
    '<svg><a href="java&#x73;cript&#58;alert(1)"/></svg>',
    '<svg><set attributeName="href" to="x"/></svg>',
    '<svg><a href="data:text/html,<script>alert(1)</script>"/></svg>',
    '<svg><a xlink:href="vbscript:x"/></svg>',
  ]) {
    expect([bad, svgIsActive(svgOf(bad))]).toEqual([bad, true]);
  }
});

test("the real transport never connects to loopback: literal IPs and names that resolve there are refused", async () => {
  let hits = 0;
  const server = createServer((_q, r) => {
    hits++;
    r.end(PNG);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    await expect(fetchRemoteImage(`http://127.0.0.1:${port}/a.png`)).rejects.toThrow("not a public address");
    await expect(fetchRemoteImage(`http://[::ffff:127.0.0.1]:${port}/a.png`)).rejects.toThrow("not a public address");
    await expect(fetchRemoteImage(`http://0x7f.1:${port}/a.png`)).rejects.toThrow("not a public address");
    await expect(fetchRemoteImage(`http://localhost:${port}/a.png`)).rejects.toThrow("not a public address");
    expect(hits).toBe(0);
  } finally {
    server.close();
  }
});

test("redirects are followed by hand and every hop is checked", async () => {
  const seen: string[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    expect(init?.redirect).toBe("manual");
    if (url.endsWith("/to-metadata")) return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    if (url.endsWith("/to-file")) return new Response(null, { status: 301, headers: { location: "file:///etc/passwd" } });
    if (url.endsWith("/loop")) return new Response(null, { status: 302, headers: { location: "/loop" } });
    if (url.endsWith("/ok")) return new Response(null, { status: 307, headers: { location: "/img.png" } });
    if (url.endsWith("/img.png")) return new Response(PNG);
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  await expect(fetchRemoteImage("https://example.com/to-metadata", { fetch: mockFetch })).rejects.toThrow("not a public address");
  expect(seen).not.toContain("http://169.254.169.254/latest/meta-data/");
  await expect(fetchRemoteImage("https://example.com/to-file", { fetch: mockFetch })).rejects.toThrow("redirect without an http or https location");
  seen.length = 0;
  await expect(fetchRemoteImage("https://example.com/loop", { fetch: mockFetch })).rejects.toThrow("too many redirects");
  expect(seen.length).toBe(6);
  const ok = await fetchRemoteImage("https://example.com/ok", { fetch: mockFetch });
  expect(ok.mediaType).toBe("image/png");
});

test("bodies are cancelled on errors, concurrent requests for one image share a download, oversized cache entries are dropped", async () => {
  let cancelled = 0;
  const body = () =>
    new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(512));
      },
      cancel() {
        cancelled++;
      },
    });
  let fetches = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    fetches++;
    const url = String(input);
    if (url.endsWith("/404")) return new Response(body(), { status: 404 });
    if (url.endsWith("/declared")) return new Response(body(), { headers: { "content-length": "99999999" } });
    if (url.endsWith("/endless")) return new Response(body());
    await new Promise((r) => setTimeout(r, 20));
    return new Response(PNG);
  }) as typeof fetch;

  await expect(fetchRemoteImage("https://example.com/404", { fetch: mockFetch })).rejects.toThrow("404");
  await expect(fetchRemoteImage("https://example.com/declared", { fetch: mockFetch, maxBytes: 1024 })).rejects.toThrow("larger than");
  await expect(fetchRemoteImage("https://example.com/endless", { fetch: mockFetch, maxBytes: 4096 })).rejects.toThrow("larger than");
  expect(cancelled).toBe(3);

  const cacheDir = await dir();
  fetches = 0;
  const [a, b] = await Promise.all([
    fetchRemoteImage("https://example.com/same.png", { cacheDir, fetch: mockFetch }),
    fetchRemoteImage("https://example.com/same.png", { cacheDir, fetch: mockFetch }),
  ]);
  expect(fetches).toBe(1);
  expect(Buffer.compare(a.bytes, b.bytes)).toBe(0);

  // 缓存里比上限大的不读，删掉重新下载
  const file = path.join(cacheDir, remoteImageKey("https://example.com/big.png"));
  await writeFile(file, Buffer.concat([PNG, Buffer.alloc(4096)]));
  fetches = 0;
  const fresh = await fetchRemoteImage("https://example.com/big.png", { cacheDir, fetch: mockFetch, maxBytes: 1024 });
  expect(fetches).toBe(1);
  expect(fresh.bytes.length).toBe(PNG.length);
  expect((await stat(file)).size).toBe(PNG.length);

  // 带脚本的 SVG 不要，也不进缓存
  const svgFetch = (async () => new Response('<svg onload="alert(1)"/>')) as unknown as typeof fetch;
  await expect(fetchRemoteImage("https://example.com/evil.svg", { cacheDir, fetch: svgFetch })).rejects.toThrow("SVG with scripts");
  await expect(stat(path.join(cacheDir, remoteImageKey("https://example.com/evil.svg")))).rejects.toThrow();
});
