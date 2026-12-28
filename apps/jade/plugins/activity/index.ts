// jade/activity：概览页（没选文件夹时的首页）的活跃度方块图（decoupling.md 4.2）。原来是 jade/desktop 的 activity 方法
// 加界面里写死的一张卡片；现在服务端经 activity@1 数日志（count.ts，日志经核心的 jade@1.logs、history 读），
// 浏览器一半（client.ts）用 overview 插槽画。停用它时概览页上就没有这张卡片。

import { definePlugin, type Jade } from "@uncarved/jade-api";
import type { Cost } from "../cost/types.ts";
import type { Models } from "../models/types.ts";
import type { Renderers } from "../renderers/types.ts";
import { activity, archiveActivity } from "./count.ts";
import type { Activity } from "./types.ts";

export default definePlugin({
  process(ctx) {
    const jade = ctx.require<Jade>("jade@1");
    const source = {
      // 旧版 jade 没有 logs、history：列不出会话，方块图是空的
      logs: async () => (jade.logs && jade.history ? jade.logs() : undefined),
      history: (session: string, from?: number) => jade.history!(session, from, { media: false }),
    };
    // 日志删了就数不到了：删之前先数完存下来。旧版 jade 没有 beforeDelete，只能存下上次数过的
    jade.beforeDelete?.(() => archiveActivity(source, ctx.home, ctx.service<Cost>("cost@1")));
    ctx.provide("activity@1", {
      summary() {
        // 每次取的时候再拿服务：jade/models、jade/cost 可能晚于这里激活
        const models = ctx.service<Models>("models@1");
        const renderers = ctx.service<Renderers>("renderers@1");
        return activity(source, ctx.home, {
          cost: ctx.service<Cost>("cost@1"),
          currentModel: () => {
            try {
              return models?.current()?.model ?? "";
            } catch {
              return "";
            }
          },
          /** 渲染器说这种插件事件是用户说的话（as: "user"，例如旧版 jade/steer 的 said）：算人工消息 */
          userEvent: (type) => {
            try {
              return renderers?.forEvent(type)?.renderer.as === "user";
            } catch {
              return false;
            }
          },
        });
      },
    } satisfies Activity);
  },
});
