// 插件目录内容的哈希：安装时记下来，更新时用来判断装好的插件有没有被手动改过。
//
// 和内核的 hashDir 不同，这里只算插件自己的源码：
// - node_modules 是包装出来的，不参与；
// - .git 不参与；
// - 包管理器生成的 lock 文件不参与（更新时会被重新生成）。

import { createHash } from "node:crypto";
import { readFile, readdir, readlink } from "node:fs/promises";
import path from "node:path";

const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git"]);
const SKIP_FILES: ReadonlySet<string> = new Set(["package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml"]);

/** 按相对路径排序，依次计入路径、长度、内容；和 hashDir 的格式一致，但不跟随符号链接（只计入链接指向的路径） */
export async function treeHash(root: string): Promise<string> {
  const files: string[] = [];
  const links: string[] = [];
  // 自己一层层走，不用 readdir 的 recursive：那样会先把整个 node_modules 列一遍再丢掉
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(path.join(root, dir), { withFileTypes: true })) {
      // 锁文件的名字只对文件算数：叫这个名字的目录照样计入，不然里面的代码改了看不出来
      if (SKIP_DIRS.has(e.name) || (SKIP_FILES.has(e.name) && !e.isDirectory())) continue;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(rel);
      else if (e.isFile()) files.push(rel);
      else if (e.isSymbolicLink()) links.push(rel);
    }
  };
  await walk("");
  files.sort();
  links.sort();
  const h = createHash("sha256");
  for (const rel of files) {
    const content = await readFile(path.join(root, rel));
    h.update(`${rel}\0${content.length}\0`).update(content);
  }
  // 符号链接不跟随，只计入它指向哪里：链接被换成指向别处时也看得出来。没有链接时哈希和以前一样
  for (const rel of links) h.update(`${rel}\0->\0${await readlink(path.join(root, rel))}\0`);
  return h.digest("hex");
}
