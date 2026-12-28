// 关掉终端 tab 时结束它的 shell。连接断着时说不出去：记着，等连得上了（flush）再说

/** 记这么久：服务端自己留断了线的 shell 最多 10 分钟（server.ts 的 REMOTE_TERM_DETACH_MS），再久就不用说了 */
const KEEP_MS = 15 * 60_000;

/** @param send 告诉服务端结束这个 shell；没说到就 reject。说两遍没关系 */
export function termEnds(send: (id: string) => Promise<unknown>, now: () => number = Date.now) {
  /** 还没说到的 → 到什么时候为止 */
  const pending = new Map<string, number>();
  const tell = (id: string) =>
    send(id).then(
      () => void pending.delete(id),
      () => {},
    );
  return {
    end(id: string): void {
      pending.set(id, now() + KEEP_MS);
      void tell(id);
    },
    /** 回到前台、网络回来，和看得见时每隔一会儿 */
    flush(): void {
      for (const [id, until] of [...pending]) {
        if (now() >= until) pending.delete(id);
        else void tell(id);
      }
    },
  };
}
