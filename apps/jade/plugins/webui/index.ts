// jade/webui：jade --web，界面由 jade 自己经 127.0.0.1 上的 HTTP 服务提供，浏览器或桌面版的壳打开它（docs/design/web.md）。
// 这个进程自己不开会话：每个工作区由界面经 /ws 起一个 jade --desktop，协议见 desktop.md。

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { format, inspect, stripVTControlCharacters, type InspectOptions } from "node:util";
import { fileURLToPath } from "node:url";
import { definePlugin, type Frontend, type Jade, type PluginStatus, type UI } from "@uncarved/jade-api";
import { Devices, parseRemoteOrigin } from "./devices.ts";
import { readImage } from "./files.ts";
import type { LanSetting } from "./lan.ts";
import { startPreviewServer } from "./preview.ts";
import { fetchRemoteImage, purgeRemoteImages } from "./remote-image.ts";
import { type ClientPlugin, fileApi, startWebServer } from "./server.ts";
import { listShells } from "./terminal.ts";

const USAGE = `usage: jade --web [--port <n>] [--no-open] [folder]

Serves Jade's window as a web page at 127.0.0.1 and opens it in the browser.
Each folder you open in it runs its own jade --desktop. Runs until Ctrl+C (or until stdin closes when it is not a terminal).
  --port <n>   listen on this port (default: the "port" setting of jade/webui, 4747; another one is picked when it is taken)
  --no-open    do not open the browser
  folder       select this folder at start (default: none, the start page; "." for the working directory)
When stdout is not a terminal, the address is printed as one line of JSON, {"url": ...}, and the browser is not opened.`;

/** 不能提问：问题都在各个工作区的 jade --desktop 里问 */
const ui: UI = {
  interactive: false,
  notify(message, level = "info") {
    process.stderr.write(`${level === "info" ? "" : `[${level}] `}${stripVTControlCharacters(String(message))}\n`);
  },
  select: async () => undefined,
  input: async () => undefined,
};

/** package.json 现在写着的版本：后台升级之后和 version（这个进程起来时的）不同 */
const installedVersion = () => {
  try {
    return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
};
const version = installedVersion();

/** 窗口的设置一次最多交这么多（prefs.ts 的 jade.prefs 只有十来项） */
const PREFS_MAX_CHARS = 64 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * 用户加过的文件夹和窗口的设置（prefs.ts 的 jade.prefs）：记在 $JADE_HOME/state/web.json，浏览器和桌面版看到同一份
 * （端口会变，浏览器的 localStorage 按 origin 分，换了端口就是另一份）
 */
export function webState(home: string) {
  const file = path.join(home, "state", "web.json");
  /** 一时读不了（Windows 上被杀毒、备份软件占着）时抛错：当成空的话，接着写回去就把记着的全丢了 */
  const load = async (): Promise<Record<string, unknown>> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw e;
    }
    try {
      const data = JSON.parse(text) as unknown;
      return isRecord(data) ? data : {};
    } catch {
      return {};
    }
  };
  let writing = Promise.resolve();
  /** 读、改、写排成一队：文件夹和设置各改各的，不互相盖掉 */
  const update = (change: (data: Record<string, unknown>) => void) => {
    const next = writing
      .catch(() => {})
      .then(async () => {
        const data = await load();
        change(data);
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
        await rename(tmp, file);
      });
    writing = next.catch(() => {});
    return next;
  };
  return {
    async folders(): Promise<string[]> {
      const { folders } = await load();
      return Array.isArray(folders) ? folders.filter((f): f is string => typeof f === "string") : [];
    },
    setFolders: (folders: string[], was?: string[]) =>
      update((data) => {
        const now = Array.isArray(data.folders) ? data.folders.filter((f): f is string => typeof f === "string") : [];
        data.folders = was ? mergeFolders(now, was, folders) : folders;
      }),
    /** 记过的设置；从来没记过是 null（界面这时把自己 localStorage 里的交上来） */
    async prefs(): Promise<Record<string, unknown> | null> {
      const { prefs } = await load();
      return isRecord(prefs) ? prefs : null;
    },
    /** 局域网直连的开关（lan.ts） */
    async lan(): Promise<LanSetting> {
      const { lan } = await load();
      if (!isRecord(lan) || lan.on !== true || typeof lan.iface !== "string" || typeof lan.net !== "string") return { on: false };
      return { on: true, iface: lan.iface, net: lan.net };
    },
    setLan: (lan: LanSetting) =>
      update((data) => {
        data.lan = lan;
      }),
    /** 只改交上来的几项：别的窗口同时改了别的项，不被这一份旧的盖掉 */
    patchPrefs: (patch: Record<string, unknown>) =>
      update((data) => {
        data.prefs = { ...(isRecord(data.prefs) ? data.prefs : {}), ...patch };
      }),
  };
}

/**
 * 几台设备都开着时，每一页手里的文件夹列表可能是旧的：只把这一页改了的（was → next）用到现在记着的上，
 * 别的页面加的、去掉的留着
 */
export function mergeFolders(now: readonly string[], was: readonly string[], next: readonly string[]): string[] {
  const kept = next.filter((f) => !was.includes(f) || now.includes(f));
  return [...kept, ...now.filter((f) => !was.includes(f) && !next.includes(f))];
}

/** 起 jade --desktop 用的参数：原进程是 --safe 起的（安全模式）时，子进程也带 --safe，不加载用户层、项目层插件 */
export function childJadeArgs(entry: string, safe: boolean, execArgv: readonly string[] = process.execArgv): string[] {
  return [...execArgv, entry, ...(safe ? ["--safe"] : [])];
}

/**
 * 工作区的 jade（jade --desktop）的 node 参数：一个工作区一个进程，新生代的半区最多 2 MB（默认 16 MB），干活时少占几十 MB。
 * V8 启动后再设不起作用，只能在这里给。Bun 没有这个参数；用户自己给过的（参数、NODE_OPTIONS）不改
 */
export function workspaceNodeArgs(execArgv: readonly string[] = process.execArgv, env: NodeJS.ProcessEnv = process.env, bun = process.versions.bun !== undefined): string[] {
  if (bun) return [];
  const given = [...execArgv, env.NODE_OPTIONS ?? ""].join(" ").replaceAll("_", "-");
  return given.includes("--max-semi-space-size") ? [] : ["--max-semi-space-size=2"];
}

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  const child = spawn(cmd, args, { stdio: "ignore", detached: true });
  child.on("error", () => process.stderr.write(`jade: cannot open the browser; open ${url}\n`));
  child.unref();
}

export default definePlugin({
  process(ctx) {
    ctx.provide("ui@1", ui);
    const state = webState(ctx.home);
    const frontend: Frontend = {
      async run({ argv, signal, safe }) {
        if (argv.includes("-h") || argv.includes("--help")) {
          process.stdout.write(`${USAGE}\n`);
          return 0;
        }
        // 非 TTY 时 stdout 专用于输出 {"url": ...} JSON：之后插件或依赖经 console 打的、直接写 stdout 的都改到 stderr（壳把 stderr 记进日志），
        // 自己的网址那一行用保存的原方法写。激活阶段（这之前）打到 stdout 的行壳会跳过，它一直读到网址那一行为止
        const outWrite = process.stdout.write.bind(process.stdout);
        if (!process.stdout.isTTY) {
          const toErr = (...a: unknown[]) => void process.stderr.write(`${format(...a)}\n`);
          console.log = toErr;
          console.info = toErr;
          console.debug = toErr;
          console.dir = (item?: unknown, options?: unknown) => void process.stderr.write(`${inspect(item, options as InspectOptions)}\n`);
          console.table = toErr;
          const errWrite = process.stderr.write.bind(process.stderr);
          process.stdout.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) =>
            typeof encoding === "function"
              ? errWrite(chunk as never, encoding as never)
              : errWrite(chunk as never, encoding as never, cb as never)) as typeof process.stdout.write;
        }
        const cfgPort = ctx.config.port;
        let port = typeof cfgPort === "number" && Number.isInteger(cfgPort) && cfgPort >= 0 && cfgPort <= 65535 ? cfgPort : 4747;
        let open = process.stdout.isTTY === true;
        let shell = false;
        let folder: string | undefined;
        for (let i = 0; i < argv.length; i++) {
          const a = argv[i]!;
          if (a === "--web") continue;
          if (a === "--no-open") open = false;
          else if (a === "--shell") shell = true;
          else if (a === "--port") {
            const raw = argv[++i];
            if (!raw || !/^\d+$/.test(raw)) {
              process.stderr.write(`--port needs a port number\n\n${USAGE}\n`);
              return 2;
            }
            port = Number(raw);
            if (!Number.isInteger(port) || port < 0 || port > 65535) {
              process.stderr.write(`--port needs a port number\n\n${USAGE}\n`);
              return 2;
            }
          } else if (!a.startsWith("-") && folder === undefined) folder = path.resolve(ctx.cwd, a);
          else {
            process.stderr.write(`unknown argument ${a}\n\n${USAGE}\n`);
            return 2;
          }
        }
        const uiDir = process.env.JADE_WEB_UI || fileURLToPath(new URL("./ui/", import.meta.url));
        if (!existsSync(path.join(uiDir, "web.html"))) {
          process.stderr.write(`jade: the window's files are missing (${uiDir}); in the repository, build them with: bun run --cwd apps/jade build\n`);
          return 1;
        }
        // 子进程和这个进程是同一个 jade：同一个 node、同样的参数，不找 PATH 里的 jade（界面和协议必须同一个版本）
        const entry = process.argv[1];
        if (!entry) {
          process.stderr.write("jade: cannot tell how this jade was started\n");
          return 1;
        }
        const jade = ctx.service<Jade>("jade@1");
        // 项目层的插件不加载 client（web.md 6.1、W7）；--safe 时宿主只激活 bundled，自然也只有它们的 client
        const plugins: ClientPlugin[] = (jade?.plugins() ?? [])
          .filter((p): p is PluginStatus & { id: string; client: string; layer: "bundled" | "user" } => p.state === "active" && typeof p.id === "string" && typeof p.client === "string" && (p.layer === "bundled" || p.layer === "user"))
          .map((p) => ({
            id: p.id,
            layer: p.layer,
            dir: p.dir,
            client: p.client,
            ...(p.clientPages?.length ? { pages: p.clientPages } : {}),
            ...(p.replaces?.length ? { replaces: p.replaces } : {}),
          }));
        const remoteImageCacheDir = path.join(ctx.home, "cache", "remote-images");
        void purgeRemoteImages(remoteImageCacheDir).catch(() => {});
        const remote = parseRemoteOrigin(ctx.config.remoteOrigin);
        if (remote && "error" in remote) process.stderr.write(`jade: remote access is off: ${remote.error}\n`);
        const preview = await startPreviewServer();
        try {
          const server = await startWebServer({
            ui: uiDir,
            port,
            shell,
            previewPort: preview.port,
            uploads: path.join(ctx.home, "uploads"),
            pageTheme: async () => (await state.prefs())?.theme,
            ...(folder ? { prewarm: folder } : {}),
            plugins,
            remote: {
              devices: new Devices(ctx.home),
              ...(remote && "origin" in remote ? { origin: remote.origin } : {}),
              terminal: ctx.config.remoteTerminal !== false,
              lan: { load: () => state.lan(), save: (v) => state.setLan(v) },
            },
            ...(remote && "error" in remote ? { remoteProblem: remote.error } : {}),
            jade: { command: process.execPath, args: [...workspaceNodeArgs(), ...childJadeArgs(entry, safe === true)] },
            api: {
              ...fileApi,
              shells: () => listShells(),
              previewUrl: (p) => {
                if (typeof p.cwd !== "string" || typeof p.path !== "string") throw new Error("cwd and path must be strings");
                return preview.urlFor(p.cwd, p.path);
              },
              remoteImage: (p) => {
                if (typeof p.url !== "string") throw new Error("url must be a string");
                return fetchRemoteImage(p.url, { cacheDir: remoteImageCacheDir });
              },
              info: () => ({ home: homedir(), folder: folder ?? null, version: version ?? null, installed: installedVersion() ?? null }),
              folders: () => state.folders(),
              setFolders: async (p) => {
                if (!Array.isArray(p.folders) || !p.folders.every((f) => typeof f === "string")) throw new Error("folders must be a list of paths");
                const was = Array.isArray(p.was) && p.was.every((f) => typeof f === "string") ? p.was : undefined;
                await state.setFolders(p.folders, was);
              },
              prefs: () => state.prefs(),
              setPrefs: async (p) => {
                if (!isRecord(p.prefs)) throw new Error("prefs must be an object");
                if (JSON.stringify(p.prefs).length > PREFS_MAX_CHARS) throw new Error("prefs are too large");
                await state.patchPrefs(p.prefs);
              },
              image: (p) => {
                if (typeof p.path !== "string") throw new Error("path must be a string");
                return readImage(typeof p.cwd === "string" ? p.cwd : "", p.path);
              },
            },
          });

          if (remote && "origin" in remote && !server.remote) process.stderr.write(`jade: remote access is off: port ${port} is in use, so ${remote.origin} does not lead to this jade\n`);
          if (process.stdout.isTTY) outWrite(`Jade is at ${server.url}\nPress Ctrl+C to stop.\n`);
          // previewPort：桌面版的导航守卫只放行这两个端口（HTML 预览的 iframe 在 macOS、Linux 上也过它）
          else outWrite(`${JSON.stringify({ url: server.url, previewPort: preview.port })}\n`);
          if (open) openBrowser(server.url);

          await new Promise<void>((done) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              signal.removeEventListener("abort", finish);
              process.off("SIGINT", finish);
              process.off("SIGTERM", finish);
              if (process.platform !== "win32") process.off("SIGHUP", finish);
              process.stdin.off("end", finish);
              process.stdin.off("error", finish);
              done();
            };
            if (signal.aborted) return finish();
            signal.addEventListener("abort", finish, { once: true });
            process.on("SIGINT", finish);
            process.on("SIGTERM", finish);
            if (process.platform !== "win32") process.on("SIGHUP", finish);
            // 壳（桌面版）关掉 stdin = 壳没了
            if (!process.stdin.isTTY) {
              // 启动期间 stdin 就已经关了（壳没了）：不会再有 end
              if (process.stdin.readableEnded || process.stdin.destroyed) return finish();
              process.stdin.on("end", finish);
              process.stdin.on("error", finish);
              process.stdin.resume();
            }
          });
          await server.close();
          return 0;
        } finally {
          await preview.close();
        }
      },
    };
    ctx.provide("frontend@1", frontend);
  },
});
