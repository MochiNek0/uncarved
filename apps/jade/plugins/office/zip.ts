// 读 zip（Office 文件都是 zip）：只认存储和 deflate，只解压要用的文件。

import path from "node:path";
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";

const inflate = promisify(inflateRaw);

/** 一个文件解压后的上限，和一次读取里全部加起来的上限：防止很小的压缩包解出几个 GB */
const MAX_PART = 128 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;

interface Entry {
  method: number;
  packed: number;
  size: number;
  at: number;
  encrypted: boolean;
}

export class Zip {
  private readonly buf: Buffer;
  private readonly entries = new Map<string, Entry>();
  private total = 0;

  constructor(data: Uint8Array) {
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.buf = buf;
    // 目录的位置写在末尾，后面可能有最长 65535 字节的注释
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
      // 注释里也可能有这个签名：后面放不下它说的注释长度的不是
      if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) <= buf.length) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error("it is not a complete zip file");
    const count = buf.readUInt16LE(end + 10);
    let at = buf.readUInt32LE(end + 16);
    if (at === 0xffffffff || count === 0xffff) throw new Error("zip64 files are not supported");
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("its zip directory is damaged");
      const nameLength = buf.readUInt16LE(at + 28);
      const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
      this.entries.set(key(name), {
        encrypted: (buf.readUInt16LE(at + 8) & 1) === 1,
        method: buf.readUInt16LE(at + 10),
        packed: buf.readUInt32LE(at + 20),
        size: buf.readUInt32LE(at + 24),
        at: buf.readUInt32LE(at + 42),
      });
      at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    }
  }

  /** 没有这个文件时返回 undefined */
  async text(name: string): Promise<string | undefined> {
    const e = this.entries.get(key(name));
    if (!e) return undefined;
    if (e.encrypted) throw new Error("it is encrypted");
    const left = Math.min(MAX_PART, MAX_TOTAL - this.total);
    if ([e.packed, e.size, e.at].includes(0xffffffff)) throw new Error("zip64 files are not supported");
    // 存储的按实际取出来的算：size 可以写得比它小
    const size = e.method === 0 ? Math.max(e.size, e.packed) : e.size;
    if (size > left) throw new Error(`${name} inside it is too large to read (${size} bytes)`);
    if (this.buf.readUInt32LE(e.at) !== 0x04034b50) throw new Error("its zip entries are damaged");
    const start = e.at + 30 + this.buf.readUInt16LE(e.at + 26) + this.buf.readUInt16LE(e.at + 28);
    const raw = this.buf.subarray(start, start + e.packed);
    let data: Buffer;
    if (e.method === 0) data = raw;
    // 目录里写的大小可以是假的，所以解压时另设上限
    else if (e.method === 8) data = await inflate(raw, { maxOutputLength: Math.max(1, left) });
    else throw new Error(`${name} inside it uses an unknown compression method`);
    this.total += data.length;
    if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString("utf16le");
    return data.toString("utf8");
  }
}

/** 包里的路径不分大小写，有的程序写反斜杠、开头带 / 或 ./。中文和空格有的写成 %E5…，有的原样写：两边都解码再比 */
function key(name: string): string {
  let s = name.replace(/\\/g, "/");
  try {
    s = decodeURIComponent(s);
  } catch {
    // 名字里本来就有 %
  }
  return path.posix.normalize(s).replace(/^(\.{0,2}\/)+/, "").toLowerCase();
}
