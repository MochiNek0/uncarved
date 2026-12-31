// 管理装着的插件（plugins@1）：另起一个 `jade plugins …`，和用户自己在命令行里打的是同一套代码（装依赖、记安装记录、
// 加锁、项目层的确认），同 jade/create 装插件的做法。核心的状态文件（plugins.json、安装记录……）只经它读写，这里不认识它们的格式。

import { spawn } from "node:child_process";
import path from "node:path";
import type { Jade, PluginStatus } from "@uncarved/jade-api";
import type { InstalledPlugin, ManageOptions, Plugins, PluginUpdate } from "./types.ts";

/** 和核心的一样（src/manifest.ts）：也保证 id 不会被当成选项 */
const ID = /^[a-z0-9][\w.\-]*(\/[a-z0-9][\w.\-]*)*$/i;
const TAIL = 4000;
/** 这个 jade 进程启动的时间：之后改过的安装记录是还没加载的 */
const STARTED = performance.timeOrigin;

/** `jade plugins list --json` 的一项里用到的 */
interface Listed {
  id?: string;
  version?: string;
  layer: "bundled" | InstalledPlugin["layer"];
  dir: string;
  enabled: boolean;
  source?: string;
  kind?: InstalledPlugin["kind"];
  changedAt?: string;
}

/** 磁盘上现在的（listed）和这次启动加载的（running）对照，看哪些改动还没生效 */
export function compare(listed: readonly Listed[], running: readonly PluginStatus[], started = STARTED): InstalledPlugin[] {
  const out: InstalledPlugin[] = [];
  const idOf = (p: { id?: string; dir: string }) => p.id ?? path.basename(p.dir).replaceAll("__", "/");
  const before = new Map(running.map((p) => [p.dir, p]));
  for (const p of listed) {
    if (p.layer === "bundled") continue;
    const was = before.get(p.dir);
    before.delete(p.dir);
    // 安全模式下全部停用，和用户的设置无关
    const wasOff = was?.state === "disabled" && was.reason !== "safe mode";
    const touched = (Date.parse(p.changedAt ?? "") || 0) > started;
    let change: InstalledPlugin["change"];
    if (!was) change = "added";
    else if (p.enabled === wasOff) change = p.enabled ? "enabled" : "disabled";
    else if (p.enabled && (touched || (was.version !== undefined && p.version !== undefined && was.version !== p.version))) change = "updated";
    out.push({
      id: idOf(p),
      ...(p.version ? { version: p.version } : {}),
      layer: p.layer,
      dir: p.dir,
      ...(p.source ? { source: p.source, kind: p.kind } : {}),
      enabled: p.enabled,
      ...(change ? { change } : {}),
    });
  }
  // 加载过、磁盘上已经没有的
  for (const p of before.values()) if (p.layer !== "bundled") out.push({ id: idOf(p), layer: p.layer, dir: p.dir, enabled: false, change: "removed" });
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** 运行一条 `jade plugins …`，返回 stdout；失败时抛出它说的原因。stderr 里 "jade: " 开头的是进度 */
export async function runCli(args: readonly string[], o: { home: string; cwd: string; signal?: AbortSignal; log?: (line: string) => void }): Promise<string> {
  // 和正在运行的是同一个 jade：同一个 node、同一个入口，不找 PATH 里的
  const entry = process.argv[1];
  if (!entry) throw new Error("jade cannot find its own program file; run jade plugins in a terminal instead");
  const child = spawn(process.execPath, [...process.execArgv, entry, "plugins", ...args], {
    cwd: o.cwd,
    env: { ...process.env, JADE_HOME: o.home },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...(o.signal ? { signal: o.signal } : {}),
  });
  let out = "";
  let err = "";
  let partial = "";
  const line = (l: string) => {
    if (l.startsWith("jade: ")) o.log?.(l.slice("jade: ".length));
    else err += `${l}\n`;
  };
  child.stdout.setEncoding("utf8").on("data", (d: string) => void (out += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => {
    const lines = (partial + d).split(/\r?\n/);
    partial = lines.pop()!;
    lines.forEach(line);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (partial) line(partial);
  if (code !== 0) throw new Error(err.trim().slice(-TAIL) || `jade plugins ${args[0]} failed (exit code ${code})`);
  return out.trim();
}

export function manager(o: { jade: Jade; home: string; cwd: string; signal: AbortSignal }): Plugins {
  // 一个一个来：同时替换同一个插件的目录会互相踩
  let last: Promise<unknown> = Promise.resolve();
  const cli = (args: string[], opts: ManageOptions = {}): Promise<string> => {
    const signal = opts.signal ? AbortSignal.any([o.signal, opts.signal]) : o.signal;
    const next = last.then(() => runCli([...args, ...(opts.project ? ["--project"] : [])], { home: o.home, cwd: o.cwd, signal, ...(opts.log ? { log: (l) => opts.log!(l) } : {}) }));
    last = next.catch(() => {});
    return next;
  };
  const checked = (id: unknown): string => {
    if (typeof id !== "string" || !ID.test(id)) throw new Error(`${JSON.stringify(id)} is not a plugin id`);
    return id;
  };
  const force = (opts?: { force?: boolean }) => (opts?.force ? ["--force"] : []);
  return {
    installed: async () => compare(JSON.parse(await runCli(["list", "--json"], o)) as Listed[], o.jade.plugins()),
    async add(source, opts) {
      const from = typeof source === "string" ? source.trim() : "";
      if (!from || from.startsWith("-")) throw new Error("a plugin source is a local directory, an npm package or a git repository");
      return cli(["add", from, ...force(opts)], opts);
    },
    update: async (ids, opts) => JSON.parse(await cli(["update", "--json", ...ids.map(checked), ...force(opts)], opts)) as PluginUpdate[],
    remove: async (id, opts) => cli(["remove", checked(id)], opts),
    enable: async (id) => cli(["enable", checked(id)]),
    disable: async (id) => cli(["disable", checked(id)]),
  };
}
