import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { MemoryTrustStore } from "uncarved";
import { FAULT_LIMIT, PluginError, PluginHost, pluginsCommand, ServiceUnavailable, StaleContext } from "../src/index.ts";
import { Scope, serviceHandle, wrap } from "../src/membrane.ts";
import { info, world } from "./helpers.ts";

// 一个注册表服务：别的插件往里注册回调，它负责调用；调用方关闭时撤销它注册的东西
const REGISTRY = `export default { process(ctx) {
  const items = new Map();
  ctx.provide("registry@1", (caller) => ({
    register(name, fn) { items.set(name, fn); caller.onDispose(() => items.delete(name)); },
    run(name, arg) { const fn = items.get(name); if (!fn) throw new Error("no " + name); return fn(arg); },
    names() { return [...items.keys()]; },
  }));
} };`;

describe("activation", () => {
  test("services work across plugins, and callbacks run as their owner", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "reg", provides: ["registry@1"] }, REGISTRY);
    await w.plugin("user", { id: "greet", requires: ["registry@1"] }, `export default { process(ctx) {
      const reg = ctx.require("registry@1");
      reg.register("hello", (who) => "hello " + who);
      reg.register("boom", () => { throw new Error("bad callback"); });
    } };`);
    const host = await PluginHost.start({ roots: w.roots, home: w.home });
    const reg = host.service<{ run(n: string, a?: unknown): unknown; names(): string[] }>("registry@1")!;
    expect(reg.run("hello", "jade")).toBe("hello jade");
    // 回调出错：归注册它的插件，交给调用方处理，不隔离谁
    let err: unknown;
    try {
      reg.run("boom");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PluginError);
    expect((err as PluginError).plugin).toBe("greet");
    expect(info(host, "greet").state).toBe("active");
    await host.close();
  });

  test("a failing activation is rolled back and its dependents are skipped with the reason", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "reg", provides: ["registry@1"] }, REGISTRY);
    await w.plugin("user", { id: "half", provides: ["half@1"], requires: ["registry@1"] }, `export default { process(ctx) {
      ctx.require("registry@1").register("left-behind", () => 1);
      ctx.provide("half@1", {});
      throw new Error("oops");
    } };`);
    await w.plugin("user", { id: "needs-half", requires: ["half@1"] }, `export default {};`);
    const host = await w.start();
    expect(info(host, "half")).toMatchObject({ state: "failed", reason: "oops" });
    expect(info(host, "needs-half")).toMatchObject({ state: "skipped", reason: "requires half@1: its provider half failed to activate" });
    // 注册的东西撤销了，服务也没留下
    expect(host.service<{ names(): string[] }>("registry@1")!.names()).toEqual([]);
    expect(host.service("half@1")).toBeUndefined();
    expect(w.reports.join("\n")).toContain("plugin half failed to activate: oops");
    await host.close();
  });

  test("a plugin skipped because its provider is disabled is reported at launch", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "sh", provides: ["shell@1"] }, `export default { process(ctx) { ctx.provide("shell@1", {}); } };`);
    await w.plugin("bundled", { id: "checks", requires: ["shell@1"] }, `export default {};`);
    await writeFile(path.join(w.home, "plugins.json"), JSON.stringify({ disabled: ["sh"] }));
    const host = await w.start();
    expect(w.reports).toContain("plugin checks is not loaded: requires shell@1: its provider sh is disabled");
    await host.close();
  });

  test("the frontend that is not selected, and what only it serves, are skipped quietly", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "tui", provides: ["frontend@1", "tui@1"], frontend: { name: "tui", default: true } }, `export default {};`);
    await w.plugin("bundled", { id: "print", provides: ["frontend@1"], frontend: { name: "print", flag: "-p" } }, `export default {};`);
    await w.plugin("bundled", { id: "tui-extra", requires: ["tui@1"] }, `export default {};`);
    const host = await w.start({ flags: ["-p"] });
    expect(info(host, "tui-extra")).toMatchObject({ state: "skipped" });
    expect(w.reports.filter((r) => r.includes("is not loaded"))).toEqual([]);
    await host.close();
  });

  test("a plugin must provide every service it declares", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "liar", provides: ["x@1"] }, `export default { process() {} };`);
    const host = await w.start();
    expect(info(host, "liar")).toMatchObject({ state: "failed", reason: "declares x@1 in provides but did not provide it" });
    await host.close();
  });

  test("undeclared services cannot be used", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "reg", provides: ["registry@1"] }, REGISTRY);
    await w.plugin("bundled", { id: "sneaky" }, `export default { process(ctx) { ctx.service("registry@1"); } };`);
    const host = await w.start();
    expect(info(host, "sneaky").reason).toContain("registry@1 is not declared in plugin.json");
    await host.close();
  });

  test("entries outside the plugin directory and bad modules fail without stopping the others", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "escape", entry: "../x.mjs" }, "");
    await w.plugin("bundled", { id: "throws-on-import" }, `throw new Error("top level");`);
    await w.plugin("bundled", { id: "ok" }, `export default {};`);
    const host = await w.start();
    expect(info(host, "escape").reason).toContain("outside the plugin directory");
    expect(info(host, "throws-on-import")).toMatchObject({ state: "failed", reason: "top level" });
    expect(info(host, "ok").state).toBe("active");
    await host.close();
  });

  test("effects are cleaned up in reverse order on close", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "fx" }, `export const log = []; export default { async process(ctx) {
      await ctx.effect(() => () => globalThis.__fx.push("first"));
      await ctx.effect(() => () => globalThis.__fx.push("second"));
    } };`);
    const g = globalThis as { __fx?: string[] };
    g.__fx = [];
    const host = await w.start();
    await host.close();
    expect(g.__fx).toEqual(["second", "first"]);
    delete g.__fx;
  });
});

describe("isolation", () => {
  test("an uncaught error from a plugin's code quarantines only that plugin", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "reg", provides: ["registry@1"] }, REGISTRY);
    await w.plugin("user", { id: "bad", requires: ["registry@1"] }, `
      async function later() { await null; throw new Error("thrown later in a timer"); }
      export default { process(ctx) {
        globalThis.__badCtx = ctx;
        ctx.require("registry@1").register("make", () => later().catch((err) => ({ err })));
      } };`);
    const host = await w.start();
    const reg = host.service<{ run(n: string): Promise<{ err: Error }>; names(): string[] }>("registry@1")!;
    // 拿到一个插件里没人接住的错误：靠错误栈归属（bun 下 Promise rejection 拿不到 AsyncLocalStorage，5.3）
    const { err } = await reg.run("make");
    host.handleUncaught(err);
    await Bun.sleep(10);
    expect(info(host, "bad")).toMatchObject({ state: "quarantined", reason: "thrown later in a timer" });
    expect(info(host, "reg").state).toBe("active");
    expect(reg.names()).toEqual([]); // 它的注册撤销了
    // 留着旧 ctx 的代码再用它：StaleContext
    const g = globalThis as { __badCtx?: { require(s: string): unknown } };
    expect(() => g.__badCtx!.require("registry@1")).toThrow(StaleContext);
    delete g.__badCtx;
    await host.close();
  });

  test("a quarantined provider's service becomes unavailable but its dependents keep running", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "reg", provides: ["registry@1"] }, REGISTRY);
    await w.plugin("user", { id: "user", requires: ["registry@1"] }, `export default { process(ctx) {
      const reg = ctx.require("registry@1");
      globalThis.__useReg = () => reg.names();
    } };`);
    const host = await w.start();
    await host.quarantine("reg", "test");
    const g = globalThis as { __useReg?: () => unknown };
    expect(() => g.__useReg!()).toThrow(ServiceUnavailable);
    expect(info(host, "user").state).toBe("active");
    delete g.__useReg;
    await host.close();
  });

  test("errors nobody can be blamed for are recorded, not fatal", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "ok" }, `export default {};`);
    const host = await w.start();
    host.handleUncaught(new Error("from nowhere"));
    await host.close();
    expect(info(host, "ok").state).toBe("active");
    const faults = JSON.parse(await readFile(path.join(w.home, "state", "faults.json"), "utf8"));
    expect(faults.unattributed[0].error).toContain("from nowhere");
  });
});

describe("cli@1", () => {
  test("plugins register jade <subcommand>; jade's own words and bad names are refused, a taken name is skipped and reported; a quarantined plugin's subcommands go away", async () => {
    const w = await world();
    await w.plugin("user", { id: "a", optional: ["cli@1"] }, `export default { process(ctx) {
      const cli = ctx.service("cli@1");
      cli.register({ name: "hello", run: (argv) => "hi " + argv.join(" ") });
      globalThis.__cliErrors = [];
      for (const name of ["plugins", "update", "Bad Name", "hello"]) {
        try { cli.register({ name, run: () => {} }); } catch (e) { globalThis.__cliErrors.push(e.message); }
      }
    } };`);
    const host = await w.start();
    const g = globalThis as { __cliErrors?: string[] };
    // 核心服务抛出的错误和插件提供的服务一样，带着 "plugin jade (cli@1.register)" 的前缀
    expect(g.__cliErrors!.map((m) => m.replace(/^plugin jade \(cli@1\.register\): /, ""))).toEqual([
      '"jade plugins" belongs to jade itself',
      '"jade update" belongs to jade itself',
      'invalid jade subcommand name "Bad Name"',
    ]);
    expect(w.reports).toContain('"jade hello" from a was skipped: a already registered it');
    delete g.__cliErrors;
    const hello = host.cliCommand("hello")!;
    expect(hello.plugin).toBe("a");
    expect(await hello.command.run(["there"], { log: () => {}, signal: new AbortController().signal })).toBe("hi there");
    await host.quarantine("a", "test");
    expect(host.cliCommand("hello")).toBeUndefined();
    await host.close();
  });

  test("user-layer cli subcommand overrides bundled and restores bundled on quarantine; project cannot override bundled", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "b", optional: ["cli@1"] }, `export default { process(ctx) {
      ctx.service("cli@1").register({ name: "demo", run: () => "bundled" });
    } };`);
    await w.plugin("user", { id: "u", optional: ["cli@1"] }, `export default { process(ctx) {
      ctx.service("cli@1").register({ name: "demo", run: () => "user" });
    } };`);
    await w.plugin("project", { id: "p", optional: ["cli@1"] }, `export default { process(ctx) {
      ctx.service("cli@1").register({ name: "demo", run: () => "project" });
    } };`);
    const host = await w.start({ trust: { trust: new MemoryTrustStore(), confirm: async () => true } });
    try {
      expect(host.cliCommand("demo")?.plugin).toBe("u");
      expect(w.reports).toContain('"jade demo" from p was skipped: u already registered it');
      await host.quarantine("u", "test");
      expect(host.cliCommand("demo")?.plugin).toBe("b");
    } finally {
      await host.close();
    }
  });
});

describe("crash loops", () => {
  test(`a plugin that faults in ${FAULT_LIMIT} launches in a row is disabled until enabled again`, async () => {
    const w = await world();
    await w.plugin("user", { id: "flaky" }, `export default { process() { throw new Error("always"); } };`);
    for (let i = 0; i < FAULT_LIMIT; i++) {
      const host = await w.start();
      expect(info(host, "flaky").state).toBe("failed");
      await host.close();
    }
    expect(w.reports.at(-1)).toContain("will be disabled from the next launch");

    const host = await w.start();
    expect(info(host, "flaky").state).toBe("disabled");
    expect(info(host, "flaky").reason).toContain("jade plugins enable flaky");
    await host.close();
    // 停用期间的启动没加载它，不清掉它的记录：还看得到是因为什么停用的
    const later = await w.start();
    expect(info(later, "flaky").reason).toContain(`disabled after ${FAULT_LIMIT} faulty launches`);
    expect(info(later, "flaky").reason).toContain("always");
    await later.close();

    expect(await pluginsCommand(["enable", "flaky"], { roots: w.roots, home: w.home })).toBe("enabled flaky");
    const again = await w.start();
    expect(info(again, "flaky").state).toBe("failed"); // 又试了一次
    await again.close();
  });

  test("a clean launch resets the streak", async () => {
    const w = await world();
    await w.plugin("user", { id: "sometimes" }, `export default { process() { if (globalThis.__fail) throw new Error("x"); } };`);
    const g = globalThis as { __fail?: boolean };
    for (const fail of [true, true, false, true, true]) {
      g.__fail = fail;
      const host = await w.start();
      await host.close();
    }
    delete g.__fail;
    const host = await w.start();
    expect(info(host, "sometimes").state).not.toBe("disabled");
    await host.close();
  });
});

describe("rescue CLI", () => {
  test("list shows states and reasons without running plugin code; disable takes effect next launch", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "tui", provides: ["ui@1"] }, `globalThis.__ran = true; export default {};`);
    await w.plugin("project", { id: "repo/ui", provides: ["ui@1"] }, `export default {};`);
    await mkdir(path.join(w.home, "roots", "user", "broken"), { recursive: true });
    const opts = { roots: w.roots, home: w.home };

    const out = await pluginsCommand(["list"], opts);
    expect((globalThis as { __ran?: boolean }).__ran).toBeUndefined();
    expect(out).toContain("tui@1.0.0  bundled  active");
    expect(out).toContain("repo/ui@1.0.0  project  conflict  a project plugin cannot override the bundled provider of ui@1 (tui)");
    expect(out).toContain("broken");
    expect(out).toContain("ui@1  tui");

    expect(await pluginsCommand(["disable", "tui"], opts)).toBe("disabled tui");
    const host = await w.start();
    expect(info(host, "tui")).toMatchObject({ state: "disabled", reason: "disabled in plugins.json" });
    await host.close();
    expect(() => pluginsCommand(["frobnicate"], opts)).toThrow("usage");
  });
});

describe("trust@1", () => {
  test("confirmations are kept per plugin and survive a restart", async () => {
    const w = await world();
    const code = (name: string) => `export default { process(ctx) { globalThis.__trust ??= {}; globalThis.__trust[${JSON.stringify(name)}] = ctx.require("trust@1"); } };`;
    await w.plugin("user", { id: "a", requires: ["trust@1"] }, code("a"));
    await w.plugin("user", { id: "b", requires: ["trust@1"] }, code("b"));
    const g = globalThis as { __trust?: Record<string, { has(h: string): Promise<boolean>; add(h: string, where: string): Promise<void> }> };
    let host = await w.start();
    await Promise.all([g.__trust!.a!.add("h1", "/repo"), g.__trust!.a!.add("h2", "/repo")]);
    expect(await g.__trust!.a!.has("h1")).toBe(true);
    expect(await g.__trust!.a!.has("h2")).toBe(true);
    // 别的插件查不到
    expect(await g.__trust!.b!.has("h1")).toBe(false);
    await host.close();
    delete g.__trust;
    host = await w.start();
    expect(await g.__trust!.a!.has("h1")).toBe(true);
    expect(await g.__trust!.b!.has("h2")).toBe(false);
    await host.close();
    delete g.__trust;
  });
});

describe("jade@1 client & call", () => {
  test("manifest client/replaces appear on jade@1.plugins(), and jade@1.call invokes only the plugin's own non-project service through the membrane", async () => {
    const w = await world();
    await w.plugin(
      "bundled",
      { id: "acme/svc", provides: ["svc@1"], exposes: { "svc@1": ["echo", "boom", "trap"] }, client: "./client.js" },
      `export default { process(ctx) { ctx.provide("svc@1", { echo: (x) => "hi:" + x, boom: () => { throw new Error("nope"); }, get trap() { return () => "nope"; }, hidden: () => "no" }); } };`,
    );
    await w.plugin(
      "bundled",
      { id: "acme/internal", provides: ["internal@1"] },
      `export default { process(ctx) { ctx.provide("internal@1", { secret: () => "no" }); } };`,
    );
    await w.plugin(
      "bundled",
      { id: "acme/plain", requires: ["jade@1"] },
      `export default { process(ctx) { globalThis.__jadePlain = ctx.require("jade@1"); } };`,
    );
    await w.plugin(
      "user",
      { id: "acme/front", requires: ["jade@1"], replaces: ["jade/other"], client: "./ui.js", frontend: { name: "front", default: true } },
      `export default { process(ctx) { globalThis.__jadeFront = ctx.require("jade@1"); } };`,
    );
    const host = await w.start();
    const g = globalThis as {
      __jadeFront?: { plugins(): { id?: string; client?: string; replaces?: string[] }[]; call(p: string, s: string, m: string, a?: unknown[]): Promise<unknown> };
      __jadePlain?: { call(p: string, s: string, m: string, a?: unknown[]): Promise<unknown> };
    };
    try {
      const ps = g.__jadeFront!.plugins();
      expect(ps.find((p) => p.id === "acme/svc")).toMatchObject({ client: "./client.js" });
      expect(ps.find((p) => p.id === "acme/front")).toMatchObject({ client: "./ui.js", replaces: ["jade/other"] });

      expect(await g.__jadeFront!.call("acme/svc", "svc@1", "echo", ["world"])).toBe("hi:world");
      // 经过膜，抛出的错误是 PluginError 且归属提供者
      let caught: unknown;
      try {
        await g.__jadeFront!.call("acme/svc", "svc@1", "boom", []);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(PluginError);
      expect((caught as PluginError).plugin).toBe("acme/svc");
      // 冒充别的插件、调核心服务、调无 client 的插件、调 getter、或由非前端插件调用均被拒
      await expect(g.__jadeFront!.call("acme/other", "svc@1", "echo", ["x"])).rejects.toThrow("does not provide");
      await expect(g.__jadeFront!.call("jade", "jade@1", "plugins", [])).rejects.toThrow("cannot be called");
      await expect(g.__jadeFront!.call("acme/internal", "internal@1", "secret", [])).rejects.toThrow("does not expose internal@1.secret");
      await expect(g.__jadeFront!.call("acme/svc", "svc@1", "hidden", [])).rejects.toThrow("does not expose svc@1.hidden");
      await expect(g.__jadeFront!.call("acme/svc", "svc@1", "trap", [])).rejects.toThrow("has no method");
      await expect(g.__jadePlain!.call("acme/svc", "svc@1", "echo", ["x"])).rejects.toThrow("only frontend plugins");
    } finally {
      await host.close();
      delete g.__jadeFront;
      delete g.__jadePlain;
    }
  });
});

describe("lightweight frontend & lazy activation", () => {
  test("a frontend with sessions: false only activates itself and its dependencies, while jade@1.plugins() still reports planned clients", async () => {
    const w = await world();
    const g = globalThis as { __boot?: string[]; __webJade?: { plugins(): { id?: string; state: string; client?: string; clientPages?: unknown[] }[] } };
    g.__boot = [];
    await w.plugin(
      "bundled",
      { id: "acme/web", provides: ["frontend@1"], optional: ["jade@1"], frontend: { name: "web", flag: "--web", sessions: false } },
      `export default { process(ctx) { globalThis.__boot.push("web"); globalThis.__webJade = ctx.service("jade@1"); ctx.provide("frontend@1", { run: async () => 0 }); } };`,
    );
    await w.plugin(
      "bundled",
      {
        id: "acme/heavy",
        client: "./client.js",
        clientPages: [{ id: "heavy", where: "settings", title: { en: "Heavy", zh: "重插件" } }],
      },
      `export default { process() { globalThis.__boot.push("heavy"); } };`,
    );
    const host = await w.start({ flags: ["--web"] });
    try {
      expect(g.__boot).toEqual(["web"]);
      const heavy = g.__webJade!.plugins().find((p) => p.id === "acme/heavy");
      expect(heavy).toMatchObject({ state: "active", client: "./client.js", clientPages: [{ id: "heavy", where: "settings" }] });
    } finally {
      await host.close();
      delete g.__boot;
      delete g.__webJade;
    }
  });

  test("activation: session defers import until prepareSession(), and on-demand defers until jade@1.call", async () => {
    const w = await world();
    const g = globalThis as { __lazy?: string[]; __lazyFront?: { call(p: string, s: string, m: string, a?: unknown[]): Promise<unknown>; services(): { service: string; provider: string }[] } };
    g.__lazy = [];
    await w.plugin(
      "bundled",
      { id: "acme/front", requires: ["jade@1"], frontend: { name: "front", default: true } },
      `export default { process(ctx) { globalThis.__lazy.push("front"); globalThis.__lazyFront = ctx.require("jade@1"); } };`,
    );
    await w.plugin(
      "bundled",
      { id: "acme/sess", activation: "session" },
      `export default { process() { globalThis.__lazy.push("sess"); }, session() {} };`,
    );
    await w.plugin(
      "bundled",
      { id: "acme/ondemand", activation: "on-demand", provides: ["od@1"], exposes: { "od@1": ["ping"] }, client: "./client.js" },
      `export default { process(ctx) { globalThis.__lazy.push("ondemand"); ctx.provide("od@1", { ping: () => "pong" }); } };`,
    );
    const host = await w.start();
    try {
      expect(g.__lazy).toEqual(["front"]);
      // 懒激活插件的服务在诊断列表里依然可见
      expect(g.__lazyFront!.services().some((s) => s.service === "od@1" && s.provider === "acme/ondemand")).toBe(true);

      await host.prepareSession();
      expect(g.__lazy).toEqual(["front", "sess"]);

      expect(await g.__lazyFront!.call("acme/ondemand", "od@1", "ping", [])).toBe("pong");
      expect(g.__lazy).toEqual(["front", "sess", "ondemand"]);
    } finally {
      await host.close();
      delete g.__lazy;
      delete g.__lazyFront;
    }
  });

  test("a possible plugin subcommand turns off the sessions: false shortcut, so the plugin that registers it activates", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "acme/web", provides: ["frontend@1"], frontend: { name: "web", flag: "--web", sessions: false } }, `export default { process(ctx) { ctx.provide("frontend@1", { run: async () => 0 }); } };`);
    await w.plugin("bundled", { id: "acme/sub", optional: ["cli@1"] }, `export default { process(ctx) { ctx.service("cli@1").register({ name: "thing", run: () => "ran" }); } };`);
    const light = await w.start({ flags: ["--web"] });
    expect(light.cliCommand("thing")).toBeUndefined();
    await light.close();
    const host = await PluginHost.start({ roots: w.roots, home: w.home, flags: ["--web"], subcommand: "thing" });
    try {
      expect(host.cliCommand("thing")?.plugin).toBe("acme/sub");
    } finally {
      await host.close();
    }
  });

  test("a second concurrent prepareSession() waits for the activation the first one started", async () => {
    const w = await world();
    const g = globalThis as { __slow?: string[] };
    g.__slow = [];
    await w.plugin(
      "bundled",
      { id: "acme/slow", activation: "session" },
      `export default { async process() { globalThis.__slow.push("start"); await new Promise((r) => setTimeout(r, 30)); globalThis.__slow.push("done"); } };`,
    );
    const host = await w.start();
    try {
      const first = host.prepareSession();
      await host.prepareSession();
      expect(g.__slow).toEqual(["start", "done"]);
      await first;
      expect(info(host, "acme/slow").state).toBe("active");
    } finally {
      await host.close();
      delete g.__slow;
    }
  });

  test("lazy plugins that depend on each other only optionally both activate", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "acme/a", activation: "session", provides: ["a@1"], optional: ["b@1"] }, `export default { process(ctx) { ctx.provide("a@1", {}); } };`);
    await w.plugin("bundled", { id: "acme/b", activation: "session", provides: ["b@1"], optional: ["a@1"] }, `export default { process(ctx) { ctx.provide("b@1", {}); } };`);
    const host = await w.start();
    try {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("prepareSession hung")), 1000));
      await Promise.race([host.prepareSession(), timeout]);
      expect(info(host, "acme/a").state).toBe("active");
      expect(info(host, "acme/b").state).toBe("active");
      expect(host.service("a@1")).toBeDefined();
      expect(host.service("b@1")).toBeDefined();
    } finally {
      await host.close();
    }
  });

  test("jade@1.call checks exposes before it activates an on-demand plugin", async () => {
    const w = await world();
    const g = globalThis as { __od?: string[]; __odFront?: { call(p: string, s: string, m: string, a?: unknown[]): Promise<unknown> } };
    g.__od = [];
    await w.plugin(
      "bundled",
      { id: "acme/front", requires: ["jade@1"], frontend: { name: "front", default: true } },
      `export default { process(ctx) { globalThis.__odFront = ctx.require("jade@1"); } };`,
    );
    await w.plugin(
      "bundled",
      { id: "acme/ondemand", activation: "on-demand", provides: ["od@1"], exposes: { "od@1": ["ping"] } },
      `export default { process(ctx) { globalThis.__od.push("ondemand"); ctx.provide("od@1", { ping: () => "pong", secret: () => 1 }); } };`,
    );
    const host = await w.start();
    try {
      await expect(g.__odFront!.call("acme/ondemand", "od@1", "secret", [])).rejects.toThrow(/does not expose/);
      await expect(g.__odFront!.call("acme/ondemand", "other@1", "ping", [])).rejects.toThrow();
      expect(g.__od).toEqual([]);
      expect(await g.__odFront!.call("acme/ondemand", "od@1", "ping", [])).toBe("pong");
      expect(g.__od).toEqual(["ondemand"]);
    } finally {
      await host.close();
      delete g.__od;
      delete g.__odFront;
    }
  });
});

test("wrap() copies an own __proto__ key as data instead of changing the copy's prototype", () => {
  const out = wrap(JSON.parse('{"__proto__": {"polluted": true}, "a": 1}'), { plugin: "x", scope: new Scope("x") }) as Record<string, unknown>;
  expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  expect((out as { polluted?: unknown }).polluted).toBeUndefined();
  expect(Object.keys(out)).toEqual(["__proto__", "a"]);
});

test("wrap() keeps getters live: each read asks the original object again, as its owner", () => {
  const scope = new Scope("x");
  let current = "s1";
  const out = wrap({ get current() { return { id: current, run: () => current }; }, set current(v: { id: string; run(): string }) { current = v.id; } }, { plugin: "x", scope }) as { current: { id: string; run(): string } };
  expect(out.current.id).toBe("s1");
  current = "s2";
  expect(out.current.id).toBe("s2");
  expect(out.current.run()).toBe("s2");
  out.current = { id: "s3", run: () => "" };
  expect(current).toBe("s3");
  // 主人关掉之后，读它的 getter 和调它的函数一样失效
  scope.close();
  expect(() => out.current).toThrow();
});

test("an optional service that throws while a plugin activates is withheld from that plugin, which activates without it; a required one still fails it", async () => {
  const w = await world();
  await w.plugin("bundled", { id: "t/broken", provides: ["x@1"] }, `export default { process(ctx) { ctx.provide("x@1", { add() { throw new Error("x is broken"); }, ok: () => 1 }); } };`);
  const uses = `ctx.service("x@1")?.add(); globalThis.__withheld = ctx.service("x@1"); ctx.provide(%S, { hi: () => "hi" });`;
  await w.plugin("bundled", { id: "t/soft", optional: ["x@1"], provides: ["soft@1"] }, `export default { process(ctx) { ${uses.replace("%S", '"soft@1"')} } };`);
  await w.plugin("bundled", { id: "t/hard", requires: ["x@1"], provides: ["hard@1"] }, `export default { process(ctx) { ctx.require("x@1").add(); ctx.provide("hard@1", {}); } };`);
  const host = await w.start();
  try {
    expect(info(host, "t/soft").state).toBe("active");
    expect((globalThis as { __withheld?: unknown }).__withheld).toBeUndefined();
    expect(w.reports.some((m) => m.includes("t/soft runs without x@1") && m.includes("x is broken"))).toBe(true);
    expect(info(host, "t/hard")).toMatchObject({ state: "failed" });
    // 提供者本身没被隔离，别的插件照样能用它
    expect(info(host, "t/broken").state).toBe("active");
  } finally {
    await host.close();
    delete (globalThis as { __withheld?: unknown }).__withheld;
  }
});

test("wrap() passes a serviceHandle Proxy through untouched instead of stripping it to {}", () => {
  const provider = { plugin: "prov", scope: new Scope("prov") };
  const caller = { plugin: "call", scope: new Scope("call") };
  const handle = serviceHandle<{ ping(): string }>("p@1", { ping: () => "pong" }, provider, caller, () => true);
  const passed = wrap({ svc: handle }, caller) as { svc: { ping(): string } };
  expect(passed.svc).toBe(handle);
  expect(passed.svc.ping()).toBe("pong");
  caller.scope.close();
  provider.scope.close();
});

test("a service withheld during activation is only hidden for that activation: the plugin gets it afterwards", async () => {
  const w = await world();
  await w.plugin("bundled", { id: "t/flaky", provides: ["x@1"] }, `export default { process(ctx) { let n = 0; ctx.provide("x@1", { add() { if (n++ === 0) throw new Error("once"); return 2; } }); } };`);
  await w.plugin(
    "bundled",
    { id: "t/later", optional: ["x@1"], provides: ["later@1"] },
    `export default { process(ctx) { ctx.service("x@1")?.add(); ctx.provide("later@1", { get: () => ctx.service("x@1")?.add() ?? "none" }); } };`,
  );
  const host = await w.start();
  try {
    expect(info(host, "t/later").state).toBe("active");
    expect(w.reports.some((m) => m.includes("t/later runs without x@1"))).toBe(true);
    const later = host.service<{ get(): unknown }>("later@1")!;
    expect(later.get()).toBe(2);
  } finally {
    await host.close();
  }
});

test("an optional per-caller service factory that throws during activation is also withheld", async () => {
  const w = await world();
  await w.plugin("bundled", { id: "t/fac", provides: ["acme.fac@1"] }, `export default { process(ctx) { ctx.provide("acme.fac@1", () => { throw new Error("factory boom"); }); } };`);
  await w.plugin("bundled", { id: "t/use-fac", optional: ["acme.fac@1"], provides: ["u@1"] }, `export default { process(ctx) { ctx.service("acme.fac@1"); ctx.provide("u@1", {}); } };`);
  const host = await w.start();
  try {
    expect(info(host, "t/use-fac").state).toBe("active");
    expect(w.reports.some((m) => m.includes("t/use-fac runs without acme.fac@1"))).toBe(true);
  } finally {
    await host.close();
  }
});
