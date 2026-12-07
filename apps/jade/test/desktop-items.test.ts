// 桌面版对话项里的卡片（plugins/desktop/items.ts，docs/design/desktop.md 4.3）：16 KB 的省略、terminal 只留末尾、
// 放不下的完整卡片经 item/details 取。

import { describe, expect, test } from "bun:test";
import type { LogEvent } from "uncarved";
import type { CardBlock, Renderers, ToolRenderer } from "@uncarved/jade-api/services";
import { fitCard, type Item, Items, MAX_CARD_BYTES } from "../plugins/desktop/items.ts";

const origin = { by: "model", provider: "p", model: "m" } as const;

/** 调用一次工具 t（结果文字是 text），renderer 是它的显示方式；返回最后的工具项和 Items */
function run(renderer: Omit<ToolRenderer, "tool">, text = "done") {
  const renderers = { forTool: (name: string) => (name === "t" ? { renderer: { tool: "t", ...renderer }, plugin: "test/p" } : undefined), forEvent: () => undefined } as unknown as Renderers;
  let last: Item | undefined;
  const items = new Items({ cwd: process.cwd(), renderers, live: true, warn: () => {}, emit: (_op, item) => (last = item) });
  const events = [
    { seq: 1, type: "model.responded", data: { content: [{ kind: "tool_use", id: "c1", name: "t", input: {}, origin, trust: "trusted" }] } },
    { seq: 2, type: "tool.decided", data: { toolUseId: "c1", decision: "allow", input: {} } },
    { seq: 3, type: "tool.completed", data: { toolUseId: "c1", content: [{ kind: "text", text, origin, trust: "trusted" }] } },
  ];
  for (const e of events) items.event({ origin: { by: "host" }, ...e } as unknown as LogEvent);
  return { item: last as Extract<Item, { kind: "tool" }>, items };
}

describe("fitCard", () => {
  test("a small card is sent whole", () => {
    const card: CardBlock[] = [{ type: "code", text: "x" }];
    expect(fitCard(card)).toEqual({ shown: card, cut: false });
  });

  test("blocks are replaced from the back with their title fields until the card fits in 16 KB", () => {
    const big = "x".repeat(10_000);
    const card: CardBlock[] = [
      { type: "diff", path: "a.ts", added: 1, removed: 2, patch: big },
      { type: "diff", path: "b.ts", added: 3, removed: 4, patch: big },
      { type: "terminal", command: "make", output: big, exitCode: 1 },
    ];
    const { shown, cut } = fitCard(card);
    expect(cut).toBe(true);
    expect(shown[0]).toEqual(card[0]!);
    expect(shown.slice(1)).toEqual([
      { type: "diff", path: "b.ts", added: 3, removed: 4, omitted: true },
      { type: "terminal", command: "make", exitCode: 1, omitted: true },
    ] as unknown as CardBlock[]);
    expect(Buffer.byteLength(JSON.stringify(shown))).toBeLessThanOrEqual(MAX_CARD_BYTES);
  });

  test("terminal output keeps its last 200 lines", () => {
    const output = Array.from({ length: 250 }, (_, i) => `l${i}`).join("\n");
    const { shown, cut } = fitCard([{ type: "terminal", output }]);
    expect(cut).toBe(true);
    const kept = (shown[0] as { output: string }).output.split("\n");
    expect(kept).toHaveLength(200);
    expect(kept[0]).toBe("l50");
  });
});

describe("cards on tool items", () => {
  test("a renderer's card goes on the item; ANSI colours are taken out", () => {
    const { item, items } = run({ result: () => ({ line: "ok", card: [{ type: "terminal", output: "\x1b[31mred\x1b[0m" }] }) });
    expect(item).toMatchObject({ state: "done", result: "ok", card: [{ type: "terminal", output: "red" }] });
    expect(item.more).toBeUndefined();
    expect(items.details(item.id)).toBeUndefined();
  });

  test("a card without a line keeps the default result line and replaces the full text as the expanded content", () => {
    const { item } = run({ result: () => ({ card: [{ type: "code", text: "a\nb" }] }) }, "a\nb");
    expect(item).toMatchObject({ result: "a (+1 lines)", card: [{ type: "code", text: "a\nb" }] });
    expect(item.more).toBeUndefined();
  });

  test("a card cut to fit is kept whole for item/details", () => {
    const output = Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n");
    const { item, items } = run({ result: () => ({ card: [{ type: "terminal", output }] }) });
    expect(item.more).toBe(true);
    expect((item.card![0] as { output: string }).output.split("\n")).toHaveLength(200);
    expect(items.details(item.id)).toEqual({ card: [{ type: "terminal", output }] });
  });

  test("a card that is not a list of blocks is ignored", () => {
    const { item } = run({ result: () => ({ line: "ok", card: [null, { no: "type" }, { type: "markdown", text: "*x*" }] as unknown as CardBlock[] }) });
    expect(item.card).toEqual([{ type: "markdown", text: "*x*" }]);
  });
});
