// jade/cost：插件自己发的请求（没记模型名）按会话用的模型算钱，不按新会话的默认。

import { expect, test } from "bun:test";
import type { Models } from "@uncarved/jade-api/services";
import { PLUGIN_REQUEST } from "@uncarved/jade-api/usage";
import { pricer } from "../plugins/cost/index.ts";

test("a plugin request is priced at the model its session uses, not the default for new sessions", () => {
  const describe = (model: string) => ({ kind: "x", model, via: "x", contextWindow: 1000, vision: false });
  const models = {
    current: (session?: string) => describe(session === "s1" ? "picked" : "default"),
    price: (model: string) => (model === "picked" ? { input: 2, output: 4 } : model === "default" ? { input: 1, output: 1 } : undefined),
  } as unknown as Models;
  const { forLogged } = pricer({}, () => models);
  expect(forLogged(PLUGIN_REQUEST, new Date(), "s1")).toEqual({ input: 2, output: 4 });
  expect(forLogged("default", new Date(), "s1")).toEqual({ input: 1, output: 1 });
});
