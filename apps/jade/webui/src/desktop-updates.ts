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

const releaseOf = (version: string): Release => ({ version, url: `${RELEASES_PAGE}tag/${TAG_PREFIX}${version}` });
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type DesktopUpdateController = ReturnType<typeof createDesktopUpdates>;

/** 状态只在标题栏的入口和设置页里显示，不弹提示 */
export function createDesktopUpdates(updates: Updates, channel: () => UpdateChannel = () => "stable") {
  const [status, setStatus] = createSignal<DesktopUpdateStatus>({ kind: "idle" });
  // 上次检查时间从缓存读：换了通道就是那个通道的；每次检查完重读一次
  const [checks, setChecks] = createSignal(0);
  const lastChecked = () => (checks(), updates.lastChecked(channel()));
  /** 自动检查/下载和手动操作不会并发 */
  let task: Promise<void> | undefined;
  const exclusive = (fn: () => Promise<void>) => {
    if (task) return task;
    task = fn().finally(() => (task = undefined));
    return task;
  };

  const doDownload = (release: Release) => async () => {
    // 已经下载过同一个版本（例如启动时恢复过）：直接显示待安装，不再走一次下载
    if ((await updates.pending().catch(() => null)) === release.version) {
      setStatus({ kind: "ready", release });
      return;
    }
    const before = status();
    setStatus({ kind: "downloading", release });
    try {
      await updates.download(release.version, (fraction) => setStatus((s) => (s.kind === "downloading" && s.release.version === release.version ? { ...s, fraction } : s)));
      setStatus({ kind: "ready", release });
    } catch (e) {
      // 下新版本失败时，已经下好的旧版本还在 Rust 里：照样可以重启安装它
      setStatus(before.kind === "ready" ? before : { kind: "failed", why: why(e), release });
    }
  };

  /** automatic：后台定时检查，不显示"正在检查"、查到就下载、查不到不报错；手动检查绕过缓存并显示结果 */
  const runCheck = (automatic: boolean) => async () => {
    const before = status();
    // 已经下载好的更新一直保留"立即重启"，检查只在后台进行
    const keep = before.kind === "ready";
    if (!automatic && !keep) setStatus({ kind: "checking" });
    try {
      const release = await updates.check(!automatic, channel());
      if (release) {
        if (automatic || (keep && before.release.version !== release.version)) await doDownload(release)();
        else if (!keep) setStatus({ kind: "newer", release });
      } else if (!keep) setStatus(automatic ? (before.kind === "failed" || before.kind === "newer" ? { kind: "idle" } : before) : { kind: "current" });
    } catch (e) {
      if (!keep && !automatic) setStatus({ kind: "failed", why: why(e) });
    } finally {
      setChecks((n) => n + 1);
    }
  };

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
    /** 正在下载或检查时，等它做完再查（例如下载中途换了通道） */
    check(automatic = false): Promise<void> {
      if (task) return task.then(() => exclusive(runCheck(automatic)));
      return exclusive(runCheck(automatic));
    },
    download() {
      if (task) return task;
      const s = status();
      if (s.kind === "newer" || (s.kind === "failed" && s.release)) return exclusive(doDownload(s.release!));
      return Promise.resolve();
    },
    /** 失败时 Rust 保留着待安装包：继续显示"立即重启"并带上原因，可以直接重试 */
    async install() {
      try {
        await updates.install();
      } catch (e) {
        const s = status();
        if (s.kind === "ready") setStatus({ ...s, warning: why(e) });
        else setStatus({ kind: "failed", why: why(e), ...(s.kind === "failed" && s.release ? { release: s.release } : {}) });
      }
    },
  };
}
