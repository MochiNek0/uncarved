// jade/office：Office 文件（docs/design/modes-and-skills.md 第 6 节）。这里只有读取：office@1，read_file（jade/fs）和 @ 引用（jade/mentions）用它。
// 停用本插件后，这些文件在 read_file 里又是读不了的二进制文件。
// 看页面、写文件、办公模式在 jade/documents：jade/fs 要等本插件先激活，所以这里不依赖别的服务，免得把它推到很后面。

import { definePlugin } from "@uncarved/jade-api";
import { handles, MAX_OFFICE_BYTES } from "./kinds.ts";
import type { Office } from "./types.ts";

export default definePlugin({
  process(ctx) {
    ctx.provide("office@1", {
      maxBytes: MAX_OFFICE_BYTES,
      handles,
      // 解析的部分用到时才加载
      read: async (data, opts) => (await import("./read.ts")).readOffice(data, opts),
    } satisfies Office);
  },
});
