// jade/update：启动时和每 6 小时查 npm 上有没有更新的 jade，有就在后台升级，下次启动生效；
// enabled 关掉自动检查，auto 为 false 或 JADE_AUTO_UPDATE=off 时只提示。开发版和 npm link 不提示也不升级。
// 查询和升级经核心的 update@1 服务，和 jade update 是同一套；设置同时写到 JADE_HOME/config.json。

import { definePlugin, type UI, type Updater, type UpdateChannel } from "@uncarved/jade-api";
import type { Settings } from "../settings/types.ts";
import type { Updates, UpdateSetting, UpdateState } from "./types.ts";
import { gt, valid } from "semver";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface CheckOptions {
  /** 核心的 update@1 */
  update: Updater;
  auto: boolean;
  channel?: UpdateChannel;
  notify: (message: string, level?: "info" | "warning") => void;
}

/** 查一次，按结果提示；出什么错都不打扰用户 */
export async function checkForUpdate(o: CheckOptions): Promise<void> {
  const { update } = o;
  if (update.install === "dev") return;
  const latest = await update.newer(false, o.channel).catch(() => undefined);
  if (!latest) return;
  const manual = () => o.notify(`jade ${latest} is available (you have ${update.version}); run jade update${o.channel === "prerelease" ? " --prerelease" : ""}`);
  if (!o.auto || !update.autoEnabled()) return manual();
  const result = await update.upgrade(latest).catch(() => undefined);
  if (result?.status === "installed") o.notify(`jade ${latest} was installed in the background; restart jade to use it`);
  else if (result?.status === "failed") o.notify(`automatic update to jade ${latest} failed (see ${result.log}); run jade update`, "warning");
  else if (result?.status === "skipped" && result.why === "installed") return;
  else if (result?.status !== "skipped" || result.why !== "busy") manual();
}

const EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_MS = 5000;
const channelOf = (v: unknown): UpdateChannel => (v === "prerelease" ? "prerelease" : "stable");

/** 原子更新用户级配置，别的插件和别的键原样留下 */
async function saveConfig(file: string, patch: Record<string, boolean | string>): Promise<void> {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("expected an object of plugin ids");
  const section = raw["jade/update"];
  raw["jade/update"] = { ...(typeof section === "object" && section !== null && !Array.isArray(section) ? section : {}), ...patch };
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(raw, null, 2) + "\n");
  await rename(tmp, file);
}

export default definePlugin({
  async process(ctx) {
    const ui = ctx.service<UI>("ui@1");
    const update = ctx.require<Updater>("update@1");
    let enabled = ctx.config.enabled !== false;
    let autoEnabled = ctx.config.auto !== false;
    let channel = channelOf(ctx.config.channel);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let stopped = false;
    // 设置页可能同时同步 enabled 和 channel：读改写配置必须串行，避免互相覆盖
    let writing = Promise.resolve();
    const save = (patch: Record<string, boolean | string>) => {
      const next = writing.then(() => saveConfig(path.join(ctx.home, "config.json"), patch));
      writing = next.catch(() => {});
      return next;
    };

    const schedule = (delay = FIRST_MS) => {
      clearTimeout(timer);
      if (!enabled || !ui?.interactive || stopped) return;
      timer = setTimeout(() => void tick(), delay);
      timer.unref?.();
    };
    const tick = async () => {
      if (stopped || running || !enabled) return;
      running = true;
      try {
        await checkForUpdate({ update, auto: autoEnabled, channel, notify: (m, level) => {
          if (!stopped && !ctx.signal.aborted) ui?.notify(m, level);
        } });
      } finally {
        running = false;
        schedule(EVERY_MS);
      }
    };

    const parseChannel = (v: unknown): UpdateChannel => {
      if (v === undefined) return channel;
      if (v === "stable" || v === "prerelease") return v;
      throw new Error('"channel" must be "stable" or "prerelease"');
    };

    /** 插件页（settings@1）和设置里的"更新"页（updates@1.configure）共用 */
    const configure = async (key: string, value: unknown) => {
      if (key === "enabled" && typeof value === "boolean") {
        await save({ enabled: value });
        enabled = value;
        schedule(value ? FIRST_MS : 0);
      } else if (key === "auto" && typeof value === "boolean") {
        await save({ auto: value });
        autoEnabled = value;
      } else if (key === "channel" && (value === "stable" || value === "prerelease")) {
        await save({ channel: value });
        channel = value;
        schedule();
      } else throw new Error(`unknown update setting ${key}`);
    };

    ctx.provide("updates@1", {
      async check(ch) {
        const target = parseChannel(ch);
        const latest = await update.newer(true, target);
        return { version: update.version, install: update.install, channel: target, ...(latest ? { latest } : {}) };
      },
      install(latest) {
        if (typeof latest !== "string" || !latest) throw new Error('"latest" must be a non-empty string');
        return update.upgrade(latest, true);
      },
      status(ch) {
        return update.status(parseChannel(ch));
      },
      log(lines) {
        return update.log(typeof lines === "number" && Number.isFinite(lines) ? lines : undefined);
      },
      async state(): Promise<UpdateState> {
        const s = await update.status(channel);
        const a = s.attempt;
        const installed = a?.ok && valid(a.version) && valid(update.version) && gt(a.version, update.version) ? a.version : undefined;
        return {
          version: update.version,
          install: update.install,
          enabled,
          auto: autoEnabled,
          channel,
          ...(s.checkedAt !== undefined ? { checkedAt: s.checkedAt } : {}),
          busy: s.busy,
          ...(installed ? { installed } : {}),
          ...(a && !a.ok ? { failed: true as const } : {}),
        };
      },
      configure: (key: UpdateSetting["key"], value: UpdateSetting["value"]) => configure(key, value),
    } satisfies Updates);

    ctx.service<Settings>("settings@1")?.register({
      title: "Jade updates",
      description: "Checks every 6 hours while jade is running. Changes apply to every folder.",
      fields: () => [
        { kind: "toggle", key: "enabled", label: "Check automatically", value: enabled },
        { kind: "toggle", key: "auto", label: "Install automatically", value: autoEnabled },
        { kind: "choice", key: "channel", label: "Release channel", value: channel, options: [{ label: "Stable", value: "stable" }, { label: "Prerelease (npm next)", value: "prerelease" }] },
      ],
      set: configure,
    });

    await ctx.effect(() => {
      schedule();
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    });
  },
});
