// 页面传上来的文件（docs/design/remote.md 4.6）：手机上的文件不在这台电脑上，原样存到 $JADE_HOME/uploads 下，
// 路径写进消息里，由模型按需读。每个文件一个目录，名字不变；恢复会话后还读得到，删对话时一起删（plugins/desktop/uploads.ts）。读它不用问：jade/scratch 登记了这个目录

import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** 一个文件最多这么大：防止把磁盘写满 */
export const MAX_UPLOAD = 2 * 1024 ** 3;

export class UploadTooLarge extends Error {
  constructor(max: number) {
    super(`the file is larger than ${Math.round(max / 1024 ** 2)} MB`);
  }
}

/** 能当文件名的名字：只留最后一段，去掉 Windows 不让用的字符和名字，太长的截短（留着扩展名） */
export function uploadName(given: string): string {
  // iPhone 给的是拆开的字形（NFD）
  let name = given.normalize("NFC").split(/[\\/]/).at(-1)!;
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, "_").replace(/[. ]+$/, "").trimStart();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  if (!name || /^\.+$/.test(name)) return "file";
  // 截短以后末尾又可能是空格、点，Windows 会悄悄去掉它，路径就对不上了
  const ext = [...path.extname(name)].slice(0, 20).join("");
  const stem = [...name.slice(0, name.length - path.extname(name).length)].slice(0, 80).join("");
  return `${stem}${ext}`.replace(/[. ]+$/, "") || "file";
}

/** 存下来，给出路径；断了、太大时不留半个文件 */
export async function saveUpload(dir: string, given: string, body: Readable, max = MAX_UPLOAD): Promise<{ path: string; size: number }> {
  const into = path.join(dir, `${new Date().toISOString().slice(0, 10)}-${randomBytes(6).toString("hex")}`);
  await mkdir(into, { recursive: true });
  const file = path.join(into, uploadName(given));
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length;
      if (size > max) done(new UploadTooLarge(max));
      else done(null, chunk);
    },
  });
  try {
    await pipeline(body, count, createWriteStream(file, { flags: "wx" }));
    return { path: file, size };
  } catch (e) {
    await rm(into, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}
