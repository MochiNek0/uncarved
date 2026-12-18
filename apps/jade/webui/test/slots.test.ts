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
    expect(reg.panels().map((p) => p.id)).toEqual(["tab"]);
    expect(reg.block("chart")?.plugin).toBe("acme/demo");
    expect(reg.theme("warm")?.vars).toEqual({ "--bg": "#faf8f5" });
    expect(reg.string("ja", "settings")).toBe("設定");
    expect(reg.locales()).toEqual([{ key: "ja", label: "日本語" }]);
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
    for (const cmd of ["model", "mode", "plugins", "suggest", "computer", "search"]) {
      expect(reg.hiddenCommands().has(cmd)).toBe(true);
    }

    // models/price-draft 正常往返与错误校验
    const p = { currency: "CNY" as const, input: 2, output: 8, rules: [{ times: [{ from: "00:30", to: "08:30" }], scale: 0.5 }] };
    expect(priceFromDraft(priceDraft(p))).toEqual(p);
    expect(priceSummary(p, "zh")).toBe("输入 ¥2 · 输出 ¥8 · 1 条按时间的价格");
    const badRange = { ...priceDraft(p), rules: [{ ...priceDraft(p).rules[0]!, times: "00:30-08:30-12:00" }] };
    expect(() => priceFromDraft(badRange)).toThrow("HH:MM-HH:MM");
    const badTz = { ...priceDraft(p), rules: [{ ...priceDraft(p).rules[0]!, tz: "Mars/Phobos" }] };
    expect(() => priceFromDraft(badTz)).toThrow("unknown time zone");
  });
});
