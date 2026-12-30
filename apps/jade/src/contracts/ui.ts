// ui@1 的约定一致性检查（decoupling.md 第 5 节）。ui@1 的形状由 jade 定义（jade-api 的 UI），每个前端插件各提供一份：
// jade/tui、jade/print、jade/serve、jade/desktop、jade/webui，以及 replaces 它们的第三方前端。
//
// 检查的是消费方能依赖的东西，在没有人回答的情况下：方法在不在、返回什么样的值、signal 中止时是否及时放手、
// 不能提问时是否不等人。不依赖测试框架：违反约定时抛 AssertionError。经膜拿到的服务句柄也能直接传进来。

import assert from "node:assert/strict";
import type { UI } from "@uncarved/jade-api";

/** 等 p，超过 ms 就算违反约定（"中止时返回 undefined"不能变成一直等） */
async function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new assert.AssertionError({ message: `${what} did not settle within ${ms}ms` })), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

const aborted = () => AbortSignal.abort();
const optional = (ui: UI, name: keyof UI) => assert.ok(ui[name] === undefined || typeof ui[name] === "function", `ui.${String(name)} is a function when present`);

export default async function checkUI(ui: UI): Promise<void> {
  assert.equal(typeof ui.interactive, "boolean", "ui.interactive is a boolean");
  for (const m of ["notify", "select", "input"] as const) assert.equal(typeof ui[m], "function", `ui.${m} is a function`);
  for (const m of ["notice", "ask", "copy", "suspend", "session", "job", "conceal", "startSession"] as const) optional(ui, m);

  for (const level of [undefined, "info", "warning", "error"] as const) assert.equal(ui.notify("contract check", level), undefined, "ui.notify returns nothing");

  // 中止了的问题：返回 undefined，而且不等人
  const select = { title: "contract check", options: [{ label: "A", value: "a" }] };
  assert.equal(await within(2000, ui.select(select, aborted()), "ui.select with an aborted signal"), undefined, "ui.select with an aborted signal returns undefined");
  assert.equal(await within(2000, ui.input({ title: "contract check" }, aborted()), "ui.input with an aborted signal"), undefined, "ui.input with an aborted signal returns undefined");
  if (ui.ask) {
    const r = await within(2000, ui.ask({ questions: [{ question: "contract check", options: [{ label: "A" }] }] }, aborted()), "ui.ask with an aborted signal");
    assert.equal(r, undefined, "ui.ask with an aborted signal returns undefined");
  }
  // 不能提问的前端：select、input 马上返回 undefined
  if (!ui.interactive) {
    assert.equal(await within(2000, ui.select(select), "ui.select when not interactive"), undefined, "ui.select returns undefined when not interactive");
    assert.equal(await within(2000, ui.input({ title: "contract check" }), "ui.input when not interactive"), undefined, "ui.input returns undefined when not interactive");
  }

  if (ui.notice) {
    const n = ui.notice("contract check", "info");
    if (n !== undefined) {
      assert.equal(typeof n.update, "function", "ui.notice returns undefined or a handle with update");
      n.update("contract check, updated", "warning");
    }
  }
  if (ui.copy) assert.equal(typeof ui.copy("contract check"), "boolean", "ui.copy returns a boolean");
  if (ui.session) {
    const s = ui.session({ session: "contract-check", plugin: "contract/check" });
    if (s !== undefined) {
      assert.equal(typeof s.status, "function", "ui.session(...).status is a function");
      assert.equal(typeof s.dispose, "function", "ui.session(...).dispose is a function");
      s.status("contract check");
      s.status(undefined);
      s.panel?.("contract check");
      s.panel?.(undefined);
      if (s.draft) assert.equal(typeof s.draft.text(), "string", "ui.session(...).draft.text() is a string");
      s.dispose();
      // dispose 之后再用不出错（插件的作用域可能晚一步才知道）
      s.status("after dispose");
    }
  }
  if (ui.job) {
    const j = ui.job({ session: "contract-check", kind: "check", title: "contract check" });
    for (const m of ["append", "status", "dispose"] as const) assert.equal(typeof j[m], "function", `ui.job(...).${m} is a function`);
    j.append("output");
    j.append({ text: "styled", style: "dim" }, "detail");
    j.status("running");
    j.status("done", true);
    j.dispose();
  }
}
