import { expect, test } from "bun:test";
import { deepFreeze, isDeepFrozen, NotPlainData } from "../src/freeze.ts";

test("自己浅冻结过的对象照样往里冻结、检查", () => {
  const inner = { path: "safe" };
  const v = deepFreeze(Object.freeze({ inner, list: Object.freeze([{ n: 1 }]) }), true);
  expect(() => (inner.path = "other")).toThrow(TypeError);
  expect(() => (v.list[0]!.n = 2)).toThrow(TypeError);
  expect(isDeepFrozen(v)).toBe(true);
  expect(isDeepFrozen(Object.freeze({ inner: {} }))).toBe(false);
  for (const bad of [new Map(), { f: () => {} }, [1n]]) expect(() => deepFreeze(Object.freeze(bad), true)).toThrow(NotPlainData);
});

test("getter、循环引用、藏起来的 toJSON 不是普通数据", () => {
  let n = 0;
  expect(() => deepFreeze({ get x() { return n++; } }, true)).toThrow("accessor");
  expect(n).toBe(0);
  const loop: { self?: unknown } = {};
  loop.self = loop;
  expect(() => deepFreeze(loop, true)).toThrow("circular");
  expect(() => deepFreeze(Object.defineProperty({}, "toJSON", { value: () => 1 }), true)).toThrow(NotPlainData);
  // 同一个对象出现两次不是循环
  const shared = { a: 1 };
  expect(deepFreeze([shared, shared], true)).toEqual([{ a: 1 }, { a: 1 }]);
});

test("没通过检查的对象，再交一次照样不通过", () => {
  const bad = { a: { f: () => {} } };
  expect(() => deepFreeze(bad, true)).toThrow(NotPlainData);
  expect(() => deepFreeze(bad, true)).toThrow(NotPlainData);
  expect(isDeepFrozen(bad)).toBe(false);
});
