// 桌面版更新的共享状态：启动时后台下载、设置页手动操作都经过这里，重开设置也能看到进度和待安装版本。

import type { UpdateChannel } from "@uncarved/jade-api";
import { createSignal } from "solid-js";
import { RELEASES_PAGE, TAG_PREFIX, type Release } from "./updates.ts";

export interface Updates {
  /** 这个桌面版的版本 */
  version: string;
  /** force：不管缓存马上查；channel 不传时由外壳传当前通道 */
  check(force?: boolean, channel?: UpdateChannel): Promise<Release | undefined>;
  /** 这个通道上次检查的时间 */
  lastChecked(channel: UpdateChannel): number | undefined;
  /** 已经下载好、验过签名的版本；没有时 null */
  pending(): Promise<string | null>;
  /** 用浏览器打开下载页（只认发布页下面的网址） */
  open(url: string): Promise<void>;
  /** 下载这个版本、验签名，放着等装；onProgress 是 0 到 1，不知道总大小时是 undefined */
  download(version: string, onProgress?: (fraction: number | undefined) => void): Promise<void>;
  /** 装下载好的那个并重启 */
  install(): Promise<void>;
}

export type DesktopUpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "newer"; release: Release }
  | { kind: "downloading"; release: Release; fraction?: number | undefined }
  | { kind: "ready"; release: Release; warning?: string }
  | { kind: "failed"; why: string; release?: Release };

export interface DesktopUpdateMessages {
  available(version: string): string;
  download: string;
  ready(version: string): string;
  installFailed(why: string): string;
}

const releaseOf = (version: string): Release => ({ version, url: `${RELEASES_PAGE}tag/${TAG_PREFIX}${version}` });
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type DesktopUpdateController = ReturnType<typeof createDesktopUpdates>;

export function createDesktopUpdates(updates: Updates, messages: DesktopUpdateMessages, notify: (message: string, level?: "error" | "info", link?: { label: string; url: string }) => void, channel: () => UpdateChannel = () => "stable") {
  const [status, setStatus] = createSignal<DesktopUpdateStatus>({ kind: "idle" });
  const [lastChecked, setLastChecked] = createSignal(updates.lastChecked(channel()));
  /** 自动检查/下载和手动操作不会并发；后来的操作等当前这次做完 */
  let task: Promise<void> | undefined;
  const exclusive = (fn: () => Promise<void>) => {
    if (task) return task;
    task = fn().finally(() => (task = undefined));
    return task;
  };

  const doDownload = (release: Release, automatic: boolean) => async () => {
    // 已经下载过同一个版本（例如启动时恢复过）：直接显示待安装，不再走一次下载
    if (await updates.pending().catch(() => null) === release.version) {
      setStatus({ kind: "ready", release });
      if (automatic) notify(messages.ready(release.version), "info");
      return;
    }
    setStatus({ kind: "downloading", release });
    try {
      await updates.download(release.version, (fraction) => setStatus((s) => (s.kind === "downloading" && s.release.version === release.version ? { ...s, fraction } : s)));
      setStatus({ kind: "ready", release });
      if (automatic) notify(messages.ready(release.version), "info");
    } catch (e) {
      setStatus({ kind: "failed", why: why(e), release });
      if (automatic) notify(messages.available(release.version), "info", { label: messages.download, url: release.url });
    }
  };
  const download = (release: Release, automatic: boolean) => exclusive(doDownload(release, automatic));

  return {
    status,
    version: updates.version,
    lastChecked,
    open: (url: string) => updates.open(url),
    /** Rust 里的待安装更新在设置页卸载后仍然在，恢复它 */
    async restore() {
      try {
        const version = await updates.pending();
        if (version) setStatus({ kind: "ready", release: releaseOf(version) });
      } catch {
        // 查询不了就照常检查
      }
    },
    /** automatic：启动时静默检查并下载；手动检查绕过缓存并显示错误 */
    check(automatic = false) {
      return exclusive(async () => {
        setStatus({ kind: "checking" });
        try {
          const release = await updates.check(!automatic, channel());
          setLastChecked(updates.lastChecked(channel()));
          if (!release) {
            if (status().kind !== "ready") setStatus({ kind: automatic ? "idle" : "current" });
          } else if (automatic) await doDownload(release, true)();
          else {
            setStatus({ kind: "newer", release });
            notify(messages.available(release.version), "info");
          }
        } catch (e) {
          setStatus({ kind: "failed", why: why(e) });
        }
      });
    },
    download() {
      if (task) return task;
      const s = status();
      if (s.kind === "newer") return download(s.release, false);
      if (s.kind === "failed" && s.release) return download(s.release, false);
      return Promise.resolve();
    },
    async install() {
      try {
        await updates.install();
      } catch (e) {
        // 安装失败时 Rust 保留着待安装包：继续显示“立即重启”，可以直接重试
        const s = status();
        if (s.kind === "ready") setStatus({ ...s, warning: why(e) });
        else setStatus({ kind: "failed", why: why(e), ...(s.kind === "failed" && s.release ? { release: s.release } : {}) });
        notify(messages.installFailed(why(e)));
      }
    },
  };
}
