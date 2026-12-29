// 桌面版对话项里的卡片（plugins/desktop/items.ts，docs/design/desktop.md 4.3）：16 KB 的省略、terminal 只留末尾、
// 放不下的完整卡片经 item/details 取。

import { describe, expect, test } from "bun:test";
import type { LogEvent } from "uncarved";
import type { CardBlock, Renderers, ToolRenderer } from "../plugins/renderers/types.ts";
import { fitCard, type Item, Items, itemsOf, MAX_CARD_BYTES, replayOf, warmThumbs, withOriginals, withThumbs } from "../plugins/desktop/items.ts";
import { thumbnail, thumbnailLater } from "../plugins/desktop/thumb.ts";
import { jpeg, PNG } from "../plugins/desktop/vendor.ts";

const origin = { by: "model", provider: "p", model: "m" } as const;

/** 调用一次工具 t（结果文字是 text），renderer 是它的显示方式；返回最后的工具项和 Items */
function run(renderer: Omit<ToolRenderer, "tool">, text = "done", isError = false) {
  const renderers = { forTool: (name: string) => (name === "t" ? { renderer: { tool: "t", ...renderer }, plugin: "test/p" } : undefined), forEvent: () => undefined } as unknown as Renderers;
  let last: Item | undefined;
  const items = new Items({ cwd: process.cwd(), renderers, live: true, warn: () => {}, emit: (_op, item) => (last = item) });
  const events = [
    { seq: 1, type: "model.responded", data: { content: [{ kind: "tool_use", id: "c1", name: "t", input: {}, origin, trust: "trusted" }] } },
    { seq: 2, type: "tool.decided", data: { toolUseId: "c1", decision: "allow", input: {} } },
    { seq: 3, type: "tool.completed", data: { toolUseId: "c1", content: [{ kind: "text", text, origin, trust: "trusted" }], isError } },
  ];
  for (const e of events) items.event({ origin: { by: "host" }, ...e } as unknown as LogEvent);
  return { item: last as Extract<Item, { kind: "tool" }>, items };
}

test("a reply's thinking and text are items in the order they were written; blocks of a kind in a row are one", () => {
  const got: Item[] = [];
  const items = new Items({ cwd: process.cwd(), renderers: { forTool: () => undefined, forEvent: () => undefined } as unknown as Renderers, live: true, warn: () => {}, emit: (_op, item) => got.push(item) });
  const b = (kind: string, text: string) => ({ kind, text, origin, trust: "trusted" });
  const content = [b("thinking", "one"), b("text", " \n"), b("text", "a"), b("text", "b"), b("thinking", "two"), b("text", "c")];
  items.event({ origin: { by: "host" }, seq: 7, type: "model.responded", data: { content } } as unknown as LogEvent);
  expect(got.map((i) => [i.id, "text" in i && i.text])).toEqual([["k7", "one"], ["a7", "a\nb"], ["k7.1", "two"], ["a7.1", "c"]]);
});

test("the call line of arguments still being written: only the name when the renderer cannot do with what is there", () => {
  const line = (r: Omit<ToolRenderer, "tool">, input: Record<string, unknown>) => run(r).items.callPreview("t", input);
  const bare = [{ text: "t", style: "bold" as const }];
  expect(line({ summary: (i) => (i as { path: string }).path }, { path: "a.ts" })).toEqual([...bare, "(", "a.ts", ")"]);
  expect(line({ summary: (i) => `${(i as { path?: string }).path}` }, { other: 1 })).toEqual(bare);
  expect(line({ call: (i) => (i as { list: string[] }).list.join() }, { path: "a.ts" })).toEqual(bare);
});

describe("errors", () => {
  test("a short error is still expandable: the full text is the expanded content, styled as an error", () => {
    const { item, items } = run({}, "boom: bad path", true);
    expect(item).toMatchObject({ state: "error", result: { text: "boom: bad path", style: "error" }, more: true });
    expect(items.details(item.id)).toEqual({ details: [{ text: "boom: bad path", style: "error" }] });
  });
});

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

/** w×h 的一张图，左半红、右半蓝 */
function picture(kind: "png" | "jpeg", w: number, h: number): string {
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      data[i] = x < w / 2 ? 255 : 0;
      data[i + 2] = x < w / 2 ? 0 : 255;
      data[i + 3] = 255;
    }
  if (kind === "jpeg") return Buffer.from(jpeg.encode({ width: w, height: h, data }, 90).data).toString("base64");
  const png = new PNG({ width: w, height: h });
  png.data = data;
  return PNG.sync.write(png).toString("base64");
}

/** data URL 里的图片解出来 */
function decoded(ref: string) {
  const [, type, b64] = /^data:(image\/\w+);base64,(.*)$/.exec(ref)!;
  const buf = Buffer.from(b64!, "base64");
  return { type, ...(type === "image/png" ? PNG.sync.read(buf) : jpeg.decode(buf, { useTArray: true })) };
}

describe("thumbnail", () => {
  test("PNG and JPEG are shrunk to 256 px on the longest side, in their own format, keeping the colours", () => {
    for (const kind of ["png", "jpeg"] as const) {
      const t = thumbnail(`image/${kind}`, picture(kind, 1000, 500))!;
      expect(t).toMatchObject({ width: 1000, height: 500 });
      const img = decoded(t.ref);
      expect(img).toMatchObject({ type: `image/${kind}`, width: 256, height: 128 });
      // 左上角还是红的，右下角还是蓝的
      expect(img.data[0]).toBeGreaterThan(200);
      expect(img.data[(img.width * img.height - 1) * 4 + 2]).toBeGreaterThan(200);
    }
  });

  test("a small image is used as it is; one that cannot be decoded is used only when small", () => {
    const small = picture("png", 40, 20);
    expect(thumbnail("image/png", small)).toEqual({ ref: `data:image/png;base64,${small}`, width: 40, height: 20 });
    expect(thumbnail("image/gif", "R0lGOD")).toEqual({ ref: "data:image/gif;base64,R0lGOD" });
    expect(thumbnail("image/webp", "x".repeat(100_000))).toBeUndefined();
    expect(thumbnail("image/png", "x".repeat(100_000))).toBeUndefined();
  });

  test("a PNG whose header says it is huge is not decoded", () => {
    const bytes = Buffer.from(picture("png", 40, 20), "base64");
    bytes.writeUInt32BE(100_000, 16);
    bytes.writeUInt32BE(100_000, 20);
    // 小的原样用，没有宽高（没解码）
    expect(thumbnail("image/png", bytes.toString("base64"))).toEqual({ ref: `data:image/png;base64,${bytes.toString("base64")}` });
    expect(thumbnail("image/png", Buffer.concat([bytes, Buffer.alloc(100_000)]).toString("base64"))).toBeUndefined();
  });

  test("thumbnailLater gives the same, also for several at once and ones that cannot be decoded", async () => {
    const pics = [["image/png", picture("png", 1000, 500)], ["image/jpeg", picture("jpeg", 700, 900)], ["image/webp", "x".repeat(100_000)]] as const;
    expect(await Promise.all(pics.map(([type, data]) => thumbnailLater(type, data)))).toEqual(pics.map(([type, data]) => thumbnail(type, data)));
  }, 30_000);
});

test("the live items keep the last 300 expanded contents; computed from the log every one is there", () => {
  const renderers = { forTool: () => undefined, forEvent: () => undefined } as unknown as Renderers;
  const origin = { by: "host" };
  const events = Array.from({ length: 310 }, (_, n) => [
    { seq: n * 3 + 1, type: "model.responded", data: { content: [{ kind: "tool_use", id: `t${n}`, name: "bash", input: {}, origin, trust: "trusted" }] } },
    { seq: n * 3 + 2, type: "tool.decided", data: { toolUseId: `t${n}`, decision: "allow", input: {} } },
    { seq: n * 3 + 3, type: "tool.completed", data: { toolUseId: `t${n}`, content: [{ kind: "text", text: `first ${n}\nsecond`, origin, trust: "trusted" }] } },
  ]).flat().map((e) => ({ origin, ...e })) as unknown as LogEvent[];
  const live = new Items({ cwd: process.cwd(), renderers, live: true, warn: () => {}, emit: () => {} });
  for (const e of events) live.event(e);
  expect(live.details("t9")).toBeUndefined();
  expect(live.details("t10")).toEqual({ details: ["first 10\nsecond"] });
  const { items, details } = itemsOf(events, { cwd: process.cwd(), renderers, warn: () => {} });
  const more = items.filter((i) => "more" in i && i.more);
  expect(more).toHaveLength(310);
  expect(more.filter((i) => !details.details(i.id))).toEqual([]);
  expect(details.details("t0")).toEqual({ details: ["first 0\nsecond"] });
});

describe("images in tool results", () => {
  const image = (data: string, media_type = "image/png") => ({ kind: "image", source: { type: "base64", media_type, data }, origin, trust: "untrusted" });
  function shot(content: unknown[], originals = false) {
    const renderers = { forTool: () => undefined, forEvent: () => undefined } as unknown as Renderers;
    let last: Item | undefined;
    const items = new Items({ cwd: process.cwd(), renderers, live: true, originals, warn: () => {}, emit: (_op, item) => (last = item) });
    const events = [
      { seq: 1, type: "model.responded", data: { content: [{ kind: "tool_use", id: "s1", name: "screenshot", input: {}, origin, trust: "trusted" }] } },
      { seq: 2, type: "tool.decided", data: { toolUseId: "s1", decision: "allow", input: {} } },
      { seq: 3, type: "tool.completed", data: { toolUseId: "s1", content } },
    ];
    for (const e of events) items.event({ origin: { by: "host" }, ...e } as unknown as LogEvent);
    return { item: last as Extract<Item, { kind: "tool" }>, items };
  }

  test("each image becomes an image block with a thumbnail at the end of the card; the original comes with originals", () => {
    const big = picture("jpeg", 800, 600);
    const { item, items } = shot([{ kind: "text", text: "screen 800x600", origin, trust: "trusted" }, image(big, "image/jpeg")]);
    expect(item.result).toBe("screen 800x600");
    expect(item.card).toHaveLength(1);
    expect(item.card![0]).toMatchObject({ type: "image", width: 800, height: 600 });
    expect(decoded((item.card![0] as { ref: string }).ref)).toMatchObject({ width: 256, height: 192 });
    expect(item.more).toBe(true);
    // 图片在哪条事件里：item/details 只读那一条
    expect(items.details(item.id)).toMatchObject({ images: 3 });
    expect(shot([image(big, "image/jpeg")], true).item.card).toEqual([{ type: "image", ref: `data:image/jpeg;base64,${big}` }]);
  });

  test("from the log (itemsOf) only the images of the items being sent are read again and decoded; the items hold none", async () => {
    const pic = picture("png", 400, 300);
    const events = [1, 2].flatMap((n) => [
      { seq: n * 10, type: "model.responded", data: { content: [{ kind: "tool_use", id: `lazy${n}`, name: "screenshot", input: {}, origin, trust: "trusted" }] } },
      { seq: n * 10 + 1, type: "tool.decided", data: { toolUseId: `lazy${n}`, decision: "allow", input: {} } },
      { seq: n * 10 + 2, id: `lazy-event${n}`, type: "tool.completed", data: { toolUseId: `lazy${n}`, content: [image(pic)] } },
    ]);
    const read: number[] = [];
    const load = async (seq: number) => {
      read.push(seq);
      return events.find((e) => e.seq === seq) as unknown as LogEvent;
    };
    const renderers = { forTool: () => undefined, forEvent: () => undefined } as unknown as Renderers;
    const { items, details } = itemsOf(events.map((e) => ({ origin: { by: "host" }, ...e }) as unknown as LogEvent), { cwd: process.cwd(), renderers, warn: () => {} });
    const tools = items.filter((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool");
    // 还没解：发出去的 JSON 里没有图
    expect(JSON.parse(JSON.stringify(tools[0]!.card))).toEqual([{ type: "image" }]);
    // 原图不挂在算好的项上（挂在 Symbol 的键上 JSON 看不到）：它们会一直留着
    expect(Bun.inspect(tools, { depth: 10 })).not.toContain(pic.slice(0, 60));
    expect(Bun.inspect(details.details(tools[0]!.id), { depth: 10 })).not.toContain(pic.slice(0, 60));
    // 没读过的只说有一张图
    expect(withThumbs(tools[1]!).card).toEqual([{ type: "image", omitted: true }] as unknown as CardBlock[]);
    const sent = withThumbs(tools[1]!, await warmThumbs([tools[1]!], load));
    expect(read).toEqual([22]);
    expect(sent.card![0]).toMatchObject({ type: "image", width: 400, height: 300 });
    expect(decoded((sent.card![0] as { ref: string }).ref)).toMatchObject({ width: 256, height: 192 });
    // 展开内容同样
    const kept = details.details(tools[0]!.id)!;
    expect(withThumbs(kept, await warmThumbs([kept], load)).card![0]).toMatchObject({ type: "image", width: 400 });
    // 读不到的：没有缩略图，不出错，下次再试
    expect((await warmThumbs([tools[0]!], () => Promise.reject(new Error("gone")))).size).toBe(1);
    // 解过的图片再从日志算时直接是缩略图
    const again = itemsOf(events.map((e) => ({ origin: { by: "host" }, ...e }) as unknown as LogEvent), { cwd: process.cwd(), renderers, warn: () => {} });
    expect(again.items.find((i) => i.id === tools[1]!.id)).toMatchObject({ card: [{ type: "image", width: 400 }] });
  });

  test("warmThumbs decodes ahead what withThumbs will send, and withOriginals finds the pictures in the log", async () => {
    const pic = picture("png", 420, 300);
    const typed = picture("png", 440, 300);
    const events = [
      { seq: 5, type: "input.received", data: { kind: "message", content: [{ kind: "text", text: "look", origin: { by: "user" }, trust: "trusted" }, { ...image(typed), origin: { by: "user" } }] } },
      { seq: 10, type: "model.responded", data: { content: [{ kind: "tool_use", id: "warm1", name: "screenshot", input: {}, origin, trust: "trusted" }] } },
      { seq: 11, type: "tool.decided", data: { toolUseId: "warm1", decision: "allow", input: {} } },
      { seq: 12, type: "tool.completed", data: { toolUseId: "warm1", content: [image(pic)] } },
    ].map((e) => ({ origin: { by: "host" }, at: new Date(0).toISOString(), ...e }) as unknown as LogEvent);
    const renderers = { forTool: () => ({ plugin: "p", renderer: { result: () => ({ line: "shot", card: [{ type: "code", text: "x" }] }) } }), forEvent: () => undefined } as unknown as Renderers;
    const { items, details } = itemsOf(events, { cwd: process.cwd(), renderers, warn: () => {} });
    const [user, tool] = items as Extract<Item, { kind: "tool" }>[];
    await warmThumbs(items, async (seq) => events.find((e) => e.seq === seq));
    const start = performance.now();
    expect(withThumbs(tool!).card![1]).toMatchObject({ type: "image", width: 420 });
    expect(performance.now() - start).toBeLessThan(5);
    expect(withOriginals("warm1", withThumbs(details.details("warm1")!), events)!.card).toEqual([{ type: "code", text: "x" }, { type: "image", ref: `data:image/png;base64,${pic}` }]);
    expect(withOriginals(user!.id, details.details(user!.id)!, events)!.card).toEqual([{ type: "image", ref: `data:image/png;base64,${typed}` }]);
    expect(withOriginals("other", details.details("warm1")!, events)).toBeUndefined();
  }, 30_000);

  test("an image that cannot be shown small is an omitted image block", () => {
    const { item } = shot([image("x".repeat(100_000), "image/webp")]);
    expect(item.card).toEqual([{ type: "image", omitted: true }] as unknown as CardBlock[]);
  });

  test("thumbnails do not count toward the 16 KB and are not the blocks left out", () => {
    const card = [{ type: "code", text: "x".repeat(20_000) }, { type: "image", ref: `data:image/png;base64,${"A".repeat(30_000)}` }] as CardBlock[];
    const { shown } = fitCard(card);
    expect(shown[0]).toEqual({ type: "code", omitted: true } as unknown as CardBlock);
    expect(shown[1]).toEqual(card[1]!);
    expect(fitCard([card[1]!]).cut).toBe(false);
  });
});

describe("events", () => {
  test("a renderer that says its events are the user's words shows the whole line as a user message", () => {
    const renderers = {
      forTool: () => undefined,
      forEvent: () => ({ plugin: "jade/steer", renderer: { event: "said", as: "user", render: () => ({ line: "first\nsecond" }) } }),
    } as unknown as Renderers;
    const out: Item[] = [];
    new Items({ cwd: process.cwd(), renderers, live: false, warn: () => {}, emit: (_op, item) => out.push(item) }).event({
      id: "e1",
      seq: 1,
      type: "jade/steer/said",
      origin: { by: "plugin", id: "jade/steer" },
      data: { text: "wait" },
    } as unknown as LogEvent);
    expect(out).toEqual([{ kind: "event", id: "e1", seq: 1, plugin: "jade/steer", line: "first\nsecond", as: "user" }]);
  });
});

describe("sub-agents", () => {
  test("a running call gets child when its sub-agent opens; a finished one gets it from tool.completed", () => {
    const renderers = { forTool: () => undefined, forEvent: () => undefined } as unknown as Renderers;
    let last: Item | undefined;
    const items = new Items({ cwd: process.cwd(), renderers, live: true, warn: () => {}, emit: (_op, item) => (last = item) });
    const feed = (e: object) => items.event({ origin: { by: "host" }, ...e } as unknown as LogEvent);
    feed({ id: "e1", seq: 1, type: "model.responded", data: { content: [{ kind: "tool_use", id: "c1", name: "task", input: {}, origin, trust: "trusted" }] } });
    feed({ id: "e2", seq: 2, type: "tool.decided", data: { toolUseId: "c1", decision: "allow", input: {} } });
    expect(items.linkChild("nope", "kid")).toBe(false);
    expect(items.linkChild("e2", "kid")).toBe(true);
    expect(last).toMatchObject({ kind: "tool", state: "running", child: "kid" });
    feed({ id: "e3", seq: 3, type: "tool.completed", data: { toolUseId: "c1", content: [], isError: false, child: { sessionId: "kid", seq: 9 } } });
    expect(last).toMatchObject({ kind: "tool", state: "done", child: "kid" });
    // 结束了的调用：不再找得到
    expect(items.linkChild("e2", "kid")).toBe(false);
    // 日志里重新算的：child 来自 tool.completed
    let again: Item | undefined;
    const fresh = new Items({ cwd: process.cwd(), renderers, live: false, warn: () => {}, emit: (_op, item) => (again = item) });
    for (const [type, data] of [
      ["model.responded", { content: [{ kind: "tool_use", id: "c2", name: "task", input: {}, origin, trust: "trusted" }] }],
      ["tool.decided", { toolUseId: "c2", decision: "allow", input: {} }],
      ["tool.completed", { toolUseId: "c2", content: [], isError: false, child: { sessionId: "kid2", seq: 3 } }],
    ] as const)
      fresh.event({ origin: { by: "host" }, id: type, seq: 1, type, data } as unknown as LogEvent);
    expect(again).toMatchObject({ kind: "tool", child: "kid2" });
  });

  test("in a sub-agent's conversation the parent's instructions (origin runtime) are user items", () => {
    const renderers = { forTool: () => undefined, forEvent: () => undefined } as unknown as Renderers;
    const out: Item[] = [];
    const input = { id: "i", seq: 1, type: "input.received", origin: { by: "host" }, data: { kind: "message", content: [{ kind: "text", text: "look", origin: { by: "runtime" }, trust: "trusted" }] } };
    new Items({ cwd: process.cwd(), renderers, live: false, warn: () => {}, emit: (_op, item) => out.push(item) }).event(input as unknown as LogEvent);
    expect(out).toEqual([]);
    new Items({ cwd: process.cwd(), renderers, live: false, child: true, warn: () => {}, emit: (_op, item) => out.push(item) }).event(input as unknown as LogEvent);
    expect(out).toEqual([{ kind: "user", id: "u1", seq: 1, text: "look" }]);
  });
});

describe("replayOf", () => {
  test("events fed after replaying a log give the same items and details as replaying the whole log", () => {
    const renderers = { forTool: () => undefined, forEvent: () => undefined } as unknown as Renderers;
    const user = { by: "user" } as const;
    const events = (
      [
        ["input.received", { kind: "message", content: [{ kind: "text", text: "go", origin: user, trust: "trusted" }] }],
        ["model.responded", { content: [{ kind: "text", text: "on it", origin, trust: "trusted" }, { kind: "tool_use", id: "c1", name: "t", input: {}, origin, trust: "trusted" }] }],
        ["tool.decided", { toolUseId: "c1", decision: "allow", input: {} }],
        ["tool.completed", { toolUseId: "c1", content: [{ kind: "text", text: "first", origin, trust: "trusted" }], isError: false }],
        ["model.responded", { content: [{ kind: "tool_use", id: "c2", name: "t", input: {}, origin, trust: "trusted" }] }],
        ["tool.decided", { toolUseId: "c2", decision: "allow", input: {} }],
        ["tool.completed", { toolUseId: "c2", content: [{ kind: "text", text: "second", origin, trust: "trusted" }], isError: true }],
        ["model.responded", { content: [{ kind: "text", text: "done", origin, trust: "trusted" }] }],
        ["turn.ended", { reason: "end" }],
      ] as const
    ).map(([type, data], i) => ({ v: 1, id: `e${i + 1}`, seq: i + 1, at: i, type, data, origin: { by: "host" } }) as unknown as LogEvent);
    const opts = { cwd: process.cwd(), renderers, warn: () => {} };
    const whole = itemsOf(events, opts);
    expect(whole.items.map((i) => i.kind)).toContain("tool");
    for (let at = 0; at <= events.length; at++) {
      const r = replayOf(events.slice(0, at), opts);
      for (const e of events.slice(at)) r.event(e);
      expect(r.items()).toEqual(whole.items);
      for (const i of whole.items) expect(r.details.details(i.id)).toEqual(whole.details.details(i.id));
    }
  });
});
