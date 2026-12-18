// 模型的单价（设置里"模型"页，模型的齿轮里）：每百万 token 的输入、输出、缓存读、缓存写，美元或人民币；
// 加上按时间的单价（峰谷价、周末价）：星期几、每天的时段、时区，价格是基础价的百分比或者逐项写。从上往下第一条符合的算数。
// 存在 models.json 那个模型上（jade/models 检查），jade/cost 按每次请求的时间取，状态栏上显示花了多少

import { For, Index, Show } from "solid-js";
import { messages } from "../i18n.ts";
import { type Currency, days, offPeak, type PriceDraft, type RuleDraft, SYMBOL } from "../price.ts";
import { I } from "./icons.tsx";

const m = messages(
  {
    input: "Input",
    output: "Output",
    cacheRead: "Cache read",
    cacheWrite: "Cache write",
    perMillion: "Price per million tokens",
    sameAsInput: "same as input",
    rulesHint: "Time-based prices: the first that matches the time of a request applies, otherwise the price above.",
    days: "Days (none: every day)",
    removeRule: "Remove this time-based price",
    times: "Times",
    timesPlaceholder: "all day, or e.g. 00:30-08:30",
    timeZone: "Time zone",
    thisComputer: "this computer's",
    share: "Share of the price",
    ownPrices: "Own prices",
    addRule: "Add a time-based price",
  },
  {
    input: "输入",
    output: "输出",
    cacheRead: "缓存读取",
    cacheWrite: "缓存写入",
    perMillion: "每百万 token 的价格",
    sameAsInput: "同输入",
    rulesHint: "按时间的价格：按请求的时间用第一条符合的，都不符合时用上面的价格。",
    days: "星期（不选：每天）",
    removeRule: "删除这条按时间的价格",
    times: "时段",
    timesPlaceholder: "整天，或例如 00:30-08:30",
    timeZone: "时区",
    thisComputer: "本机时区",
    share: "按价格的百分比",
    ownPrices: "单独定价",
    addRule: "添加按时间的价格",
  },
);

/** 四个价格的输入框 */
function Rates(props: { values: [string, string, string, string]; placeholders?: [string, string, string, string]; currency: Currency; set: (i: number, v: string) => void }) {
  const labels = () => [m().input, m().output, m().cacheRead, m().cacheWrite];
  return (
    <div class="price-rates">
      <Index each={labels()}>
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
          <I.price size={13} /> {m().perMillion}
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
      <Rates values={base()} placeholders={["", "", m().sameAsInput, m().sameAsInput]} currency={d().currency} set={(i, v) => put({ [RATE_KEYS[i]!]: v })} />
      <Show when={d().rules.length}>
        <div class="model-more-label">{m().rulesHint}</div>
      </Show>
      <Index each={d().rules}>
        {(r, i) => (
          <div class="price-rule">
            <div class="price-rule-line">
              <div class="day-chips" title={m().days}>
                <Index each={days()}>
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
              <button class="icon-button danger-hover" title={m().removeRule} onClick={() => put({ rules: d().rules.filter((_, j) => j !== i) })}>
                <I.remove size={14} />
              </button>
            </div>
            <div class="price-rule-line">
              <label class="form-field grow">
                <span class="model-more-label">{m().times}</span>
                <input value={r().times} placeholder={m().timesPlaceholder} spellcheck={false} onInput={(e) => putRule(i, { times: e.currentTarget.value })} />
              </label>
              <label class="form-field">
                <span class="model-more-label">{m().timeZone}</span>
                <input value={r().tz} placeholder={m().thisComputer} spellcheck={false} onInput={(e) => putRule(i, { tz: e.currentTarget.value })} />
              </label>
            </div>
            <div class="price-rule-line">
              <div class="segmented small">
                <button class={r().mode === "scale" ? "on" : ""} onClick={() => putRule(i, { mode: "scale" })}>
                  {m().share}
                </button>
                <button class={r().mode === "rates" ? "on" : ""} onClick={() => putRule(i, { mode: "rates" })}>
                  {m().ownPrices}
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
          <I.new size={13} /> {m().addRule}
        </button>
      </div>
    </div>
  );
}
