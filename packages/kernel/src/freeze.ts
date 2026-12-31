// 冻结代替拷贝：交给 hook 的值都是深度冻结的，hook 改不动，所以不必每个 hook 各拷一份（I-5）。
// 状态只靠 step() 生成新对象来更新，从不原地修改，冻结后可以放心地在 hook 之间共享。

/** hook 的输出或要写进日志的数据里有不是普通数据的值（函数、类实例、Map、Buffer 等），日志写不进去，也冻结不了 */
export class NotPlainData extends Error {
  constructor(what: string) {
    super(`must be plain data (objects, arrays, strings, numbers, booleans, null), got ${what}`);
    this.name = "NotPlainData";
  }
}

/** 由 deepFreeze 整棵冻结过的对象。Object.isFrozen 只说明最外面一层：hook 自己 Object.freeze 过的，里面还能改、也没检查过 */
const frozen = new WeakSet<object>();

/** v 整棵都冻结了，内容不会再变 */
export const isDeepFrozen = (v: object): boolean => frozen.has(v);

/**
 * 深度冻结 v 并原样返回。这里冻结过的子树跳过：状态和历史只追加，每次只需走新增的部分。
 * check 为 true 时，同时检查新增部分是不是普通数据（hook 的输出用它；以前靠 structuredClone 报错）
 */
export function deepFreeze<T>(v: T, check = false): T {
  freeze(v, check, new Set());
  return v;
}

function freeze(v: unknown, check: boolean, open: Set<object>): void {
  if (typeof v !== "object" || v === null) {
    if (check && (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint")) throw new NotPlainData(typeof v);
    return;
  }
  if (frozen.has(v)) return;
  if (open.has(v)) {
    if (check) throw new NotPlainData("a circular reference");
    return;
  }
  if (check) {
    const proto = Object.getPrototypeOf(v);
    if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) throw new NotPlainData(proto?.constructor?.name ?? "object");
  }
  open.add(v);
  Object.freeze(v);
  for (const k of Object.getOwnPropertyNames(v)) {
    const d = Object.getOwnPropertyDescriptor(v, k)!;
    // 冻结管不住 getter：每次读可以给出不同的值
    if (check && (d.get || d.set)) throw new NotPlainData(`an accessor property (${k})`);
    freeze(d.value, check, open);
  }
  open.delete(v);
  // 里面全走完才记：中途抛错的不算，下次还要查
  frozen.add(v);
}
