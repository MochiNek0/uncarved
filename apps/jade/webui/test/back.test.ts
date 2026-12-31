// 手机的返回键先收起盖着的东西（back.ts）。历史记录用一个假的：back() 之后才触发 popstate，和浏览器一样

import { afterEach, expect, test } from "bun:test";
import { backCloses } from "../src/back.ts";

const saved = { history: globalThis.history, window: globalThis.window };
afterEach(() => Object.assign(globalThis, saved));

function browser() {
  const entries: unknown[] = [null, null];
  let at = 1;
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
        target.dispatchEvent(new Event("popstate"));
      }, 1);
    },
  };
  Object.assign(globalThis, { history, window: target });
  return { history, at: () => at };
}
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

  layers.set(["panel", "drawer"]);
  await settle();
  expect(b.at()).toBe(2);
  b.history.back();
  await settle();
  expect(layers.list()).toEqual(["panel"]);
  expect(b.at()).toBe(2);
  b.history.back();
  await settle();
  expect([layers.list(), b.at()]).toEqual([[], 1]);

  // 自己关的
  layers.set(["drawer"]);
  await settle();
  layers.set([]);
  await settle();
  expect(b.at()).toBe(1);

  // 同一次点击里关一个开一个；退到一半又开了一个
  layers.set(["drawer"]);
  await settle();
  layers.set([]);
  layers.set(["settings"]);
  await settle();
  expect([layers.list(), b.at()]).toEqual([["settings"], 2]);
  layers.set([]);
  await new Promise((r) => setTimeout(r, 0));
  layers.set(["drawer"]);
  await settle();
  expect([layers.list(), b.at()]).toEqual([["drawer"], 2]);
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
  await settle();
  expect([backs, entries]).toEqual([0, [null]]);
  open = true;
  back.changed();
  await settle();
  expect(entries).toEqual([null, { layer: true }]);
  // 拆掉以后，排着的那次不再动历史记录
  open = false;
  back.changed();
  back.dispose();
  await settle();
  expect(backs).toBe(0);
});
