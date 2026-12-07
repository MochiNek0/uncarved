// 外壳的控制器：一个工作区（文件夹）一个 jade 进程（6a 只开一个，多工作区是 6b），状态在 Solid 的 store 里。
// jade 的通知经 store.ts 的 apply 落进状态；ui/select、ui/input 变成对话框，等用户回答。界面只调这里的方法。

import type { RpcHandler } from "@uncarved/jade-api/rpc";
import { createStore, produce } from "solid-js/store";
import { Connection, type Spawn } from "./jade.ts";
import { type CardBlock, type InitializeResult, type InputParams, type Item, type Opened, PROTOCOL, type SelectParams, type SessionSummary, type Text } from "./protocol.ts";
import { type AppState, apply, emptyApp, emptySession, putPage } from "./store.ts";

/** 打开会话、往上翻时一次取这么多项 */
const PAGE = 60;
/** 输入框变了多久之后告诉 jade（desktop.md 5.2：节流 200 ms） */
const DRAFT_MS = 200;

export type App = ReturnType<typeof createApp>;

export function createApp(spawn: Spawn, client = { name: "jade-desktop", version: "0.1.0" }) {
  const [state, setState] = createStore<AppState>(emptyApp());
  const update = (fn: (a: AppState) => void) => setState(produce(fn));
  let conn: Connection | undefined;
  /** 对话框的 key → 回答它 */
  const answers = new Map<number, (value?: string) => void>();
  let dialogKey = 0;
  let toastKey = 1_000_000;

  const toast = (message: string, level = "error") => update((a) => void a.toasts.push({ key: ++toastKey, message, level }));
  const failed = (e: unknown) => toast(e instanceof Error ? e.message : String(e));

  /** jade 发来的请求和通知 */
  const handle: RpcHandler = (method, params, signal) => {
    if (method === "ui/select" || method === "ui/input") {
      const p = params as SelectParams & InputParams;
      return new Promise((resolve) => {
        const key = ++dialogKey;
        const finish = (value?: string) => {
          if (!answers.delete(key)) return;
          update((a) => void (a.dialogs = a.dialogs.filter((d) => d.key !== key)));
          resolve(value === undefined ? {} : { value });
        };
        answers.set(key, finish);
        update((a) => void a.dialogs.push(method === "ui/select" ? { key, session: p.session, kind: "select", params: p } : { key, session: p.session, kind: "input", params: p }));
        // jade 撤回了（别处先回答了、这一轮被中止）：收起对话框
        signal.addEventListener("abort", () => finish(), { once: true });
      });
    }
    if (method === "copy") {
      void navigator.clipboard?.writeText((params as { text: string }).text).catch(() => {});
      return undefined;
    }
    update((a) => apply(a, method, params));
    // 一轮结束：侧栏的标题、顺序可能变了
    if (method === "item/add" && (params as { item: Item }).item.kind === "turn") void refreshList();
    return undefined;
  };

  const request = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    if (!conn) return Promise.reject(new Error("jade is not running"));
    return conn.request<T>(method, params);
  };

  async function refreshList() {
    if (!state.info?.services.sessions) return;
    try {
      const list = await request<SessionSummary[]>("session/list", { limit: 100 });
      setState("list", list);
    } catch {
      // 侧栏照旧
    }
  }

  /** 打开一个文件夹：起它的 jade、握手、列出会话 */
  async function openFolder(cwd: string) {
    conn?.close();
    conn = undefined;
    setState({ ...emptyApp(), cwd });
    let c: Connection;
    try {
      c = await Connection.start(spawn, cwd, handle);
    } catch (e) {
      setState("failure", e instanceof Error ? e.message : String(e));
      return;
    }
    conn = c;
    void c.exited.then(({ code, stderr }) => {
      if (conn !== c) return;
      conn = undefined;
      setState("failure", `jade exited${code === null ? "" : ` with code ${code}`}.${stderr ? `\n\n${stderr}` : ""}`);
    });
    try {
      const info = await request<InitializeResult>("initialize", { protocol: PROTOCOL, client });
      if (info.protocol !== PROTOCOL) {
        setState("failure", `This jade (${info.jade}) speaks protocol ${info.protocol}; this app speaks ${PROTOCOL}. Update ${info.protocol > PROTOCOL ? "the app" : "jade"}.`);
        return;
      }
      setState({ info, model: info.model, mode: info.mode });
    } catch (e) {
      setState("failure", e instanceof Error ? e.message : String(e));
      return;
    }
    await refreshList();
  }

  /** 插件清单变了（desktop.md 5.4）：问用户要不要接受 */
  async function adopt(opened: Opened) {
    if (!opened.held) return;
    if (opened.held.resolution === "abort") {
      toast(`The plugins changed since this session was last used, and it cannot continue with them.`);
      return;
    }
    const value = await localSelect({
      session: opened.session,
      title: "The plugins changed since this session was last used. Continue with the current plugins?",
      options: [
        { label: "Continue", value: "yes" },
        { label: "Not now", value: "no" },
      ],
    });
    await request("session/plugins", { session: opened.session, approved: value === "yes" }).catch(failed);
  }

  /** 外壳自己要问的（不是 jade 发来的），用同一种对话框 */
  function localSelect(params: SelectParams): Promise<string | undefined> {
    return new Promise((resolve) => {
      const key = ++dialogKey;
      answers.set(key, (value) => {
        answers.delete(key);
        update((a) => void (a.dialogs = a.dialogs.filter((d) => d.key !== key)));
        resolve(value);
      });
      update((a) => void a.dialogs.push({ key, session: params.session, kind: "select", params }));
    });
  }

  async function newSession(): Promise<string | undefined> {
    try {
      const opened = await request<Opened>("session/open");
      update((a) => {
        a.sessions[opened.session] = emptySession(opened.session, opened.title);
        a.current = opened.session;
      });
      return opened.session;
    } catch (e) {
      failed(e);
      return undefined;
    }
  }

  /** 侧栏点一个会话：开着的切过去，没开的恢复它 */
  async function openSession(id: string) {
    if (state.sessions[id]) {
      setState("current", id);
      return;
    }
    try {
      const opened = await request<Opened>("session/open", { resume: id });
      update((a) => {
        a.sessions[opened.session] = emptySession(opened.session, opened.title ?? state.list.find((x) => x.id === id)?.title);
        a.current = opened.session;
      });
      await loadItems(opened.session, false);
      await adopt(opened);
    } catch (e) {
      failed(e);
    }
  }

  async function closeSession(id: string) {
    update((a) => {
      delete a.sessions[id];
      if (a.current === id) a.current = undefined;
    });
    await request("session/close", { session: id }).catch(() => {});
  }

  /** 取一页对话：打开时最近的一页，older 时更早的一页 */
  async function loadItems(id: string, older: boolean) {
    const s = state.sessions[id];
    if (!s) return;
    const first = s.items.find((i) => "seq" in i) as { seq: number } | undefined;
    const before = older && first ? first.seq : undefined;
    const page = await request<{ items: Item[]; more: boolean }>("session/items", { session: id, limit: PAGE, ...(before !== undefined ? { before } : {}) });
    update((a) => {
      const t = a.sessions[id];
      if (t) putPage(t, page.items, page.more, older);
    });
  }

  /** 发一条消息；还没有会话时先开一个 */
  async function submit(text: string) {
    const id = state.current ?? (await newSession());
    if (!id) return;
    try {
      await request("session/submit", { session: id, text });
    } catch (e) {
      failed(e);
    }
  }

  const abort = (id: string) => void request("session/abort", { session: id }).catch(failed);
  const unqueue = (id: string) => void request("session/unqueue", { session: id }).catch(failed);

  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  /** 输入框变了：节流后告诉 jade（插件的 Draft.text() 读这份） */
  function draftChanged(id: string, text: string) {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => conn?.notify("draft/changed", { session: id, text }), DRAFT_MS);
  }

  /** 展开一项：取它的完整内容 */
  async function details(id: string, itemId: string) {
    if (state.sessions[id]?.details[itemId]) return;
    try {
      const found = await request<{ details?: Text; card?: CardBlock[] }>("item/details", { session: id, id: itemId });
      update((a) => {
        const s = a.sessions[id];
        if (s) s.details[itemId] = found;
      });
    } catch (e) {
      failed(e);
    }
  }

  const answer = (key: number, value?: string) => answers.get(key)?.(value);
  const dismiss = (key: number) => update((a) => void (a.toasts = a.toasts.filter((t) => t.key !== key)));

  /** 窗口关之前：让 jade 关好会话 */
  const shutdown = () => {
    conn?.close();
    conn = undefined;
  };

  return { state, openFolder, newSession, openSession, closeSession, loadItems, submit, abort, unqueue, draftChanged, details, answer, dismiss, shutdown, refreshList };
}
