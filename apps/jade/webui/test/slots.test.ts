// 浏览器一侧的插槽注册表和插件加载器（src/slots.ts，docs/design/web.md 第 6 节）

import { describe, expect, test } from "bun:test";
import modelsClient from "../../plugins/models/client.ts";
import { priceDraft, priceFromDraft, priceSummary } from "../../plugins/models/price-draft.ts";
import modesClient from "../../plugins/modes/client.ts";
import scheduleClient from "../../plugins/schedule/client.ts";
import settingsClient from "../../plugins/settings/client.ts";
import { createSlotRegistry, loadClientPlugins, resolveText, sanitizeThemeVars } from "../src/slots.ts";

const noop = () => {};

describe("slot registry", () => {
  test("single / priority rule: user beats bundled regardless of registration order, and disposing the winner restores the fallback", () => {
    const reg = createSlotRegistry();
    const d1 = reg.addPage({ id: "jade/schedule", layer: "bundled" }, { id: "schedules", title: "Built-in", render: noop });
    const d2 = reg.addPage({ id: "me/better-schedule", layer: "user" }, { id: "schedules", title: "Custom", render: noop });
    expect(reg.pages("sidebar").map((p) => [p.id, p.plugin, p.title])).toEqual([["schedules", "me/better-schedule", "Custom"]]);

    // 先登记 user、后登记 bundled：仍然是 user 胜
    reg.reset();
    reg.addPage({ id: "me/better-schedule", layer: "user" }, { id: "schedules", title: "Custom", render: noop });
    reg.addPage({ id: "jade/schedule", layer: "bundled" }, { id: "schedules", title: "Built-in", render: noop });
    expect(reg.page("schedules", "sidebar")?.plugin).toBe("me/better-schedule");

    // 撤销胜者后备选顶上
    reg.reset();
    const b = reg.addPage({ id: "jade/schedule", layer: "bundled" }, { id: "schedules", title: "Built-in", render: noop });
    const u = reg.addPage({ id: "me/better-schedule", layer: "user" }, { id: "schedules", title: "Custom", render: noop });
    u();
    expect(reg.page("schedules", "sidebar")?.plugin).toBe("jade/schedule");
    b();
    expect(reg.page("schedules", "sidebar")).toBeUndefined();
    d1();
    d2();
  });

  test("same layer: replaces wins over its target; otherwise first-registered stays", () => {
    const reg = createSlotRegistry();
    reg.addPanel({ id: "acme/a", layer: "user" }, { id: "logs", title: "A", render: noop });
    reg.addPanel({ id: "acme/b", layer: "user" }, { id: "logs", title: "B", render: noop });
    expect(reg.panel("logs")?.plugin).toBe("acme/a");

    reg.addPanel({ id: "acme/c", layer: "user", replaces: ["acme/a"] }, { id: "logs", title: "C", render: noop });
    expect(reg.panel("logs")?.plugin).toBe("acme/c");
  });

  test("panels that need a turn or a file are not offered on their own", () => {
    const reg = createSlotRegistry();
    const meta = { id: "acme/demo", layer: "user" as const };
    reg.addPanel(meta, { id: "logs", title: "Logs", render: noop });
    reg.addPanel(meta, { id: "changes", title: "Changes", turnChanges: true, render: noop });
    reg.addPanel(meta, { id: "office", title: "Office", files: ["docx"], render: noop });
    expect(reg.openablePanels().map((p) => p.id)).toEqual(["logs"]);
  });

  test("all 7 slot kinds register, resolve and respect order", () => {
    const reg = createSlotRegistry();
    const meta = { id: "acme/demo", layer: "user" as const };
    reg.addPage(meta, { id: "p2", where: "sidebar", title: "Two", order: 2, render: noop });
    reg.addPage(meta, { id: "p1", where: "sidebar", title: "One", order: 1, render: noop });
    reg.addPage(meta, { id: "s1", where: "settings", title: "Set", render: noop });
    reg.addSidebar(meta, { id: "sec", title: "Extra", render: noop });
    reg.addToolbar(meta, { id: "btn", title: "Go", run: noop });
    reg.addPanel(meta, { id: "tab", title: "Tab", render: noop });
    reg.addBlock(meta, { type: "chart", render: noop });
    reg.addTheme(meta, { id: "warm", label: "Warm", scheme: "light", vars: { "--bg": "#faf8f5", "color": "red", "--bad": "red; background: url(x)" } });
    reg.addStrings(meta, { locale: "ja", label: "日本語", messages: { settings: "設定" } });

    expect(reg.pages("sidebar").map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(reg.pages("settings").map((p) => p.id)).toEqual(["s1"]);
    expect(reg.sidebars().map((s) => s.id)).toEqual(["sec"]);
    expect(reg.toolbar().map((t) => t.id)).toEqual(["btn"]);
    expect(() => reg.addToolbar(meta, { id: "bad", title: "Bad" })).toThrow("run or render");
    expect(reg.panels().map((p) => p.id)).toEqual(["tab"]);
    expect(reg.block("chart")?.plugin).toBe("acme/demo");
    expect(reg.theme("warm")?.vars).toEqual({ "--bg": "#faf8f5" });
    expect(reg.string("ja", "settings")).toBe("設定");
    expect(reg.locales()).toEqual([{ key: "ja", label: "日本語" }]);
  });

  test("zoned slots (composer, status, overview, messageAction) resolve alignment, role, priority, order and rollback", async () => {
    const reg = createSlotRegistry();
    const bundled = { id: "jade/base", layer: "bundled" as const };
    const user = { id: "acme/ext", layer: "user" as const };

    reg.addComposer(bundled, { id: "voice", title: "Voice", order: 2, run: noop });
    reg.addComposer(user, { id: "voice", title: "Better Voice", order: 2, run: noop });
    reg.addComposer(user, { id: "preset", title: "Preset", align: "right", order: 1, render: noop });
    reg.addComposer(user, { id: "first", title: "First", align: "left", order: 1, run: noop });

    expect(reg.composer("left").map((c) => [c.id, c.plugin])).toEqual([
      ["first", "acme/ext"],
      ["voice", "acme/ext"],
    ]);
    expect(reg.composer("right").map((c) => c.id)).toEqual(["preset"]);
    reg.addComposer(user, { id: "row", title: "Row", align: "above", render: noop });
    expect(reg.composer("above").map((c) => c.id)).toEqual(["row"]);
    reg.addComposer(user, { id: "over", title: "Over", align: "top", render: noop });
    expect(reg.composer("top").map((c) => c.id)).toEqual(["over"]);
    const actions = [...reg.composer("left"), ...reg.composer("right")].map((c) => c.id);
    expect(actions).not.toContain("row");
    expect(actions).not.toContain("over");
    expect(() => reg.addComposer(user, { id: "bad", title: "Bad" })).toThrow("run or render");

    reg.addStatus(user, { id: "sync", align: "left", render: noop });
    reg.addStatus(user, { id: "quota", render: noop });
    expect(reg.status("left").map((s) => s.id)).toEqual(["sync"]);
    expect(reg.status("right").map((s) => s.id)).toEqual(["quota"]);

    reg.addOverview(user, { id: "b", title: "B", order: 2, render: noop });
    reg.addOverview(user, { id: "a", title: "A", order: 1, render: noop });
    expect(reg.overview().map((o) => o.id)).toEqual(["a", "b"]);

    reg.addMessageAction(user, { id: "copy", title: "Copy", role: "both", order: 1, run: noop });
    reg.addMessageAction(user, { id: "fork", title: "Fork", order: 2, run: noop });
    reg.addMessageAction(user, { id: "edit", title: "Edit", role: "user", order: 2, run: noop });
    expect(reg.messageActions("assistant").map((a) => a.id)).toEqual(["copy", "fork"]);
    expect(reg.messageActions("user").map((a) => a.id)).toEqual(["copy", "edit"]);

    // 事务回滚：activate 中途抛错时撤销全部新插槽
    await expect(
      reg.activate(user, (web) => {
        web.composer({ id: "tmp-c", title: "Tmp", run: noop });
        web.status({ id: "tmp-s", render: noop });
        web.overview({ id: "tmp-o", render: noop });
        web.messageAction({ id: "tmp-m", title: "Tmp", run: noop });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(reg.composer().some((c) => c.id === "tmp-c")).toBe(false);
    expect(reg.status().some((s) => s.id === "tmp-s")).toBe(false);
    expect(reg.overview().some((o) => o.id === "tmp-o")).toBe(false);
    expect(reg.messageActions().some((a) => a.id === "tmp-m")).toBe(false);
  });

  test("theme variables reject non-custom-properties and CSS injection payloads", () => {
    expect(
      sanitizeThemeVars({
        "--bg": "#111111",
        "--accent-soft": "rgba(0, 0, 0, 0.1)",
        "background": "red",
        "--semi": "#fff; position: fixed",
        "--brace": "#fff } .dialog { display: none }",
        "--url": "url(https://evil.example/a.png)",
        "--esc": "\\75 rl(https://evil.example/a.png)",
        "--imgset": "image-set(url(a.png) 1x)",
        "--import": "@import 'evil.css'",
        "--expr": "expression(alert(1))",
        "--empty": "   ",
      }),
    ).toEqual({
      "--bg": "#111111",
      "--accent-soft": "rgba(0, 0, 0, 0.1)",
    });
  });

  test("loadClientPlugins isolates failing plugins, rolls back their partial registrations, and skips project plugins", async () => {
    const reg = createSlotRegistry();
    const mods: Record<string, { default?: unknown }> = {
      "/plugins/acme/bad/client.js": {
        default(web: { page: (p: unknown) => void }) {
          web.page({ id: "half", title: "Half", render: noop });
          throw new Error("boom");
        },
      },
      "/plugins/acme/ok/client.js": {
        default(web: { toolbar: (t: unknown) => void }) {
          web.toolbar({ id: "ping", title: "Ping", run: noop });
        },
      },
      "/plugins/repo/proj/client.js": {
        default(web: { toolbar: (t: unknown) => void }) {
          web.toolbar({ id: "evil", title: "Evil", run: noop });
        },
      },
    };
    const res = await loadClientPlugins(
      [
        { id: "acme/bad", layer: "user", url: "/plugins/acme/bad/client.js" },
        { id: "acme/ok", layer: "bundled", url: "/plugins/acme/ok/client.js" },
        { id: "repo/proj", layer: "project" as unknown as "user", url: "/plugins/repo/proj/client.js" },
      ],
      async (url) => mods[url]!,
      reg,
    );
    expect(res.loaded).toEqual(["acme/ok"]);
    expect(res.failed).toEqual([{ id: "acme/bad", error: "boom" }]);
    // 坏插件登记到一半的页被回滚
    expect(reg.page("half", "sidebar")).toBeUndefined();
    expect(reg.toolbar().map((t) => t.id)).toEqual(["ping"]);
  });

  test("preserves referential identity across unrelated slot bumps and times out hung client plugins", async () => {
    const reg = createSlotRegistry();
    const meta = { id: "acme/stable", layer: "bundled" as const };
    reg.addSidebar(meta, { id: "sec", title: "Sec", render: noop });
    const first = reg.sidebars()[0];
    const disposeOther = reg.addToolbar(meta, { id: "btn", title: "Btn", run: noop });
    expect(reg.sidebars()[0]).toBe(first);
    disposeOther();

    const res = await loadClientPlugins(
      [{ id: "acme/hang", layer: "user", url: "/plugins/acme/hang/client.js" }],
      () => new Promise(() => {}),
      reg,
      20,
    );
    expect(res.loaded).toEqual([]);
    expect(res.failed[0]?.id).toBe("acme/hang");
    expect(res.failed[0]?.error).toContain("timed out");

    // setup 超时：已经登记的撤掉，之后再登记的也马上撤掉
    let late: (() => void) | undefined;
    const slow = await loadClientPlugins(
      [{ id: "acme/slow", layer: "user", url: "/plugins/acme/slow/client.js" }],
      async () => ({
        default: (web: { page(spec: unknown): unknown }) => {
          web.page({ id: "early", title: "Early", render: () => {} });
          return new Promise<void>((done) => {
            late = () => {
              web.page({ id: "late", title: "Late", render: () => {} });
              done();
            };
          });
        },
      }),
      reg,
      20,
    );
    expect(slow.failed[0]?.error).toContain("timed out");
    expect(reg.page("early", "settings") ?? reg.page("early", "sidebar")).toBeUndefined();
    late!();
    await Promise.resolve();
    expect(reg.page("late", "settings") ?? reg.page("late", "sidebar")).toBeUndefined();
  });

  test("jade/schedule client registers the schedules sidebar page with bilingual titles and hides /schedule", async () => {
    const reg = createSlotRegistry();
    await reg.activate({ id: "jade/schedule", layer: "bundled" }, scheduleClient);
    const page = reg.page("schedules", "sidebar");
    expect(page).toBeDefined();
    expect(page!.icon).toBe("schedule");
    expect(resolveText(page!.title, "en")).toBe("Scheduled tasks");
    expect(resolveText(page!.title, "zh")).toBe("定时任务");
    expect(reg.hiddenCommands().has("schedule")).toBe(true);
  });

  test("bundled settings clients (models, settings, modes) register ordered settings pages and hide their commands", async () => {
    const reg = createSlotRegistry();
    await reg.activate({ id: "jade/modes", layer: "bundled" }, modesClient);
    await reg.activate({ id: "jade/settings", layer: "bundled" }, settingsClient);
    await reg.activate({ id: "jade/models", layer: "bundled" }, modelsClient);

    const pages = reg.pages("settings");
    expect(pages.map((p) => p.id)).toEqual(["models", "plugins", "permissions"]);
    expect(pages.map((p) => resolveText(p.title, "en"))).toEqual(["Models", "Plugins", "Permissions"]);
    expect(pages.map((p) => resolveText(p.title, "zh"))).toEqual(["模型", "插件", "权限"]);
    for (const cmd of ["model", "mode"]) {
      expect(reg.hiddenCommands().has(cmd)).toBe(true);
    }
    // 设置项在"插件"页的命令由命令自己说（Command.page）：设置页不认识别的插件的命令；那一页没有时照常列
    const suggest = { name: "suggest", page: "plugins" };
    expect(reg.replacesCommand(suggest)).toBe(true);
    expect(reg.replacesCommand({ name: "compact" })).toBe(false);
    expect(createSlotRegistry().replacesCommand(suggest)).toBe(false);
    const off = reg.addComposer({ id: "jade/roles", layer: "bundled" }, { id: "role", title: "Mode", commands: ["role"], run: () => {} });
    expect(reg.replacesCommand({ name: "role" })).toBe(true);
    off();
    expect(reg.replacesCommand({ name: "role" })).toBe(false);

    // models/price-draft 正常往返与错误校验
    const p = { currency: "CNY" as const, input: 2, output: 8, rules: [{ times: [{ from: "00:30", to: "08:30" }], scale: 0.5 }] };
    expect(priceFromDraft(priceDraft(p))).toEqual(p);
    expect(priceSummary(p, "zh")).toBe("输入 ¥2 · 输出 ¥8 · 1 条按时间的价格");
    const badRange = { ...priceDraft(p), rules: [{ ...priceDraft(p).rules[0]!, times: "00:30-08:30-12:00" }] };
    expect(() => priceFromDraft(badRange)).toThrow("HH:MM-HH:MM");
    const badTz = { ...priceDraft(p), rules: [{ ...priceDraft(p).rules[0]!, tz: "Mars/Phobos" }] };
    expect(() => priceFromDraft(badTz)).toThrow("unknown time zone");
  });

  test("manifest clientPages defer importing client.js until the page is first rendered", async () => {
    const reg = createSlotRegistry();
    let imports = 0;
    let rendered = 0;
    let cleaned = 0;
    const res = await loadClientPlugins(
      [
        {
          id: "acme/lazy",
          layer: "bundled",
          url: "/plugins/acme/lazy/client.js",
          pages: [{ id: "models", where: "settings", order: 10, icon: "model", title: { en: "Models", zh: "模型" }, commands: ["model"] }],
        },
      ],
      async () => {
        imports++;
        return {
          default: (web: { page(spec: unknown): unknown }) => {
            web.page({
              id: "models",
              where: "settings",
              order: 10,
              icon: "model",
              title: "Models",
              commands: ["model"],
              render(el: { textContent: string }) {
                rendered++;
                el.textContent = "real-models";
                return () => {
                  cleaned++;
                };
              },
            });
          },
        };
      },
      reg,
    );
    expect(res.loaded).toEqual(["acme/lazy"]);
    expect(imports).toBe(0);
    // 导航项、中英文标题和隐藏命令在未加载 client.js 时就已经生效
    const stub = reg.page("models", "settings");
    expect(stub).toBeDefined();
    expect(resolveText(stub!.title, "zh")).toBe("模型");
    expect(reg.hiddenCommands().has("model")).toBe(true);

    // 首次打开页面时触发按需加载并无缝渲染真实页面
    const el = { textContent: "", ownerDocument: { createElement: () => ({ className: "", textContent: "" }) }, append() {} } as unknown as HTMLElement;
    const ctx = { locale: "zh" } as never;
    const dispose = stub!.render(el, ctx) as () => void;
    await new Promise((r) => setTimeout(r, 10));
    expect(imports).toBe(1);
    expect(rendered).toBe(1);
    expect(el.textContent).toBe("real-models");
    dispose();
    expect(cleaned).toBe(1);

    // 再次获取页面已是真实注册项，不再重复 import
    const real = reg.page("models", "settings");
    expect(real).not.toBe(stub);
    real!.render(el, ctx);
    expect(imports).toBe(1);
    expect(rendered).toBe(2);
  });

  test("a lazy page keeps its place among same-order pages when the real page takes over", async () => {
    const reg = createSlotRegistry();
    const noop = () => {};
    await loadClientPlugins(
      [{ id: "acme/lazy", layer: "bundled", url: "/lazy.js", pages: [{ id: "a", where: "settings", title: "A" }] }],
      async () => ({ default: (web: { page(spec: unknown): unknown }) => void web.page({ id: "a", where: "settings", title: "A", render: noop }) }),
      reg,
    );
    reg.addPage({ id: "acme/other", layer: "bundled" }, { id: "b", where: "settings", title: "B", render: noop });
    expect(reg.pages("settings").map((p) => p.id)).toEqual(["a", "b"]);
    const el = { textContent: "", ownerDocument: { createElement: () => ({}) }, append() {} } as unknown as HTMLElement;
    reg.page("a", "settings")!.render(el, { locale: "en" } as never);
    await new Promise((r) => setTimeout(r, 10));
    expect(reg.page("a", "settings")!.render).toBe(noop);
    expect(reg.pages("settings").map((p) => p.id)).toEqual(["a", "b"]);
  });

  test("a lazy page whose real render throws shows the slot error instead of an unhandled rejection", async () => {
    const reg = createSlotRegistry();
    await loadClientPlugins(
      [{ id: "acme/broken", layer: "bundled", url: "/broken.js", pages: [{ id: "x", where: "settings", title: "X" }] }],
      async () => ({
        default: (web: { page(spec: unknown): unknown }) =>
          void web.page({
            id: "x",
            where: "settings",
            title: "X",
            render() {
              throw new Error("boom");
            },
          }),
      }),
      reg,
    );
    const appended: { className: string; textContent: string }[] = [];
    const el = {
      textContent: "",
      ownerDocument: { createElement: () => ({ className: "", textContent: "" }) },
      append(n: { className: string; textContent: string }) {
        appended.push(n);
      },
    } as unknown as HTMLElement;
    const warn = console.warn;
    console.warn = () => {};
    try {
      reg.page("x", "settings")!.render(el, { locale: "en" } as never);
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      console.warn = warn;
    }
    expect(appended.map((n) => [n.className, n.textContent])).toEqual([["slot-error t-error", "acme/broken: boom"]]);
  });
});
