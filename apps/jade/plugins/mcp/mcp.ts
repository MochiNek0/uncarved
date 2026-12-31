// MCP（Model Context Protocol）客户端：连接 MCP 服务，把它们的工具变成 jade 的工具。
//
// 配置兼容 Claude Code 的 .mcp.json：{ "mcpServers": { "<name>": { command, args, env } | { type: "http", url, headers } } }。
// 读取顺序（同名时后面的覆盖前面的）：
//   $JADE_HOME/mcp.json（用户层）、<仓库根目录>/.mcp.json、仓库根目录到工作目录每一级的 .jade/mcp.json（项目层）。
// 项目层的服务随仓库分发，启动它就是执行仓库指定的命令，所以第一次启动前要用户确认（按配置内容记录，见 index.ts）。
//
// 传输：stdio（一行一条 JSON-RPC 消息）和 Streamable HTTP（POST，回复是 JSON 或 SSE）。旧的 HTTP+SSE 传输不支持。
// 从旧 jade 的 src/mcp.ts 移植；旧 jade 的"插件自带 MCP 配置"（PluginBundle）没有移植：新的插件宿主没有内容包的概念。

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Block, Tool } from "uncarved";
import { projectDirs } from "./project.ts";

export const PROTOCOL_VERSION = "2025-06-18";
/** 告诉服务端的客户端版本：jade 的版本（和 jade/tui 一样从 apps/jade/package.json 读） */
const CLIENT_INFO = {
  name: "jade",
  version: (() => {
    try {
      return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
    } catch {
      return "0.0.0";
    }
  })(),
};
/** 一次工具调用结果里文本的上限，超过时保留开头 */
const MAX_RESULT_CHARS = 60_000;
const STDERR_LINES = 20;
/** 工具名的上限：OpenAI 的接口要求不超过 64 个字符 */
const MAX_TOOL_NAME = 64;

export interface McpServerConfig {
  /** 缺省时有 command 就是 stdio，有 url 就是 http */
  type?: "stdio" | "http" | "streamable-http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** stdio 的工作目录，默认 jade 的工作目录；相对路径相对于配置文件所在目录 */
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** jade 的扩展：true 时不连接 */
  disabled?: boolean;
  /** jade 的扩展：连接（启动 + 初始化 + 列出工具）的超时，默认 30 秒 */
  startupTimeoutMs?: number;
  /** jade 的扩展：一次工具调用的超时，默认 10 分钟 */
  toolTimeoutMs?: number;
}

export interface McpServerEntry {
  name: string;
  layer: "user" | "project";
  /** 配置文件的绝对路径 */
  file: string;
  config: McpServerConfig;
}

/** MCP 服务声明的工具 */
export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; title?: string };
}

type Json = Record<string, unknown>;

// ---------- 配置 ----------

/** 用户层在前，项目层从仓库根目录往下；同名的后面覆盖前面 */
export async function loadMcpConfig(opts: {
  home: string;
  root: string;
  cwd: string;
  env?: Record<string, string | undefined>;
}): Promise<{ servers: McpServerEntry[]; warnings: string[] }> {
  const env = opts.env ?? process.env;
  const files: { file: string; layer: McpServerEntry["layer"] }[] = [
    { file: path.join(opts.home, "mcp.json"), layer: "user" },
    { file: path.join(opts.root, ".mcp.json"), layer: "project" },
    ...projectDirs(opts.root, opts.cwd).map((d) => ({ file: path.join(d, ".jade", "mcp.json"), layer: "project" as const })),
  ];
  const out = new Map<string, McpServerEntry>();
  const warnings: string[] = [];
  for (const { file, layer } of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    let json: { mcpServers?: unknown };
    try {
      json = JSON.parse(text);
    } catch (err) {
      warnings.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const servers = json?.mcpServers;
    if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
      warnings.push(`${file}: expected { "mcpServers": { ... } }`);
      continue;
    }
    for (const [name, raw] of Object.entries(servers)) {
      const problem = checkConfig(name, raw);
      if (problem) {
        warnings.push(`${file}: MCP server ${JSON.stringify(name)}: ${problem}`);
        continue;
      }
      const missing: string[] = [];
      const config = expandConfig(raw as McpServerConfig, env, missing);
      if (missing.length) {
        warnings.push(`${file}: MCP server ${name} is skipped: environment variable ${[...new Set(missing)].join(", ")} is not set`);
        out.delete(name);
        continue;
      }
      // 地址里可以有 ${VAR}，展开之后再检查格式
      if (config.command === undefined && !/^https?:\/\//.test(config.url!)) {
        warnings.push(`${file}: MCP server ${name}: "url" must start with http:// or https://`);
        out.delete(name);
        continue;
      }
      if (config.cwd && !path.isAbsolute(config.cwd)) config.cwd = path.resolve(path.dirname(file), config.cwd);
      out.set(name, { name, layer, file, config });
    }
  }
  return { servers: [...out.values()], warnings };
}

const SERVER_NAME = /^[A-Za-z0-9_.-]+$/;

/** 一条服务配置的问题；没问题时为 undefined。/mcp add 写入前也用它检查 */
export function checkConfig(name: string, raw: unknown): string | undefined {
  if (!SERVER_NAME.test(name)) return "the name may only contain letters, digits, '.', '_' and '-'";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "must be an object";
  const c = raw as McpServerConfig;
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  const stringMap = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
  if (c.type === "sse") return 'the legacy "sse" transport is not supported; use a streamable HTTP endpoint ("type": "http")';
  if (c.type !== undefined && !["stdio", "http", "streamable-http"].includes(c.type)) return `unknown type ${JSON.stringify(c.type)}`;
  const http = c.type === "http" || c.type === "streamable-http" || (c.type === undefined && c.command === undefined);
  if (http) {
    if (typeof c.url !== "string" || !c.url) return 'needs "command" (stdio) or an http(s) "url"';
    if (c.headers !== undefined && !stringMap(c.headers)) return '"headers" must map names to strings';
  } else {
    if (typeof c.command !== "string" || !c.command) return '"command" must be a non-empty string';
    if (c.args !== undefined && !strings(c.args)) return '"args" must be an array of strings';
    if (c.env !== undefined && !stringMap(c.env)) return '"env" must map names to strings';
    if (c.cwd !== undefined && typeof c.cwd !== "string") return '"cwd" must be a string';
  }
  for (const k of ["startupTimeoutMs", "toolTimeoutMs"] as const) {
    if (c[k] !== undefined && !(typeof c[k] === "number" && c[k]! > 0)) return `"${k}" must be a positive number`;
  }
  return undefined;
}

/** ${VAR} 和 ${VAR:-默认值}，和 Claude Code 一样；没有设置又没有默认值的变量记进 missing */
export function expandEnv(text: string, env: Record<string, string | undefined>, missing: string[]): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (fallback !== undefined) return fallback;
    missing.push(name);
    return "";
  });
}

function expandConfig(c: McpServerConfig, env: Record<string, string | undefined>, missing: string[]): McpServerConfig {
  const s = (v: string) => expandEnv(v, env, missing);
  const map = (m?: Record<string, string>) => (m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, s(v)])) : undefined);
  return {
    ...c,
    command: c.command === undefined ? undefined : s(c.command),
    args: c.args?.map(s),
    env: map(c.env),
    cwd: c.cwd === undefined ? undefined : s(c.cwd),
    url: c.url === undefined ? undefined : s(c.url),
    headers: map(c.headers),
  };
}

/** 项目层服务的确认记录：同一个仓库里同样的配置只问一次。配置变了（包括展开后的环境变量）就要重新确认 */
export function mcpTrustHash(root: string, entry: McpServerEntry): string {
  const { command, args, env, cwd, url, headers, type } = entry.config;
  // 请求头里通常是密钥，只记名字
  const spec = JSON.stringify({ type, command, args, env, cwd, url, headers: headers ? Object.keys(headers).sort() : undefined });
  return createHash("sha256").update(`jade-mcp\0${root}\0${entry.name}\0${spec}`).digest("hex");
}

// ---------- 上次连上时的工具 ----------

/** 缓存里这么久没连上过的服务删掉（配置改了、服务删了，旧的那条就再也用不到了） */
const KNOWN_MAX_AGE_MS = 90 * 24 * 3600_000;

/** 同一个配置文件里同名、同样启动方式的服务算同一个；配置改了（包括展开后的环境变量）就不认了 */
export function mcpCacheKey(entry: McpServerEntry): string {
  const { command, args, env, cwd, url, headers, type } = entry.config;
  const spec = JSON.stringify({ type, command, args, env, cwd, url, headers: headers ? Object.keys(headers).sort() : undefined });
  return createHash("sha256").update(`jade-mcp-tools\0${entry.file}\0${entry.name}\0${spec}`).digest("hex");
}

/**
 * 每个服务上次连上时的工具和说明，存在 $JADE_HOME/state/mcp-tools.json。
 * 会话的工具列表在会话开始时就定了（改了提示缓存就失效，内核也只在开始时收工具）：
 * 还没连上的服务先按上次的工具给会话，调用时再等连上，就不用等它启动，也不用开新会话才能用
 */
export class McpToolCache {
  readonly file: string;
  #entries: Record<string, McpKnown & { at: number }> = {};
  #writing: Promise<void> = Promise.resolve();

  constructor(home: string) {
    this.file = path.join(home, "state", "mcp-tools.json");
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as { version?: number; servers?: Record<string, McpKnown & { at: number }> };
      if (raw?.version === 1 && raw.servers && typeof raw.servers === "object") this.#entries = raw.servers;
    } catch {
      // 没有或坏了：当作没连上过
    }
  }

  get(entry: McpServerEntry): McpKnown | undefined {
    const e = this.#entries[mcpCacheKey(entry)];
    return e && Array.isArray(e.tools) ? { tools: e.tools, ...(e.instructions ? { instructions: e.instructions } : {}) } : undefined;
  }

  /** 记下这次连上时的；写盘在后台排队，失败不影响使用 */
  put(entry: McpServerEntry, known: McpKnown): Promise<void> {
    const now = Date.now();
    this.#entries[mcpCacheKey(entry)] = { tools: known.tools, ...(known.instructions ? { instructions: known.instructions } : {}), at: now };
    for (const [k, e] of Object.entries(this.#entries)) if (!(now - e.at < KNOWN_MAX_AGE_MS)) delete this.#entries[k];
    const body = `${JSON.stringify({ version: 1, servers: this.#entries })}\n`;
    this.#writing = this.#writing.then(async () => {
      try {
        await mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await writeFile(tmp, body);
        await rename(tmp, this.file);
      } catch {
        // 下次连上再写
      }
    });
    return this.#writing;
  }

  /** 等排着队的写盘做完（失败的不报） */
  flush(): Promise<void> {
    return this.#writing;
  }
}

/** 给用户看的启动方式 */
export function describeServer(c: McpServerConfig): string {
  return c.command !== undefined ? [c.command, ...(c.args ?? [])].join(" ") : `${c.url}`;
}

// ---------- 连接 ----------

interface Transport {
  request(method: string, params: Json | undefined, signal: AbortSignal): Promise<unknown>;
  notify(method: string, params?: Json): Promise<void>;
  close(): Promise<void>;
  /** 连接断开时 resolve */
  readonly closed: Promise<string>;
  /** 服务端发来的通知（例如 notifications/tools/list_changed）。HTTP 只收得到夹在回复流里的 */
  onNotification?: (method: string) => void;
}

export class McpError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "McpError";
    this.code = code;
  }
}

/** HTTP 服务不认带着的会话 id 了（404，多半是服务重启过）：按 MCP 规范要重新 initialize，开一个新会话 */
export class McpSessionLost extends McpError {
  constructor() {
    super("the server no longer knows this MCP session (HTTP 404); it may have restarted");
    this.name = "McpSessionLost";
  }
}

export type McpStatus = "disconnected" | "connecting" | "connected" | "failed";

export interface McpClientOptions {
  /** stdio 服务的默认工作目录 */
  cwd: string;
  /** 连接断开（进程退出等），不包括主动关闭 */
  onDisconnect?(client: McpClient, why: string): void;
  /** 列出了工具：连上时（包括重连），以及服务通知工具列表变了、重新列出之后 */
  onTools?(client: McpClient): void;
  /** 连接失败（第一次连、或断开后调用工具时重连）：offered() 不再给工具 */
  onFailed?(client: McpClient): void;
  fetch?: typeof fetch;
}

/** 上次连上时服务给的工具和说明（见 McpToolCache） */
export interface McpKnown {
  tools: McpToolInfo[];
  instructions?: string;
}

/** 一个 MCP 服务的连接 */
export class McpClient {
  readonly entry: McpServerEntry;
  status: McpStatus = "disconnected";
  error?: string;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  tools: McpToolInfo[] = [];
  readonly stderr: string[] = [];
  /** 上次连上时的工具和说明：还在连接时先拿它们给会话，调用时再等连上 */
  known?: McpKnown;

  #opts: McpClientOptions;
  #transport?: Transport;
  #connecting?: Promise<void>;
  /** close() 过几次：关之前开始的那次连接不算数了 */
  #closes = 0;
  /** 连上之后连接断了（不是连接失败）：工具照常提供，调用时重连 */
  #dropped = false;

  constructor(entry: McpServerEntry, opts: McpClientOptions) {
    this.entry = entry;
    this.#opts = opts;
  }

  get name(): string {
    return this.entry.name;
  }

  /** 启动、初始化并列出工具；已经在连接时等同一次连接 */
  connect(): Promise<void> {
    if (this.#connecting) return this.#connecting;
    const it: Promise<void> = this.#connect().finally(() => {
      if (this.#connecting === it) this.#connecting = undefined;
    });
    return (this.#connecting = it);
  }

  async #connect(): Promise<void> {
    this.status = "connecting";
    this.error = undefined;
    this.#dropped = false;
    const c = this.entry.config;
    const signal = AbortSignal.timeout(c.startupTimeoutMs ?? 30_000);
    const was = this.#closes;
    let t: Transport | undefined;
    try {
      const mine = (t = c.command !== undefined ? stdioTransport(c, this.#opts.cwd, this.stderr) : httpTransport(c, this.#opts.fetch ?? fetch));
      this.#transport = t;
      t.onNotification = (method) => {
        if (method === "notifications/tools/list_changed" && this.#transport === mine && this.status === "connected") void this.#relist(mine);
      };
      void t.closed.then((why) => {
        if (this.#transport !== mine) return;
        this.#transport = undefined;
        this.status = "failed";
        this.error = why;
        this.#dropped = this.tools.length > 0;
        this.#opts.onDisconnect?.(this, why);
      });
      const init = (await t.request(
        "initialize",
        { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
        signal,
      )) as { serverInfo?: { name?: string; version?: string }; instructions?: unknown; capabilities?: { tools?: unknown } };
      await t.notify("notifications/initialized");
      const tools = init?.capabilities?.tools === undefined ? [] : await this.#listTools(t, signal);
      // 等的时候关了或断了：不能当连上了
      if (this.#transport !== t) throw new McpError(this.error ?? "the connection was closed");
      this.serverInfo = init?.serverInfo;
      this.instructions = typeof init?.instructions === "string" && init.instructions.trim() ? init.instructions.trim() : undefined;
      this.tools = tools;
      this.status = "connected";
    } catch (err) {
      if (was !== this.#closes) {
        // 主动关的不算连接失败，状态也可能已经是下一次连接的：只收拾自己的
        await t?.close().catch(() => {});
        throw new McpError("the connection was closed");
      }
      const why = signal.aborted ? `did not finish starting within ${(c.startupTimeoutMs ?? 30_000) / 1000}s` : errorText(err);
      this.status = "failed";
      this.error = why;
      if (this.#transport === t) this.#transport = undefined;
      await t?.close().catch(() => {});
      if (was !== this.#closes) throw new McpError(why);
      try {
        this.#opts.onFailed?.(this);
      } catch {
        // 通知会话出错不影响连接的结果
      }
      throw new McpError(why);
    }
    this.#listed();
  }

  #listed(): void {
    try {
      this.#opts.onTools?.(this);
    } catch {
      // 记缓存之类的事出错不影响连接
    }
  }

  /** 正在重新列出工具；列的时候又收到通知，列完再列一次 */
  #relisting?: Promise<void>;
  #relistAgain = false;

  /** 服务说工具列表变了：重新列出。失败（例如连接正好断了）就留着原来的，下次连上时会重新列出 */
  #relist(t: Transport): Promise<void> {
    if (this.#relisting) {
      this.#relistAgain = true;
      return this.#relisting;
    }
    this.#relisting = (async () => {
      do {
        this.#relistAgain = false;
        try {
          const tools = await this.#listTools(t, AbortSignal.timeout(this.entry.config.startupTimeoutMs ?? 30_000));
          if (this.#transport !== t) return;
          this.tools = tools;
          this.#listed();
        } catch {
          return;
        }
      } while (this.#relistAgain);
    })().finally(() => (this.#relisting = undefined));
    return this.#relisting;
  }

  /** 现在给会话的工具：连上了用服务列出的；还在连接（或没开始连）时用上次连上时的；连接断了照旧（调用时重连）；连不上没有 */
  offered(): McpToolInfo[] {
    if (this.status === "connected" || this.#dropped) return this.tools;
    if (this.status === "failed") return [];
    return this.known?.tools ?? [];
  }

  /** 同 offered，服务的使用说明 */
  offeredInstructions(): string | undefined {
    if (this.status === "connected" || this.#dropped) return this.instructions;
    if (this.status === "failed") return undefined;
    return this.known?.instructions;
  }

  async #listTools(t: Transport, signal: AbortSignal): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const r = (await t.request("tools/list", cursor ? { cursor } : undefined, signal)) as { tools?: McpToolInfo[]; nextCursor?: string };
      for (const tool of r?.tools ?? []) if (tool && typeof tool.name === "string") tools.push(tool);
      cursor = typeof r?.nextCursor === "string" && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  /** 连着的传输；没连着时先连。不等了（用户按了 Esc）只是这次不等，连接照常做完，别的调用也在等它 */
  async #ready(name: string, signal: AbortSignal): Promise<Transport> {
    if (this.status !== "connected" || !this.#transport) {
      signal.throwIfAborted();
      let stop!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener("abort", stop, { once: true });
      });
      try {
        await Promise.race([this.connect(), aborted]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    }
    // 会话的工具可能来自上次连上时（known），这次连上后服务已经不提供了
    if (!this.tools.some((x) => x.name === name)) throw new McpError(`the server no longer offers the tool "${name}"; /mcp lists its current tools`);
    if (!this.#transport) throw new McpError(this.error ?? "the connection was closed");
    return this.#transport;
  }

  /** 调用工具。连接断了先重连一次 */
  async callTool(name: string, args: unknown, signal: AbortSignal): Promise<{ content?: unknown[]; isError?: boolean; structuredContent?: unknown }> {
    const t = await this.#ready(name, signal);
    const limit = AbortSignal.timeout(this.entry.config.toolTimeoutMs ?? 600_000);
    const both = AbortSignal.any([signal, limit]);
    try {
      try {
        return (await t.request("tools/call", { name, arguments: args ?? {} }, both)) as never;
      } catch (err) {
        // 服务丢了会话（重启过）：它没有执行这次调用，开一个新会话再调一次
        if (!(err instanceof McpSessionLost) || both.aborted) throw err;
        const again = await this.#ready(name, both);
        return (await again.request("tools/call", { name, arguments: args ?? {} }, both)) as never;
      }
    } catch (err) {
      if (limit.aborted && !signal.aborted) throw new McpError(`timed out after ${(this.entry.config.toolTimeoutMs ?? 600_000) / 1000}s`);
      throw err;
    }
  }

  async close(): Promise<void> {
    this.#closes++;
    this.#connecting = undefined;
    const t = this.#transport;
    this.#transport = undefined;
    if (this.status !== "failed") this.status = "disconnected";
    await t?.close();
  }
}

// ---------- 传输：stdio ----------

function stdioTransport(c: McpServerConfig, cwd: string, stderr: string[]): Transport {
  const { file, args, verbatim } = resolveCommand(c.command!, c.args ?? [], c.cwd ?? cwd);
  const child = spawn(file, args, {
    cwd: c.cwd ?? cwd,
    env: mergeEnv(c.env),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
    detached: process.platform !== "win32",
  });
  const rpc = new Rpc((msg) => {
    if (child.stdin?.writable) child.stdin.write(JSON.stringify(msg) + "\n");
  });
  let partialErr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (text: string) => {
    const lines = (partialErr + text).split(/\r?\n/);
    partialErr = lines.pop() ?? "";
    stderr.push(...lines.filter((l) => l.trim()));
    stderr.splice(0, Math.max(0, stderr.length - STDERR_LINES));
  });
  let buf = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (text: string) => {
    buf += text;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        rpc.receive(JSON.parse(line));
      } catch {
        // 有的服务往 stdout 打日志；不是 JSON 的行忽略
      }
    }
  });
  child.stdin!.on("error", () => {});
  const closed = new Promise<string>((resolve) => {
    child.on("error", (err) => resolve(`could not start ${c.command}: ${err.message}`));
    child.on("close", (code, sig) => resolve(`exited (${sig ?? `code ${code}`})${stderr.length ? `: ${stderr.at(-1)}` : ""}`));
  });
  void closed.then((why) => rpc.fail(new McpError(`server ${why}`)));
  const t: Transport = {
    request: (method, params, signal) => rpc.request(method, params, signal),
    notify: async (method, params) => rpc.send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
    closed,
    async close() {
      child.stdin?.end();
      const done = await Promise.race([closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 2_000).unref())]);
      if (!done) killTree(child);
    },
  };
  rpc.onNotify = (method) => t.onNotification?.(method);
  return t;
}

/**
 * Windows 上 npx、npm 这类命令是 .cmd 脚本，不经过 shell 无法启动：找到它时改用 cmd.exe /c 启动。
 * MCP 的配置里大多写的是 "command": "npx"；写了路径的（C:\…\npx.cmd、./server.cmd）按 cwd 解析，不查 PATH
 */
export function resolveCommand(command: string, args: string[], cwd: string): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform !== "win32" || /\.(exe|com)$/i.test(command)) return { file: command, args, verbatim: false };
  const exts = /\.(cmd|bat)$/i.test(command) ? [""] : (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";");
  const dirs = /[\\/]/.test(command) ? [cwd] : (process.env.PATH ?? "").split(path.delimiter).map((d) => d.replaceAll('"', ""));
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.resolve(dir, command + ext.toLowerCase());
      let isFile = false;
      try {
        isFile = statSync(full).isFile();
      } catch {
        continue;
      }
      if (!isFile) continue;
      if (/\.(exe|com)$/i.test(full)) return { file: full, args, verbatim: false };
      if (/\.(cmd|bat)$/i.test(full)) {
        const line = [full, ...args].map(cmdQuote).join(" ");
        return { file: process.env.ComSpec ?? "cmd.exe", args: ["/e:on", "/v:off", "/d", "/s", "/c", `"${line}"`], verbatim: true };
      }
    }
  }
  return { file: command, args, verbatim: false };
}

/**
 * cmd.exe 的引号规则：含空格或特殊字符的参数用双引号括起来，里面的双引号写两次；
 * 引号前面（包括结尾的引号）的反斜杠也写两次，否则收到参数的程序把它当成引号的转义。
 * 引号里的 %VAR% 照样展开，又没有转义的写法：每个 % 后面跟一个展开成空的 %cd:~,%（Rust 标准库也这样做），要 /e:on。
 * 换行会截断命令，没有办法表示，拒绝
 */
function cmdQuote(arg: string): string {
  if (/[\r\n\0]/.test(arg)) throw new McpError("arguments of a .cmd or .bat command cannot contain line breaks");
  if (arg && !/[\s"&|<>^%!(),;=]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)("|$)/g, (_, b: string, q: string) => b + b + (q && '""')).replaceAll("%", "%%cd:~,%")}"`;
}

function mergeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.platform === "win32") {
    const keys = new Set(Object.keys(extra).map((k) => k.toUpperCase()));
    for (const k of Object.keys(env)) if (keys.has(k.toUpperCase())) delete env[k];
  }
  return { ...env, ...extra };
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

// ---------- 传输：Streamable HTTP ----------

function httpTransport(c: McpServerConfig, doFetch: typeof fetch): Transport {
  let session: string | undefined;
  let protocol: string | undefined;
  let nextId = 1;
  const abort = new AbortController();
  let markClosed!: (why: string) => void;
  const closed = new Promise<string>((r) => (markClosed = r));
  const headers = () => ({
    ...c.headers,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(session ? { "mcp-session-id": session } : {}),
    ...(protocol ? { "mcp-protocol-version": protocol } : {}),
  });

  async function post(body: Json, signal: AbortSignal): Promise<Response> {
    const res = await doFetch(c.url!, { method: "POST", headers: headers(), body: JSON.stringify(body), signal: AbortSignal.any([signal, abort.signal]) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) session = sid;
    return res;
  }

  const t: Transport = {
    async request(method, params, signal) {
      const id = nextId++;
      const had = session;
      const res = await post({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }, signal);
      if (res.status === 404 && had !== undefined) {
        // 规范：带着会话 id 收到 404 就是会话没了，要重新 initialize（不带 id）。这个传输就此结束，状态不再是"已连接"
        await res.body?.cancel().catch(() => {});
        session = undefined;
        const lost = new McpSessionLost();
        markClosed(lost.message);
        abort.abort();
        throw lost;
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 500);
        throw new McpError(`HTTP ${res.status}${res.status === 401 ? " (unauthorized: check the headers in the MCP config)" : ""}${text ? `: ${text}` : ""}`);
      }
      const type = res.headers.get("content-type") ?? "";
      const reply = type.includes("text/event-stream") ? await fromSse(res, id, signal, (m) => t.onNotification?.(m)) : ((await res.json()) as RpcMessage);
      const result = unwrap(reply);
      if (method === "initialize") protocol = (result as { protocolVersion?: string })?.protocolVersion ?? PROTOCOL_VERSION;
      return result;
    },
    async notify(method, params) {
      const res = await post({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }, AbortSignal.timeout(10_000));
      await res.body?.cancel().catch(() => {});
    },
    closed,
    async close() {
      if (session) {
        await doFetch(c.url!, { method: "DELETE", headers: headers(), signal: AbortSignal.timeout(2_000) }).catch(() => {});
      }
      abort.abort();
      markClosed("closed");
    },
  };
  return t;
}

/** 从 SSE 流里找到 id 对应的回复；流里的通知交给 onNotify，服务端的请求忽略 */
async function fromSse(res: Response, id: number, signal: AbortSignal, onNotify: (method: string) => void): Promise<RpcMessage> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i: number;
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const event = buf.slice(0, i);
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
        const data = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""))
          .join("\n");
        if (!data) continue;
        try {
          const msg = JSON.parse(data) as RpcMessage;
          if (msg.id === id && (msg.result !== undefined || msg.error !== undefined)) return msg;
          if (msg.id === undefined && typeof msg.method === "string") onNotify(msg.method);
        } catch {
          // 不是 JSON 的事件忽略
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new McpError(signal.aborted ? "request aborted" : "the server closed the stream without replying");
}

// ---------- JSON-RPC ----------

interface RpcMessage {
  jsonrpc?: "2.0";
  id?: number | string;
  method?: string;
  params?: Json;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function unwrap(msg: RpcMessage): unknown {
  if (msg?.error) throw new McpError(msg.error.message ?? "error", msg.error.code);
  return msg?.result;
}

class Rpc {
  #send: (msg: RpcMessage) => void;
  #nextId = 1;
  #pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  #dead?: Error;
  /** 服务端发来的通知 */
  onNotify?: (method: string) => void;

  constructor(send: (msg: RpcMessage) => void) {
    this.#send = send;
  }

  send(msg: RpcMessage): void {
    this.#send(msg);
  }

  request(method: string, params: Json | undefined, signal: AbortSignal): Promise<unknown> {
    if (this.#dead) return Promise.reject(this.#dead);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(id);
        this.#send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "cancelled by the client" } });
        reject(signal.reason ?? new McpError("aborted"));
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (v) => (signal.removeEventListener("abort", onAbort), resolve(v)),
        reject: (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
      });
      this.#send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    });
  }

  receive(msg: RpcMessage): void {
    if (msg.method !== undefined) {
      // 通知交给连接；服务端发来的请求只支持 ping，其他的回复"不支持"，免得服务端一直等
      if (msg.id === undefined) {
        try {
          this.onNotify?.(msg.method);
        } catch {
          // 处理通知出错不影响连接
        }
        return;
      }
      if (msg.method === "ping") this.#send({ jsonrpc: "2.0", id: msg.id, result: {} });
      else this.#send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `jade does not support ${msg.method}` } });
      return;
    }
    if (msg.id === undefined) return;
    const p = this.#pending.get(msg.id);
    if (!p) return;
    this.#pending.delete(msg.id);
    if (msg.error) p.reject(new McpError(msg.error.message ?? "error", msg.error.code));
    else p.resolve(msg.result);
  }

  fail(err: Error): void {
    this.#dead = err;
    for (const p of this.#pending.values()) p.reject(err);
    this.#pending.clear();
  }
}

// ---------- 工具 ----------

/**
 * mcp__<服务>__<工具>，和 Claude Code 一样；只保留字母数字、_、-，超长时截断并加上哈希避免重名。
 * hashed：总是加上哈希（同一个服务的两个工具换完字符后同名时，例如 "a.b" 和 "a_b"）
 */
export function mcpToolName(server: string, tool: string, hashed = false): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const full = `mcp__${clean(server)}__${clean(tool)}`;
  if (full.length <= MAX_TOOL_NAME && !hashed) return full;
  const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
  return `${full.slice(0, MAX_TOOL_NAME - 9)}_${hash}`;
}

/** 根上的这些关键字服务商不认（Anthropic 要求 type 是 object，OpenAI 不许根上 anyOf/oneOf/allOf/not/enum） */
const ROOT_COMBINATORS = ["anyOf", "oneOf", "allOf", "not", "enum"] as const;

/**
 * 服务给的 inputSchema 能不能当工具的参数：根上必须是对象（type 不写时补上 object），不能有 anyOf 之类。
 * 不能时返回原因：这个工具不给模型，不然它让每个会话的每次请求都被服务商拒绝
 */
export function mcpInputSchema(raw: unknown): { schema: Record<string, unknown> } | { problem: string } {
  if (raw === undefined || raw === null) return { schema: { type: "object" } };
  if (typeof raw !== "object" || Array.isArray(raw)) return { problem: "its inputSchema is not a JSON object" };
  const schema = raw as Record<string, unknown>;
  if (schema.type !== undefined && schema.type !== "object") return { problem: `its inputSchema has type ${JSON.stringify(schema.type)}; tool parameters must be an object` };
  const bad = ROOT_COMBINATORS.find((k) => schema[k] !== undefined);
  if (bad) return { problem: `its inputSchema has "${bad}" at the top level, which model providers reject` };
  return { schema: { ...schema, type: "object" } };
}

/**
 * 把服务的工具变成 jade 的工具：已连接的用服务列出的，还在连接的用上次连上时的（调用时等连上，见 McpClient.offered）。
 * readOnly 为 true 时只要声明了只读的工具（给子 Agent）
 */
export function mcpTools(clients: McpClient[], opts: { readOnly?: boolean; onSkip?: (message: string) => void } = {}): Tool[] {
  const out: Tool[] = [];
  const names = new Set<string>();
  const skip = (message: string) => {
    try {
      opts.onSkip?.(message);
    } catch {
      // 报告出错不影响别的工具
    }
  };
  for (const client of clients) {
    const offered = client.offered();
    // 同一个服务的工具换完字符后同名：都加上哈希，名字只看工具本身，不看服务列出的先后
    const count = new Map<string, number>();
    for (const info of offered) count.set(mcpToolName(client.name, info.name), (count.get(mcpToolName(client.name, info.name)) ?? 0) + 1);
    const seenRaw = new Set<string>();
    for (const info of offered) {
      const readOnly = info.annotations?.readOnlyHint === true;
      if (opts.readOnly && !readOnly) continue;
      if (seenRaw.has(info.name)) {
        skip(`MCP server "${client.name}" lists the tool "${info.name}" twice; using the first`);
        continue;
      }
      seenRaw.add(info.name);
      const plain = mcpToolName(client.name, info.name);
      const name = (count.get(plain) ?? 0) > 1 ? mcpToolName(client.name, info.name, true) : plain;
      if (names.has(name)) {
        // 两个服务的名字换完字符后相同（例如 "my.server" 和 "my_server"）：改服务的名字就能分开
        skip(`the tool "${info.name}" of MCP server "${client.name}" is left out: its name ${name} is taken by another server's tool; give one of the servers a different name`);
        continue;
      }
      const checked = mcpInputSchema(info.inputSchema);
      if ("problem" in checked) {
        skip(`the tool "${info.name}" of MCP server "${client.name}" is left out: ${checked.problem}`);
        continue;
      }
      names.add(name);
      out.push({
        name,
        description: `${(info.description ?? info.title ?? info.annotations?.title ?? info.name).trim()}\n\n(Tool "${info.name}" from the MCP server "${client.name}".)`,
        inputSchema: checked.schema,
        // 服务没有声明只读的，都按有外部副作用处理：ask 模式下先问，auto 模式下先交给审查
        effect: readOnly ? "read" : "external",
        concurrency: readOnly ? "safe" : "exclusive",
        idempotent: readOnly || info.annotations?.idempotentHint === true,
        async execute(input, ctx) {
          try {
            const r = await client.callTool(info.name, input, ctx.signal);
            return { content: toBlocks(name, r), isError: r?.isError === true };
          } catch (err) {
            if (ctx.signal.aborted) throw err;
            return { content: `MCP server "${client.name}" failed: ${errorText(err)}`, isError: true };
          }
        },
      });
    }
  }
  return out;
}

/** MCP 的内容转成内容块：文本、图片照搬；音频、二进制资源只说明；没有内容时用 structuredContent */
export function toBlocks(tool: string, r: { content?: unknown[]; structuredContent?: unknown } | undefined): Block[] {
  const origin = { by: "tool" as const, name: tool };
  const blocks: Block[] = [];
  let chars = 0;
  const text = (t: string) => {
    if (chars >= MAX_RESULT_CHARS) return;
    const room = MAX_RESULT_CHARS - chars;
    const shown = t.length > room ? `${t.slice(0, room)}\n[… ${t.length - room} more characters omitted]` : t;
    chars += shown.length;
    blocks.push({ kind: "text", text: shown, origin, trust: "untrusted" });
  };
  for (const raw of r?.content ?? []) {
    const c = raw as { type?: string; text?: string; data?: string; mimeType?: string; uri?: string; name?: string; resource?: { uri?: string; text?: string; blob?: string; mimeType?: string } };
    switch (c?.type) {
      case "text":
        if (typeof c.text === "string") text(c.text);
        break;
      case "image":
        if (typeof c.data === "string" && typeof c.mimeType === "string") {
          blocks.push({ kind: "image", source: { type: "base64", media_type: c.mimeType, data: c.data }, origin, trust: "untrusted" });
        }
        break;
      case "resource": {
        const res = c.resource;
        if (typeof res?.text === "string") text(`${res.uri ?? "resource"}:\n${res.text}`);
        else text(`[binary resource ${res?.uri ?? ""}${res?.mimeType ? ` (${res.mimeType})` : ""} omitted]`);
        break;
      }
      case "resource_link":
        text(`[resource ${c.name ? `${c.name} ` : ""}${c.uri ?? ""}]`);
        break;
      case "audio":
        text(`[audio${c.mimeType ? ` (${c.mimeType})` : ""} omitted]`);
        break;
    }
  }
  if (blocks.length === 0 && r?.structuredContent !== undefined) text(JSON.stringify(r.structuredContent, null, 2));
  if (blocks.length === 0) text("(no output)");
  return blocks;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
