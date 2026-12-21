// 公开接口快照（docs/design/decoupling.md 4.3、第 5 节）：每个发布的包的导出和 api/*.api.md 一致。
// 接口要改时连同快照一起改（bun run api:update），改动就在 diff 里显式出现。

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const repo = path.resolve(import.meta.dir, "../../..");

test("the public API of every published package matches its snapshot in api/", () => {
  const r = spawnSync("node", [path.join(repo, "scripts", "public-api.mjs")], { cwd: repo, encoding: "utf8" });
  expect(r.stderr.trim()).toBe("");
  expect(r.status).toBe(0);
}, 180_000);
