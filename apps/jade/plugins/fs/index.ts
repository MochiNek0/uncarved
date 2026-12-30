// jade/fs：文件工具 read_file、write_file、edit_file、multi_edit、list_dir、glob、grep，
// 以及 pdf@1：按页读 PDF（read_file 用的同一套，jade/web、jade/mentions 经它读）。

import { definePlugin } from "@uncarved/jade-api";
import type { Pdf } from "./types.ts";
import type { Office } from "../office/types.ts";
import type { Models } from "../models/types.ts";
import type { Renderers } from "../renderers/types.ts";
import { fsTools, SeenFiles } from "./fs.ts";
import { MAX_PDF_BYTES, pdfOverview, readPdf, readsPdf, readsVideo } from "./pdf.ts";
import { fsRenderers } from "./renderers.ts";

export default definePlugin({
  process(ctx) {
    // 显示方式和会话无关，登记一次留到进程结束；没有 renderers@1（例如 print）时用前端的默认显示
    const renderers = ctx.service<Renderers>("renderers@1");
    if (renderers) for (const r of fsRenderers(ctx.cwd)) renderers.tool(r);

    // models@1 读的时候再取：jade/fs 比 jade/models 先加载，process() 里还取不到（会话 cac16717 因此把 PDF 当文件发给了 egg-alpha-004）
    ctx.provide("pdf@1", {
      maxBytes: MAX_PDF_BYTES,
      read: (data, { model, session, ...opts }) => readPdf(data, { ...opts, documents: readsPdf(ctx.service<Models>("models@1"), model, session)() }),
      overview: pdfOverview,
    } satisfies Pdf);
  },

  session(ctx) {
    // 数模型调用的次数：同一次回复里先读后改的，改的内容是看到读取结果之前写好的。
    // 同时按最终发给模型的消息让被压缩（jade/compact 总结或清理）掉的读取失效：那些文件要重新读才能改
    const responses = { calls: 0 };
    const seen = new SeenFiles();
    ctx.kernel.hook({
      kind: "transform",
      point: "model.before",
      fn: (request) => {
        responses.calls++;
        seen.prune(request.messages);
      },
    });
    // 子 Agent 是核心开的子会话，本插件在里面另有一份（读过的文件各算各的），不用再经 tools@1 另登记
    const pdf = readsPdf(ctx.service<Models>("models@1"), ctx.session.model, ctx.session.id);
    const video = readsVideo(ctx.service<Models>("models@1"), ctx.session.model, ctx.session.id);
    for (const tool of fsTools(ctx.cwd, { responses, seen, pdf, video, office: () => ctx.service<Office>("office@1") })) ctx.kernel.tool(tool);
  },
});
