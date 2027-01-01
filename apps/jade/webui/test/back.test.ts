// 手机的返回键先收起盖着的东西（back.ts）。历史记录用一个假的：back() 之后过一会儿才触发 popstate，和浏览器一样（比 back.ts 里的 0 毫秒久，测得到退到一半的时候）

import { afterEach, expect, test } from "bun:test";
import { backCloses } from "../src/back.ts";

const saved = { history: globalThis.history, window: globalThis.window };
afterEach(() => Object.assign(globalThis, saved));

function browser() {
  const entries: unknown[] = [null, null];
  let at = 1;
  let pops = 0;
  const target = new EventTarget();
  const history = {
    get state() {
      return entries[at];
    },
    get length() {
      return entries.length;
    },
    pushState(state: unknown) {
      entries.splice(++at, Infinity, state);
    },
    back() {
      setTimeout(() => {
        at--;
        pops++;
        target.dispatchEvent(new Event("popstate"));
      }, 5);
    },
  };
  Object.assign(globalThis, { history, window: target });
  return { history, at: () => at, pops: () => pops };
}
/** 等到 get() 变成 want。不固定等多久：机器忙时定时器会晚很多 */
async function until(get: () => unknown, want: unknown) {
  const end = Date.now() + 5000;
  while (!Bun.deepEquals(get(), want) && Date.now() < end) await new Promise((r) => setTimeout(r, 2));
  expect(get()).toEqual(want);
}
/** 只用在"什么都不该发生"的地方：没有条件可等，留点时间让不该有的动作露出来 */
const settle = () => new Promise((r) => setTimeout(r, 60));

test("back closes one layer at a time, and leaves nothing behind when a layer is closed by hand", async () => {
  const b = browser();
  let now: string[] = [];
  const set = (next: string[]) => {
    now = next;
    back.changed();
  };
  const back = backCloses({ open: () => now.length > 0, close: () => set(now.slice(0, -1)) });
  const layers = { list: () => now, set, dispose: back.dispose };
  back.changed();
  await settle();
  expect(b.at()).toBe(1);

  const state = () => [layers.list(), b.at()];
  layers.set(["panel", "drawer"]);
  await until(state, [["panel", "drawer"], 2]);
  b.history.back();
  await until(state, [["panel"], 2]);
  b.history.back();
  await until(state, [[], 1]);

  // 自己关的
  layers.set(["drawer"]);
  await until(state, [["drawer"], 2]);
  layers.set([]);
  await until(state, [[], 1]);

  // 同一次点击里关一个开一个：历史记录不动
  layers.set(["drawer"]);
  await until(state, [["drawer"], 2]);
  const pops = b.pops();
  layers.set([]);
  layers.set(["settings"]);
  await settle();
  expect([...state(), b.pops()]).toEqual([["settings"], 2, pops]);
  // 退到一半又开了一个：退完再放一条（开始时就在 2，要连退过一次一起等）
  layers.set([]);
  await new Promise((r) => setTimeout(r, 0));
  layers.set(["drawer"]);
  await until(() => [...state(), b.pops()], [["drawer"], 2, pops + 1]);
  layers.dispose();
});

test("a layer entry left at the bottom of the history is cleaned up in place, and later layers still work", async () => {
  // 恢复的标签页只带着最后一条：退不了，也就不会有 popstate
  const entries: unknown[] = [{ layer: true }];
  let backs = 0;
  const history = {
    get state() {
      return entries.at(-1);
    },
    get length() {
      return entries.length;
    },
    pushState: (s: unknown) => void entries.push(s),
    replaceState: (s: unknown) => void entries.splice(-1, 1, s),
    back: () => void backs++,
  };
  Object.assign(globalThis, { history, window: new EventTarget() });
  let open = false;
  const back = backCloses({ open: () => open, close: () => {} });
  back.changed();
  await until(() => [backs, entries], [0, [null]]);
  open = true;
  back.changed();
  await until(() => entries, [null, { layer: true }]);
  // 拆掉以后，排着的那次不再动历史记录
  open = false;
  back.changed();
  back.dispose();
  await settle();
  expect(backs).toBe(0);
});
