// frontend@1 的约定一致性检查（decoupling.md 第 5 节）：核心启动后把控制权交给被选中的前端（jade.md 3.4）。
// run 要占着终端、端口或标准输入，各前端的行为由它们自己的端到端测试守着（tui-frontend、print、serve、desktop、webui）；
// 这里只守住核心依赖的形状。

import assert from "node:assert/strict";
import type { Frontend } from "@uncarved/jade-api";

export default async function checkFrontend(frontend: Frontend): Promise<void> {
  assert.equal(typeof frontend.run, "function", "frontend.run is a function");
}
