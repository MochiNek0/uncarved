// 提前结束正在写的回复（SessionControl.endReply）：断开这次模型请求，把已经写出来的文字当作完整的回复交给内核。
// 和中止一轮（abort）不同：说过的话留在历史里；这期间收到的用户消息由内核并入，接着同一轮（宪法 4.4）。

import type { Block, Delta, ModelResponse, Provider } from "uncarved";

export interface EndableProvider extends Provider {
  /** 正在请求模型时结束它，返回 true；没有在请求时什么都不做，返回 false */
  end(): boolean;
}

/** last：上一条回复是哪个模型写的。提前结束的请求没有给出模型名 */
export function endable(inner: Provider, last: () => { provider?: string; model: string } | undefined): EndableProvider {
  let current: (() => void) | undefined;
  return {
    id: inner.id,
    end() {
      if (!current) return false;
      current();
      return true;
    },
    complete(request, options) {
      const stop = new AbortController();
      /** 写出来的文字，按内容块分开 */
      let texts: { index: number | undefined; text: string }[] = [];
      let over = false;
      const onDelta = (d: Delta) => {
        if (over) return;
        if (d.kind === "reset") texts = [];
        else if (d.kind === "text") {
          const at = texts.at(-1);
          if (at && at.index === d.index) at.text += d.text;
          else texts.push({ index: d.index, text: d.text });
        }
        options.onDelta?.(d);
      };
      return new Promise<ModelResponse>((resolve, reject) => {
        const finish = () => {
          over = true;
          if (current === end) current = undefined;
        };
        const end = () => {
          finish();
          const { provider = inner.id, model } = last() ?? { model: "unknown" };
          resolve({
            provider,
            model,
            // 写到一半的思考和工具调用不留：不完整的发回去不合法。断在一个字符中间时去掉那半个
            content: texts.flatMap(({ text }): Block[] => {
              const whole = text.replace(/[\ud800-\udbff]$/, "");
              return whole.trim() ? [{ kind: "text", text: whole, origin: { by: "model", provider, model }, trust: "trusted" }] : [];
            }),
            stopReason: "end",
          });
          stop.abort(new Error("the reply was ended early"));
        };
        current = end;
        // 提前结束以后它多半会抛错：那时已经有了结果，忽略
        Promise.resolve()
          .then(() => inner.complete(request, { ...options, signal: AbortSignal.any([options.signal, stop.signal]), onDelta }))
          .finally(finish)
          .then(resolve, reject);
      });
    },
  };
}
