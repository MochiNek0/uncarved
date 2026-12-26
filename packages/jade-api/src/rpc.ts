// JSON-RPC 2.0，一行一条。按 LF 切分，不用 readline：它会在 U+2028/2029 处切开。
// 双向：两边都可以发请求。传输（子进程的管道、stdio）由调用方接上。
// 核心和进程外插件之间（jade.md 第 6 节）、桌面版的外壳和 jade --desktop 之间（desktop.md）用的都是这一份。

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * 收到的请求或通知的处理函数。signal 在对方发来 $/cancel 或连接关闭时中止。
 * 抛出的错误带着整数 code（例如 RpcFailure）时用它作为错误码，否则是 -32000
 */
export type RpcHandler = (method: string, params: unknown, signal: AbortSignal) => unknown;

export interface RpcOptions {
  /** 对方发来 $/cancel 时，交给处理函数的 signal 的中止原因里的说法，例如 "cancelled by the plugin" */
  cancelled?: string;
}

/** 处理函数抛出它，对方收到的错误就带着这个错误码 */
export class RpcFailure extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcFailure";
    this.code = code;
    this.data = data;
  }
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: unknown): void;
}

export class Rpc {
  readonly #write: (line: string) => void;
  readonly #handle: RpcHandler;
  readonly #cancelled: string;
  readonly #pending = new Map<number, Pending>();
  readonly #incoming = new Map<number | string, AbortController>();
  /** 正在处理的请求和通知，连接关闭时全部中止 */
  readonly #serving = new Set<AbortController>();
  #next = 1;
  /** 还没收完的一行：分块存着，收到换行时才拼起来（一条大消息分成很多小块到达时不反复复制前面的部分） */
  #parts: string[] = [];
  #closed: Error | undefined;
  /** 对方发来的不是协议消息的行 */
  onGarbage: ((line: string) => void) | undefined;

  constructor(write: (line: string) => void, handle: RpcHandler, options: RpcOptions = {}) {
    this.#write = write;
    this.#handle = handle;
    this.#cancelled = options.cancelled ?? "cancelled by the other side";
  }

  /** 喂进对方发来的文本（已按 UTF-8 解码） */
  feed(chunk: string): void {
    // 只在新来的这块里找换行：之前的块里一定没有
    if (this.#closed) return;
    let start = 0;
    for (let i = chunk.indexOf("\n"); i !== -1; i = chunk.indexOf("\n", start)) {
      let line = chunk.slice(start, i);
      start = i + 1;
      if (this.#parts.length > 0) {
        this.#parts.push(line);
        line = this.#parts.join("");
        this.#parts = [];
      }
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) this.#receive(line);
      // 处理这一行时连接关了：同一块里剩下的不再处理
      if (this.#closed) return;
    }
    if (start < chunk.length) this.#parts.push(start === 0 ? chunk : chunk.slice(start));
  }

  /** 发请求；signal 中止时发 $/cancel，并以 signal.reason 拒绝 */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed) return Promise.reject(this.#closed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = this.#next++;
    let line: string;
    try {
      line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    } catch (e) {
      // 参数不能序列化：只有这次调用失败，不断开连接
      return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.#pending.delete(id)) return;
        this.#send({ jsonrpc: "2.0", method: "$/cancel", params: { id } });
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const done = () => signal?.removeEventListener("abort", onAbort);
      this.#pending.set(id, {
        resolve: (v) => {
          done();
          resolve(v);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      this.#sendLine(line);
    });
  }

  /** 参数不能序列化时抛出，连接不受影响 */
  notify(method: string, params: unknown): void {
    if (!this.#closed) this.#send({ jsonrpc: "2.0", method, params });
  }

  /** 连接断了：在途的请求全部以 reason 拒绝，对方的请求全部中止 */
  close(reason: Error): void {
    if (this.#closed) return;
    this.#closed = reason;
    for (const p of this.#pending.values()) p.reject(reason);
    this.#pending.clear();
    for (const c of this.#serving) c.abort(reason);
    this.#serving.clear();
    this.#incoming.clear();
  }

  #send(msg: object): void {
    this.#sendLine(JSON.stringify(msg));
  }

  /** 写失败说明连接断了 */
  #sendLine(line: string): void {
    if (this.#closed) return;
    try {
      this.#write(`${line}\n`);
    } catch (e) {
      this.close(e instanceof Error ? e : new Error(String(e)));
    }
  }

  #receive(line: string): void {
    let msg: { id?: number | string | null; method?: unknown; params?: unknown; result?: unknown; error?: RpcError };
    try {
      msg = JSON.parse(line);
    } catch {
      this.onGarbage?.(line);
      return;
    }
    if (typeof msg !== "object" || msg === null) return this.onGarbage?.(line);
    if (typeof msg.method === "string") {
      if (msg.method === "$/cancel") {
        const id = (msg.params as { id?: number | string } | undefined)?.id;
        if (id !== undefined) this.#incoming.get(id)?.abort(new Error(this.#cancelled));
        return;
      }
      void this.#serve(msg.id ?? undefined, msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== "number") return this.onGarbage?.(line);
    const p = this.#pending.get(msg.id);
    if (!p) return;
    this.#pending.delete(msg.id);
    if (msg.error) p.reject(new RemoteError(msg.error));
    else p.resolve(msg.result ?? null);
  }

  async #serve(id: number | string | undefined, method: string, params: unknown): Promise<void> {
    const ctrl = new AbortController();
    this.#serving.add(ctrl);
    if (id !== undefined) this.#incoming.set(id, ctrl);
    try {
      const result = await this.#handle(method, params, ctrl.signal);
      if (id !== undefined) {
        const msg = { jsonrpc: "2.0", id, result: result ?? null };
        // 先校验可序列化，避免不可序列化返回值导致 #send 关掉整条连接
        let serialized: string;
        try {
          serialized = JSON.stringify(msg);
        } catch (se) {
          this.#send({ jsonrpc: "2.0", id, error: { code: -32000, message: se instanceof Error ? se.message : String(se) } });
          return;
        }
        this.#sendLine(serialized);
      }
    } catch (e) {
      if (id === undefined) return;
      const code = typeof (e as { code?: unknown } | null)?.code === "number" && Number.isInteger((e as { code: number }).code) ? (e as { code: number }).code : -32000;
      const data = e instanceof RpcFailure && e.data !== undefined ? { data: e.data } : {};
      let msg: object = { jsonrpc: "2.0", id, error: { code, message: e instanceof Error ? e.message : String(e), ...data } };
      try {
        JSON.stringify(msg);
      } catch {
        msg = { jsonrpc: "2.0", id, error: { code, message: e instanceof Error ? e.message : String(e) } };
      }
      this.#send(msg);
    } finally {
      this.#serving.delete(ctrl);
      if (id !== undefined) this.#incoming.delete(id);
    }
  }
}

/** 对方返回的错误 */
export class RemoteError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(e: RpcError) {
    super(typeof e?.message === "string" ? e.message : "remote error");
    this.name = "RemoteError";
    this.code = typeof e?.code === "number" ? e.code : -32000;
    this.data = e?.data;
  }
}
