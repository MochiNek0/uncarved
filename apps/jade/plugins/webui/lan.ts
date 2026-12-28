// 局域网直连（docs/design/remote.md 4.5）：这台电脑在哪些局域网里，听哪个地址

import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

export interface LanChoice {
  /** 网卡的名字，例如 "WLAN"、"en0" */
  iface: string;
  address: string;
}
/** 记在 state/web.json 里的开关。net 是打开时所在的网段：换到别的网络不自动对它开放 */
export interface LanSetting {
  on: boolean;
  iface?: string;
  net?: string;
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
/** 虚拟机、容器、VPN 的网卡：手机到不了它们 */
const VIRTUAL = /vethernet|hyper-v|wsl|vmware|virtualbox|vbox|docker|^br-|^veth|virbr|^bridge|tailscale|zerotier|^utun|tun\d*$|^tap|vpn|^wg|loopback/i;

export const netOf = (address: string) => address.split(".").slice(0, 3).join(".");

type Interfaces = Record<string, { address: string; family: string | number; internal: boolean }[] | undefined>;

/** 能用的地址；routed 是上网走的那个，排在最前 */
export function pickLan(all: Interfaces, routed?: string): LanChoice[] {
  const out: LanChoice[] = [];
  for (const [iface, list] of Object.entries(all)) {
    if (VIRTUAL.test(iface)) continue;
    for (const a of list ?? []) if (!a.internal && (a.family === "IPv4" || a.family === 4) && PRIVATE.test(a.address)) out.push({ iface, address: a.address });
  }
  return out.sort((a, b) => Number(b.address === routed) - Number(a.address === routed));
}

/** 查路由最多等这么久：查不出来只是不知道哪个该排在前面 */
const ROUTE_MS = 1000;

/** 上网走哪个地址：UDP 的 connect 只查路由，不发包（192.0.2.1 是文档专用的地址） */
function routedAddress(): Promise<string | undefined> {
  return new Promise((done) => {
    const s = createSocket("udp4");
    const finish = (address?: string) => {
      clearTimeout(timer);
      try {
        s.close();
      } catch {}
      done(address);
    };
    const timer = setTimeout(finish, ROUTE_MS);
    s.once("error", () => finish());
    s.connect(53, "192.0.2.1", () => finish(s.address().address));
  });
}

export const lanChoices = async (): Promise<LanChoice[]> => pickLan(networkInterfaces() as Interfaces, await routedAddress());
