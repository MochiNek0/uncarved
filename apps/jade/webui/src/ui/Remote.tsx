// 设置里的"远程"页（docs/design/remote.md 第 4 节），只在运行 jade 的电脑上有：局域网直连（默认的办法）、
// 经 Tailscale、添加设备、批准申请、撤销

import { createMemo, createSignal, For, type JSX, onCleanup, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { intlLocale, messages } from "../i18n.ts";
import { qr } from "../qr.ts";
import { visible } from "../prefs.ts";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Toggle } from "./Settings.tsx";

const m = messages(
  {
    title: "Remote",
    intro: "Use Jade on this computer from your phone or another computer. The computer has to stay awake.",
    lan: "Local network",
    lanHint: "Devices on the same Wi-Fi or router connect directly. Nothing to install on them.",
    lanWarn: "This connection is not encrypted: others on the network could read it and take over a paired device's access. Turn it on only at home, not on office or public networks. It turns itself off when this computer joins another network.",
    lanFirewall: "If the other device cannot open the address, allow Node.js on private networks in this computer's firewall.",
    lanNetwork: "This computer is on another network than when this was turned on, so it is off here. If you trust this network, turn it on again.",
    lanNone: "This computer is not in a local network right now.",
    lanFailed: (why: string) => `Could not start: ${why}`,
    lanAgain: "Turn on here",
    card: "Network adapter",
    away: "From anywhere (Tailscale)",
    awayHint: "Encrypted, and also works away from home. Tailscale has to be installed on both devices. Voice input works only this way.",
    how: "How to turn it on",
    step1: "Install Tailscale on both devices and sign in to the same account. Then run this on this computer:",
    step2: "It prints an https address. Put it into config.json in the Jade home folder:",
    step3: "Quit and start Jade again.",
    problem: (why: string) => `Remote access is off: ${why}`,
    portTaken: (port: number) => `Remote access is off: another program (perhaps another Jade) had the configured port when Jade started, so this one is on port ${port}. Close the other one, then start Jade again.`,
    address: "Address",
    addDevice: "Add a device",
    addHint: "Scan with the phone's camera, or open the link on the other device. It works once, for 5 minutes.",
    another: "New code",
    done: "Done",
    copy: "Copy link",
    copied: "Copied",
    orAsk: "On a device without a camera, open the address and choose “Ask to pair”. Its request shows up here.",
    requests: "Asking to pair",
    requestsHint: "Approve only a device you hold, and only if it shows the same code.",
    approve: "Approve",
    decline: "Decline",
    devices: "Devices",
    devicesHint: "A paired device can do what you can do in Jade: read and change files, run commands, change the permission mode.",
    none: "No devices are paired yet.",
    online: "Connected",
    lastSeen: (when: string) => `Last used ${when}`,
    paired: (when: string) => `Paired ${when}`,
    revoke: "Remove",
  },
  {
    title: "远程",
    intro: "用手机或另一台电脑使用这台电脑上的 Jade。这台电脑不能睡眠。",
    lan: "局域网",
    lanHint: "同一个 Wi-Fi 或路由器下的设备直接连，对方不用装任何东西。",
    lanWarn: "这种连接不加密：同一网络里的人可能看到内容，并冒用已配对设备的权限。只在自己家里开，不要在公司或公共网络开。电脑换到别的网络时会自动停用。",
    lanFirewall: "对方打不开网址时，在这台电脑的防火墙里允许 Node.js 使用专用网络。",
    lanNetwork: "电脑现在的网络和开启时不一样，所以在这里没有开。信任这个网络的话，可以重新开启。",
    lanNone: "这台电脑现在不在局域网里。",
    lanFailed: (why) => `开不起来：${why}`,
    lanAgain: "在这里开启",
    card: "网卡",
    away: "在外面也能用（Tailscale）",
    awayHint: "加密，不在家也能连。两台设备都要装 Tailscale。语音输入只有这种方式能用。",
    how: "怎么开启",
    step1: "两台设备都装上 Tailscale，登录同一个账号。然后在这台电脑上运行：",
    step2: "它会打印一个 https 网址。把它写进 Jade 主目录的 config.json：",
    step3: "退出 Jade，再打开。",
    problem: (why) => `远程没有开：${why}`,
    portTaken: (port) => `远程没有开：Jade 启动时，配置的端口被别的程序（可能是另一个 Jade）占着，所以这个用了端口 ${port}。关掉另一个程序，再重新打开 Jade。`,
    address: "网址",
    addDevice: "添加设备",
    addHint: "用手机相机扫描，或者在另一台设备上打开链接。只能用一次，5 分钟内有效。",
    another: "换一个码",
    done: "完成",
    copy: "复制链接",
    copied: "已复制",
    orAsk: "不方便扫码的设备，直接打开网址，点“申请配对”，申请会显示在这里。",
    requests: "申请配对",
    requestsHint: "只批准你手上的设备，而且它显示的短码要和这里一样。",
    approve: "批准",
    decline: "拒绝",
    devices: "设备",
    devicesHint: "配对的设备能做你在 Jade 里能做的事：读写文件、运行命令、改权限模式。",
    none: "还没有配对的设备。",
    online: "已连接",
    lastSeen: (when) => `上次使用：${when}`,
    paired: (when) => `配对于 ${when}`,
    revoke: "移除",
  },
);
export const remoteTitle = () => m().title;

export interface RemoteStatus {
  port: number;
  /** 听着配置的端口；没有时两种办法都不开 */
  portOk: boolean;
  /** 经反向代理（Tailscale）的那种开着没有 */
  up: boolean;
  origin?: string;
  problem?: string;
  /** origin 有就是开着；problem：port、network（换了网络）、none（不在局域网里），或者系统报的错 */
  lan?: { on: boolean; origin?: string; iface?: string; problem?: string; choices: { iface: string; address: string }[] };
  devices: { id: string; name: string; pairedAt: number; lastSeen: number; online: boolean; lan?: boolean }[];
  /** 现在还能用的一次性码什么时候过期；用掉了、作废了就没有 */
  codeExpires?: number;
  requests: { id: string; name: string; short: string; expiresAt: number; lan?: boolean }[];
}
export interface RemoteHost {
  status(): Promise<RemoteStatus>;
  setLan(on: boolean, iface?: string): Promise<RemoteStatus>;
  newCode(lan: boolean): Promise<{ url: string; expiresAt: number }>;
  cancelCode(): Promise<void>;
  decide(id: string, approve: boolean): Promise<void>;
  revoke(id: string): Promise<void>;
}

const POLL_MS = 2_000;
const when = (at: number) => new Date(at).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

/** 选网卡的按钮上写的 */
const cardText = (c?: { iface: string; address: string }) => c && `${c.iface} · ${c.address}`;

function Qr(props: { text: string }) {
  const grid = createMemo(() => {
    try {
      return qr(props.text);
    } catch {
      // 网址太长，画不下：还能复制链接
      return [];
    }
  });
  // 四周留 4 格空白；不管什么主题都是白底黑格，相机才认得准
  const size = () => grid().length + 8;
  const path = () =>
    grid()
      .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : "")))
      .join("");
  return (
    <Show when={grid().length}>
      <svg class="remote-qr" viewBox={`0 0 ${size()} ${size()}`} shape-rendering="crispEdges" role="img" aria-label={m().addDevice}>
        <rect width="100%" height="100%" fill="#fff" />
        <path d={path()} fill="#000" />
      </svg>
    </Show>
  );
}

export function RemotePage(props: { host: RemoteHost; toast: (message: string) => void }) {
  const [box, setBox] = createStore<{ st?: RemoteStatus }>({});
  const st = () => box.st;
  // 只改变了的：每次都换成新的话，两秒一次把各行、下拉框重画一遍，正要点的按钮就没了
  const setSt = (next: RemoteStatus) => setBox("st", reconcile(next, { key: "id" }));
  const [code, setCode] = createSignal<{ url: string; lan: boolean; expiresAt: number }>();
  const [busy, setBusy] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let gone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = (e: unknown) => props.toast(e instanceof Error ? e.message : String(e));
  /** 自己改过几次：改之前问的，回来晚了不算数 */
  let changes = 0;

  const refresh = async () => {
    const mine = changes;
    const next = await props.host.status().catch(() => undefined);
    if (gone || !next || mine !== changes) return;
    setSt(next);
    const c = code();
    // 用掉了、过期了、在别的窗口里换了：码收起来
    if (c && next.codeExpires !== c.expiresAt) setCode(undefined);
  };
  const loop = async () => {
    // 切到后台时不问
    if (visible()) await refresh();
    if (!gone) timer = setTimeout(() => void loop(), POLL_MS);
  };
  void loop();
  onCleanup(() => {
    gone = true;
    clearTimeout(timer);
    // 离开这一页：屏幕上的码不再有用
    if (code()) void props.host.cancelCode().catch(() => {});
  });

  const [adding, setAdding] = createSignal(false);
  const add = async (lan: boolean) => {
    if (adding()) return;
    setAdding(true);
    try {
      const { url, expiresAt } = await props.host.newCode(lan);
      // 等的时候离开了这一页：没人看得到它
      if (gone) return void props.host.cancelCode().catch(() => {});
      changes++;
      setCopied(false);
      setCode({ url, lan, expiresAt });
    } catch (e) {
      failed(e);
    } finally {
      setAdding(false);
    }
  };
  const hide = () => {
    setCode(undefined);
    void props.host.cancelCode().catch(() => {});
  };
  const setLan = async (on: boolean, iface?: string) => {
    setBusy(true);
    if (code()?.lan) hide();
    try {
      const next = await props.host.setLan(on, iface);
      changes++;
      if (!gone) setSt(next);
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  };
  const act = (p: Promise<void>) => void p.catch(failed).then(refresh);
  const copy = () => void navigator.clipboard?.writeText(code()!.url).then(() => setCopied(true), failed);
  const config = () => `"jade/webui": { "remoteOrigin": "https://…ts.net" }`;

  const Problem = (p: { children: JSX.Element }) => (
    <div class="form-error remote-problem">
      <I.error size={14} /> <span>{p.children}</span>
    </div>
  );
  /** 网址、"添加设备"，点了以后下面是二维码 */
  const Address = (p: { origin: string; lan: boolean }) => (
    <>
      <div class="set-item">
        <div class="set-row-text">
          <div class="set-row-title">{m().address}</div>
          <div class="set-row-hint remote-url">{p.origin}</div>
        </div>
        <button class="small" disabled={adding()} onClick={() => void add(p.lan)}>
          {code()?.lan === p.lan ? m().another : m().addDevice}
        </button>
      </div>
      <Show when={code()?.lan === p.lan ? code() : undefined}>
        {(c) => (
          <div class="remote-add">
            <Qr text={c().url} />
            <div>
              <p>{m().addHint}</p>
              <p class="t-dim">{m().orAsk}</p>
              <div class="remote-actions">
                <button class="small" onClick={copy}>
                  {copied() ? m().copied : m().copy}
                </button>
                <button class="small" onClick={hide}>
                  {m().done}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>
    </>
  );
  const Lan = (p: { lan: NonNullable<RemoteStatus["lan"]> }) => (
    <section class="set-section">
      <div class="list-card">
        <div class="set-item">
          <div class="set-row-text">
            <div class="set-row-title">{m().lan}</div>
            <div class="set-row-hint">{m().lanHint}</div>
          </div>
          <Toggle checked={p.lan.on} disabled={busy()} label={m().lan} onChange={(v) => void setLan(v)} />
        </div>
        <Show when={p.lan.on}>
          <Show when={p.lan.problem && p.lan.problem !== "port"}>
            <div class="set-item">
              <div class="set-row-text t-dim">{p.lan.problem === "network" ? m().lanNetwork : p.lan.problem === "none" ? m().lanNone : m().lanFailed(p.lan.problem!)}</div>
              <Show when={p.lan.problem === "network"}>
                <button class="small" disabled={busy()} onClick={() => void setLan(true)}>
                  {m().lanAgain}
                </button>
              </Show>
            </div>
          </Show>
          <Show when={p.lan.origin}>
            {(origin) => (
              <>
                <Show when={p.lan.choices.length > 1}>
                  <div class="set-item">
                    <div class="set-row-title">{m().card}</div>
                    <Menu
                      class="select-menu"
                      align="right"
                      title={m().card}
                      disabled={busy()}
                      button={
                        <>
                          <span class="label">{cardText(p.lan.choices.find((c) => c.iface === p.lan.iface)) ?? p.lan.iface}</span>
                          <I.menu size={13} />
                        </>
                      }
                    >
                      {(close) => (
                        <div class="menu-list">
                          <For each={p.lan.choices}>
                            {(c) => (
                              <button class={`menu-item ${c.iface === p.lan.iface ? "on" : ""}`} onClick={() => (close(), c.iface !== p.lan.iface && void setLan(true, c.iface))}>
                                <span class="check">
                                  <Show when={c.iface === p.lan.iface}>
                                    <I.done />
                                  </Show>
                                </span>
                                <span class="menu-text">
                                  <span>{c.iface}</span>
                                  <span class="hint">{c.address}</span>
                                </span>
                              </button>
                            )}
                          </For>
                        </div>
                      )}
                    </Menu>
                  </div>
                </Show>
                <Address origin={origin()} lan={true} />
              </>
            )}
          </Show>
        </Show>
      </div>
      <p class="set-row-hint remote-note">{m().lanWarn}</p>
      <Show when={p.lan.origin}>
        <p class="set-row-hint remote-note">{m().lanFirewall}</p>
      </Show>
    </section>
  );

  return (
    <>
      <h2>{m().title}</h2>
      <p class="t-dim remote-intro">{m().intro}</p>
      <Show when={st()}>
        {(s) => (
          <>
            <Show when={!s().portOk}>
              <Problem>{m().portTaken(s().port)}</Problem>
            </Show>
            <Show when={s().requests.length}>
              <section class="set-section">
                <div class="set-head">
                  <div>
                    <div class="set-title">{m().requests}</div>
                    <div class="set-row-hint">{m().requestsHint}</div>
                  </div>
                </div>
                <div class="list-card">
                  <For each={s().requests}>
                    {(r) => (
                      <div class="set-item">
                        <div class="set-row-text">
                          <div class="set-row-title">{r.name}</div>
                          <div class="remote-short">{r.short}</div>
                        </div>
                        <div class="remote-actions">
                          <button class="small" onClick={() => act(props.host.decide(r.id, false))}>
                            {m().decline}
                          </button>
                          <button class="small primary" onClick={() => act(props.host.decide(r.id, true))}>
                            {m().approve}
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </section>
            </Show>
            <Show when={s().lan}>{(lan) => <Lan lan={lan()} />}</Show>
            <section class="set-section">
              <div class="set-head">
                <div>
                  <div class="set-title">{m().away}</div>
                  <div class="set-row-hint">{m().awayHint}</div>
                </div>
              </div>
              <Show when={s().problem}>{(why) => <Problem>{m().problem(why())}</Problem>}</Show>
              <Show
                when={s().up && s().origin}
                fallback={
                  <Show when={!s().origin}>
                    <details class="remote-how">
                      <summary>{m().how}</summary>
                      <ol class="remote-steps">
                        <li>
                          {m().step1}
                          <pre>tailscale serve --bg {s().port}</pre>
                        </li>
                        <li>
                          {m().step2}
                          <pre>{config()}</pre>
                        </li>
                        <li>{m().step3}</li>
                      </ol>
                    </details>
                  </Show>
                }
              >
                {(origin) => (
                  <div class="list-card">
                    <Address origin={origin()} lan={false} />
                  </div>
                )}
              </Show>
            </section>
            <Show when={s().up || s().lan?.origin || s().devices.length}>
              <section class="set-section">
                <div class="set-head">
                  <div>
                    <div class="set-title">{m().devices}</div>
                    <div class="set-row-hint">{m().devicesHint}</div>
                  </div>
                </div>
                <div class="list-card">
                  <For each={s().devices} fallback={<div class="set-item t-dim">{m().none}</div>}>
                    {(d) => (
                      <div class="set-item">
                        <div class="set-row-text">
                          <div class="set-row-title">{d.name}</div>
                          <div class="set-row-hint">
                            {d.lan ? m().lan : "Tailscale"} · {d.online ? m().online : m().lastSeen(when(d.lastSeen))} · {m().paired(when(d.pairedAt))}
                          </div>
                        </div>
                        <button class="small" onClick={() => act(props.host.revoke(d.id))}>
                          {m().revoke}
                        </button>
                      </div>
                    )}
                  </For>
                </div>
              </section>
            </Show>
          </>
        )}
      </Show>
    </>
  );
}
