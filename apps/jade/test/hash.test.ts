// treeHash：插件目录的哈希，判断装好的插件有没有被手动改过。

import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { treeHash } from "../src/hash.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

test("a symlink is not followed, but pointing it elsewhere changes the hash", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jade-hash-"));
  dirs.push(root);
  const plugin = path.join(root, "plugin");
  await mkdir(plugin);
  await writeFile(path.join(plugin, "index.js"), "export default {}\n");
  await writeFile(path.join(root, "a.js"), "a\n");
  await writeFile(path.join(root, "b.js"), "b\n");
  const plain = await treeHash(plugin);
  try {
    await symlink(path.join(root, "a.js"), path.join(plugin, "lib.js"), "file");
  } catch (e) {
    // Windows 上没有开发者模式时建不了符号链接
    if ((e as NodeJS.ErrnoException).code === "EPERM") return;
    throw e;
  }
  const toA = await treeHash(plugin);
  expect(toA).not.toBe(plain);
  await writeFile(path.join(root, "a.js"), "changed outside\n");
  expect(await treeHash(plugin)).toBe(toA);
  await rm(path.join(plugin, "lib.js"));
  await symlink(path.join(root, "b.js"), path.join(plugin, "lib.js"), "file");
  expect(await treeHash(plugin)).not.toBe(toA);
});

test("the hash is the one installed records already hold; node_modules, .git and lock files do not count at any depth", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jade-hash-"));
  dirs.push(root);
  const files: Record<string, string> = { "b.js": "b", "a/z.js": "z", "a.js": "a", "a/B/深.js": "deep", "a-b.js": "", ".env.example": "x", "bun.lock/evil.js": "counts" };
  const skipped = ["node_modules/x/index.js", "a/node_modules/y.js", ".git/HEAD", "a/B/.git", "a/bun.lock", "a/package-lock.json"];
  for (const [rel, text] of [...Object.entries(files), ...skipped.map((s) => [s, "skip"] as const)]) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  // 目录链接（Windows 上是 junction）不进去，只算它指向哪里
  const outside = await mkdtemp(path.join(os.tmpdir(), "jade-hash-out-"));
  dirs.push(outside);
  await writeFile(path.join(outside, "f.js"), "f");
  await symlink(outside, path.join(root, "link"), "junction");
  const h = createHash("sha256");
  for (const rel of Object.keys(files).sort()) h.update(`${rel}\0${Buffer.byteLength(files[rel]!)}\0`).update(files[rel]!);
  h.update(`link\0->\0${await readlink(path.join(root, "link"))}\0`);
  expect(await treeHash(root)).toBe(h.digest("hex"));
});
