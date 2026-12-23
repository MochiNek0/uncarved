// 找用户的哪个浏览器、哪个个人资料装了 jade 的扩展，没开着时把它开起来（设计文档 5.9 第 9 项）。只有 Windows：扩展只在 Windows 上接。
// 读的是浏览器自己的 Secure Preferences / Preferences（JSON，只读），只看 jade 的扩展在不在、有没有停用。

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { EXTENSION_ID } from "./browser.ts";
import { programRoots } from "./find-browser.ts";

type Env = Record<string, string | undefined>;

export interface UserBrowser {
  /** 给人看的名字 */
  name: string;
  exe: string;
  /** 用户目录（User Data） */
  data: string;
  /** 个人资料的文件夹名：Default、Profile 3 */
  profile: string;
}

/** 名字、可执行文件（在 Program Files 或 LOCALAPPDATA 下）、用户目录（在 LOCALAPPDATA 下），按优先级 */
const BROWSERS = [
  ["Chrome", "Google\\Chrome\\Application\\chrome.exe", "Google\\Chrome\\User Data"],
  ["Edge", "Microsoft\\Edge\\Application\\msedge.exe", "Microsoft\\Edge\\User Data"],
  ["Brave", "BraveSoftware\\Brave-Browser\\Application\\brave.exe", "BraveSoftware\\Brave-Browser\\User Data"],
  ["Chromium", "Chromium\\Application\\chrome.exe", "Chromium\\User Data"],
] as const;

async function json(file: string): Promise<any> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** 这个个人资料里装着从 folder 加载的 jade 扩展，而且没停用（从别处加载的没有密钥，连不上） */
async function hasExtension(profileDir: string, folder: string): Promise<boolean> {
  const same = (p: unknown) => typeof p === "string" && path.resolve(p).toLowerCase() === path.resolve(folder).toLowerCase();
  // 加载已解压的扩展程序记在 Secure Preferences，有的版本记在 Preferences
  for (const f of ["Secure Preferences", "Preferences"]) {
    const e = (await json(path.join(profileDir, f)))?.extensions?.settings?.[EXTENSION_ID];
    if (!e || !same(e.path)) continue;
    const off = e.disable_reasons;
    if (e.state !== 0 && (Array.isArray(off) ? off.length === 0 : !off)) return true;
  }
  return false;
}

/**
 * 装了 jade 扩展（从 folder 加载）的浏览器：几个都装了时，先正开着的，再按 BROWSERS 的先后；同一个浏览器里先上次用的个人资料
 */
export async function findUserBrowser(folder: string, env: Env = process.env): Promise<UserBrowser | undefined> {
  const local = env.LOCALAPPDATA;
  if (!local) return undefined;
  const found: UserBrowser[] = [];
  for (const [name, program, dir] of BROWSERS) {
    const data = path.join(local, dir);
    const exe = programRoots(env).map((r) => path.join(r, program)).find((p) => existsSync(p));
    if (!exe || !existsSync(data)) continue;
    const last = (await json(path.join(data, "Local State")))?.profile?.last_used;
    const profiles = (await readdir(data).catch(() => [])).filter((p) => p === "Default" || /^Profile \d+$/.test(p));
    profiles.sort((a, b) => Number(b === last) - Number(a === last));
    for (const profile of profiles) {
      if (!(await hasExtension(path.join(data, profile), folder))) continue;
      found.push({ name, exe, data, profile });
      break;
    }
  }
  return found.find(isRunning) ?? found[0];
}

/** 浏览器开着：User Data 里的 lockfile 只在开着的时候有（Windows） */
export const isRunning = (b: UserBrowser): boolean => existsSync(path.join(b.data, "lockfile"));

/** 用装了扩展的那个个人资料开浏览器。和用户自己点图标一样：jade 退出后它还开着 */
export function openUserBrowser(b: UserBrowser): void {
  const p = spawn(b.exe, [`--profile-directory=${b.profile}`], { detached: true, stdio: "ignore" });
  p.on("error", () => {});
  p.unref();
}
