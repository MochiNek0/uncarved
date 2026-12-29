// 请求模型用的 fetch：去掉运行时自带的时限，多久没数据算卡住只由 provider 的空闲计时（idleTimeout）管。
//
// Node 的 fetch（undici）等响应头、两段数据之间各最多 5 分钟，Bun 的也是 5 分钟没动静就断：
// 思考时几分钟不发数据的模型、处理长提示词的本地模型会被断开，把 idleTimeout 设得更长也没有用。

/** undici 放全局 dispatcher 的地方。新版本两个都有，2 是原样的，1 可能是给旧版本用的包装 */
const KEYS = [Symbol.for("undici.globalDispatcher.2"), Symbol.for("undici.globalDispatcher.1")];
/** 只照着这两种建：Node 自己用的，不给参数也能建。别的（用户的插件换上的）不动 */
const KNOWN = new Set(["Agent", "EnvHttpProxyAgent"]);

type Dispatcher = { constructor: { name: string; new (opts: object): Dispatcher } };

const current = () => KEYS.map((k) => (globalThis as Record<symbol, unknown>)[k] as Dispatcher | undefined).find((d) => d !== undefined);

/** 上次照着哪个全局的 dispatcher 建的；一直用同一个，连接才能复用 */
let made: { from: Dispatcher; unlimited: Dispatcher | undefined } | undefined;

/** 和 Node 现在用的同一种（开了代理时是读代理变量的那种）、不设时限的 dispatcher */
async function unlimited(): Promise<Dispatcher | undefined> {
  // 第一次用 fetch 时 Node 才加载 undici、放好全局的
  if (!current()) await fetch("data:,");
  const from = current();
  if (!from) return undefined;
  if (made?.from !== from) {
    const Kind = from.constructor;
    let unlimited: Dispatcher | undefined;
    try {
      if (KNOWN.has(Kind.name)) unlimited = new Kind({ headersTimeout: 0, bodyTimeout: 0 });
    } catch {
      // 同名、但不能这样建的（用户的插件换上的）：用普通的 fetch，不能让模型请求全都失败
    }
    made = { from, unlimited };
  }
  return made.unlimited;
}

/** 没有自带时限的 fetch。连接（建立 TCP、TLS）的时限不变 */
export const modelFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (process.versions.bun) return fetch(input, { ...init, timeout: false } as RequestInit);
  const dispatcher = await unlimited();
  return fetch(input, dispatcher ? ({ ...init, dispatcher } as RequestInit) : init);
}) as typeof fetch;
