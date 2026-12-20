// jade --web 记在 $JADE_HOME/state/web.json 的文件夹和窗口设置（plugins/webui/index.ts 的 webState）

import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { webState } from "../plugins/webui/index.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});
const home = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), "jade-web-state-"));
  dirs.push(d);
  return d;
};

test("prefs start as null, merge patch by patch, and don't clobber the folders", async () => {
  const h = await home();
  const s = webState(h);
  expect(await s.prefs()).toBeNull();
  expect(await s.folders()).toEqual([]);
  await Promise.all([s.setFolders(["/a", "/b"]), s.patchPrefs({ theme: "dark" }), s.patchPrefs({ language: "zh" })]);
  expect(await s.folders()).toEqual(["/a", "/b"]);
  expect(await s.prefs()).toEqual({ theme: "dark", language: "zh" });
  await s.setFolders(["/c"]);
  expect(await s.prefs()).toEqual({ theme: "dark", language: "zh" });
  expect(JSON.parse(await readFile(path.join(h, "state", "web.json"), "utf8"))).toEqual({ folders: ["/c"], prefs: { theme: "dark", language: "zh" } });
});
