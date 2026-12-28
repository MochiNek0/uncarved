// 能从远程用 jade 的设备（docs/design/remote.md 4.2）。两种配对：
// - 电脑上给一个一次性的码（二维码、网址），新设备拿它换令牌；
// - 新设备自己生成令牌来申请，电脑上核对短码后批准。短码只给人看，换不了令牌。
// $JADE_HOME/state/devices.json 里只有令牌的 SHA-256，读到这个文件也连不上。

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const CODE_MS = 5 * 60_000;
const REQUEST_MS = 5 * 60_000;
/** 错这么多次，现在的码作废 */
const MAX_WRONG = 10;
const MAX_REQUESTS = 32;
/** 最近使用时间隔这么久才写一次 */
const SEEN_MS = 10 * 60_000;
/** 短码不用容易看错的字：0 O 1 I L */
const SHORT = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/** 设备自己生成的令牌：256 位，十六进制 */
const TOKEN = /^[a-f0-9]{64}$/;

export interface Device {
  id: string;
  name: string;
  pairedAt: number;
  lastSeen: number;
  /** 在局域网里配对的：那里不加密，令牌可能被截到，所以只在局域网的地址上有效；反过来也一样 */
  lan?: boolean;
}
interface Stored extends Device {
  hash: string;
}
export interface PairRequest {
  id: string;
  name: string;
  /** 新设备上也显示它，用户核对两边一样 */
  short: string;
  expiresAt: number;
  lan?: boolean;
}
type Pending = PairRequest & { hash: string; denied?: boolean };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => {
  // 比字节数：devices.json 里的可能被改坏了，不是 ASCII
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
/** 别人起的名字：去掉控制字符和改变书写方向的字符，不能伪装成别的样子 */
const cleanName = (v: unknown) =>
  (typeof v === "string" ? v : "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64) || "?";

export class Devices {
  readonly #file: string;
  readonly #now: () => number;
  #list: Stored[] = [];
  #stamp = "";
  #code: { hash: string; expiresAt: number; wrong: number; lan: boolean } | undefined;
  readonly #pending = new Map<string, Pending>();

  constructor(home: string, now: () => number = Date.now) {
    this.#file = path.join(home, "state", "devices.json");
    this.#now = now;
  }

  /**
   * 别的 jade --web 可能改过文件（撤销了设备）：变了就重读。
   * 一时读不了（Windows 上被杀毒、备份软件占着）时返回原因，手里的列表照旧，下次再读
   */
  #load(): unknown {
    let stamp: string;
    let text: string;
    try {
      const s = statSync(this.#file, { bigint: true });
      stamp = `${s.mtimeNs}:${s.size}:${s.ino}`;
      if (stamp === this.#stamp) return undefined;
      text = readFileSync(this.#file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return e;
      this.#list = [];
      this.#stamp = "";
      return undefined;
    }
    let devices: unknown;
    try {
      devices = (JSON.parse(text) as { devices?: unknown } | null)?.devices;
    } catch {
      // 内容坏了：谁都不认
    }
    this.#list = (Array.isArray(devices) ? devices : []).filter(
      (d): d is Stored => !!d && typeof d.id === "string" && typeof d.name === "string" && typeof d.hash === "string" && typeof d.pairedAt === "number" && typeof d.lastSeen === "number",
    );
    this.#stamp = stamp;
    return undefined;
  }

  /** 要改列表之前：读不了就抛错，不然写回去的会少了文件里别的设备 */
  #loadToChange(): void {
    const why = this.#load();
    if (why) throw why;
  }

  /** 写成了才换掉手里的列表：没写成的不能看着像改了 */
  #save(list: Stored[]): void {
    mkdirSync(path.dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ devices: list }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.#file);
    this.#list = list;
    this.#stamp = "";
  }

  #add(name: string, hash: string, lan: boolean): Device {
    this.#loadToChange();
    const at = this.#now();
    const d: Stored = { id: randomBytes(8).toString("hex"), name, hash, pairedAt: at, lastSeen: at, ...(lan ? { lan } : {}) };
    this.#save([...this.#list, d]);
    return d;
  }

  list(): Device[] {
    this.#load();
    return this.#list.map(({ hash: _hash, ...d }) => d);
  }

  /** 这个令牌是哪个设备的；lan：从局域网的地址来的 */
  check(token: string | undefined, lan = false): Device | undefined {
    if (!token || !TOKEN.test(token)) return undefined;
    const unread = this.#load();
    const hash = sha(token);
    const d = this.#list.find((x) => (x.lan === true) === lan && same(x.hash, hash));
    if (d && !unread && this.#now() - d.lastSeen > SEEN_MS) {
      d.lastSeen = this.#now();
      try {
        this.#save(this.#list);
      } catch {
        // 只是最近使用时间：下次再写
      }
    }
    return d;
  }

  /** 这个设备已经不在列表里了（可能是别的 jade --web 撤销的）；一时读不了时不算 */
  gone(id: string): boolean {
    return !this.#load() && !this.#list.some((d) => d.id === id);
  }

  revoke(id: string): boolean {
    this.#loadToChange();
    const left = this.#list.filter((d) => d.id !== id);
    if (left.length === this.#list.length) return false;
    this.#save(left);
    return true;
  }

  /** 换一个新的一次性码，之前的作废。lan：给局域网的地址用的，那里不加密，码可能被截到，只能在那里换令牌；反过来也一样 */
  newCode(lan = false): { code: string; expiresAt: number } {
    const code = randomBytes(16).toString("hex");
    const expiresAt = this.#now() + CODE_MS;
    this.#code = { hash: sha(code), expiresAt, wrong: 0, lan };
    return { code, expiresAt };
  }

  cancelCode(): void {
    this.#code = undefined;
  }

  /** 现在还能用的码什么时候过期；用掉了、作废了、没有时 undefined */
  codeExpires(): number | undefined {
    return this.#code && this.#code.expiresAt > this.#now() ? this.#code.expiresAt : undefined;
  }

  /** 用码换令牌；码不对、过期、用过时 undefined */
  claim(code: unknown, name: unknown, lan = false): string | undefined {
    const c = this.#code;
    if (!c || c.expiresAt <= this.#now()) {
      this.#code = undefined;
      return undefined;
    }
    if (typeof code !== "string" || c.lan !== lan || !same(sha(code), c.hash)) {
      if (++c.wrong >= MAX_WRONG) this.#code = undefined;
      return undefined;
    }
    const token = randomBytes(32).toString("hex");
    this.#add(cleanName(name), sha(token), lan);
    // 记下了才作废：没写成时能用同一个码再试
    this.#code = undefined;
    return token;
  }

  #prune(): void {
    for (const [id, r] of this.#pending) if (r.expiresAt <= this.#now()) this.#pending.delete(id);
  }

  /** 新设备带着自己生成的令牌来申请；太多了、令牌不像样时 undefined */
  request(token: unknown, name: unknown, lan = false): { short: string; expiresAt: number } | undefined {
    if (typeof token !== "string" || !TOKEN.test(token)) return undefined;
    this.#prune();
    const hash = sha(token);
    const all = [...this.#pending.values()];
    // 拒绝了的还留着（对方要问得到结果），不占名额
    if (this.check(token, lan) || all.some((r) => same(r.hash, hash)) || all.filter((r) => !r.denied).length >= MAX_REQUESTS) return undefined;
    const taken = new Set(all.map((r) => r.short));
    let short: string;
    do short = Array.from({ length: 6 }, () => SHORT[randomInt(SHORT.length)]).join("");
    while (taken.has(short));
    const r: Pending = { id: randomBytes(8).toString("hex"), name: cleanName(name), short, expiresAt: this.#now() + REQUEST_MS, hash, ...(lan ? { lan } : {}) };
    this.#pending.set(r.id, r);
    return { short, expiresAt: r.expiresAt };
  }

  /** 申请的结果；gone 是过期了或没有这个申请 */
  outcome(token: unknown, lan = false): "approved" | "denied" | "pending" | "gone" {
    if (typeof token !== "string" || !TOKEN.test(token)) return "gone";
    if (this.check(token, lan)) return "approved";
    this.#prune();
    const hash = sha(token);
    const r = [...this.#pending.values()].find((x) => same(x.hash, hash));
    return r ? (r.denied ? "denied" : "pending") : "gone";
  }

  requests(): PairRequest[] {
    this.#prune();
    return [...this.#pending.values()].filter((r) => !r.denied).map(({ hash: _hash, denied: _denied, ...r }) => r);
  }

  decide(id: string, approve: boolean): boolean {
    this.#prune();
    const r = this.#pending.get(id);
    if (!r || r.denied) return false;
    if (approve) {
      this.#add(r.name, r.hash, r.lan === true);
      this.#pending.delete(id);
    } else r.denied = true;
    return true;
  }
}

/** 配置 remoteOrigin：只收 https 的一个来源，不带路径；本机的地址不算远程 */
export function parseRemoteOrigin(v: unknown): { origin: string } | { error: string } | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const bad = { error: 'remoteOrigin must be one https origin, like "https://pc.tail1234.ts.net"' };
  if (typeof v !== "string") return bad;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return bad;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !/^[a-z0-9.-]+$/.test(url.hostname)) return bad;
  if (url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.hostname.startsWith("127.")) return bad;
  return { origin: url.origin };
}
