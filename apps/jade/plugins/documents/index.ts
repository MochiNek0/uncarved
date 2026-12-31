// jade/documents：看和写 Office 文件（docs/design/modes-and-skills.md 第 6 节）。读成文字在 jade/office。
// 看页面、转成 PDF：render.ts 的两个工具和右栏的预览（client.ts，经 documents@1），用本机的 Microsoft Office、WPS 或 LibreOffice（engine.ts）。
// 工具在对话里提到 Office 文件之后、或者会话是办公模式（role.ts）时才列给模型，平时不占 token。
// 新建、修改：skills/office-files 教模型写脚本，脚本用 lib.ts 里的工具库。

import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { definePlugin, type UI } from "@uncarved/jade-api";
import type { Models } from "../models/types.ts";
import type { Office } from "../office/types.ts";
import type { Renderers } from "../renderers/types.ts";
import type { Roles } from "../roles/types.ts";
import type { Skills } from "../skills/types.ts";
import { Engine, OfficeError } from "./engine.ts";
import { DISK_MB, DOWNLOAD_MB, findLibre, installable, Installer } from "./libre.ts";
import { createOffer } from "./offer.ts";
import { CONVERT, convertTool, mentionsOffice, RENDER, renderTool } from "./render.ts";
import { OFFICE } from "./role.ts";
import type { Documents, DownloadEvent, Pages } from "./types.ts";

/** 预览的图长边多少像素 */
const SIDE = 1600;
const MAX_PAGES = 8;

/** 一个 jade 进程一份：工具和预览共用转好的 PDF、同一次下载 */
let engine: Engine;
let installer: Installer;

/** 预览要看的文件，规则同 jade/webui 的文件预览：相对路径解开链接后也要在工作目录里，绝对路径只读地给，网络路径不碰 */
async function resolveFile(cwd: string, p: string): Promise<string> {
  const bad = new OfficeError(`${p} is not a path inside the folder`);
  if (p.includes("\0") || /^[\\/]{2}/.test(p) || (process.platform === "win32" && p.replace(/^[a-z]:/i, "").includes(":"))) throw bad;
  const missing = () => {
    throw new OfficeError(`file not found: ${p}`);
  };
  if (path.isAbsolute(p)) return realpath(p).catch(missing);
  if (/^[a-z]:/i.test(p) || p.split(/[\\/]/).includes("..")) throw bad;
  const root = await realpath(cwd).catch(missing);
  const full = await realpath(path.join(root, p)).catch(missing);
  const rel = path.relative(root, full);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw bad;
  return full;
}

export default definePlugin({
  async process(ctx) {
    const office = ctx.require<Office>("office@1");
    const mine = (engine = new Engine(ctx.home, office));
    const install = (installer = new Installer(ctx.home));
    await ctx.effect(() => async () => {
      await Promise.all([mine.dispose(), install.close()]);
    });

    const listeners = new Set<(e: DownloadEvent) => void>();
    const emit = (e: DownloadEvent) => {
      for (const fn of [...listeners]) {
        try {
          fn(e);
        } catch {
          // 听进度的出错不连累下载
        }
      }
    };
    install.watch((percent) => percent !== undefined && emit({ percent }));
    let downloading = false;

    ctx.provide("documents@1", {
      async pages(file, first, last, stamp) {
        if (typeof file !== "string" || !file) throw new Error("path is required");
        if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last - first >= MAX_PAGES) throw new Error(`pages are counted from 1, at most ${MAX_PAGES} at a time`);
        try {
          const full = await resolveFile(ctx.cwd, file);
          if (stamp !== undefined && stamp === (await mine.stamp(full))) return { unchanged: true };
          const r = await mine.preview(full, { first, last, side: SIDE }, ctx.signal);
          return { stamp: r.stamp, engine: r.engine, pages: r.pages, images: r.images.map((b) => `data:image/png;base64,${b.toString("base64")}`) };
        } catch (e) {
          if (!(e instanceof OfficeError)) throw e;
          const download = e.code === "none" && installable ? { downloadMB: DOWNLOAD_MB, diskMB: DISK_MB, ...(install.percent !== undefined ? { installing: install.percent } : {}) } : undefined;
          return { error: { code: e.code, message: e.message, ...(download ? { download } : {}) } } satisfies Pages;
        }
      },
      async install() {
        if (findLibre(ctx.home)) return { installed: true };
        if (!downloading) {
          downloading = true;
          void install
            .run(ctx.signal)
            .then(
              () => ({ done: true as const }),
              (e: unknown) => ({ done: true as const, error: e instanceof Error ? e.message : String(e) }),
            )
            .then((e) => {
              downloading = false;
              emit(e);
            });
        }
        return { installed: false };
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } satisfies Documents);

    ctx.service<Skills>("skills@1")?.add(fileURLToPath(new URL("./skills", import.meta.url)));
    ctx.service<Roles>("roles@1")?.add(OFFICE);
    const progress = (u: unknown) => (typeof (u as { text?: unknown } | null)?.text === "string" ? (u as { text: string }).text : undefined);
    const renderers = ctx.service<Renderers>("renderers@1");
    renderers?.tool({ tool: RENDER, summary: (input) => String((input as { path?: unknown } | null)?.path ?? ""), progress });
    renderers?.tool({
      tool: CONVERT,
      summary: (input) => {
        const { source, path: to } = (input ?? {}) as { source?: unknown; path?: unknown };
        return `${String(source ?? "")} → ${String(to ?? "")}`;
      },
      progress,
    });
  },

  session(ctx) {
    const models = ctx.service<Models>("models@1");
    // 换了模型（/model）之后也按新的配置判断
    const available = () => models?.current(ctx.session.id)?.vision !== false;

    const offer = createOffer({
      home: ctx.home,
      installable,
      ui: () => ctx.service<UI>("ui@1"),
      installer,
      installed: () => findLibre(ctx.home) !== undefined,
      signal: ctx.signal,
    });

    const common = { cwd: ctx.cwd, office: ctx.require<Office>("office@1"), engine, offer };
    ctx.kernel.tool(renderTool({ ...common, available }));
    ctx.kernel.tool(convertTool(common));
    let shown = false;
    ctx.kernel.hook({
      kind: "transform",
      point: "context.build",
      order: -1,
      fn: (req) => {
        // 压缩之后历史里可能没有了：提到过就一直给
        shown ||= mentionsOffice(req.messages) || ctx.service<Roles>("roles@1")?.current(ctx.session.id) === OFFICE.id;
        const hide = shown ? (available() ? [] : [RENDER]) : [RENDER, CONVERT];
        return hide.length === 0 ? req : { ...req, tools: req.tools.filter((t) => !hide.includes(t.name)) };
      },
    });
  },
});
