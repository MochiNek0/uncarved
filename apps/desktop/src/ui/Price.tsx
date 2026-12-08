// 模型的单价（设置里"模型"页，模型的齿轮里）：每百万 token 的输入、输出、缓存读、缓存写，美元或人民币；
// 加上按时间的单价（峰谷价、周末价）：星期几、每天的时段、时区，价格是基础价的百分比或者逐项写。从上往下第一条符合的算数。
// 存在 models.json 那个模型上（jade/models 检查），jade/cost 按每次请求的时间取，状态栏上显示花了多少

import { For, Index, Show } from "solid-js";
import { type Currency, DAYS, offPeak, type PriceDraft, type RuleDraft, SYMBOL } from "../price.ts";
import { I } from "./icons.tsx";

/** 四个价格的输入框 */
function Rates(props: { values: [string, string, string, string]; placeholders?: [string, string, string, string]; currency: Currency; set: (i: number, v: string) => void }) {
  const LABELS = ["Input", "Output", "Cache read", "Cache write"];
  return (
    <div class="price-rates">
      <Index each={LABELS}>
        {(label, i) => (
          <label class="form-field">
            <span class="model-more-label">{label()}</span>
            <span class="money">
              <span class="money-symbol">{SYMBOL[props.currency]}</span>
              <input inputmode="decimal" value={props.values[i]} placeholder={props.placeholders?.[i] ?? ""} onInput={(e) => props.set(i, e.currentTarget.value)} />
            </span>
          </label>
        )}
      </Index>
    </div>
  );
}

const RATE_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

export function PriceEditor(props: { draft: PriceDraft; set: (d: PriceDraft) => void }) {
  const d = () => props.draft;
  const put = (patch: Partial<PriceDraft>) => props.set({ ...d(), ...patch });
  const putRule = (i: number, patch: Partial<RuleDraft>) => put({ rules: d().rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const base = (): [string, string, string, string] => [d().input, d().output, d().cacheRead, d().cacheWrite];
  return (
    <div class="price-editor">
      <div class="price-head">
        <span class="model-more-label">
          <I.price size={13} /> Price per million tokens
        </span>
        <div class="segmented small">
          <For each={["USD", "CNY"] as Currency[]}>
            {(c) => (
              <button class={d().currency === c ? "on" : ""} onClick={() => put({ currency: c })}>
                {SYMBOL[c]} {c}
              </button>
            )}
          </For>
        </div>
      </div>
      <Rates values={base()} placeholders={["", "", "same as input", "same as input"]} currency={d().currency} set={(i, v) => put({ [RATE_KEYS[i]!]: v })} />
      <Show when={d().rules.length}>
        <div class="model-more-label">Time-based prices: the first that matches the time of a request applies, otherwise the price above.</div>
      </Show>
      <Index each={d().rules}>
        {(r, i) => (
          <div class="price-rule">
            <div class="price-rule-line">
              <div class="day-chips" title="Days (none: every day)">
                <Index each={DAYS}>
                  {(day, n) => (
                    <button
                      class={r().days.includes(n) ? "on" : ""}
                      onClick={() => putRule(i, { days: r().days.includes(n) ? r().days.filter((x) => x !== n) : [...r().days, n] })}
                    >
                      {day()}
                    </button>
                  )}
                </Index>
              </div>
              <button class="icon-button danger-hover" title="Remove this time-based price" onClick={() => put({ rules: d().rules.filter((_, j) => j !== i) })}>
                <I.remove size={14} />
              </button>
            </div>
            <div class="price-rule-line">
              <label class="form-field grow">
                <span class="model-more-label">Times</span>
                <input value={r().times} placeholder="all day, or e.g. 00:30-08:30" spellcheck={false} onInput={(e) => putRule(i, { times: e.currentTarget.value })} />
              </label>
              <label class="form-field">
                <span class="model-more-label">Time zone</span>
                <input value={r().tz} placeholder="this computer's" spellcheck={false} onInput={(e) => putRule(i, { tz: e.currentTarget.value })} />
              </label>
            </div>
            <div class="price-rule-line">
              <div class="segmented small">
                <button class={r().mode === "scale" ? "on" : ""} onClick={() => putRule(i, { mode: "scale" })}>
                  Share of the price
                </button>
                <button class={r().mode === "rates" ? "on" : ""} onClick={() => putRule(i, { mode: "rates" })}>
                  Own prices
                </button>
              </div>
              <Show when={r().mode === "scale"}>
                <span class="money percent">
                  <input inputmode="decimal" value={r().scale} placeholder="50" onInput={(e) => putRule(i, { scale: e.currentTarget.value })} />
                  <span class="money-symbol">%</span>
                </span>
              </Show>
            </div>
            <Show when={r().mode === "rates"}>
              <Rates
                values={[r().input, r().output, r().cacheRead, r().cacheWrite]}
                placeholders={base().map((v) => (v ? `${v}` : "")) as [string, string, string, string]}
                currency={d().currency}
                set={(n, v) => putRule(i, { [RATE_KEYS[n]!]: v })}
              />
            </Show>
          </div>
        )}
      </Index>
      <div>
        <button class="small" onClick={() => put({ rules: [...d().rules, offPeak()] })}>
          <I.new size={13} /> Add a time-based price
        </button>
      </div>
    </div>
  );
}
