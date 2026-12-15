// jade/mcp：服务给的工具定义不合规矩时只坑它自己（不给模型、说出来）；换完字符后重名的工具分开；
// HTTP 服务丢了会话（重启后对旧的会话 id 回 404）时重新 initialize。

import { afterEach, describe, expect, test } from "bun:test";
import os from "node:os";
import { McpClient, mcpToolName, mcpTools, type McpServerEntry, type McpToolInfo } from "../plugins/mcp/mcp.ts";

const fake = (name: string, tools: McpToolInfo[]) => ({ name, offered: () => tools }) as unknown as McpClient;

describe("MCP tool definitions", () => {
  test("a tool whose inputSchema is not an object, or has anyOf/oneOf at the top, is left out and reported; the others stay", () => {
    const skipped: string[] = [];
    const tools = mcpTools(
      [
        fake("s", [
          { name: "list", inputSchema: { type: "array", items: { type: "string" } } },
          { name: "either", inputSchema: { anyOf: [{ type: "object" }, { type: "string" }] } },
          { name: "pick", inputSchema: { type: "object", oneOf: [{ required: ["a"] }, { required: ["b"] }] } },
          { name: "ok", inputSchema: { properties: { a: { type: "string" } } } },
          { name: "none" },
        ]),
      ],
      { onSkip: (m) => skipped.push(m) },
    );
    expect(tools.map((t) => t.name)).toEqual(["mcp__s__ok", "mcp__s__none"]);
    expect(tools[0]!.inputSchema).toEqual({ properties: { a: { type: "string" } }, type: "object" });
    expect(tools[1]!.inputSchema).toEqual({ type: "object" });
    expect(skipped).toHaveLength(3);
    expect(skipped[0]).toContain('"list"');
    expect(skipped[1]).toContain('"anyOf"');
    expect(skipped[2]).toContain('"oneOf"');
  });

  test("two tools of one server that clean up to the same name both get a hashed name, whatever order they are listed in", () => {
    const a = { name: "a.b", inputSchema: { type: "object" } };
    const b = { name: "a_b", inputSchema: { type: "object" } };
    const one = mcpTools([fake("s", [a, b])]).map((t) => t.name);
    const two = mcpTools([fake("s", [b, a])]).map((t) => t.name);
    expect(new Set(one).size).toBe(2);
    expect([...one].sort()).toEqual([...two].sort());
    expect(one).toEqual([mcpToolName("s", "a.b", true), mcpToolName("s", "a_b", true)]);
    // 不撞名的照旧
    expect(mcpTools([fake("s", [a])]).map((t) => t.name)).toEqual(["mcp__s__a_b"]);
  });

  test("a tool whose name is taken by another server's tool is reported, not dropped silently", () => {
    const skipped: string[] = [];
    const tools = mcpTools([fake("my.server", [{ name: "x" }]), fake("my_server", [{ name: "x" }])], { onSkip: (m) => skipped.push(m) });
    expect(tools.map((t) => t.name)).toEqual(["mcp__my_server__x"]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain('MCP server "my_server"');
  });
});

describe("MCP streamable HTTP session", () => {
  const open: McpClient[] = [];
  afterEach(async () => {
    for (const c of open.splice(0)) await c.close();
  });

  test("after a 404 for its session id (server restarted), the client initializes a new session and the call goes through", async () => {
    let generation = 1;
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        const body = (await req.json()) as { id?: number; method: string };
        const sid = req.headers.get("mcp-session-id");
        seen.push(`${body.method} ${sid ?? "-"}`);
        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "web" } } },
            { headers: { "mcp-session-id": `sess-${generation}` } },
          );
        }
        if (sid !== `sess-${generation}`) return new Response("unknown session", { status: 404 });
        if (body.id === undefined) return new Response(null, { status: 202 });
        if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "lookup", inputSchema: { type: "object" } }] } });
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `found by ${sid}` }] } });
      },
    });
    try {
      const entry: McpServerEntry = { name: "web", layer: "user", file: "mcp.json", config: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` } };
      const disconnects: string[] = [];
      const c = new McpClient(entry, { cwd: os.tmpdir(), onDisconnect: (_c, why) => disconnects.push(why) });
      open.push(c);
      await c.connect();
      // 服务重启：旧的会话 id 不认了
      generation = 2;
      const r = await c.callTool("lookup", {}, new AbortController().signal);
      expect(r.content).toEqual([{ type: "text", text: "found by sess-2" }]);
      expect(c.status).toBe("connected");
      expect(seen.filter((s) => s.startsWith("initialize"))).toEqual(["initialize -", "initialize -"]);
      expect(disconnects[0]).toContain("HTTP 404");
    } finally {
      server.stop(true);
    }
  });
});
