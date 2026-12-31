// jade/web：web_fetch、web_search、/search。工具部分从旧 jade 的 test/tools.test.ts 移植，网络换成假的 fetch。

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Block, Tool, ToolContext } from "uncarved";
import type { UI } from "../src/index.ts";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import { pinnedGet } from "../plugins/web/pinned.ts";
import { htmlToMarkdown, isPrivateHost, parseOrder, parseResults, SEARCH_OFF, SEARCH_PROVIDERS, webTools } from "../plugins/web/web.ts";
import { webRenderers } from "../plugins/web/renderers.ts";
import { msg, say, scripted, turn } from "./scripted-host.ts";
import { makePdf } from "./pdf-fixture.ts";
import { MAX_PDF_BYTES, pdfOverview } from "../plugins/fs/pdf.ts";
import { plain as plainText } from "../plugins/tui/screen.ts";
import type { Text } from "@uncarved/jade-api";
/** 插件给的是带样式的文字（Text）：只比文字 */
const shown = (r: unknown) => plainText(r as Text);

const ctx = (): ToolContext => ({ sessionId: "s", toolUseId: "t", signal: new AbortController().signal, parent: { sessionId: "s", eventId: "e" }, progress: () => {} });

async function exec(tools: Tool[], name: string, input: unknown) {
  const r = await tools.find((t) => t.name === name)!.execute(input, ctx());
  return { text: typeof r.content === "string" ? r.content : "", blocks: typeof r.content === "string" ? [] : (r.content as Block[]), isError: r.isError ?? false };
}

const PUBLIC_IP = "93.184.215.14";
const publicLookup = async () => [PUBLIC_IP];

/** 按 URL 返回预设响应的 fetch，记录请求过的地址 */
function fakeFetch(routes: Record<string, () => Response>) {
  const seen: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push(url);
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    return route();
  }) as typeof fetch;
  return { impl, seen };
}

const html = (body: string) => () => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

// 本机 shell 里可能配了真的 key：测试期间拿掉，免得 web_search 出现、或者真的联网
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of [...SEARCH_PROVIDERS.map((p) => p.env), "JADE_SEARCH", "JADE_SEARCH_RESULTS"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
});

describe("web_fetch", () => {
  test("converts HTML to markdown and resolves links", async () => {
    const { impl } = fakeFetch({
      "https://example.com/doc": html(
        `<html><head><title>Doc &amp; Co</title><script>evil()</script></head><body><nav>menu</nav>` +
          `<h1>Title</h1><p>Hello <a href="/next">next page</a> &lt;3</p><ul><li>one<li>two</ul><pre>  indented\n    code</pre></body></html>`,
      ),
    });
    const { tools } = webTools({ env: {}, fetch: impl, lookup: publicLookup });
    const r = await exec(tools, "web_fetch", { url: "https://example.com/doc" });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      "URL: https://example.com/doc\nTitle: Doc & Co\n\n# Title\n\nHello [next page](https://example.com/next) <3\n\n- one\n- two\n\n```\n  indented\n    code\n```",
    );
  });

  test("pages long content with offset, without downloading again", async () => {
    const { impl, seen } = fakeFetch({ "https://example.com/big.txt": () => new Response("x".repeat(45_000), { headers: { "content-type": "text/plain" } }) });
    const { tools } = webTools({ env: {}, fetch: impl, lookup: publicLookup });
    const first = await exec(tools, "web_fetch", { url: "https://example.com/big.txt" });
    expect(first.text).toEndWith("(showing characters 0-30000 of 45000; continue with offset 30000)");
    const second = await exec(tools, "web_fetch", { url: "https://example.com/big.txt", offset: 30_000 });
    expect(second.text).toBe(`URL: https://example.com/big.txt\n\n${"x".repeat(15_000)}`);
    expect(seen).toHaveLength(1);
  });

  test("refuses local addresses, also after a redirect", async () => {
    const { impl, seen } = fakeFetch({
      "https://example.com/go": () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/admin" } }),
    });
    const { tools } = webTools({ env: {}, fetch: impl, lookup: publicLookup });
    expect((await exec(tools, "web_fetch", { url: "http://localhost:3000" })).isError).toBe(true);
    expect((await exec(tools, "web_fetch", { url: "file:///etc/passwd" })).isError).toBe(true);
    const r = await exec(tools, "web_fetch", { url: "https://example.com/go" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("redirects to http://127.0.0.1:8080/admin");
    expect(seen).toEqual(["https://example.com/go"]);
  });

  test("reports HTTP errors and saves PDFs to a file to read in pages", async () => {
    const data = await makePdf(12);
    const { impl } = fakeFetch({
      "https://example.com/files/%E6%8A%A5%E5%91%8A.pdf": () => new Response(Buffer.from(data), { headers: { "content-type": "application/pdf" } }),
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "jade-web-test-"));
    try {
      const { tools } = webTools({ env: {}, fetch: impl, lookup: publicLookup, pdfDir: () => path.join(dir, "scratch"), pdf: { overview: pdfOverview, maxBytes: MAX_PDF_BYTES } });
      const missing = await exec(tools, "web_fetch", { url: "https://example.com/missing" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toStartWith("HTTP 404");
      const pdf = await exec(tools, "web_fetch", { url: "https://example.com/files/%E6%8A%A5%E5%91%8A.pdf" });
      expect(pdf.blocks).toEqual([]);
      const saved = /saved to (.+\.pdf)\./.exec(pdf.text)?.[1];
      expect(saved).toBeDefined();
      expect(path.basename(saved!)).toMatch(/^web-[0-9a-f]{8}-报告\.pdf$/);
      expect(new Uint8Array(await readFile(saved!))).toEqual(new Uint8Array(data));
      expect(pdf.text).toContain("This is a PDF of 12 pages");
      expect(pdf.text).toContain('Read it with read_file and pages, e.g. pages "1-10"');
      expect(pdf.text).toContain("Opening text:\nPage 1 says hello 1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses host names that resolve to local addresses", async () => {
    const { impl, seen } = fakeFetch({
      "https://example.com/go": () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1.nip.io/admin" } }),
    });
    const lookup = async (host: string) => (host.endsWith("nip.io") ? ["127.0.0.1"] : [PUBLIC_IP]);
    const { tools } = webTools({ env: {}, fetch: impl, lookup });
    const direct = await exec(tools, "web_fetch", { url: "http://127.0.0.1.nip.io/admin" });
    expect(direct.isError).toBe(true);
    expect(direct.text).toContain("resolves to 127.0.0.1");
    const redirected = await exec(tools, "web_fetch", { url: "https://example.com/go" });
    expect(redirected.text).toContain("redirects to http://127.0.0.1.nip.io/admin, which is refused");
    expect(seen).toEqual(["https://example.com/go"]);
  });

  test("a host name that cannot be resolved is not connected to", async () => {
    const keys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
    const before = keys.map((k) => process.env[k]);
    for (const k of keys) delete process.env[k];
    try {
      const { tools } = webTools({ env: {}, lookup: () => Promise.reject(new Error("no such host")) });
      const r = await exec(tools, "web_fetch", { url: "http://example.com/" });
      expect([r.isError, r.text]).toEqual([true, "no such host"]);
    } finally {
      keys.forEach((k, i) => before[i] !== undefined && (process.env[k] = before[i]));
    }
  });

  test("pinnedGet connects to the given address, whatever the host name resolves to", async () => {
    const seen: (string | null)[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seen.push(req.headers.get("host"));
        const p = new URL(req.url).pathname;
        if (p === "/go") return new Response(null, { status: 302, headers: { location: "/x" } });
        if (p === "/none") return new Response(null, { status: 204 });
        if (p === "/slow") return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("begin")) }));
        return new Response(Bun.gzipSync("hello ".repeat(100)), { headers: { "content-encoding": "gzip", "content-type": "text/plain" } });
      },
    });
    try {
      const ac = new AbortController();
      const get = (p: string) => pinnedGet(new URL(`http://name.invalid:${server.port}${p}`), ["127.0.0.1"], { headers: {}, signal: ac.signal });
      const page = await get("/a");
      expect([page.status, await page.text()]).toEqual([200, "hello ".repeat(100)]);
      expect(seen).toEqual([`name.invalid:${server.port}`]);
      const moved = await get("/go");
      expect([moved.status, moved.headers.get("location")]).toEqual([302, "/x"]);
      void moved.body?.cancel();
      expect((await get("/none")).status).toBe(204);
      const slow = await get("/slow");
      setTimeout(() => ac.abort(), 50);
      await expect(slow.text()).rejects.toThrow();
    } finally {
      server.stop(true);
    }
  });

  test("private host detection", () => {
    for (const h of ["localhost", "app.localhost", "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "[::1]", "::ffff:127.0.0.1", "fd00::1"]) {
      expect(isPrivateHost(h)).toBe(true);
    }
    for (const h of ["example.com", "8.8.8.8", "172.32.0.1", "2606:4700::1111"]) expect(isPrivateHost(h)).toBe(false);
  });

  // URL 会把 IPv6 里的 IPv4 写法规范成十六进制（[::ffff:127.0.0.1] → [::ffff:7f00:1]），检查要认这种写法和别的内嵌 IPv4 的地址
  test("private host detection sees IPv4 inside IPv6 after URL normalization", () => {
    const host = (u: string) => new URL(u).hostname;
    expect(host("http://[::ffff:127.0.0.1]/")).toBe("[::ffff:7f00:1]");
    for (const h of [
      host("http://[::ffff:127.0.0.1]/"),
      host("http://[::ffff:10.0.0.1]/"),
      host("http://[::127.0.0.1]/"),
      host("http://[64:ff9b::127.0.0.1]/"),
      host("http://[64:ff9b::a9fe:a9fe]/"),
      "[64:ff9b:1::1]",
      "[2002:7f00:1::]",
      "[fe80::1]",
      "[fec0::1]",
      "[ff02::1]",
      "[2001:db8::1]",
      "[100::1]",
      "[::]",
      "0:0:0:0:0:0:0:1",
      "::ffff:0:7f00:1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "localhost.",
      "198.18.0.1",
    ]) {
      expect([h, isPrivateHost(h)]).toEqual([h, true]);
    }
    for (const h of ["[2606:4700::1111]", host("http://[::ffff:8.8.8.8]/"), host("http://[64:ff9b::8.8.8.8]/"), "[2002:808:808::1]", "1.1.1.1"]) {
      expect([h, isPrivateHost(h)]).toEqual([h, false]);
    }
  });

  test("web_fetch refuses an IPv4-mapped loopback address without sending the request", async () => {
    const { impl, seen } = fakeFetch({});
    const { tools } = webTools({ env: {}, fetch: impl, lookup: publicLookup });
    const r = await exec(tools, "web_fetch", { url: "http://[::ffff:127.0.0.1]:8080/admin" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("local or private address");
    expect(seen).toEqual([]);
  });

  /** 不停地给数据的响应体，记下被读走了多少字节 */
  const endless = (status: number, headers: Record<string, string> = { "content-type": "text/plain" }) => {
    const pulled = { bytes: 0 };
    const chunk = new Uint8Array(64 * 1024).fill(97);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled.bytes += chunk.length;
        if (pulled.bytes > 64_000_000) c.close();
        else c.enqueue(chunk);
      },
    });
    return { response: () => new Response(body, { status, headers }), pulled };
  };

  test("an error page's body is read only up to a limit", async () => {
    const big = endless(404);
    const { impl } = fakeFetch({ "https://example.com/huge404": big.response });
    const { tools } = webTools({ env: {}, fetch: impl, lookup: publicLookup });
    const r = await exec(tools, "web_fetch", { url: "https://example.com/huge404" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("HTTP 404");
    expect(big.pulled.bytes).toBeLessThan(1_000_000);
  });

  test("a search service's error body and page text are read only up to a limit", async () => {
    const err = endless(500);
    const ok = endless(200);
    let calls = 0;
    const impl = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.startsWith("https://r.jina.ai/")) return calls++ === 0 ? err.response() : ok.response();
      return new Response("Just a moment", { status: 403 });
    }) as typeof fetch;
    const { tools } = webTools({ env: { JINA_API_KEY: "j" }, fetch: impl, lookup: publicLookup });
    const first = await exec(tools, "web_fetch", { url: "https://example.com/a" });
    expect(first.text).toContain("jina: Jina reader returned HTTP 500");
    expect(err.pulled.bytes).toBeLessThan(1_000_000);
    const second = await exec(tools, "web_fetch", { url: "https://example.com/b" });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("larger than");
    expect(ok.pulled.bytes).toBeLessThan(11_000_000);
  });

  test("fetches directly first and asks a search service only when blocked, failing or thin", async () => {
    const seen: string[] = [];
    const longText = "word ".repeat(100);
    const impl = (async (url: string | URL | Request) => {
      const u = String(url);
      seen.push(u);
      if (u === "https://api.tavily.com/extract") return Response.json({ results: [{ raw_content: "# Via Tavily" }] });
      if (u === "https://example.com/ok") return html(`<p>${longText}</p>`)();
      if (u === "https://example.com/blocked") return new Response("Just a moment", { status: 403 });
      if (u === "https://example.com/spa") return html(`<div id="root"></div><noscript>enable JS</noscript>`)();
      return new Response("not here", { status: 404 });
    }) as typeof fetch;
    const { tools } = webTools({ env: { TAVILY_API_KEY: "t" }, fetch: impl, lookup: publicLookup });
    expect((await exec(tools, "web_fetch", { url: "https://example.com/ok" })).text).toBe(`URL: https://example.com/ok\n\n${longText.trim()}`);
    expect((await exec(tools, "web_fetch", { url: "https://example.com/gone" })).text).toStartWith("HTTP 404");
    expect(seen).toEqual(["https://example.com/ok", "https://example.com/gone"]);
    expect((await exec(tools, "web_fetch", { url: "https://example.com/blocked" })).text).toBe("URL: https://example.com/blocked\nFetched via: tavily\n\n# Via Tavily");
    expect((await exec(tools, "web_fetch", { url: "https://example.com/spa" })).text).toContain("Fetched via: tavily");
    expect(seen.slice(2)).toEqual(["https://example.com/blocked", "https://api.tavily.com/extract", "https://example.com/spa", "https://api.tavily.com/extract"]);
  });

  test("keeps the thin page when no service can read it either", async () => {
    const impl = (async (url: string | URL | Request) =>
      String(url).startsWith("https://r.jina.ai/") ? new Response("rate limited", { status: 429 }) : html("<p>short</p>")()) as typeof fetch;
    const { tools } = webTools({ env: { JINA_API_KEY: "j" }, fetch: impl, lookup: publicLookup });
    const r = await exec(tools, "web_fetch", { url: "https://example.com/short" });
    expect(r.isError).toBe(false);
    expect(r.text).toBe("URL: https://example.com/short\n\nshort");
  });

  test("names the cause when every way of fetching fails", async () => {
    const impl = (async (url: string | URL | Request) => {
      if (String(url).startsWith("https://r.jina.ai/")) return new Response("rate limited", { status: 429 });
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND wttr.in"), { code: "ENOTFOUND" }) });
    }) as typeof fetch;
    const { tools } = webTools({ env: { JINA_API_KEY: "j" }, fetch: impl, lookup: publicLookup });
    const r = await exec(tools, "web_fetch", { url: "https://wttr.in/Seoul" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Could not fetch https://wttr.in/Seoul:\n- direct: fetch failed (getaddrinfo ENOTFOUND wttr.in)\n- jina: Jina reader returned HTTP 429: rate limited");
  });

  test("reads from a real local HTTP server only through the private-address check", async () => {
    // 真实的 fetch：本机地址被拒绝，不发出请求
    const server = Bun.serve({ port: 0, fetch: () => new Response("secret") });
    try {
      const { tools } = webTools({ env: {} });
      const r = await exec(tools, "web_fetch", { url: `http://127.0.0.1:${server.port}/` });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("local or private address");
    } finally {
      server.stop(true);
    }
  });

  test("htmlToMarkdown drops empty links and decodes numeric entities", async () => {
    expect((await htmlToMarkdown(`<p><a href="/x"><img src="i.png"></a>&#20013;&#x6587; &amp; more</p>`)).text).toBe("中文 & more");
  });
});

describe("web_search", () => {
  test("follows the keys it is given at call time", async () => {
    const env: Record<string, string | undefined> = {};
    const impl = (async () => Response.json({ results: [{ title: "A", url: "https://a.example", content: "x" }] })) as unknown as typeof fetch;
    const web = webTools({ env: () => env, fetch: impl });
    expect(web.tools.map((t) => t.name)).toEqual(["web_fetch", "web_search"]);
    expect(web.search()).toEqual([]);
    expect(await exec(web.tools, "web_search", { query: "q" })).toEqual({ text: SEARCH_OFF, blocks: [], isError: true });
    env.TAVILY_API_KEY = "k";
    expect(web.search()).toEqual(["tavily"]);
    expect((await exec(web.tools, "web_search", { query: "q" })).text).toBe("1. A\n   https://a.example\n   x");
  });

  test("the service order and result count are checked", () => {
    expect(parseOrder("exa, AnySearch", "search")).toEqual(["exa", "anysearch"]);
    expect(parseOrder(["jina"], "search")).toEqual(["jina"]);
    expect(parseOrder(undefined, "search")).toBeUndefined();
    expect(() => parseOrder("bing", "JADE_SEARCH")).toThrow("JADE_SEARCH: unknown search service bing");
    expect(parseResults(undefined, "results")).toBe(10);
    expect(parseResults("15", "results")).toBe(15);
    expect(() => parseResults(50, "JADE_SEARCH_RESULTS")).toThrow("JADE_SEARCH_RESULTS");
    // order 只列了没有 key 的服务：没有搜索
    expect(webTools({ env: { TAVILY_API_KEY: "k" }, order: ["exa"] }).search()).toEqual([]);
  });

  test("falls back to the next service in the configured order", async () => {
    const seen: string[] = [];
    const impl = (async (url: string | URL | Request) => {
      const u = String(url);
      seen.push(new URL(u).host);
      if (u.startsWith("https://api.exa.ai")) return new Response("no credit", { status: 402 });
      return Response.json({ code: 0, data: { results: [{ title: "A", url: "https://a.example", content: "from anysearch" }] } });
    }) as typeof fetch;
    const { tools } = webTools({ order: ["exa", "anysearch"], env: { EXA_API_KEY: "e", ANYSEARCH_API_KEY: "a", TAVILY_API_KEY: "t" }, fetch: impl });
    const r = await exec(tools, "web_search", { query: "q" });
    expect(r.text).toBe("1. A\n   https://a.example\n   from anysearch");
    expect(seen).toEqual(["api.exa.ai", "api.anysearch.com"]);
  });

  test("queries Tavily and formats the results", async () => {
    let body: unknown;
    let auth: unknown;
    const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      auth = new Headers(init?.headers).get("authorization");
      return Response.json({
        answer: "Bun 1.4 is current.",
        results: [{ title: "Bun", url: "https://bun.sh", content: "Bun is a fast\n JavaScript runtime" }],
      });
    }) as typeof fetch;
    const { tools } = webTools({ env: { TAVILY_API_KEY: "tvly-k" }, results: 15, fetch: impl });
    const r = await exec(tools, "web_search", { query: "bun version" });
    expect(body).toMatchObject({ query: "bun version", max_results: 15 });
    expect(auth).toBe("Bearer tvly-k");
    expect(r.text).toBe("Summary from tavily: Bun 1.4 is current.\n\n1. Bun\n   https://bun.sh\n   Bun is a fast JavaScript runtime");
  });

  test("reports a failing service as a tool error", async () => {
    const impl = (async () => new Response("quota exceeded", { status: 432 })) as unknown as typeof fetch;
    const { tools } = webTools({ env: { TAVILY_API_KEY: "k" }, fetch: impl });
    const r = await exec(tools, "web_search", { query: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("HTTP 432");
  });
});

describe("jade/web plugin", () => {
  /** 按脚本选择和输入的 UI */
  const scriptedUi = (picks: (string | undefined)[], typed: string | undefined): UI => ({
    interactive: true,
    notify: () => {},
    select: async () => picks.shift() as never,
    input: async () => typed,
  });

  test("web_search is sent to the model only while a search service is set up; /search sets one up for the running session", async () => {
    const { home, host, requests, reports } = await scripted([say("one"), say("two"), say("three")]);
    try {
      const s = await host.sessions.open();
      await turn(s, msg("hi"));
      const tools = (i: number) => requests[i]!.tools.map((t) => t.name);
      const system = (i: number) => requests[i]!.system.map((x) => x.text).join("\n");
      expect(tools(0)).toContain("web_fetch");
      expect(tools(0)).not.toContain("web_search");
      expect(system(0)).toContain("the user can turn it on with /search");

      const search = host.service<Commands>("commands@1")!.get("search")!.command;
      const c: CommandContext = { signal: new AbortController().signal, ui: scriptedUi(["tavily"], " tvly-secret "), sessions: host.sessions, print: () => {} };
      expect(shown(await search.run("", c))).toContain("Web search is on with tavily");
      expect(JSON.parse(await readFile(path.join(home, ".credentials.json"), "utf8"))).toEqual({ "jade/web": { TAVILY_API_KEY: "tvly-secret" } });

      // 当前会话立即用上，不用重开
      await turn(s, msg("again"));
      expect(tools(1)).toContain("web_search");
      expect(system(1)).not.toContain("turn it on with /search");

      // 去掉 key
      const off: CommandContext = { ...c, ui: scriptedUi(["tavily", "off"], undefined) };
      expect(shown(await search.run("", off))).toContain("Web search is off");
      expect(JSON.parse(await readFile(path.join(home, ".credentials.json"), "utf8"))).toEqual({});
      await turn(s, msg("once more"));
      expect(tools(2)).not.toContain("web_search");
      // 其他插件（例如正在移植的）的报告不管
      expect(reports.filter((r) => r.includes("jade/web") || r.includes(`plugins${path.sep}web`))).toEqual([]);
    } finally {
      await host.close();
    }
  });

  test("/search does not change a key set in the shell, which would win again in the next session", async () => {
    const { home, host } = await scripted([]);
    const before = process.env.TAVILY_API_KEY;
    process.env.TAVILY_API_KEY = "from-shell";
    try {
      const search = host.service<Commands>("commands@1")!.get("search")!.command;
      const c: CommandContext = { signal: new AbortController().signal, ui: scriptedUi(["tavily", "set"], "new"), sessions: host.sessions, print: () => {} };
      expect(shown(await search.run("", c))).toContain("TAVILY_API_KEY is set in your shell environment");
      await expect(readFile(path.join(home, ".credentials.json"), "utf8")).rejects.toThrow();
    } finally {
      if (before === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = before;
      await host.close();
    }
  });

  test("keys in $JADE_HOME/.env turn search on; a bad search order falls back to the default order", async () => {
    const { home, host, requests } = await scripted([say("one")], { env: "EXA_API_KEY=e\nJADE_SEARCH=exa\nJADE_SEARCH_RESULTS=5\n", config: { "jade/web": { search: "bing" } } });
    try {
      const s = await host.sessions.open();
      await turn(s, msg("hi"));
      expect(requests[0]!.tools.map((t) => t.name)).toContain("web_search");
      // .env 里的搬走了；config.json 里已经设了的不动
      expect(JSON.parse(await readFile(path.join(home, ".credentials.json"), "utf8"))).toEqual({ "jade/web": { EXA_API_KEY: "e" } });
      expect(JSON.parse(await readFile(path.join(home, "config.json"), "utf8"))).toMatchObject({ "jade/web": { search: "bing", results: "5" } });
      await expect(readFile(path.join(home, ".env"))).rejects.toThrow();
    } finally {
      await host.close();
    }
  });
});

test("web_fetch's page text is a markdown card in the desktop app; the terminal keeps the default line", () => {
  const fetch = webRenderers.find((r) => r.tool === "web_fetch")!;
  const result = (text: string, isError = false) => fetch.result!({ toolUseId: "w", input: {}, text, isError });
  expect(result("URL: https://a.test/\nTitle: A\n\n# Hello\n\nworld")).toEqual({ card: [{ type: "markdown", text: "# Hello\n\nworld" }] });
  expect(result("invalid URL: x", true)).toBeUndefined();
  expect(result("(page has 10 characters; offset 20 is past the end)")).toBeUndefined();
});
