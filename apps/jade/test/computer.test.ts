// jade/computer：驱动换成假的，记下每个动作；真的 Windows 驱动要桌面会话，不在这里测。

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import type { Block, Message, ToolResult } from "uncarved";
import { blind, movesInput, sameRect, waitSeen, hitNote, HIDDEN_NOTE, OWN_NOTE, computerTool, pageLoading, stitch, movingRows, READ_GAP, distinguish, misnumbered, parseRead, READ_NOTE, describeElement, fitText, ocrElements, OCR_NOTE, elideOldLooks, elideOldReads, visibleText, explainSteps, ZOOM_MAX_REGIONS, watchReport, clock, realtimeOf, REPEAT_LIMIT, findOption, ONE_STEP_NOTE, parseKeys, relocate, closeText, describeWindows, WINDOWS_HEAD, type ComputerOptions, type Look } from "../plugins/computer/tool.ts";
import { helperDriver, ESC_TWICE_MS, StoppedError, parseElements, parseHit, parseIdle, parseOcr, parseSound, parseWindows, TEST_BUSY_ENV, USER_BUSY, USER_QUIET_MS, USER_TYPED, USER_WAIT_MS, type Driver, type Hit, type Media, type OcrLine, type Element, type Rect, type Settled, type Sound, type WindowInfo } from "../plugins/computer/driver.ts";
import { mergeSegments } from "../plugins/speech/engine.ts";
import { decodeWav, encodeWav } from "../plugins/speech/wav.ts";
import { changedShare } from "../plugins/computer/changed.ts";
import { jpeg } from "../plugins/computer/vendor.ts";
import { MouseKeeper } from "../plugins/computer/mouse.ts";
import { CSHARP, virtualKey, windowsDriver } from "../plugins/computer/windows.ts";
import { HINTS } from "../plugins/computer/platform.ts";
import { describeSteps } from "../plugins/computer/delegate.ts";
import { gnomeExtension, LINUX_SOURCE, linuxDriver, WAYLAND_SOURCE } from "../plugins/computer/linux.ts";
import { MACOS_SOURCE, macosDriver } from "../plugins/computer/macos.ts";

/** 屏幕 2560x1440，截图缩成 1280x720：坐标乘 2 */
/**
 * opened：点过一次之后 elements 返回这些（下拉框打开了）。
 * waited：wait 步骤等到的结果（默认等满、没变过）；settleFails：看不了屏幕
 */
type Opts = { crops?: boolean; title?: string; left?: number; top?: number; stop?: boolean; stopOnType?: boolean; elements?: Element[] | "fail"; opened?: Element[]; waited?: Settled; settleFails?: boolean; scrollToFails?: boolean; texts?: string[] | "fail"; page?: { text: string; truncated: boolean; images?: number; expanders?: { name: string; before: string; more?: boolean }[]; below?: boolean; loaded?: boolean; links?: { name: string; url: string }[]; pictures?: { name: string; before: string }[] } | null; ocr?: OcrLine[]; ocrScreens?: OcrLine[][]; window?: Rect & { own?: true }; refuseClick?: string; windows?: WindowInfo[]; activateFails?: string; reveal?: { name: string; role: string; count: number; visible: boolean; before: string[] } | "missing"; probe?: { hit?: Hit; unchanged?: boolean; hiddenAfterActivate?: boolean }; hold?: boolean; stopAtCheck?: number; stopHow?: "esc"; resume?: boolean; fg?: number[]; uia?: { press?: string; fill?: boolean; pick?: string }; frames?: boolean; media?: Media[]; sound?: Sound };

function fakeDriver(opts: Opts = {}) {
  const calls: string[] = [];
  /** 每次等界面：min max change */
  const settles: string[] = [];
  let clicked = false;
  let scrolled = 0;
  /** probe：baseline 记着没 off */
  let watching = false;
  let activated = false;
  const driver: Driver = {
    async screenshot(maxSide, _signal, quality, mark) {
      calls.push(`shot ${maxSide}${quality ? ` q${quality}` : ""}${opts.probe && mark ? ` mark ${mark.x},${mark.y}` : ""}`);
      const at = opts.left !== undefined || opts.top !== undefined ? { left: opts.left ?? 0, top: opts.top ?? 0 } : {};
      return { data: Buffer.from("jpg"), mediaType: quality ? "image/jpeg" : "image/png", width: 2560, height: 1440, ...at, shotWidth: 1280, shotHeight: 720 };
    },
    async click(x, y, button, count, _signal, hold) {
      if (opts.stop) throw new StoppedError("stopped", opts.stopHow);
      if (opts.refuseClick) throw new Error(opts.refuseClick);
      calls.push(`click ${x} ${y} ${button} ${count}${hold ? ` hold ${hold}` : ""}`);
      clicked = true;
    },
    async move(x, y) {
      calls.push(`move ${x} ${y}`);
    },
    async drag(x1, y1, x2, y2, button) {
      calls.push(`drag ${x1} ${y1} ${x2} ${y2} ${button}`);
    },
    async type(text) {
      if (opts.stopOnType) throw new StoppedError("stopped");
      calls.push(`type ${text}`);
    },
    async key(vks) {
      calls.push(`key ${vks.join(",")}`);
    },
    ...(opts.hold
      ? {
          async keyDown(keys: string[]) {
            calls.push(`keydown ${keys.join(",")}`);
          },
          async keyUp(keys: string[], signal: AbortSignal) {
            calls.push(`keyup ${keys.join(",")}${signal.aborted ? " (aborted signal)" : ""}`);
          },
        }
      : {}),
    // 第 stopAtCheck 次查急停时用户已经把鼠标甩到了角落
    ...(opts.stopAtCheck !== undefined
      ? {
          async check() {
            calls.push("check");
            if (calls.filter((c) => c === "check").length >= opts.stopAtCheck!) throw new StoppedError("stopped");
          },
        }
      : {}),
    async scroll(x, y, n) {
      calls.push(`scroll ${x} ${y} ${n}`);
      scrolled++;
    },
    async scrollTo(x, y, to) {
      if (opts.scrollToFails) throw new Error("there is nothing that scrolls up and down at that point");
      calls.push(`scrollto ${x} ${y} ${to}`);
      return to === "bottom" ? 100 : 0;
    },
    // 后台模式：press、fill、pick 记下调用，按 opts.uia 回答
    ...(opts.uia
      ? {
          async press(e: Rect & { role: string; web?: boolean }) {
            calls.push(`press ${e.role} ${e.x},${e.y} ${e.width}x${e.height}${e.web ? " web" : ""}`);
            return opts.uia!.press;
          },
          async fill(text: string) {
            calls.push(`fill ${text}`);
            return opts.uia!.fill ?? false;
          },
          async pick(e: Rect & { role: string }, option: string) {
            calls.push(`pick ${e.role} ${option}`);
            return opts.uia!.pick;
          },
        }
      : {}),
    // fg：依次给出的前台窗口（用完了一直给最后一个）
    async foreground() {
      return opts.fg ? (opts.fg.length > 1 ? opts.fg.shift()! : opts.fg[0]!) : 42;
    },
    ...(opts.resume
      ? {
          async resume() {
            calls.push("resume");
          },
        }
      : {}),
    ...(opts.reveal
      ? {
          async reveal(text: string, after: string | undefined) {
            calls.push(`reveal ${text}${after ? ` after ${after}` : ""}`);
            if (opts.reveal === "missing") throw new Error("nothing with that name is in the active window");
            return opts.reveal!;
          },
        }
      : {}),
    async title() {
      return opts.title ?? "";
    },
    async settle(min, max, change, _signal, avoid) {
      settles.push(`${min} ${max} ${change}${avoid !== undefined ? ` avoid ${avoid}` : ""}`);
      if (opts.settleFails) throw new Error("the handle is invalid");
      const since = watching ? { sinceBaseline: !opts.probe?.unchanged } : {};
      return { ...(change ? (opts.waited ?? { ms: max, stable: false, changed: false }) : { ms: min, stable: true, changed: false }), ...since };
    },
    ...(opts.probe
      ? {
          marks: true,
          async at(x: number, y: number) {
            calls.push(`at ${x} ${y}`);
            return opts.probe!.hit ?? { active: true, app: "", title: "" };
          },
          async labels(boxes: readonly (Rect & { n: number })[]) {
            calls.push(`labels ${boxes.map((b) => `${b.n}@${b.x},${b.y}`).join(" ")}`);
            return Buffer.from("labeled");
          },
          async zoom(region: Rect, maxSide: number, _q: number, map: { left: number; top: number; k: number }, boxes: readonly (Rect & { n: number })[]) {
            calls.push(`zoom ${region.x},${region.y} ${region.width}x${region.height} side ${maxSide} k ${map.k} boxes ${boxes.map((b) => b.n).join(",")}`);
            return { data: Buffer.from("zoomed"), mediaType: "image/jpeg" as const, width: 1280, height: 720, zoom: 2 };
          },
          async baseline(_signal: AbortSignal, off?: boolean) {
            calls.push(off ? "baseline off" : "baseline");
            watching = !off;
          },
        }
      : {}),
    async elements() {
      if (opts.elements === "fail") throw new Error("UI Automation timed out");
      return (clicked && opts.opened) || (opts.elements ?? []);
    },
    ...(opts.texts
      ? {
          async texts() {
            if (opts.texts === "fail") throw new Error("UI Automation timed out");
            return opts.texts ?? [];
          },
        }
      : {}),
    ...(opts.page !== undefined
      ? {
          async page(maxChars: number) {
            calls.push(`page ${maxChars}`);
            return opts.page ?? undefined;
          },
        }
      : {}),
    ...(opts.window || opts.probe?.hiddenAfterActivate
      ? {
          async window() {
            const w = opts.window ?? { x: 0, y: 0, width: 2560, height: 1440 };
            return activated && opts.probe?.hiddenAfterActivate ? { ...w, hidden: true as const } : w;
          },
        }
      : {}),
    ...(opts.ocr || opts.ocrScreens
      ? {
          async ocr() {
            calls.push("ocr");
            if (opts.ocrScreens) return opts.ocrScreens[Math.min(scrolled, opts.ocrScreens.length - 1)]!;
            return opts.ocr ?? [];
          },
        }
      : {}),
    ...(opts.frames
      ? {
          async frames(region: Rect, count: number, every: number, side: number, quality: number, _signal: AbortSignal, wav?: string) {
            calls.push(`frames ${region.x},${region.y} ${region.width}x${region.height} n ${count} every ${every} side ${side} q${quality}${wav ? " wav" : ""}`);
            // 有视频时等一会儿：截图期间读几次进度
            if (opts.media) await new Promise((r) => setTimeout(r, 1300));
            if (wav) writeFileSync(wav, "RIFF");
            const sound = wav ? { sound: opts.sound ?? { seconds: count * every / 1000, peak: 0.5 } } : {};
            return { data: Buffer.from("sheet"), mediaType: "image/jpeg" as const, width: 1536, height: 400, cols: count, rows: 1, times: Array.from({ length: count }, (_, i) => i * every), ...sound };
          },
        }
      : {}),
    ...(opts.media
      ? {
          async media(_signal: AbortSignal, again?: boolean) {
            calls.push(again ? "media again" : "media");
            return opts.media!.length > 1 ? opts.media!.shift() : opts.media![0];
          },
        }
      : {}),
    ...(opts.windows
      ? {
          async windows() {
            calls.push("windows");
            return opts.windows!;
          },
          async activate(id: number) {
            if (opts.activateFails) throw new Error(opts.activateFails);
            calls.push(`activate ${id}`);
            activated = true;
          },
        }
      : {}),
    ...(opts.crops
      ? {
          async crops(regions: readonly (Rect & { label: number })[]) {
            calls.push(`crops ${regions.map((r) => r.label).join(",")}`);
            return [Buffer.from("png")];
          },
        }
      : {}),
    close() {},
  };
  return { calls, settles, driver };
}

function setup(opts: Opts & { available?: boolean; speech?: ComputerOptions["speech"]; ring?: boolean; background?: boolean } = {}) {
  const { calls, settles, driver } = fakeDriver(opts);
  const tool = computerTool({ driver: () => driver, available: () => opts.available ?? true, ...(opts.speech ? { speech: opts.speech } : {}), ...(opts.ring === false ? { ring: false } : {}), ...(opts.background ? { background: true } : {}) });
  const run = (input: unknown): Promise<ToolResult> => tool.execute(input, { signal: new AbortController().signal } as never);
  return { calls, settles, run, tool };
}

const firstText = (r: ToolResult) => (typeof r.content === "string" ? r.content : (r.content[0] as { text: string }).text);
const allText = (r: ToolResult) =>
  typeof r.content === "string" ? r.content : r.content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n");

/** 屏幕坐标：Submit 的中心在 (100, 600)，截图里是 (50, 300) */
const FORM: Element[] = [
  { role: "edit", name: "Email", value: "ada@example.com", x: 40, y: 360, width: 600, height: 80 },
  { role: "checkbox", name: "I agree", value: "", checked: false, x: 50, y: 520, width: 26, height: 28 },
  { role: "button", name: "Submit", x: 40, y: 560, width: 120, height: 80 },
  { role: "button", name: "1", disabled: true, x: 1000, y: 1000, width: 88, height: 88 },
];

describe("computer tool", () => {
  test("is an exclusive external tool", () => {
    const { tool } = setup();
    expect(tool.effect).toBe("external");
    expect(tool.concurrency).toBe("exclusive");
  });

  test("once interrupted, the rest of a list or a script is not done, and the screen is shown", async () => {
    for (const code of [false, true]) {
      const { calls, driver } = fakeDriver({ elements: FORM });
      const why = () => (calls.some((c) => c.startsWith("click")) ? "the user spoke" : undefined);
      const tool = computerTool({ driver: () => driver, interrupted: why });
      const run = (input: unknown) => tool.execute(input, { signal: new AbortController().signal } as never) as Promise<ToolResult>;
      await run({ action: "screenshot" });
      const actions = [{ action: "click", element: 2 }, { action: "click", element: 3 }, { action: "type", text: "x" }];
      const r = await run(code ? { code: `await look(); await act(${JSON.stringify(actions)});` } : { actions });
      expect(r.isError).toBe(true);
      expect(allText(r)).toContain("the user spoke");
      expect(calls.filter((c) => /^(click|type)/.test(c))).toHaveLength(1);
      tool.close();
    }
  });

  test("screenshot returns the downscaled image as a JPEG", async () => {
    const { calls, run } = setup();
    const r = await run({ action: "screenshot" });
    expect(r.isError).toBeFalsy();
    expect(firstText(r)).toBe("Screenshot. Screen now (1280x720):");
    expect((r.content as { kind: string; source?: unknown }[])[1]).toMatchObject({ kind: "image", source: { type: "base64", media_type: "image/jpeg" } });
    expect(calls).toEqual(["shot 1280 q80"]);
  });

  test("clicks map screenshot coordinates to the screen and return a new screenshot", async () => {
    const { calls, run } = setup();
    await run({ action: "screenshot" });
    const r = await run({ action: "click", x: 100, y: 50, clicks: 2 });
    expect(r.isError).toBeFalsy();
    expect(firstText(r)).toBe("Done: clicked left x2 at (100, 50). Screen now (1280x720):");
    expect(calls).toEqual(["shot 1280 q80", "click 200 100 left 2", "shot 1280 q80"]);
  });

  test("a click by coordinates says which listed element it landed on", async () => {
    const { run } = setup({ elements: FORM });
    await run({ action: "screenshot" });
    // Submit 在截图里是 (20, 280)–(80, 320)；Email 输入框是 (20, 180)–(320, 220)
    expect(firstText(await run({ action: "click", x: 50, y: 300 }))).toBe('Done: clicked left at (50, 300) on button "Submit". Screen now (1280x720):');
    expect(firstText(await run({ action: "click", x: 600, y: 600 }))).toBe("Done: clicked left at (600, 600). Screen now (1280x720):");
  });

  test("select on a page <select> the browser layer handles picks the option without opening the dropdown", async () => {
    const { driver, calls } = fakeDriver({ elements: FORM });
    const chosen: string[] = [];
    driver.choose = async (x, y, option) => {
      chosen.push(`${x},${y} ${option}`);
      return option === "Nope" ? { handled: true, error: "no option \"Nope\" in that dropdown" } : { handled: true, name: "Blue" };
    };
    const tool = computerTool({ driver: () => driver });
    const run = (input: unknown): Promise<ToolResult> => tool.execute(input, { signal: new AbortController().signal } as never);
    await run({ action: "screenshot" });
    expect(firstText(await run({ action: "select", element: 1, option: "blue" }))).toBe('Done: selected "Blue" on [1] edit "Email". Screen now (1280x720):');
    expect(chosen).toEqual(["340,400 blue"]);
    expect(calls.some((c) => c.startsWith("click"))).toBe(false);
    const bad = await run({ action: "select", element: 1, option: "Nope" });
    expect(bad.isError).toBe(true);
    expect(firstText(bad)).toContain('Step 1 failed: no option "Nope" in that dropdown');
  });

  test("on a display left of the primary one, screenshot coordinates and element positions are offset by where it is", async () => {
    // 这块显示器在虚拟桌面里从 (-2560, 0) 开始：控件和点击都是虚拟桌面的坐标，截图里的是这块显示器上的
    const elements: Element[] = [{ role: "button", name: "OK", x: -2560 + 40, y: 560, width: 120, height: 80 }];
    const { calls, run } = setup({ left: -2560, top: 0, elements });
    const r = await run({ action: "screenshot" });
    expect(allText(r)).toContain('[1] button "OK" at (50, 300)');
    await run({ action: "click", x: 100, y: 50 });
    await run({ action: "click", element: 1 });
    expect(calls.filter((c) => c.startsWith("click"))).toEqual(["click -2360 100 left 1", "click -2460 600 left 1"]);
  });

  test("a click before any screenshot does nothing and hands over a screenshot", async () => {
    const { calls, run } = setup();
    const r = await run({ action: "click", x: 10, y: 10 });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("Nothing was done yet");
    expect(calls).toEqual(["shot 1280 q80"]);
  });

  test("coordinates outside the screenshot are rejected", async () => {
    const { calls, run } = setup();
    await run({ action: "screenshot" });
    const r = await run({ action: "click", x: 1280, y: 10 });
    expect(r.isError).toBe(true);
    expect(calls).toEqual(["shot 1280 q80"]);
  });

  test("every screenshot lists the controls of the active window with their state", async () => {
    const { run } = setup({ elements: FORM });
    const r = await run({ action: "screenshot" });
    expect((r.content as { kind: string }[]).map((b) => b.kind)).toEqual(["text", "image", "text"]);
    expect(allText(r)).toContain(
      [
        "Elements in the active window (click one with element: <number>):",
        '[1] edit "Email" = "ada@example.com" at (170, 200)',
        '[2] checkbox "I agree" (unchecked) at (32, 267)',
        '[3] button "Submit" at (50, 300)',
        '[4] button "1" (disabled) at (522, 522)',
      ].join("\n"),
    );
  });

  test("a list that reached the cap says the window may have more", async () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ role: "button", name: `B${i + 1}`, x: 0, y: i * 10, width: 10, height: 10 }));
    const full = await setup({ elements: many }).run({ action: "screenshot" });
    expect(allText(full)).toContain('[80] button "B80" at (3, 398)\n(the list stops at 80 elements, so the window may have more that are not listed');
    const short = await setup({ elements: many.slice(0, 79) }).run({ action: "screenshot" });
    expect(allText(short)).not.toContain("the list stops at");
    // 脚本的 look() 也说
    const script = await setup({ elements: many }).run({ code: "const l = await look(); return [l.elements.length, l.full];" });
    expect(allText(script)).toContain("It returned: [80,true]");
    const notFull = await setup({ elements: many.slice(0, 79) }).run({ code: "const l = await look(); return [l.elements.length, l.full];" });
    expect(allText(notFull)).toContain("It returned: [79,null]");
  });

  test("the element list names the active window when it has a title", async () => {
    const { run } = setup({ elements: FORM, title: "Sign up - Chrome" });
    const r = await run({ action: "screenshot" });
    expect(allText(r)).toContain('Elements in the active window "Sign up - Chrome" (click one with element: <number>):\n[1] edit "Email"');
  });

  test("explain turns element numbers and coordinates into the controls the model saw, for approval", async () => {
    const { driver } = fakeDriver({ elements: FORM, title: "Sign up - Chrome" });
    const tool = computerTool({ driver: () => driver });
    await tool.firstLook(new AbortController().signal);
    tool.viewed();
    expect(tool.explain({ action: "click", element: 3 })).toBe('In the window "Sign up - Chrome":\nclick [3] button "Submit"\nThen take a screenshot.');
    expect(
      tool.explain({
        actions: [
          { action: "click", x: 50, y: 300 },
          { action: "type", text: "hi" },
          { action: "key", keys: "ctrl+s" },
          { action: "drag", element: 1, to_x: 600, to_y: 10 },
          { action: "click", element: 9, clicks: 2 },
        ],
      }),
    ).toBe(
      [
        'In the window "Sign up - Chrome":',
        '1. click (50, 300) on button "Submit"',
        '2. type "hi"',
        "3. press ctrl+s",
        '4. drag [1] edit "Email" to (600, 10)',
        "5. double-click element [9]",
        "Then take a screenshot.",
      ].join("\n"),
    );
    expect(tool.explain({ action: "screenshot" })).toBe("Take a screenshot (it is sent to the model provider).");
    // 还没截过图：照原样说
    expect(explainSteps({ action: "click", x: 5, y: 6 }, undefined)).toBe("In the active window:\nclick (5, 6)\nThen take a screenshot.");
    const look: Look = { data: Buffer.from(""), mediaType: "image/jpeg", width: 2560, height: 1440, shotWidth: 1280, shotHeight: 720, elements: FORM };
    expect(explainSteps({ action: "select", element: 1, option: "Red" }, look)).toBe('In the active window:\nselect "Red" in [1] edit "Email"\nThen take a screenshot.');
  });

  test("click and scroll can name an element instead of coordinates", async () => {
    const { calls, run } = setup({ elements: FORM });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "click", element: 2 }, { action: "click", element: 3 }, { action: "scroll", element: 1, amount: 3 }] });
    expect(r.isError).toBeFalsy();
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["click 63 534 left 1", "click 100 600 left 1", "scroll 340 400 3"]);
    expect(firstText(r)).toBe('Done: clicked left on [2] checkbox "I agree", clicked left on [3] button "Submit", scrolled down 3 on [1] edit "Email". Screen now (1280x720):');
  });

  test("after an earlier step changed the page, a click by element number finds the element where it is now", async () => {
    // 点了勾选框之后页面往下挪了 100 像素
    const shifted = FORM.map((e) => ({ ...e, y: e.y + 100 }));
    const { calls, run } = setup({ elements: FORM, opened: shifted });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "click", element: 2 }, { action: "click", element: 3 }] });
    expect(r.isError).toBeFalsy();
    // 第一个点击按截图里的位置，第二个按重读的位置
    expect(calls.filter((c) => c.startsWith("click"))).toEqual(["click 63 534 left 1", "click 100 700 left 1"]);
    expect(firstText(r)).toBe('Done: clicked left on [2] checkbox "I agree", clicked left on [3] button "Submit". Screen now (1280x720):');
  });

  test("an element that is gone after the earlier steps is not clicked, and the list stops there", async () => {
    const { calls, run } = setup({ elements: FORM, opened: [FORM[0]!, FORM[1]!] });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "click", element: 2 }, { action: "click", element: 3 }, { action: "type", text: "x" }] });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toBe(
      'Done: clicked left on [2] checkbox "I agree". Step 2 failed: [3] button "Submit" is no longer in the active window after the earlier steps, so it was not clicked. The steps after it were not run. Screen now (1280x720):',
    );
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["click 63 534 left 1"]);
  });

  test("select opens a dropdown and clicks the choice in the same call", async () => {
    const plan: Element = { role: "combobox", name: "Plan", value: "Free", x: 40, y: 200, width: 200, height: 40 };
    const opened: Element[] = [
      plan,
      { role: "listitem", name: "Free", x: 40, y: 240, width: 200, height: 40 },
      { role: "listitem", name: "Team", x: 40, y: 280, width: 200, height: 40 },
      ...FORM,
    ];
    const { calls, run } = setup({ elements: [plan, ...FORM], opened });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "select", element: 1, option: "team" }, { action: "click", element: 4 }] });
    expect(r.isError).toBeFalsy();
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["click 140 220 left 1", "click 140 300 left 1", "click 100 600 left 1"]);
    expect(firstText(r)).toBe('Done: selected "Team" on [1] combobox "Plan", clicked left on [4] button "Submit". Screen now (1280x720):');
  });

  test("a choice that does not appear stops the list and hands back the open dropdown", async () => {
    const plan: Element = { role: "combobox", name: "Plan", x: 40, y: 200, width: 200, height: 40 };
    const opened: Element[] = [plan, { role: "listitem", name: "Free", x: 40, y: 240, width: 200, height: 40 }];
    const { calls, run } = setup({ elements: [plan], opened });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "key", keys: "tab" }, { action: "select", element: 1, option: "Enterprise" }, { action: "key", keys: "enter" }] });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toBe(
      'Done: pressed tab. Step 2 failed: no option "Enterprise" appeared after opening it; options visible: "Free". The steps after it were not run. Screen now (1280x720):',
    );
    expect(allText(r)).toContain('[2] listitem "Free"');
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["key tab", "click 140 220 left 1"]);
  });

  test("select needs an option", async () => {
    const { calls, run } = setup({ elements: FORM });
    await run({ action: "screenshot" });
    const r = await run({ action: "select", element: 1 });
    expect(firstText(r)).toBe("select needs option (the text of the choice)");
    expect(calls).toEqual(["shot 1280 q80"]);
  });

  test("several calls in one reply all name elements in the screenshot the model saw", async () => {
    const { calls, driver } = fakeDriver({ elements: FORM });
    const tool = computerTool({ driver: () => driver });
    const run = (input: unknown) => tool.execute(input, { signal: new AbortController().signal } as never);
    await run({ action: "screenshot" });
    tool.viewed();
    // 第一次点击之后控件的顺序变了（例如下拉框收起），第二个调用的 [3] 还是模型看到的 Submit
    driver.elements = async () => [FORM[2]!, FORM[1]!, FORM[0]!];
    await run({ action: "click", element: 2 });
    await run({ action: "click", element: 3 });
    expect(calls.filter((c) => c.startsWith("click"))).toEqual(["click 63 534 left 1", "click 100 600 left 1"]);
    // 下一次请求之后按新的列表算
    tool.viewed();
    await run({ action: "click", element: 3 });
    expect(calls.filter((c) => c.startsWith("click")).at(-1)).toBe("click 340 400 left 1");
  });

  test("the first look handed over with the task makes its element numbers usable right away", async () => {
    const { calls, driver } = fakeDriver({ elements: FORM });
    const tool = computerTool({ driver: () => driver });
    const blocks = await tool.firstLook(new AbortController().signal);
    expect(blocks.map((b) => b.kind)).toEqual(["text", "image", "text"]);
    tool.viewed();
    const r = await tool.execute({ action: "click", element: 3 }, { signal: new AbortController().signal } as never);
    expect(r.isError).toBeFalsy();
    expect(calls.filter((c) => c.startsWith("click"))).toEqual(["click 100 600 left 1"]);
  });

  test("element numbers must come from the latest list, and not together with coordinates", async () => {
    const { calls, run } = setup({ elements: FORM });
    await run({ action: "screenshot" });
    expect(firstText(await run({ action: "click", element: 5 }))).toBe("element must be a number from the latest list (1..4)");
    expect(firstText(await run({ action: "click", element: 0 }))).toContain("1..4");
    expect(firstText(await run({ action: "click", element: 1, x: 3, y: 4 }))).toBe("give either element or x and y, not both");
    expect(firstText(await run({ actions: [{ action: "key", keys: "a" }, { action: "click", element: 9 }] }))).toStartWith("step 2: ");
    expect(calls).toEqual(["shot 1280 q80"]);
  });

  test("when the controls can not be read the screenshot still comes back, without a list", async () => {
    const { run } = setup({ elements: "fail" });
    const r = await run({ action: "screenshot" });
    expect(r.isError).toBeFalsy();
    expect((r.content as { kind: string }[]).map((b) => b.kind)).toEqual(["text", "image"]);
    expect(firstText(await run({ action: "click", element: 1 }))).toContain("(1..0)");
  });

  test("drag from an element or point to another, move without clicking, and a long press", async () => {
    const { calls, run } = setup({ elements: FORM });
    await run({ action: "screenshot" });
    const r = await run({
      actions: [
        { action: "drag", element: 2, to_element: 3 },
        { action: "drag", x: 10, y: 20, to_x: 30, to_y: 40, button: "right" },
        { action: "move", element: 3 },
        { action: "click", x: 5, y: 5, ms: 800 },
      ],
    });
    expect(r.isError).toBeFalsy();
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual([
      "drag 63 534 100 600 left",
      "drag 20 40 60 80 right",
      "move 100 600",
      "click 10 10 left 1 hold 800",
    ]);
    expect(firstText(r)).toBe(
      'Done: dragged from [2] checkbox "I agree" to [3] button "Submit", dragged from (10, 20) to (30, 40), moved the mouse on [3] button "Submit", held left for 800 ms at (5, 5). Screen now (1280x720):',
    );
  });

  test("a call that did a single click, key or drag ends with a note to batch the next steps", async () => {
    const { driver } = fakeDriver({ elements: FORM });
    const tool = computerTool({ driver: () => driver });
    const run = (input: unknown) => tool.execute(input, { signal: new AbortController().signal } as never);
    const last = (r: ToolResult) => { const b = (r.content as Block[]).at(-1)!; return b.kind === "text" ? b.text : b.kind; };
    await run({ action: "screenshot" });
    tool.viewed();
    const one = await run({ action: "click", element: 3 });
    expect(last(one)).toBe(ONE_STEP_NOTE);
    expect((one.content as Block[]).at(-1)!.trust).toBe("trusted");
    // 同一次回复里的下一个调用：合起来不是单步
    expect(last(await run({ action: "key", keys: "tab" }))).not.toBe(ONE_STEP_NOTE);
    tool.viewed();
    expect(last(await run({ actions: [{ action: "click", element: 1 }, { action: "click", element: 2 }] }))).not.toBe(ONE_STEP_NOTE);
    tool.viewed();
    expect(last(await run({ action: "scroll", element: 1, amount: 3 }))).not.toBe(ONE_STEP_NOTE);
    tool.viewed();
    expect(last(await run({ action: "wait", ms: 10 }))).not.toBe(ONE_STEP_NOTE);
    tool.viewed();
    expect(last(await run({ action: "drag", element: 1, to_element: 2 }))).toBe(ONE_STEP_NOTE);
  });

  test("drag needs a valid place to release, and a long press is one click within the limit", async () => {
    const { calls, run } = setup({ elements: FORM });
    await run({ action: "screenshot" });
    expect(firstText(await run({ action: "drag", element: 1 }))).toBe("drag needs where to release: to_element, or to_x and to_y");
    expect(firstText(await run({ action: "drag", element: 1, to_element: 9 }))).toBe("to_element must be a number from the latest list (1..4)");
    expect(firstText(await run({ action: "drag", element: 1, to_x: 5000, to_y: 1 }))).toContain("give to_element, or to_x and to_y");
    expect(firstText(await run({ action: "click", x: 1, y: 1, ms: 9000 }))).toContain("between 1 and 5000");
    expect(firstText(await run({ action: "click", x: 1, y: 1, ms: 500, clicks: 2 }))).toBe("a long press (ms) is one click");
    expect(calls).toEqual(["shot 1280 q80"]);
  });

  test("type, key and scroll", async () => {
    const { calls, run } = setup();
    await run({ action: "screenshot" });
    await run({ action: "type", text: "hi\n" });
    await run({ action: "key", keys: "ctrl+shift+t" });
    await run({ action: "scroll", x: 10, y: 20, amount: -3 });
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["type hi\n", "key ctrl,shift,t", "scroll 20 40 -3"]);
  });

  test("scroll to the top or bottom", async () => {
    const { calls, run } = setup();
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "scroll", x: 10, y: 20, to: "bottom" }, { action: "scroll", x: 10, y: 20, to: "top" }] });
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["scrollto 20 40 bottom", "scrollto 20 40 top"]);
    expect(firstText(r)).toContain("scrolled to the bottom at (10, 20), scrolled to the top at (10, 20)");
    // amount 和 to 一起给时按 to
    calls.length = 0;
    expect((await run({ action: "scroll", x: 10, y: 20, amount: 40, to: "bottom" })).isError).toBeFalsy();
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["scrollto 20 40 bottom"]);
  });

  test("after a scroll in a list, a click by number is not done", async () => {
    const elements: Element[] = [{ role: "edit", name: "word", x: 0, y: 0, width: 20, height: 20 }];
    const { calls, run } = setup({ elements });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "scroll", element: 1, to: "top" }, { action: "click", element: 1 }, { action: "type", text: "x" }] });
    expect(firstText(r)).toContain("was not clicked");
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["scrollto 10 10 top"]);
  });

  test("scroll to with nothing scrollable there fails and stops the list", async () => {
    const { calls, run } = setup({ scrollToFails: true });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "scroll", x: 10, y: 20, to: "bottom" }, { action: "key", keys: "enter" }] });
    expect(firstText(r)).toContain("scroll by amount instead");
    expect(calls.some((c) => c.startsWith("key"))).toBe(false);
  });

  test("bad arguments are rejected before touching the screen", async () => {
    const { calls, run } = setup();
    for (const input of [{}, { action: "drag" }, { action: "type" }, { action: "key", keys: "ctrl+nope" }, { action: "click", x: 1, y: 1, clicks: 4 }, { action: "scroll", x: 1, y: 1 }, { action: "scroll", x: 1, y: 1, to: " " }, { action: "wait", ms: 20_000 }, { actions: [] }, { action: "key", keys: "a", actions: [{ action: "key", keys: "b" }] }, { actions: [{ action: "screenshot" }] }]) {
      expect((await run(input)).isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  test("a list of actions runs in order and returns one screenshot at the end", async () => {
    const { calls, run } = setup();
    const r = await run({
      actions: [
        { action: "key", keys: "win" },
        { action: "type", text: "notepad" },
        { action: "key", keys: "enter" },
        { action: "wait", ms: 1 },
        { action: "type", text: "hello" },
      ],
    });
    expect(r.isError).toBeFalsy();
    expect(firstText(r)).toBe("Done: pressed win, typed 7 characters, pressed enter, waited 1 ms, typed 5 characters. Screen now (1280x720):");
    expect(calls).toEqual(["key meta", "type notepad", "key enter", "type hello", "shot 1280 q80"]);
  });

  test("action \"actions\" next to the list is taken as the list; without a list it is an error", async () => {
    const { calls, run } = setup();
    const r = await run({ action: "actions", actions: [{ action: "type", text: "hi" }, { action: "key", keys: "enter" }] });
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual(["type hi", "key enter", "shot 1280 q80"]);
    expect((await run({ action: "actions" })).isError).toBe(true);
  });

  test("the list given as steps (sensenova) is taken as actions; both at once is an error", async () => {
    const { calls, run } = setup();
    const r = await run({ action: "actions", steps: [{ action: "type", text: "hi" }, { action: "key", keys: "enter" }] });
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual(["type hi", "key enter", "shot 1280 q80"]);
    expect((await run({ steps: [{ action: "type", text: "a" }], actions: [{ action: "type", text: "b" }] })).isError).toBe(true);
    expect(describeSteps({ action: "actions", steps: [{ action: "click", element: 3 }, { action: "type", text: "x" }] })).toBe('click [3] → type "x"');
  });

  test("every step waits for the window to settle; a wait ends once a new window has appeared and settled", async () => {
    const { settles, run } = setup({ waited: { ms: 700, stable: true, changed: true } });
    const r = await run({ actions: [{ action: "key", keys: "win" }, { action: "wait", ms: 2000 }, { action: "type", text: "x" }] });
    expect(r.isError).toBeFalsy();
    // wait 只认这次调用开始时的前台窗口（42）以外的新窗口
    expect(settles).toEqual(["200 1500 false", "0 2000 true avoid 42", "200 1500 false"]);
    expect(firstText(r)).toBe("Done: pressed win, waited 700 ms (until a new window appeared and settled), typed 1 characters. Screen now (1280x720):");
  });

  test("a wait after a step that already opened a new window only waits for it to settle", async () => {
    // 按 win+r 之前前台是 42，之后是运行框 77：wait 开始时新窗口已经在前台，不再等它"出现"
    const { settles, run } = setup({ fg: [42, 77], waited: { ms: 500, stable: true, changed: true } });
    const r = await run({ actions: [{ action: "key", keys: "win+r" }, { action: "wait", ms: 2000 }, { action: "type", text: "notepad" }, { action: "wait", ms: 3000 }] });
    expect(r.isError).toBeFalsy();
    // 第二个 wait 只认 type 之前的前台窗口（77）以外的：打字没换窗口，照旧等新窗口
    expect(settles).toEqual(["200 1500 false", "0 2000 seen avoid 42", "200 1500 false", "0 3000 true avoid 77"]);
    // 第一个 wait 还加上了查浏览器是不是加载完的实际用时（几毫秒，机器忙时更多）
    expect(firstText(r)).toMatch(/pressed win\+r, waited 5\d\d ms \(a new window had appeared and settled\), typed 7 characters, waited 500 ms \(until a new window appeared and settled\)/);
  });

  test("a wait after a step that changed its window only waits for the screen to settle; nothing changed yet waits for a change", async () => {
    const changed = setup({ probe: {}, waited: { ms: 500, stable: true, changed: true } });
    await changed.run({ action: "screenshot" });
    const r = await changed.run({ actions: [{ action: "scroll", x: 10, y: 10, amount: 5 }, { action: "wait", ms: 1500 }] });
    // 下一步是 wait 时滚动前也记 baseline（平常滚动不记）
    expect(changed.calls.filter((c) => c.startsWith("baseline"))).toEqual(["baseline", "baseline off"]);
    expect(changed.settles).toEqual(["200 1500 false", "0 1500 seen avoid 42"]);
    expect(firstText(r)).toContain("waited 500 ms (the window had changed and settled)");

    // 点了链接画面还没变（网页还没回来）：照旧等变化
    const not = setup({ probe: { unchanged: true }, waited: { ms: 1500, stable: false, changed: false } });
    await not.run({ action: "screenshot" });
    await not.run({ actions: [{ action: "click", x: 10, y: 10 }, { action: "wait", ms: 1500 }] });
    expect(not.settles.at(-1)).toBe("0 1500 true avoid 42");
  });

  test("a wait that ends early still waits while the browser shows its stop button", async () => {
    const doc: Element = { role: "document", name: "", x: 0, y: 200, width: 1000, height: 800 };
    const stop: Element = { role: "button", name: "Stop", x: 100, y: 100, width: 60, height: 60 };
    const { run } = setup({ fg: [42, 77], elements: [stop, doc], waited: { ms: 100, stable: true, changed: true } });
    // 约 300 ms 后加载完（停止换回重新加载）
    setTimeout(() => (stop.name = "Reload"), 300);
    const t = performance.now();
    const r = await run({ actions: [{ action: "key", keys: "enter" }, { action: "wait", ms: 2000 }] });
    expect(performance.now() - t).toBeGreaterThanOrEqual(250);
    expect(firstText(r)).toMatch(/waited \d+ ms \(a new window had appeared and settled\)/);
  });

  test("background mode clicks a numbered control through its own interface and says so; by coordinates, or off, it clicks for real", async () => {
    const on = setup({ elements: FORM, background: true, uia: { press: "invoke" } });
    await on.run({ action: "screenshot" });
    const r = await on.run({ action: "click", element: 3 });
    expect(on.calls).toContain("press button 40,560 120x80");
    expect(on.calls.some((c) => c.startsWith("click "))).toBe(false);
    expect(firstText(r)).toContain('clicked left on [3] button "Submit" (via UI Automation: invoke)');
    await on.run({ action: "click", x: 50, y: 300 });
    expect(on.calls.filter((c) => c.startsWith("press"))).toHaveLength(1);
    expect(on.calls).toContain("click 100 600 left 1");
    // 双击、右键照旧真点击
    await on.run({ action: "click", element: 3, clicks: 2 });
    expect(on.calls.filter((c) => c.startsWith("press"))).toHaveLength(1);

    const off = setup({ elements: FORM, uia: { press: "invoke" } });
    await off.run({ action: "screenshot" });
    await off.run({ action: "click", element: 3 });
    expect(off.calls.some((c) => c.startsWith("press"))).toBe(false);
    expect(off.calls).toContain("click 100 600 left 1");
  });

  test("background mode falls back to real input when the control has no interface for it", async () => {
    const { calls, run } = setup({ elements: FORM, background: true, uia: { fill: false } });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "click", element: 2 }, { action: "type", text: "hi" }] });
    expect(calls).toContain("press checkbox 50,520 26x28");
    expect(calls).toContain("click 63 534 left 1");
    expect(calls).toContain("fill hi");
    expect(calls).toContain("type hi");
    expect(firstText(r)).toContain("typed 2 characters.");
  });

  test("background mode giving a field the focus does not wait longer or say the screen did not change", async () => {
    const { calls, settles, run } = setup({ elements: FORM, background: true, probe: { unchanged: true }, uia: { press: "focus" } });
    await run({ action: "screenshot" });
    const r = await run({ action: "click", element: 1 });
    expect(calls).toContain("press edit 40,360 600x80");
    expect(settles.at(-1)).toBe("200 1500 false");
    expect(firstText(r)).toContain('clicked left on [1] edit "Email" (via UI Automation: focus).');
    expect(firstText(r)).not.toContain("did not change");
    // 别的接口（invoke）画面没变照旧多等、照旧说
    const inv = setup({ elements: FORM, background: true, probe: { unchanged: true }, uia: { press: "invoke" } });
    await inv.run({ action: "screenshot" });
    const k = await inv.run({ action: "click", element: 3 });
    expect(inv.settles.at(-1)).toBe("0 1000 true avoid 0");
    expect(firstText(k)).toContain("did not change");
  });

  test("background mode types into an empty field by setting its value, and selects in a web dropdown directly", async () => {
    const { calls, run } = setup({ elements: [{ role: "combobox", name: "Size", web: true, x: 40, y: 360, width: 200, height: 40 }], background: true, uia: { fill: true, pick: "Large" } });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "select", element: 1, option: "large" }, { action: "type", text: "hi" }] });
    expect(calls).toContain("pick combobox large");
    expect(calls).not.toContain("type hi");
    expect(firstText(r)).toContain('selected "Large" on [1] combobox "Size" (via UI Automation), typed 2 characters (via UI Automation: set the value)');
  });

  test("waitSeen: a new window in front, or the last step changed the window still in front", () => {
    expect(waitSeen(77, 42, undefined)).toBe("window");
    expect(waitSeen(42, 42, { before: 42, after: 42, changed: true })).toBe("screen");
    // 开始菜单关了回到原来的窗口：上一步做之前前台是开始菜单，不算
    expect(waitSeen(42, 42, { before: 9, after: 42, changed: true })).toBeUndefined();
    expect(waitSeen(42, 42, { before: 42, after: 42, changed: false })).toBeUndefined();
    expect(waitSeen(42, 42, { before: 42, after: 42 })).toBeUndefined();
    expect(waitSeen(undefined, 42, undefined)).toBeUndefined();
    expect(waitSeen(0, 42, undefined)).toBeUndefined();
  });

  test("when the screen can not be watched it falls back to fixed waits", async () => {
    const { calls, run } = setup({ settleFails: true });
    const t = performance.now();
    const r = await run({ actions: [{ action: "key", keys: "enter" }, { action: "wait", ms: 50 }] });
    expect(r.isError).toBeFalsy();
    expect(performance.now() - t).toBeGreaterThanOrEqual(240);
    expect(firstText(r)).toBe("Done: pressed enter, waited 50 ms. Screen now (1280x720):");
    expect(calls).toEqual(["key enter", "shot 1280 q80"]);
  });

  test("a bad step rejects the whole list before anything runs", async () => {
    const { calls, run } = setup();
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "type", text: "a" }, { action: "click", x: 5000, y: 1 }] });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("step 2:");
    const r2 = await run({ actions: [{ action: "type", text: "a" }, { action: "key", keys: "nope" }] });
    expect(firstText(r2)).toBe("step 2: unknown keys: nope. Nothing in this list was done.");
    expect(calls).toEqual(["shot 1280 q80"]);
  });

  test("stopping in the middle of a list says what was done", async () => {
    const { calls, run } = setup({ stopOnType: true });
    const r = await run({ actions: [{ action: "key", keys: "win" }, { action: "type", text: "x" }, { action: "key", keys: "enter" }] });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("Done before that: pressed win.");
    expect(calls).toEqual(["key meta"]);
  });

  test("the user moving the mouse to the corner stops it", async () => {
    const { run } = setup({ stop: true });
    await run({ action: "screenshot" });
    const r = await run({ action: "click", x: 1, y: 1 });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("The user stopped computer use (moved the mouse to the top-left corner of a screen)");
  });

  test("the user pressing Esc twice stops it, and the model is told so", async () => {
    const { run } = setup({ stop: true, stopHow: "esc" });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "type", text: "a" }, { action: "click", x: 1, y: 1 }] });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("The user stopped computer use (pressed Esc twice). Done before that: typed");
    expect(firstText(r)).toContain("Do not use this tool again unless the user asks");
  });

  test("jade's own window in front is not read: no controls, no text, no OCR, and the model is told to switch", async () => {
    const ocr: OcrLine[] = [{ text: "PS C:\\> jade", x: 10, y: 10, width: 200, height: 20 }];
    const { calls, run } = setup({ window: { x: 0, y: 0, width: 2560, height: 1440, own: true }, elements: FORM, texts: ["prompt"], ocr });
    const r = await run({ action: "screenshot" });
    const all = allText(r);
    expect(all).toContain(OWN_NOTE);
    expect(all).not.toContain("Submit");
    expect(all).not.toContain("prompt");
    expect(calls).not.toContain("ocr");
    // 别的窗口照常读
    const other = setup({ window: { x: 0, y: 0, width: 2560, height: 1440 }, elements: FORM });
    const r2 = await other.run({ action: "screenshot" });
    expect(allText(r2)).toContain("Submit");
    expect(allText(r2)).not.toContain(OWN_NOTE);
  });

  test("the Windows and macOS helpers mark jade's own window in the window reply", () => {
    expect(CSHARP).toContain('(Showing(h, true) ? "" : " h") + (Own(h) ? " o" : "")');
    expect(MACOS_SOURCE).toContain('(isOwn(frontPid()) ? " o" : "")');
  });

  test("handing over a task clears an earlier Esc-twice stop before looking", async () => {
    const { calls, tool } = setup({ resume: true });
    await tool.firstLook(new AbortController().signal);
    expect(calls[0]).toBe("resume");
    expect(calls[1]).toMatch(/^shot /);
  });

  test("each call leaves its timing once: how long it took and how many driver commands it sent", async () => {
    const { run, tool } = setup({ elements: FORM });
    expect(tool.takeTiming()).toBeUndefined();
    await run({ action: "screenshot" });
    const look = tool.takeTiming()!;
    await run({ actions: [{ action: "click", element: 3 }, { action: "type", text: "hi" }] });
    const t = tool.takeTiming()!;
    expect(Object.keys(t).sort()).toEqual(["act", "capture", "commands", "ms", "ocr", "read", "settle", "ui", "unchanged", "wait"]);
    // 两步动作、等界面、最后的截图和列表：比只截一张图多
    expect(t.commands).toBeGreaterThan(look.commands + 2);
    for (const v of Object.values(t)) expect(Number.isInteger(v) && v >= 0).toBe(true);
    expect(tool.takeTiming()).toBeUndefined();
  });

  test("does nothing when the model cannot see images", async () => {
    const { calls, run } = setup({ available: false });
    expect((await run({ action: "screenshot" })).isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("mouse back", () => {
  /** 假驱动加上鼠标位置：点击、悬停挪鼠标，idle 报 userIdle 毫秒（用户多久没动） */
  function mouse(userIdle: number, extra: Opts = {}) {
    const { calls, driver } = fakeDriver({ elements: FORM, ...extra });
    let at = { x: 7, y: 9 };
    const d: Driver = {
      ...driver,
      async click(x, y, ...rest) {
        at = { x, y };
        return driver.click(x, y, ...rest);
      },
      async move(x, y, signal) {
        at = { x, y };
        return driver.move(x, y, signal);
      },
      async cursor() {
        return at;
      },
      async warp(x, y) {
        calls.push(`warp ${x} ${y}`);
        at = { x, y };
      },
      async idle() {
        return { ms: userIdle, hooked: 3, error: 0 };
      },
    };
    const keeper = new MouseKeeper(() => d);
    const tool = computerTool({ driver: () => d, mouse: keeper });
    const signal = new AbortController().signal;
    const run = (input: unknown) => tool.execute(input, { signal } as never);
    return { calls, run, at: () => at, put: (x: number, y: number) => void (at = { x, y }), back: () => keeper.giveBack(signal) };
  }
  const warps = (m: { calls: string[] }) => m.calls.filter((c) => c.startsWith("warp"));

  test("the pointer stays where jade works between calls, and goes back once when the whole task is done", async () => {
    const m = mouse(60_000);
    await m.run({ action: "screenshot" });
    await m.run({ action: "click", element: 3 });
    const working = m.at();
    expect(working).not.toEqual({ x: 7, y: 9 });
    await m.run({ action: "click", element: 1 });
    expect(warps(m)).toEqual([]);
    await m.back();
    expect(warps(m)).toEqual(["warp 7 9"]);
    // 下一次 use_computer 从头记
    await m.back();
    expect(warps(m)).toHaveLength(1);
  });

  test("a pointer the user moved between calls goes back to where they put it last, or stays if they moved it after the last call", async () => {
    const m = mouse(60_000);
    await m.run({ action: "screenshot" });
    await m.run({ action: "click", element: 3 });
    m.put(500, 600);
    await m.run({ action: "click", element: 1 });
    await m.back();
    expect(warps(m)).toEqual(["warp 500 600"]);
    await m.run({ action: "click", element: 3 });
    m.put(1, 2);
    await m.back();
    expect(warps(m)).toHaveLength(1);
    expect(m.at()).toEqual({ x: 1, y: 2 });
  });

  test("not when the user moved the mouse or typed during a call, or for a look", async () => {
    const busy = mouse(0);
    await busy.run({ action: "screenshot" });
    await busy.run({ action: "click", element: 3 });
    await busy.back();
    expect(warps(busy)).toEqual([]);
    const look = mouse(60_000);
    await look.run({ action: "screenshot" });
    await look.back();
    expect(warps(look)).toEqual([]);
    expect(movesInput({ action: "zoom", x: 1, y: 1 })).toBe(false);
    expect(movesInput({ actions: [{ action: "wait", ms: 10 }] })).toBe(false);
    expect(movesInput({ action: "actions", steps: [{ action: "key", keys: "enter" }] })).toBe(true);
    expect(movesInput({ code: "await look()" })).toBe(true);
  });
});

describe("elideOldLooks", () => {
  // 真的工具结果：每次调用一个 tool_result，内容是 computer 交回的块
  async function history(n: number, input: Record<string, unknown> = { action: "wait", ms: 1 }, texts?: string[]): Promise<Message[]> {
    const { run } = setup({ elements: FORM, ...(texts ? { texts } : {}) });
    const out: Message[] = [];
    await run({ action: "screenshot" });
    for (let i = 0; i < n; i++) {
      const r = await run(input);
      const id = `t${i}`;
      out.push(
        { role: "assistant", content: [{ kind: "tool_use", id, name: "computer", input: { action: "wait", ms: 1 }, origin: { by: "model", provider: "test", model: "test" }, trust: "trusted" }] },
        { role: "user", content: [{ kind: "tool_result", toolUseId: id, content: r.content as Block[], isError: false, origin: { by: "tool", name: "computer" }, trust: "untrusted" }] },
      );
    }
    return out;
  }
  const kinds = (m: Message) => (m.content[0] as { content: Block[] }).content.map((b) => (b.kind === "text" ? b.text.split(/[\s:]/)[0] : b.kind));

  test("the text of the most recent removed screens stays, without the screenshot and the numbered list", async () => {
    const after = elideOldLooks(await history(4, undefined, ["Tom: Lunch on Friday?", "You: Sounds good."]), 2, 1);
    const results = after.filter((m) => m.role === "user").map((m) => (m.content[0] as { content: Block[] }).content);
    expect(results.map((c) => c.map((b) => (b.kind === "text" ? b.text.split(/[\s:]/)[0] : b.kind)))).toEqual([
      ["Done", "(older"],
      ["Done", "(older"],
      ["Done", "image", "Elements"],
      ["Done", "image", "Elements"],
    ]);
    expect((results[0]!.at(-1) as { text: string }).text).toBe("(older screenshot and element list removed; only what you wrote in your replies is left of it)");
    expect((results[1]!.at(-1) as { text: string }).text).toBe(
      "(older screenshot and element list removed; the text that screen showed:)\nTom: Lunch on Friday?\nYou: Sounds good.",
    );
    // 留下的文字和原来的列表一样是屏幕上的内容，不可信
    expect(results[1]!.at(-1)!.trust).toBe("untrusted");
  });

  test("only the latest results keep their screenshot and element list; older ones keep what was done", async () => {
    const before = await history(4);
    const after = elideOldLooks(before, 2);
    expect(after.filter((m) => m.role === "user").map(kinds)).toEqual([
      ["Done", "(older"],
      ["Done", "(older"],
      ["Done", "image", "Elements"],
      ["Done", "image", "Elements"],
    ]);
    // 模型的块原样留着，日志里的消息没有被改
    expect(after.filter((m) => m.role === "assistant")).toEqual(before.filter((m) => m.role === "assistant"));
    expect(kinds(before[1]!)).toEqual(["Done", "image", "Elements"]);
  });

  test("of several calls in one reply only the last keeps its screenshot", async () => {
    const h = await history(3);
    // 后两次调用放进同一次回复
    const merged: Message[] = [
      ...h.slice(0, 2),
      { role: "assistant", content: [...h[2]!.content, ...h[4]!.content] },
      { role: "user", content: [...h[3]!.content, ...h[5]!.content] },
    ];
    const after = elideOldLooks(merged, 2);
    const results = (m: Message) => m.content.map((b) => (b as { content: Block[] }).content.map((c) => (c.kind === "text" ? c.text.split(/[\s:]/)[0] : c.kind)));
    expect(results(after[1]!)).toEqual([["Done", "image", "Elements"]]);
    expect(results(after[3]!)).toEqual([["Done", "(older"], ["Done", "image", "Elements"]]);
  });

  test("the look handed over with the task is omitted like the others", async () => {
    const { driver } = fakeDriver({ elements: FORM });
    const look = await computerTool({ driver: () => driver }).firstLook(new AbortController().signal);
    const task: Message = { role: "user", content: [{ kind: "text", text: "do it", origin: { by: "runtime" }, trust: "trusted" }, ...look] };
    const after = elideOldLooks([task, ...(await history(2))], 2);
    expect(after[0]!.content.map((b) => (b.kind === "text" ? b.text.split(/[\s:]/)[0] : b.kind))).toEqual(["do", "The", "(older"]);
    expect(elideOldLooks([task, ...(await history(1))], 2)[0]).toBe(task);
  });

  test("the note after a single step goes with the older screenshots", async () => {
    const after = elideOldLooks(await history(3, { action: "key", keys: "tab" }), 2);
    expect(after.filter((m) => m.role === "user").map(kinds)).toEqual([
      ["Done", "(older"],
      ["Done", "image", "Elements", "That"],
      ["Done", "image", "Elements", "That"],
    ]);
  });

  test("returns the same messages when there is nothing to omit", async () => {
    const before = await history(2);
    expect(elideOldLooks(before, 2)).toBe(before);
  });

  test("in batches, older screenshots stay until a whole batch can go, so the prefix only changes once a batch", async () => {
    const h = await history(9, undefined, ["Tom: Lunch on Friday?"]);
    const shown = (n: number) =>
      elideOldLooks(h.slice(0, 2 * n), 2, 1, 4)
        .filter((m) => m.role === "user")
        .map(kinds)
        .map((k) => (k.includes("image") ? "look" : (k.at(-1) ?? "")));
    // 2 到 5 张之间都留着；第 6 张来时一起省掉最早的 4 张
    expect(shown(5)).toEqual(["look", "look", "look", "look", "look"]);
    expect(shown(6)).toEqual(["(older", "(older", "(older", "(older", "look", "look"]);
    expect(shown(9)).toEqual(["(older", "(older", "(older", "(older", "look", "look", "look", "look", "look"]);
    // 留文字的是省掉的里面最近的那一屏（keepTexts = 1），之后几轮都不变
    const texts = (n: number) =>
      elideOldLooks(h.slice(0, 2 * n), 2, 1, 4)
        .filter((m) => m.role === "user")
        .slice(0, 4)
        .map((m) => ((m.content[0] as { content: Block[] }).content.at(-1) as { text: string }).text.includes("the text that screen showed"));
    expect(texts(6)).toEqual([false, false, false, true]);
    expect(texts(9)).toEqual(texts(6));
    // 前 6 张时省出来的消息，到第 9 张时逐字一样：前缀没变，缓存读得到
    expect(elideOldLooks(h.slice(0, 18), 2, 1, 4).slice(0, 12)).toEqual(elideOldLooks(h.slice(0, 12), 2, 1, 4));
    // batch 1 和不给一样
    expect(elideOldLooks(h, 2, 1, 1)).toEqual(elideOldLooks(h, 2, 1));
  });
});

describe("visible text", () => {
  const at = { x: 0, y: 0, width: 10, height: 10 };
  test("drops text that is an element's name or value, and repeats; keeps text that is only part of one; squashes white space", () => {
    const els: Element[] = [
      { role: "button", name: "Send", ...at },
      { role: "listitem", name: "Project Falcon\nRavi: I'll share the agenda", ...at },
      { role: "edit", name: "Message", value: "draft text", ...at },
    ];
    const texts = ["Project Falcon", "Send", "draft  text", "Ravi: moved to\n 2:10 PM", "Ravi: moved to 2:10 PM", "  ", "Sara: Got it"];
    expect(visibleText(texts, els)).toEqual(["Project Falcon", "Ravi: moved to 2:10 PM", "Sara: Got it"]);
  });

  test("goes after the element list in the same block, so it is omitted with it", async () => {
    const { driver } = fakeDriver({ elements: [{ role: "button", name: "Send", ...at }], texts: ["Ravi: moved to 2:10 PM", "Send"] });
    const look = await computerTool({ driver: () => driver }).firstLook(new AbortController().signal);
    const list = look.filter((b) => b.kind === "text" && b.text.startsWith("Elements"));
    expect(list).toHaveLength(1);
    const t = (list[0] as Extract<Block, { kind: "text" }>).text;
    expect(t).toContain('[1] button "Send"');
    expect(t.split("\n").slice(-2)).toEqual(["Text in the window, top to bottom (to read; not clickable by number):", "Ravi: moved to 2:10 PM"]);
  });

  test("a driver that cannot read text still gives the element list; text alone still gets the block", async () => {
    const failing = fakeDriver({ elements: [{ role: "button", name: "Send", ...at }], texts: "fail" }).driver;
    const a = await computerTool({ driver: () => failing }).firstLook(new AbortController().signal);
    expect(a.some((b) => b.kind === "text" && b.text.startsWith("Elements") && !b.text.includes("Text in the window"))).toBe(true);
    const only = fakeDriver({ texts: ["Hello"] }).driver;
    const b = await computerTool({ driver: () => only }).firstLook(new AbortController().signal);
    expect(b.some((x) => x.kind === "text" && x.text.startsWith("Elements") && x.text.endsWith("not clickable by number):\nHello"))).toBe(true);
  });
});

describe("fitText", () => {
  const filler = (i: number) => `Paragraph ${i}. This text is here only to make the page long. Nothing in it matters for the task; keep scrolling.`;
  test("text that fits is left alone", () => {
    expect(fitText(["a", "b"], 100)).toEqual(["a", "b"]);
  });
  test("past the limit every line is clipped to the same length, so a short line after many long ones is still there", () => {
    const texts = [...Array.from({ length: 16 }, (_, i) => filler(45 + i)), "The secret word is saddle.", ...Array.from({ length: 6 }, (_, i) => filler(i + 1))];
    const out = fitText(texts, 1500);
    expect(out).toHaveLength(texts.length);
    expect(out).toContain("The secret word is saddle.");
    expect(out.join("\n").length).toBeLessThanOrEqual(1500);
    expect(out[0]!.endsWith("…")).toBe(true);
    expect(out[0]!.startsWith("Paragraph 45. This text is here")).toBe(true);
  });
  test("when even short lines do not fit, the rest is dropped with a note", () => {
    const out = fitText(Array.from({ length: 100 }, (_, i) => filler(i)), 1500);
    expect(out.at(-1)).toMatch(/^\(\d+ more lines below, not shown\)$/);
    expect(out.slice(0, -1).every((l) => l.length <= 40)).toBe(true);
  });
});

describe("OCR", () => {
  const at = { x: 0, y: 0, width: 10, height: 10 };
  const shot = { width: 2560, height: 1440, shotWidth: 1280, shotHeight: 720 };
  test("parses lines with their position and UTF-8 text", () => {
    const b = (t: string) => Buffer.from(t, "utf8").toString("base64");
    expect(parseOcr(`OK 10|20|100|16|${b("评审会 3:10 PM")} 5|50|40|16|${b("Mei")}`)).toEqual([
      { text: "评审会 3:10 PM", x: 10, y: 20, width: 100, height: 16 },
      { text: "Mei", x: 5, y: 50, width: 40, height: 16 },
    ]);
    expect(parseOcr("OK")).toEqual([]);
    // 认不出的块：字是空的，带指纹
    expect(parseOcr(`OK 1|2|30|12||9f3a 5|6|7|8|${b("发送")}|01ab`)).toEqual([
      { text: "", x: 1, y: 2, width: 30, height: 12, hash: "9f3a" },
      { text: "发送", x: 5, y: 6, width: 7, height: 8, hash: "01ab" },
    ]);
  });

  test("a window is blind when UI Automation gives no text and fewer than 3 named elements", () => {
    expect(blind([], [])).toBe(true);
    expect(blind([{ role: "pane", name: "", ...at }, { role: "button", name: "Close", ...at }, { role: "button", name: "Minimize", ...at }], [])).toBe(true);
    expect(blind([{ role: "button", name: "A", ...at }, { role: "button", name: "B", ...at }, { role: "edit", name: "", value: "x", ...at }], [])).toBe(false);
    expect(blind([], ["Hello"])).toBe(false);
  });

  test("OCR lines become text elements, top to bottom and left to right within a row, in screen coordinates, with no spaces between Chinese characters", () => {
    const lines: OcrLine[] = [
      { text: "群 聊 消 息", x: 1000, y: 400, width: 200, height: 20 },
      { text: "Mei Chen", x: 100, y: 200, width: 120, height: 20 },
      { text: "10:21", x: 600, y: 204, width: 60, height: 20 },
      { text: "评 审 会 改 到 3:10 PM ， 好 吗", x: 1000, y: 300, width: 400, height: 20 },
      { text: "0", x: 50, y: 300, width: 20, height: 20 },
      { text: "O", x: 50, y: 500, width: 20, height: 20 },
    ];
    const els = ocrElements(lines);
    expect(els.map((e) => e.name)).toEqual(["Mei Chen", "10:21", "评审会改到 3:10 PM，好吗", "群聊消息"]);
    expect(els[0]).toEqual({ role: "text", name: "Mei Chen", x: 100, y: 200, width: 120, height: 20, ocr: true });
    // 一个汉字是一条消息，留着；一个字母、数字是图标被认成了字，去掉
    expect(ocrElements([{ text: "好", x: 0, y: 0, width: 20, height: 20 }, { text: "0", x: 0, y: 40, width: 20, height: 20 }]).map((e) => e.name)).toEqual(["好"]);
  });

  test("a blind window gets the OCR lines as numbered text elements after the controls; a window UI Automation can read is not OCR'd", async () => {
    const ocr: OcrLine[] = [{ text: "Mei Chen", x: 100, y: 200, width: 120, height: 20 }];
    const wx = fakeDriver({ elements: [{ role: "pane", name: "", ...at }], texts: [], ocr });
    const look = await computerTool({ driver: () => wx.driver }).firstLook(new AbortController().signal);
    const t = look.flatMap((b) => (b.kind === "text" && b.text.startsWith("Elements") ? [b.text] : [])).join("");
    expect(t.endsWith(`(click one with element: <number>):
${OCR_NOTE}
[1] pane at (3, 3)
[2] text "Mei Chen" at (80, 105)`)).toBe(true);
    const web = fakeDriver({ elements: [{ role: "button", name: "Send", ...at }], texts: ["Ravi: moved to 2:10 PM"], ocr });
    await computerTool({ driver: () => web.driver }).firstLook(new AbortController().signal);
    expect(web.calls).not.toContain("ocr");
  });
});

describe("OCR lines by number", () => {
  // 微信那样的窗口：UI Automation 什么也没有，OCR 读到会话列表
  const ocr: OcrLine[] = [
    { text: "寇 依 小 猪 包", x: 300, y: 340, width: 180, height: 30 },
    { text: "蔻 依 小 猪 包", x: 300, y: 700, width: 180, height: 30 },
  ];

  test("a click on an OCR line by number clicks the centre of that line, and the review sees its text", async () => {
    const { calls, driver } = fakeDriver({ elements: [], ocr });
    const tool = computerTool({ driver: () => driver });
    await tool.firstLook(new AbortController().signal);
    tool.viewed();
    const r = await tool.execute({ action: "click", element: 2 }, { signal: new AbortController().signal } as never);
    expect(r.isError).toBeFalsy();
    expect(calls.filter((c) => c.startsWith("click"))).toEqual(["click 390 715 left 1"]);
    expect(firstText(r)).toContain('[2] text "蔻依小猪包"');
  });

  test("after earlier steps an OCR line is found again by reading the screen again, and not clicked when it is gone", async () => {
    const { calls, driver } = fakeDriver({ elements: [], ocr });
    const tool = computerTool({ driver: () => driver });
    await tool.firstLook(new AbortController().signal);
    tool.viewed();
    // 第一步之后列表往下挪了 40
    driver.ocr = async () => (calls.push("ocr"), ocr.map((l) => ({ ...l, y: l.y + 40 })));
    await tool.execute({ actions: [{ action: "key", keys: "esc" }, { action: "click", element: 2 }] }, { signal: new AbortController().signal } as never);
    expect(calls.filter((c) => c.startsWith("click"))).toEqual(["click 390 755 left 1"]);
    tool.viewed();
    await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never);
    tool.viewed();
    driver.ocr = async () => [ocr[0]!];
    const r = await tool.execute({ actions: [{ action: "key", keys: "esc" }, { action: "click", element: 2 }] }, { signal: new AbortController().signal } as never);
    expect(firstText(r)).toContain('[2] text "蔻依小猪包" is no longer in the active window');
    expect(calls.filter((c) => c.startsWith("click"))).toHaveLength(1);
  });
});

describe("OCR regions read by the model", () => {
  // 系统 OCR 把蔻认成寇、认不出"发送"（字是空的）；模型看图读对了
  const ocr: OcrLine[] = [
    { text: "寇 依 小 猪 包", x: 300, y: 340, width: 180, height: 30, hash: "a" },
    { text: "", x: 900, y: 900, width: 60, height: 30, hash: "b" },
    { text: "", x: 100, y: 100, width: 20, height: 20, hash: "c" },
  ];
  const listOf = (blocks: Block[]) => blocks.flatMap((b) => (b.kind === "text" && b.text.startsWith("Elements") ? [b.text] : [])).join("");

  test("replies are parsed by number; quotes are dropped and blank answers kept as no text", () => {
    expect([...parseRead('1: 蔻依小猪包\r\n2：“发送”\n3:\nnoise\n[4] [icon: cross]')]).toEqual([
      [1, "蔻依小猪包"],
      [2, "发送"],
      [3, ""],
      [4, "[icon: cross]"],
    ]);
  });

  test("a reading whose numbers are shifted is caught by comparing it with the system OCR; look-alike mistakes are not", () => {
    // 2026-12-02 Pigeon 点开"蔻依小猪包"之后，系统 OCR 读到的 18 块
    const sys = ["蔻 侬 小 猪 包", "寇 依 小 猪 包", "怎 么 回 事 啊 你", "文 件 传 蝓 助 手", "筐 片 〕", "蔻 依 刂", "蔻 依 小 猪 包 、", "明 天 见", "蔻 依 小 猪 包", "怎 么 亘 爭 你", "项 目 群", "周 三 前 交 初 嗝", "蔻 依 小 猪 包 包", "盱 的", "搜 索", "晚 一 起 屹 饭 吗", "收 到 啦", "发 送"];
    const lines = sys.map((text, i) => ({ text, x: 0, y: i * 30, width: 100, height: 20 }));
    const right = ["蔻依小猪包", "寇依小猪包", "怎么回事啊你", "文件传输助手", "[图片]", "蔻依小猪", "蔻依小猪包~", "明天见", "蔻依小猪包", "怎么回事啊你", "项目群", "周五前交初稿", "蔻依小猪包包", "好的", "搜索", "晚上一起吃饭吗", "收到啦", "发送"];
    const reading = (a: string[]) => new Map(a.map((t, i) => [i + 1, t]));
    expect(misnumbered(lines, reading(right))).toBe(false);
    expect(misnumbered(lines, reading(right.map((t) => t.replace("蔻", "寇"))))).toBe(false);
    // agnes-3.0-flash 套上了前一屏 16 块的顺序
    const shifted = ["寇依小猪包", "文件传输助手", "[图片]", "蔻依小猪", "蔻依小猪包~", "明天见", "选择一个聊天", "蔻依小猪包", "怎么回事啊你", "项目群", "周五前交初稿", "蔻依小猪包包", "好的", "搜索", "晚上一起吃饭吗", "收到啦", "收到啦", "发送"];
    expect(misnumbered(lines, reading(shifted))).toBe(true);
  });

  test("names the model read the same are told apart by the system OCR, only where it confirms the reading on one of them", () => {
    // 2026-12-02 Pigeon 的会话列表（第一屏，16 块）里系统 OCR 读到的
    const sys = ["寇 依 小 猪 包", "文 件 传 蝓 助 手", "筐 片 〕", "蔻 依 刂", "蔻 依 小 猪 包 、", "明 天 见", "选 择 一 个 聊 天", "蔻 依 小 猪 包", "怎 么 回 爭 啊 你", "项 目 群", "周 三 前 交 初 嗝", "蔻 依 小 猪 包 包", "盱 的", "搜 索", "晚 一 起 屹 吗", "收 到 啦"];
    const lines = sys.map((text, i) => ({ text, x: 0, y: i * 30, width: 100, height: 20 }));
    const right = ["寇依小猪包", "文件传输助手", "[图片]", "蔻依小猪", "蔻依小猪包~", "明天见", "选择一个聊天", "蔻依小猪包", "怎么回事啊你", "项目群", "周五前交初稿", "蔻依小猪包包", "好的", "搜索", "晚上一起吃饭吗", "收到啦"];
    // 读对了：不动（系统 OCR 认错的"传蝓""回爭""盱的"不会改回去）
    expect(distinguish(lines, right)).toEqual(right);
    // agnes 把第一行读成"蔻"：和第 8 行一样，第 8 行的系统 OCR 证实了"蔻依小猪包"，第一行改回系统 OCR 的"寇"
    const agnes = ["蔻依小猪包", ...right.slice(1)];
    expect(distinguish(lines, agnes)).toEqual(right);
    // egg 全读成"寇"：第一行证实了"寇依小猪包"，第 8 行改回"蔻"；别的行没有一样的，不动
    const egg = right.map((t) => t.replace("蔻", "寇"));
    const fixed = distinguish(lines, egg);
    expect(fixed[0]).toBe("寇依小猪包");
    expect(fixed[7]).toBe("蔻依小猪包");
    expect(fixed[3]).toBe("寇依小猪");
    // 没有一块证实读法时不改：系统 OCR 也可能认错
    const two = [{ text: "蔻 侬 小 猪 包", x: 0, y: 0, width: 100, height: 20 }, { text: "寇 侬 小 猪 包", x: 0, y: 30, width: 100, height: 20 }];
    expect(distinguish(two, ["蔻依小猪包", "蔻依小猪包"])).toEqual(["蔻依小猪包", "蔻依小猪包"]);
  });

  test("the model's reading replaces the OCR text, blank pieces are left out, and unchanged pieces are not sent again", async () => {
    const { calls, driver } = fakeDriver({ elements: [], ocr, crops: true });
    const asked: Block[][] = [];
    const read = async (content: Block[]) => (asked.push(content), "1: 蔻依小猪包\n2: 发送\n3:");
    const tool = computerTool({ driver: () => driver, read });
    const list = listOf((await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never)).content as Block[]);
    expect(list).toContain(READ_NOTE);
    expect(list).toContain('[1] text "蔻依小猪包"');
    expect(list).toContain('[2] text "发送"');
    expect(list).not.toContain("[3]");
    expect(calls).toContain("crops 1,2,3");
    expect(asked[0]!.filter((b) => b.kind === "image")).toHaveLength(1);
    // 下一张截图：前三块没变，只有新的一块交给模型
    driver.ocr = async () => [...ocr, { text: "这 是 一 个 测 试", x: 700, y: 500, width: 200, height: 30, hash: "d" }];
    tool.viewed();
    const r = await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never);
    expect(calls.filter((c) => c.startsWith("crops"))).toEqual(["crops 1,2,3", "crops 1"]);
    expect(listOf(r.content as Block[])).toContain('text "蔻依小猪包"');
  });

  test("when the model cannot read, the OCR text is used; after two screenshots in a row it fails on, the model is not asked again", async () => {
    const { calls, driver } = fakeDriver({ elements: [], ocr, crops: true });
    let asked = 0;
    const tool = computerTool({
      driver: () => driver,
      read: async () => {
        asked++;
        throw new Error("500 QuotaExceeded");
      },
    });
    const list = listOf((await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never)).content as Block[]);
    expect(list).toContain(OCR_NOTE);
    expect(list).toContain('[1] text "寇依小猪包"');
    expect(list).not.toContain("[2]");
    for (let i = 0; i < 2; i++) {
      tool.viewed();
      await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never);
    }
    expect(asked).toBe(2);
    expect(calls.filter((c) => c.startsWith("crops"))).toHaveLength(2);
  });

  test("pieces the model took too long over are not asked about again, and scrolled reads count towards giving up", async () => {
    const { driver } = fakeDriver({ elements: [], ocr, crops: true });
    let asked = 0;
    const tool = computerTool({
      driver: () => driver,
      readMs: 20,
      read: (_, signal) => {
        asked++;
        // AbortSignal.timeout 不让进程等着它：真实的请求有连接在，这里用一个定时器代替
        const connection = setInterval(() => {}, 5);
        return new Promise((_, no) => signal.addEventListener("abort", () => (clearInterval(connection), no(signal.reason))));
      },
    });
    const shot = async () => {
      tool.viewed();
      return listOf((await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never)).content as Block[]);
    };
    expect(await shot()).toContain('[1] text "寇依小猪包"');
    await shot();
    expect(asked).toBe(1);
    // 换了一屏还是超时：两次了，之后不再请
    const page = (n: number): OcrLine[] => [{ text: `第 ${n} 屏`, x: 700, y: 500, width: 200, height: 30, hash: `page${n}` }];
    driver.ocr = async () => page(1);
    await shot();
    expect(asked).toBe(2);
    driver.ocr = async () => page(2);
    expect(await shot()).toContain('text "第 2 屏"');
    expect(asked).toBe(2);
  });

  test("the look handed over with the task does not ask the model: the window in front is often not the one the task is about", async () => {
    const { calls, driver } = fakeDriver({ elements: [], ocr, crops: true });
    let asked = 0;
    const tool = computerTool({ driver: () => driver, read: async () => (asked++, "1: x") });
    const list = listOf(await tool.firstLook(new AbortController().signal));
    expect(list).toContain(OCR_NOTE);
    expect(list).toContain('[1] text "寇依小猪包"');
    expect(asked).toBe(0);
    expect(calls.some((c) => c.startsWith("crops"))).toBe(false);
  });

  test("many pieces are read in batches at the same time; a batch that fails falls back to the OCR text alone", async () => {
    const many: OcrLine[] = Array.from({ length: 20 }, (_, i) => ({ text: `行 ${i + 1}`, x: 10, y: 40 * i, width: 100, height: 20, hash: `h${i}` }));
    const { calls, driver } = fakeDriver({ elements: [], ocr: many, crops: true });
    let n = 0;
    const tool = computerTool({
      driver: () => driver,
      // 第一批读成"第 i 行"，第二批失败
      read: async () => {
        if (n++ === 1) throw new Error("timeout");
        return Array.from({ length: 16 }, (_, i) => `${i + 1}: 第${i + 1}行`).join("\n");
      },
    });
    const list = listOf((await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never)).content as Block[]);
    expect(calls.filter((c) => c.startsWith("crops"))).toEqual([`crops ${Array.from({ length: 16 }, (_, i) => i + 1).join(",")}`, "crops 1,2,3,4"]);
    expect(list).toContain('[16] text "第16行"');
    expect(list).toContain('[17] text "行 17"');
  });
});

describe("the active window's bounds", () => {
  // 截图 1280x720 是屏幕 2560x1440 缩一半：窗口 (426, 294) 起 1280x852，在截图里是 (213, 147)–(853, 573)
  const window = { x: 426, y: 294, width: 1280, height: 852 };
  const REFUSED = "that point is on the window jade runs in, so it was not clicked: the window you mean may be smaller than the screen or behind it";
  const listOf = (blocks: Block[]) => blocks.flatMap((b) => (b.kind === "text" && b.text.startsWith("Elements") ? [b.text] : [])).join("");

  test("a window smaller than the screen is located in the screenshot at the top of the list, even with no elements; a maximized one is not", async () => {
    const small = fakeDriver({ elements: [], window });
    const look = await computerTool({ driver: () => small.driver }).firstLook(new AbortController().signal);
    expect(listOf(look)).toContain("The active window covers only (213, 147)–(853, 573) of the screenshot; points outside that are on other windows.");
    // 最大化：只空出任务栏
    const big = fakeDriver({ elements: FORM, window: { x: 0, y: 0, width: 2560, height: 1376 } });
    expect(listOf(await computerTool({ driver: () => big.driver }).firstLook(new AbortController().signal))).not.toContain("covers only");
  });

  test("OCR lines whose centre is outside the active window are not listed (text of the window behind it)", async () => {
    const ocr: OcrLine[] = [
      { text: "蔻依小猪包", x: 500, y: 400, width: 180, height: 30 },
      // jade 的终端在微信下面露出来的一行，半截被窗口盖着
      { text: "Tip: Press Shift+Enter to send a multi-line message", x: 300, y: 1140, width: 900, height: 24 },
    ];
    const { driver } = fakeDriver({ elements: [], texts: [], ocr, window });
    const list = listOf(await computerTool({ driver: () => driver }).firstLook(new AbortController().signal));
    expect(list).toContain('[1] text "蔻依小猪包"');
    expect(list).not.toContain("multi-line message");
  });

  test("a click refused for landing on jade's window outside the active window says where the window is and shows the screen again", async () => {
    const { driver } = fakeDriver({ elements: [], window, refuseClick: REFUSED });
    const tool = computerTool({ driver: () => driver });
    await tool.firstLook(new AbortController().signal);
    tool.viewed();
    const r = await tool.execute({ actions: [{ action: "click", x: 800, y: 650 }, { action: "type", text: "hi" }] }, { signal: new AbortController().signal } as never);
    expect(r.isError).toBe(true);
    expect(firstText(r)).toBe(
      `Step 1 failed: ${REFUSED}. (800, 650) is outside the active window, which covers only (213, 147)–(853, 573) of the screenshot: aim inside it. The steps after it were not run. Screen now (1280x720):`,
    );
    expect((r.content as Block[]).some((b) => b.kind === "image")).toBe(true);
  });
});

describe("findOption", () => {
  const at = { x: 0, y: 0, width: 10, height: 10 };
  test("an exact name first, then the only name containing it; list items before other roles", () => {
    const els: Element[] = [
      { role: "combobox", name: "Team", ...at },
      { role: "text", name: "Team", ...at },
      { role: "listitem", name: "Team", ...at, y: 5 },
      { role: "listitem", name: "Team plus", ...at },
      { role: "listitem", name: "Enterprise (annual)", ...at },
    ];
    expect(findOption(els, " team ")).toMatchObject({ role: "listitem", y: 5 });
    expect(findOption(els, "enterprise")).toMatchObject({ name: "Enterprise (annual)" });
    expect(findOption(els, "e")).toBe('no option "e" appeared after opening it; options visible: "Team", "Team plus", "Enterprise (annual)"');
  });
});

describe("relocate", () => {
  const cell = (x: number, y: number): Element => ({ role: "button", name: "", x, y, width: 100, height: 100 });
  test("the same role and name nearest to where it was; unnamed ones must cover the old centre", () => {
    const old: Element = { role: "button", name: "3", x: 100, y: 100, width: 40, height: 40 };
    const near = { ...old, x: 130 };
    expect(relocate(old, [{ ...old, x: 900 }, near, { ...old, role: "link", x: 100 }])).toBe(near);
    expect(relocate(old, [{ ...old, name: "4" }])).toBeUndefined();
    const grid = [cell(0, 0), cell(100, 0), cell(200, 0)];
    expect(relocate(cell(100, 0), grid)).toBe(grid[1]);
    expect(relocate(cell(100, 300), grid)).toBeUndefined();
  });

  test("an OCR line read a little differently is the same line while it stays in place, not after it moved", () => {
    const old: Element = { role: "text", name: "蔻依小猪包", x: 100, y: 200, width: 120, height: 24, ocr: true };
    const here = { ...old, name: "寇依小猪包", x: 102 };
    expect(relocate(old, [{ ...old, name: "文件传输助手", y: 160 }, here])).toBe(here);
    // 挪了一行、差一个字：多半是另一个人
    expect(relocate(old, [{ ...old, name: "寇依小猪包", y: 240 }])).toBeUndefined();
    // 差得多的不算
    expect(relocate(old, [{ ...old, name: "文件传输助手" }])).toBeUndefined();
    // 不是从屏幕上读的控件仍要名字一样
    expect(relocate({ ...old, ocr: undefined }, [{ ...here, ocr: undefined }])).toBeUndefined();
    expect(closeText("发送", "发送(S)")).toBe(false);
    expect(closeText("Hello there friend", "Hel1o there friend")).toBe(true);
  });
});

describe("parseKeys", () => {
  test("names, letters, digits and function keys", () => {
    expect(parseKeys("enter")).toEqual(["enter"]);
    expect(parseKeys("Ctrl+C")).toEqual(["ctrl", "c"]);
    expect(parseKeys("alt+f4")).toEqual(["alt", "f4"]);
    expect(parseKeys("f24")).toEqual(["f24"]);
    expect(parseKeys("ctrl+")).toBeUndefined();
    expect(parseKeys("f25")).toBeUndefined();
  });

  test("win, cmd and super are the same meta key; option is alt", () => {
    for (const k of ["win+1", "cmd+1", "super+1", "command+1"]) expect(parseKeys(k)).toEqual(["meta", "1"]);
    expect(parseKeys("option+return")).toEqual(["alt", "enter"]);
  });

  test("the browser's ArrowLeft-style names are the arrow keys", () => {
    expect(parseKeys("ArrowLeft")).toEqual(["left"]);
    expect(parseKeys("shift+ArrowDown")).toEqual(["shift", "down"]);
  });

  test("plus, minus and other punctuation keys", () => {
    expect(parseKeys("ctrl+plus")).toEqual(["ctrl", "plus"]);
    expect(parseKeys("ctrl++")).toEqual(["ctrl", "plus"]);
    expect(parseKeys("ctrl+=")).toEqual(["ctrl", "plus"]);
    expect(parseKeys("ctrl+-")).toEqual(["ctrl", "minus"]);
    expect(parseKeys("ctrl+minus")).toEqual(["ctrl", "minus"]);
    expect(parseKeys("ctrl+0")).toEqual(["ctrl", "0"]);
    expect(parseKeys("*")).toEqual(["multiply"]);
    expect(parseKeys("ctrl+/")).toEqual(["ctrl", "slash"]);
  });

  test("Windows virtual key codes", () => {
    const vks = (combo: string) => parseKeys(combo)!.map(virtualKey);
    expect(vks("enter")).toEqual([0x0d]);
    expect(vks("Ctrl+C")).toEqual([0x11, 0x43]);
    expect(vks("alt+f4")).toEqual([0x12, 0x73]);
    expect(vks("f24")).toEqual([0x87]);
    expect(vks("win+1")).toEqual([0x5b, 0x31]);
    expect(vks("ctrl++")).toEqual([0x11, 0xbb]);
    expect(vks("ctrl+-")).toEqual([0x11, 0xbd]);
    expect(vks("*")).toEqual([0x6a]);
    expect(vks("ctrl+/")).toEqual([0x11, 0xbf]);
  });

  test("every key name has a key on macOS and Linux", () => {
    // 字母、数字、f1–f24 之外的名字（driver.ts 的键名）都要在两个辅助进程的表里
    const names = ["ctrl", "shift", "alt", "meta", "enter", "tab", "esc", "backspace", "delete", "space", "up", "down", "left", "right",
      "home", "end", "pageup", "pagedown", "insert", "plus", "minus", "comma", "period", "slash", "multiply"];
    for (const n of names) {
      expect(parseKeys(n)).toEqual([n]);
      expect(MACOS_SOURCE).toContain(`"${n}": `);
      expect(LINUX_SOURCE).toContain(`"${n}": `);
    }
    for (const c of "abcdefghijklmnopqrstuvwxyz0123456789") expect(MACOS_SOURCE).toContain(`"${c}": `);
    for (let f = 1; f <= 20; f++) expect(MACOS_SOURCE).toContain(`"f${f}": `);
  });
});

describe("platforms", () => {
  test("the Windows hints are the text the bench was run with", () => {
    expect(HINTS.windows.example).toBe("[{action:key, keys:win}, {action:type, text:notepad}, {action:key, keys:enter}, {action:wait, ms:1500}, {action:type, text:hello}]");
  });

  test("the tool description follows the platform", () => {
    const d = (platform?: "windows" | "macos" | "linux") => computerTool({ driver: () => ({}) as Driver, platform }).description;
    expect(d()).toBe(d("windows"));
    expect(d("windows")).toContain("keys:win}");
    expect(d("macos")).toContain("keys:cmd+space}");
    expect(d("macos")).toContain("cmd+up and cmd+down move the caret");
    expect(d("linux")).toContain("keys:super}");
  });

  test("the Linux helper is valid Python", () => {
    // Windows 上的 python3 可能是应用商店的占位程序，跑不起来：挑一个能跑的，都没有就跳过
    const py = ["python3", "python"].find((p) => Bun.which(p) && Bun.spawnSync([p, "--version"]).exitCode === 0);
    if (!py) return;
    for (const source of [LINUX_SOURCE, WAYLAND_SOURCE]) {
      // 按字节读：中文 Windows 上 sys.stdin 按 GBK 解
      const r = Bun.spawnSync([py, "-c", "import ast, sys; ast.parse(sys.stdin.buffer.read())"], { stdin: Buffer.from(source) });
      expect(r.stderr.toString()).toBe("");
      expect(r.exitCode).toBe(0);
    }
  });

  test("the Windows helper waits for the user before every step that moves the mouse or types, and checks again while typing", () => {
    const guarded = /if \((a\[0\] == "\w+"(?: \|\| )?)+\) \{\n\s+string busy = WaitForUser\(\);/.exec(CSHARP)?.[0] ?? "";
    for (const c of ["activate", "click", "move", "drag", "scroll", "scrollto", "type", "key", "keydown"]) expect(guarded).toContain(`"${c}"`);
    // reveal 只在退回滚轮时动鼠标：在那之前等
    const reveal = CSHARP.slice(CSHARP.indexOf("static string Reveal("), CSHARP.indexOf("static AutomationElement FindInLists("));
    expect(reveal.indexOf("WaitForUser()")).toBeGreaterThan(-1);
    expect(reveal.indexOf("WaitForUser()")).toBeLessThan(reveal.indexOf("CursorTo(wx, wy)"));
    const type = CSHARP.slice(CSHARP.indexOf('case "type": {'), CSHARP.indexOf('case "key": {'));
    expect(type.match(/UserSince\(typeFrom\)/g)).toHaveLength(3);
    // 钩子没装上、被摘掉时退回 GetLastInputInfo
    expect(CSHARP).toContain("if (now - LastUser() >= USER_QUIET_MS) return null;");
  });

  test("the three helpers say the same thing when the user is busy, with the same timings", () => {
    for (const source of [CSHARP, MACOS_SOURCE, LINUX_SOURCE, WAYLAND_SOURCE]) {
      expect(source).toContain(`"ERR ${USER_BUSY}"`);
      expect(source).toContain(`"ERR ${USER_TYPED}"`);
      expect(source).toContain(`= ${USER_QUIET_MS}`);
      expect(source).toContain(`= ${USER_WAIT_MS}`);
    }
    // 拼进源码的话里没有会弄坏 C#、Swift、Python 字符串的字符
    for (const m of [USER_BUSY, USER_TYPED]) expect(m).not.toMatch(/["\\%]|\$\{/);
    expect(USER_BUSY).toContain("still moving after 5 s");
    expect(USER_TYPED.replace("{0}", "3").replace("{1}", "9")).toContain("typing stopped after 3 of 9 characters");
    for (const source of [MACOS_SOURCE, LINUX_SOURCE]) expect(source).toContain(TEST_BUSY_ENV);
  });

  test("the idle reply is parsed the same for the Windows helper and the others", () => {
    expect(parseIdle("OK 1234 3 0 0")).toEqual({ ms: 1234, hooked: 3, error: 0, lost: false });
    expect(parseIdle("OK 1234 3 0")).toEqual({ ms: 1234, hooked: 3, error: 0 });
    expect(parseIdle("OK 80 3 0 0 xinput2 12")).toEqual({ ms: 80, hooked: 3, error: 0, lost: false, via: "xinput2", seen: 12 });
    expect(parseIdle("OK 80 0 1 1 hidstate -1")).toEqual({ ms: 80, hooked: 0, error: 1, lost: true, via: "hidstate" });
    expect(parseIdle("OK -1 0 1 0 none -1")).toEqual({ ms: -1, hooked: 0, error: 1, lost: false, via: "none" });
  });

  test("every helper driver has idle; only Windows has check", () => {
    for (const d of [windowsDriver(), macosDriver(), linuxDriver()]) {
      expect(typeof d.idle).toBe("function");
      d.close();
    }
    expect(typeof macosDriver().check).toBe("undefined");
  });

  test("the macOS helper waits for the user before every step that moves the mouse or types, and checks again while typing", () => {
    const guarded = /if \[((?:"\w+"(?:, )?)+)\]\.contains\(a\[0\]\), let busy = waitForUser\(\) \{ return busy \}/.exec(MACOS_SOURCE)?.[1] ?? "";
    expect(guarded.split(", ").sort()).toEqual(['"click"', '"drag"', '"key"', '"move"', '"scroll"', '"scrollto"', '"type"']);
    // 急停先查，再等用户停手；idle 只读，在要辅助功能权限之前
    const run = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("func run(_ line: String)"));
    expect(run.indexOf('case "idle": return idleReply()')).toBeLessThan(run.indexOf("try needAccess()"));
    expect(run.indexOf("if let s = stopped() { return s }")).toBeGreaterThan(-1);
    expect(run.indexOf("if let s = stopped() { return s }")).toBeLessThan(run.indexOf("waitForUser()"));
    const type = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("func typeText("), MACOS_SOURCE.indexOf("// ---------- OCR"));
    expect(type.match(/if userSince\(typeFrom\) \{ return typed\(k\) \}/g)).toHaveLength(3);
    // 程序发的事件不算：jade 自己的一律不算，别的要进程号是 0 或者来自 HID 系统；每次发事件都记下时刻（退回系统的时间时去掉）
    expect(MACOS_SOURCE).toContain("if pid != UserInput.me && (pid == 0 || state == Int64(CGEventSourceStateID.hidSystemState.rawValue))");
    expect(MACOS_SOURCE).toMatch(/func post\(_ e: CGEvent\?\) \{\n {2}e\?\.post\(tap: \.cghidEventTap\)\n {2}let now = nowMs\(\)\n {2}withInput \{ UserInput\.injected = now \}/);
    expect(MACOS_SOURCE).toContain("return t > injected + 150 ? max(user, t) : user");
    // 监听只看不改：回调原样返回事件
    const tap = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("let userTap: CGEventTapCallBack"), MACOS_SOURCE.indexOf("func startWatch()"));
    expect(tap.match(/return /g)).toEqual(["return ", "return ", "return "]);
    expect(tap.match(/return Unmanaged\.passUnretained\(event\)/g)).toHaveLength(2);
  });

  test("the Linux helper waits for the user before every step that moves the mouse or types, and checks again while typing", () => {
    for (const source of [LINUX_SOURCE, WAYLAND_SOURCE]) {
      const guarded = /if a\[0\] in \(((?:"\w+"(?:, )?)+)\):\n\s+busy = wait_for_user\(\)/.exec(source)?.[1] ?? "";
      expect(guarded.split(", ").sort()).toEqual(['"click"', '"drag"', '"key"', '"move"', '"scroll"', '"scrollto"', '"type"']);
      const run = source.slice(source.indexOf("def run(line):"));
      expect(run.indexOf('if a[0] == "idle":')).toBeLessThan(run.indexOf("stop = stop_reason()"));
      expect(run.indexOf("stop = stop_reason()")).toBeGreaterThan(-1);
      expect(run.indexOf("stop = stop_reason()")).toBeLessThan(run.indexOf("wait_for_user()"));
    }
    // X11 一个字一个字地打（回车也是）：每个之前看；Wayland 回车、粘贴之前，打字时每 0.2 s
    const x11 = LINUX_SOURCE.slice(LINUX_SOURCE.indexOf("def type_text("), LINUX_SOURCE.indexOf("def pointer():"));
    expect(x11.match(/if user_since\(since\):\n\s+return typed\(k, len\(text\)\)/g)).toHaveLength(1);
    expect(x11.indexOf("user_since(since)")).toBeLessThan(x11.indexOf('if ch == "\\n":'));
    const wl = WAYLAND_SOURCE.slice(WAYLAND_SOURCE.indexOf("def type_text("), WAYLAND_SOURCE.indexOf("\nSTOP_AT = ("));
    expect(wl.match(/if user_since\(since\):\n\s+return typed\(k, len\(text\)\)/g)).toHaveLength(3);
    // XTest 发的不算：来自名字里有 XTEST 的设备；每次发键鼠都记下时刻（退回空闲时间时去掉）
    expect(LINUX_SOURCE).toContain('return "XTEST" in names[dev]');
    for (const f of ["def move(", "def button(", "def wheel(", "def press("]) {
      const body = LINUX_SOURCE.slice(LINUX_SOURCE.indexOf(f), LINUX_SOURCE.indexOf("\n\n", LINUX_SOURCE.indexOf(f)));
      expect(body).toContain("injected()");
    }
    for (const f of ["def move(", "def button(", "def wheel(", "def key("]) {
      const at = WAYLAND_SOURCE.indexOf(f, WAYLAND_SOURCE.indexOf("BUTTONS = {"));
      expect(WAYLAND_SOURCE.slice(at, WAYLAND_SOURCE.indexOf("\n\n", at))).toContain("injected()");
    }
    expect(WAYLAND_SOURCE).toContain('return "mutter" if GNOME and not MON["error"] else "none"');
  });

  test("the Linux helper's wait for the user: waits while the user moves, refuses after 5 s, stops at the corner, and idle reports it", () => {
    const py = ["python3", "python"].find((p) => Bun.which(p) && Bun.spawnSync([p, "--version"]).exitCode === 0);
    if (!py) return;
    // 共用部分里等用户停手的那段，配上假的时钟和后端（last_user、stopped），不碰 X、不碰键鼠。
    // 按 ASCII 的字找：bun 把 String.raw 里的中文转成了 \u 转义
    const from = LINUX_SOURCE.indexOf("\nUSER_QUIET = ");
    const part = LINUX_SOURCE.slice(from, LINUX_SOURCE.indexOf("\ndef shot(", from));
    expect(from).toBeGreaterThan(-1);
    expect(part).toContain("def idle():");
    const script = String.raw`
import json, os, types
clock = [100.0]
def sleep(s):
    clock[0] += s
time = types.SimpleNamespace(monotonic=lambda: clock[0], sleep=sleep)
MON = {"user": -1e9, "seen": None, "injected": -1e9, "hooked": 3, "error": 0, "lost": 0, "esc_stop": False}
user = [lambda now: -1e9]
corner = [False]
def last_user():
    return user[0](clock[0])
def stopped():
    return corner[0]
def new_command():
    pass
def monitor():
    return "xinput2"
${part}
out = {}
start = clock[0]
out["quiet"] = [wait_for_user(), round(clock[0] - start, 2)]
# 用户动到 101.2：等到 101.7
user[0] = lambda now: min(now, 101.2)
clock[0] = 100.0
out["waits"] = [wait_for_user(), round(clock[0] - 100.0, 2)]
# 一直在动：5 s 后拒绝
user[0] = lambda now: now
clock[0] = 100.0
out["busy"] = [wait_for_user(), round(clock[0] - 100.0, 2)]
corner[0] = True
out["corner"] = wait_for_user()
corner[0] = False
user[0] = lambda now: 99.0
clock[0] = 100.0
MON["seen"] = 99.5
out["idle"] = idle()
out["since"] = [user_since(98.0), user_since(99.5)]
out["typed"] = typed(3, 9)
# 双击过 Esc：等的时候、打字途中都说是急停
MON["esc_stop"] = True
user[0] = lambda now: now
clock[0] = 100.0
out["esc"] = [wait_for_user(), typed(3, 9), stop_reason()]
print(json.dumps(out))
`;
    const r = Bun.spawnSync([py, "-c", script]);
    expect(r.stderr.toString()).toBe("");
    const out = JSON.parse(r.stdout.toString());
    expect(out.quiet).toEqual([null, 0]);
    expect(out.waits[0]).toBeNull();
    expect(out.waits[1]).toBeGreaterThanOrEqual(1.7);
    expect(out.waits[1]).toBeLessThan(1.8);
    expect(out.busy[0]).toBe(`ERR ${USER_BUSY}`);
    expect(out.busy[1]).toBeGreaterThanOrEqual(5);
    expect(out.busy[1]).toBeLessThan(5.1);
    expect(out.corner).toBe("STOP");
    expect(out.idle).toBe("OK 1000 3 0 0 xinput2 500");
    expect(out.since).toEqual([true, false]);
    expect(out.typed).toBe(`ERR ${USER_TYPED.replace("{0}", "3").replace("{1}", "9")}`);
    expect(out.esc).toEqual(["STOP esc", "STOP esc", "STOP esc"]);
  });

  test("the Windows helper's background commands do not wait for the user, and select list items, tabs and dropdown options only in web pages", () => {
    const run = CSHARP.slice(CSHARP.indexOf("public static string Run(string line)"));
    const busy = run.slice(run.indexOf('if (a[0] == "activate"'), run.indexOf("string busy = WaitForUser();"));
    for (const c of ["press", "fill", "pick"]) {
      expect(busy).not.toContain(`"${c}"`);
      expect(run).toContain(`case "${c}":`);
      // 急停照样查：在 Stopped() 之后
      expect(run.indexOf(`case "${c}":`)).toBeGreaterThan(run.indexOf("string stopped = Stopped();"));
    }
    const press = CSHARP.slice(CSHARP.indexOf("static string Press("), CSHARP.indexOf("static string Fill("));
    expect(press).toContain('if (!web && !InWeb(e)) return "OK -";');
    const pick = CSHARP.slice(CSHARP.indexOf("static string Pick("), CSHARP.indexOf("const int STEP = 100;"));
    expect(pick).toContain('if (e == null || !(web || InWeb(e))) return "OK -";');
    for (const d of [windowsDriver(), macosDriver(), linuxDriver()]) {
      expect(typeof d.press).toBe("function");
      expect(typeof d.fill).toBe("function");
      expect(typeof d.pick).toBe("function");
    }
  });

  test("the macOS and Linux helpers' background commands skip the wait for the user, keep the stop check, and press items and pick options only in web pages", () => {
    const mrun = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("func run(_ line: String)"));
    expect(mrun.indexOf('case "press":')).toBeGreaterThan(mrun.indexOf("if let s = stopped() { return s }"));
    expect(mrun.indexOf('case "press":')).toBeLessThan(mrun.indexOf("let busy = waitForUser()"));
    expect(mrun.indexOf('case "pick":')).toBeGreaterThan(mrun.indexOf("if let s = stopped() { return s }"));
    expect(mrun.indexOf('case "pick":')).toBeLessThan(mrun.indexOf("let busy = waitForUser()"));
    const mpick = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("func axPick("), MACOS_SOURCE.indexOf("func run(_ line: String)"));
    expect(mpick).toContain("guard let e = matchAt(x, y, w, h, want), web || inWeb(e)");
    const mpress = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("func axPress("), MACOS_SOURCE.indexOf("func axFill("));
    expect(mpress).toContain('if item && !web && !inWeb(e) { return "OK -" }');
    expect(mpress).toContain("kAXPressAction");
    expect(MACOS_SOURCE).toContain('str(e, kAXSubroleAttribute) != "AXSecureTextField"');
    for (const source of [LINUX_SOURCE, WAYLAND_SOURCE]) {
      const lrun = source.slice(source.indexOf("def run(line):"));
      expect(lrun.indexOf('if a[0] == "press":')).toBeGreaterThan(lrun.indexOf("stop = stop_reason()"));
      expect(lrun.indexOf('if a[0] == "press":')).toBeLessThan(lrun.indexOf("busy = wait_for_user()"));
      expect(source).toContain("if want in ITEMS and not (web or inweb):");
      expect(lrun.indexOf('if a[0] == "pick":')).toBeGreaterThan(lrun.indexOf("stop = stop_reason()"));
      expect(lrun.indexOf('if a[0] == "pick":')).toBeLessThan(lrun.indexOf("busy = wait_for_user()"));
      expect(source).toContain("if not (web or inweb) or (not st.contains(S.ENABLED)");
      expect(source).toContain("a.get_role() != R.PASSWORD_TEXT");
    }
  });

  test("the three helpers take settle mode 2 (the change was already seen): changed from the start, then the same stability as a wait", () => {
    expect(CSHARP).toContain('a.Length > 3 && (a[3] == "1" || a[3] == "2")');
    expect(CSHARP).toContain("bool changed = seen;");
    expect(MACOS_SOURCE).toContain('a.count > 3 && (a[3] == "1" || a[3] == "2")');
    expect(MACOS_SOURCE).toContain("var changed = seen");
    expect(LINUX_SOURCE).toContain('a[3] in ("1", "2"), i(4), len(a) > 3 and a[3] == "2"');
    expect(LINUX_SOURCE).toContain("prev, changed, stable = first, seen, 0");
  });

  test("the three helpers stop on Esc pressed twice by the user, and resume clears it before the stop check", () => {
    for (const source of [CSHARP, MACOS_SOURCE, LINUX_SOURCE]) expect(source).toContain(`${ESC_TWICE_MS}`);
    // Windows：低级键盘钩子里，不是注入的 VK_ESCAPE，按住不放的重复只算一下
    const hook = CSHARP.slice(CSHARP.indexOf("static IntPtr KeyHook("), CSHARP.indexOf("static IntPtr MouseHook("));
    expect(hook).toContain("(Marshal.ReadInt32(l, 8) & 0x10) == 0");
    expect(hook).toContain("Marshal.ReadInt32(l, 0) == 0x1b");
    expect(hook).toContain("!escHeld");
    const run = CSHARP.slice(CSHARP.indexOf("public static string Run(string line)"));
    expect(run.indexOf('if (a[0] == "resume")')).toBeGreaterThan(-1);
    expect(run.indexOf('if (a[0] == "resume")')).toBeLessThan(run.indexOf("string stopped = Stopped();"));
    expect(CSHARP).toContain('if (Interlocked.Read(ref escStop) != 0) return "STOP esc";');
    // macOS：事件监听里，硬件来的 keyDown、kVK_Escape、不是自动重复
    const tap = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("let userTap: CGEventTapCallBack"), MACOS_SOURCE.indexOf("func startWatch()"));
    expect(tap).toContain("event.getIntegerValueField(.keyboardEventKeycode) == 53 && event.getIntegerValueField(.keyboardEventAutorepeat) == 0");
    const mrun = MACOS_SOURCE.slice(MACOS_SOURCE.indexOf("func run(_ line: String)"));
    expect(mrun.indexOf('case "resume":')).toBeLessThan(mrun.indexOf("try needAccess()"));
    // Linux X11：XInput2 的原始按键，不是 XTest 发的，键码是 XK_Escape 的
    expect(LINUX_SOURCE).toContain("if esc and raw.detail == esc:");
    expect(LINUX_SOURCE).toContain("x11.XKeysymToKeycode(d, 0xff1b)");
    for (const source of [LINUX_SOURCE, WAYLAND_SOURCE]) {
      const lrun = source.slice(source.indexOf("def run(line):"));
      expect(lrun.indexOf('if a[0] == "resume":')).toBeGreaterThan(-1);
      expect(lrun.indexOf('if a[0] == "resume":')).toBeLessThan(lrun.indexOf("stop = stop_reason()"));
    }
    for (const d of [windowsDriver(), macosDriver(), linuxDriver()]) {
      expect(typeof d.resume).toBe("function");
      d.close();
    }
  });

  test("the Windows helper's C# compiles", () => {
    if (process.platform !== "win32" || !Bun.which("powershell")) return;
    // 只编译（Add-Type），不调用任何方法：不碰键鼠
    const ps = "$cs = [Console]::In.ReadToEnd(); Add-Type -ReferencedAssemblies System.Drawing,UIAutomationClient,UIAutomationTypes,WindowsBase -TypeDefinition $cs; 'ok'";
    const r = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], { stdin: Buffer.from(CSHARP) });
    expect(r.stderr.toString()).toBe("");
    expect(r.stdout.toString().trim()).toBe("ok");
  }, 120_000);

  test("the GNOME Shell extension is an ES module from GNOME 45 and uses imports before", () => {
    const esm = gnomeExtension(46);
    expect(esm["extension.js"]).toContain('import Gio from "gi://Gio";');
    expect(esm["extension.js"]).toContain("export default class");
    expect(JSON.parse(esm["metadata.json"]!)["shell-version"]).toEqual(["46"]);
    const legacy = gnomeExtension(42)["extension.js"]!;
    expect(legacy).toContain("imports.gi");
    expect(legacy).not.toContain("import ");
    // 两种写法都要是能解析的 JS
    expect(() => new Function(legacy)).not.toThrow();
  });
});

describe("elements", () => {
  test("parse the helper's reply", () => {
    const b64 = (t: string) => Buffer.from(t, "utf8").toString("base64");
    const reply = `OK edit|10|20|300|40|v|${b64("名字")}|${b64("Ada")} checkbox|5|6|13|14|c|${b64("I agree")}| button|1|2|3|4|d|| listitem|0|0|9|9|s|${b64("a|b c")}| document|0|0|800|600||${b64("Page")}||37.5,20`;
    expect(parseElements(reply)).toEqual([
      { role: "edit", name: "名字", value: "Ada", x: 10, y: 20, width: 300, height: 40 },
      { role: "checkbox", name: "I agree", checked: true, x: 5, y: 6, width: 13, height: 14 },
      { role: "button", name: "", disabled: true, x: 1, y: 2, width: 3, height: 4 },
      { role: "listitem", name: "a|b c", selected: true, x: 0, y: 0, width: 9, height: 9 },
      { role: "document", name: "Page", scroll: { percent: 37.5, view: 20 }, x: 0, y: 0, width: 800, height: 600 },
    ]);
    expect(parseElements("OK")).toEqual([]);
    // 读不到一屏占多少时是 -1
    expect(parseElements(`OK list|0|0|9|9||||40,-1`)[0]!.scroll).toEqual({ percent: 40 });
  });

  test("long names and values are cut, and a value equal to the name is not repeated", () => {
    const shot = { data: Buffer.from(""), mediaType: "image/png" as const, width: 100, height: 100, shotWidth: 100, shotHeight: 100 };
    const line = describeElement({ role: "combobox", name: "x".repeat(70), value: "x".repeat(70), x: 0, y: 0, width: 10, height: 10 }, 7, shot);
    expect(line).toBe(`[7] combobox "${"x".repeat(60)}…" at (5, 5)`);
  });

  test("a document shows the start of its text, with line endings made the same as the name's", () => {
    const shot = { data: Buffer.from(""), mediaType: "image/png" as const, width: 100, height: 100, shotWidth: 100, shotHeight: 100 };
    const doc = (name: string, value: string) => describeElement({ role: "document", name, value, x: 0, y: 0, width: 100, height: 100 }, 1, shot);
    expect(doc("Text editor", "hello\r\nworld\r")).toBe(`[1] document "Text editor" = "hello\\nworld" at (50, 50)`);
    // 富文本框的名字就是内容，换行写法不同也不重复
    expect(doc("hello\r\nworld", "hello\rworld\r")).toBe(`[1] document "hello\\nworld" at (50, 50)`);
    // 空的文档也写出来：看得出还没打字
    expect(doc("Text editor", "")).toBe(`[1] document "Text editor" = "" at (50, 50)`);
    // 比别的控件的内容长（200 个字符）
    expect(doc("Text editor", "y".repeat(250))).toBe(`[1] document "Text editor" = "${"y".repeat(200)}…" at (50, 50)`);
  });

  test("a scrollable area says how far it is scrolled", () => {
    const shot = { data: Buffer.from(""), mediaType: "image/png" as const, width: 100, height: 100, shotWidth: 100, shotHeight: 100 };
    const at = (percent: number, view: number) =>
      describeElement({ role: "document", name: "Page", scroll: { percent, view }, x: 0, y: 0, width: 100, height: 100 }, 1, shot);
    expect(at(0, 12.3)).toBe(`[1] document "Page" (scrolled to the top, 12% of the content fits on screen) at (50, 50)`);
    expect(at(37.5, 20)).toBe(`[1] document "Page" (scrolled 38% down, 20% of the content fits on screen) at (50, 50)`);
    expect(at(100, 0.2)).toBe(`[1] document "Page" (scrolled to the bottom, 1% of the content fits on screen) at (50, 50)`);
    // macOS、Linux 有时读不到一屏占多少
    expect(describeElement({ role: "list", name: "", scroll: { percent: 50 }, x: 0, y: 0, width: 100, height: 100 }, 2, shot)).toBe(`[2] list (scrolled 50% down) at (50, 50)`);
  });
});

describe("code", () => {
  test("a script looks, loops and acts in one call, and its log and value come back with one screenshot", async () => {
    const { calls, run } = setup({ elements: FORM, texts: ["Welcome", "The word is: plum"] });
    const r = await run({
      code: `const l = await look();
log("elements", l.elements.length);
const box = l.elements.find((e) => e.name === "I agree");
await act([{ action: "click", element: box.n }, { action: "type", text: "hi" }]);
return l.text.find((t) => t.startsWith("The word"));`,
    });
    expect(r.isError).toBeFalsy();
    const t = allText(r);
    expect(t).toContain("The script finished.");
    expect(t).toContain("Its log:\nelements 4");
    expect(t).toContain("It returned: The word is: plum");
    expect(calls.filter((c) => !c.startsWith("shot"))).toEqual(["click 63 534 left 1", "type hi"]);
    // look() 不发图，最后截一张
    expect((r.content as Block[]).filter((b) => b.kind === "image")).toHaveLength(1);
  });

  test("look() in a script takes no new screenshot while the active window stays where it was", async () => {
    const shots = async (o: Opts) => {
      const { calls, run } = setup({ elements: FORM, ...o });
      const r = await run({ code: "for (let i = 0; i < 3; i++) await look(); const l = await look(); return l.elements[2].x;" });
      // 坐标照样按截图换算
      expect(allText(r)).toContain("It returned: 50");
      return calls.filter((c) => c.startsWith("shot")).length;
    };
    // 第一次 look() 截一张，后面三次沿用，脚本结束时再截一张
    expect(await shots({ window: { x: 0, y: 0, width: 2560, height: 1440 } })).toBe(2);
    // 驱动报不出窗口范围时每次都截
    expect(await shots({})).toBe(5);
    expect(sameRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 10, height: 10 })).toBe(true);
    expect(sameRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 1, y: 0, width: 10, height: 10 })).toBe(false);
    expect(sameRect(undefined, { x: 0, y: 0, width: 10, height: 10 })).toBe(false);
  });

  test("after switching windows, look() makes the element numbers good again", async () => {
    const { calls, run } = setup({ elements: FORM, windows: [{ id: 7, title: "Notes", app: "notes.exe", minimized: false, active: false }] });
    await run({ action: "windows" });
    const go = (look: string) => run({ code: `await look(); await act({ action: "window", window: 1 }); ${look} await act({ action: "click", element: 3 });` });
    expect(allText(await go(""))).toContain("another window was brought to the front");
    expect(calls.filter((c) => c.startsWith("click"))).toHaveLength(0);
    expect(allText(await go("await look();"))).toContain("The script finished.");
    expect(calls).toContain("activate 7");
    expect(calls.filter((c) => c.startsWith("click"))).toHaveLength(1);
  });

  test("look() gives screenshot coordinates of element centers", async () => {
    const { run } = setup({ elements: FORM });
    const r = await run({ code: "const l = await look(); return l.elements[2];" });
    expect(allText(r)).toContain('It returned: {"n":3,"role":"button","name":"Submit","x":50,"y":300}');
  });

  test("a failed step throws into the script, which can catch it", async () => {
    const { run } = setup({ elements: FORM });
    const r = await run({ code: `await look(); try { await act({ action: "click", element: 99 }); } catch (e) { return "caught: " + e.message; }` });
    expect(r.isError).toBeFalsy();
    expect(allText(r)).toContain("caught: element must be a number from the latest look() (1..4)");
  });

  test("after a scroll, clicking by number needs a new look()", async () => {
    const scrolling: Element[] = [{ role: "document", name: "Page", scroll: { percent: 0 }, x: 0, y: 0, width: 2000, height: 1200 }, ...FORM];
    const { calls, run } = setup({ elements: scrolling });
    const r = await run({
      code: `await look();
await act({ action: "scroll", element: 1, amount: 5 });
try { await act({ action: "click", element: 4 }); } catch (e) { log(e.message); }
await look();
await act({ action: "click", element: 4 });`,
    });
    expect(allText(r)).toContain("Call look() for the current numbers");
    expect(calls.filter((c) => c.startsWith("click"))).toEqual(["click 100 600 left 1"]);
  });

  test("an uncaught error, a syntax error and a timeout-free script report a failure", async () => {
    const { run } = setup({ elements: FORM });
    const a = await run({ code: `throw new Error("nope")` });
    expect(a.isError).toBe(true);
    expect(firstText(a)).toContain("The script failed: nope.");
    const b = await run({ code: `this is not js` });
    expect(b.isError).toBe(true);
    expect(firstText(b)).toContain("SyntaxError");
  });

  test("the script cannot reach the host: no process, require, fetch or eval", async () => {
    const { run } = setup();
    const r = await run({
      code: `const out = [typeof process, typeof require, typeof fetch, typeof Bun, typeof setTimeout];
try { (() => {}).constructor("return process")(); out.push("eval ok"); } catch (e) { out.push(e.name); }
try { look.constructor("return 1")(); out.push("eval ok"); } catch (e) { out.push(e.name); }
return out.join(",");`,
    });
    expect(allText(r)).toContain("It returned: undefined,undefined,undefined,undefined,undefined,EvalError,EvalError");
  });

  test("the emergency stop ends the script", async () => {
    const { calls, run } = setup({ stopOnType: true, elements: FORM });
    const r = await run({ code: `await act({ action: "type", text: "a" }); await act({ action: "type", text: "b" });` });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("The user stopped computer use");
    expect(calls.filter((c) => c.startsWith("type"))).toEqual([]);
  });

  test("after the emergency stop, the acts a script started together are not done once the mouse leaves the corner", async () => {
    const { calls, driver } = fakeDriver({ elements: FORM });
    let stops = 0;
    const type = driver.type.bind(driver);
    // 只有第一次在角上：之后用户把鼠标挪开了
    driver.type = async (...a: Parameters<Driver["type"]>) => {
      if (!stops++) throw new StoppedError("stopped");
      return type(...a);
    };
    const tool = computerTool({ driver: () => driver });
    const r = await tool.execute({ code: `await Promise.all([act({ action: "type", text: "a" }), act({ action: "type", text: "b" }), act({ action: "type", text: "c" })]);` }, { signal: new AbortController().signal } as never);
    await new Promise((res) => setTimeout(res, 50));
    tool.close();
    expect(firstText(r)).toContain("The user stopped computer use");
    expect(calls.filter((c) => c.startsWith("type"))).toEqual([]);
  });

  test("a script that never ends is stopped when the call is cancelled", async () => {
    const { driver } = fakeDriver();
    const tool = computerTool({ driver: () => driver });
    const ac = new AbortController();
    const p = tool.execute({ code: "while (true) {}" }, { signal: ac.signal } as never);
    setTimeout(() => ac.abort(new Error("cancelled")), 200);
    await expect(p).rejects.toThrow("cancelled");
  });

  test("what a script puts on globalThis stays for the next script; declarations do not", async () => {
    const { run } = setup({ elements: FORM });
    await run({ code: `globalThis.count = 1; globalThis.names = async () => (await look()).elements.map((e) => e.name); const local = 5;` });
    const r = await run({ code: `count++; return [count, typeof local, (await names()).length];` });
    expect(allText(r)).toContain("It returned: [2,\"undefined\",4]");
    expect(allText(r)).not.toContain("is gone");
  });

  test("a cancelled script clears what was kept, and the next script starts empty", async () => {
    const { driver } = fakeDriver();
    const tool = computerTool({ driver: () => driver });
    const exec = (input: unknown, signal = new AbortController().signal) => tool.execute(input, { signal } as never);
    await exec({ code: "globalThis.kept = 1;" });
    const ac = new AbortController();
    const p = exec({ code: "while (true) {}" }, ac.signal);
    setTimeout(() => ac.abort(new Error("cancelled")), 200);
    await expect(p).rejects.toThrow("cancelled");
    expect(allText(await exec({ code: "return typeof kept;" }))).toContain("It returned: undefined");
    tool.close();
  });

  test("a step an earlier script left running does not run in the next one", async () => {
    const { calls, run } = setup({ elements: FORM });
    await run({ code: `(async () => { await sleep(0); await act({ action: "type", text: "late" }); })(); return 1;` });
    await run({ code: `await sleep(20); return 2;` });
    expect(calls.filter((c) => c.startsWith("type"))).toEqual([]);
  });

  test("code goes alone, and is explained with its source", () => {
    expect(explainSteps({ code: "await act({action: 'key', keys: 'enter'})", title: "press enter" }, undefined)).toContain("Run this script (\"press enter\")");
    expect(describeSteps({ code: "x", title: "find the word" })).toBe('script "find the word"');
  });

  test("a script that gives nothing back is told to return or log", async () => {
    const { run } = setup({ elements: FORM });
    const r = await run({ code: `const l = await look(); l.title;` });
    expect(firstText(r)).toContain("Nothing came back from it: the value of the last line is not returned; use return or log().");
  });

  test("code with action is refused", async () => {
    const { run } = setup();
    const r = await run({ code: "return 1", action: "screenshot" });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toBe("give exactly one of action, actions or code");
  });
});

describe("read", () => {
  test("gives the whole page's text without a screenshot or any input", async () => {
    const { calls, run } = setup({ title: "Post - Forum", page: { text: "Title\nFirst paragraph\nReply 1", truncated: false } });
    const r = await run({ action: "read" });
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual(["page 20000"]);
    const t = allText(r);
    expect(t).toContain('"Post - Forum"');
    expect(t).toContain("including what is scrolled out of view");
    expect(t).not.toContain("there is more");
    expect(t.endsWith("Title\nFirst paragraph\nReply 1")).toBe(true);
    expect(typeof r.content !== "string" && r.content.every((b) => b.kind === "text" && b.trust === "untrusted")).toBe(true);
  });

  test("drops the placeholders for images and the empty lines they leave", async () => {
    const { run } = setup({ page: { text: "Title\n￼\n￼\nnaihe\n\n\nBody ￼ text", truncated: false } });
    expect(allText(await run({ action: "read" })).endsWith("Title\nnaihe\nBody  text")).toBe(true);
  });

  test("says when the text was cut off", async () => {
    const { run } = setup({ page: { text: "a".repeat(10), truncated: true } });
    expect(allText(await run({ action: "read" }))).toContain("there is more after the end");
  });

  test("an empty window or a driver without it is an error that points back to the screenshot", async () => {
    expect((await setup({ page: null }).run({ action: "read" })).isError).toBe(true);
    const none = await setup().run({ action: "read" });
    expect(none.isError).toBe(true);
    expect(firstText(none)).toContain("not available");
  });

  test("is explained to the reviewer as reading, with nothing clicked", () => {
    expect(explainSteps({ action: "read" }, undefined)).toContain("Read all the text of the page");
  });
});

describe("pageLoading", () => {
  const doc: Element = { role: "document", name: "Page", x: 0, y: 200, width: 2560, height: 1200 };
  const stop: Element = { role: "button", name: "停止", x: 100, y: 100, width: 60, height: 60 };
  test("a browser's stop button above the page means it is still loading", () => {
    expect(pageLoading([stop, doc])).toBe(true);
    expect(pageLoading([{ ...stop, name: "Stop" }, doc])).toBe(true);
  });
  test("reload, a Stop button inside the page, or no page at all is not loading", () => {
    expect(pageLoading([{ ...stop, name: "重新加载" }, doc])).toBe(false);
    expect(pageLoading([{ ...stop, name: "Stop", y: 1300 }, doc])).toBe(false);
    expect(pageLoading([stop])).toBe(false);
  });
});

describe("reading by scrolling", () => {
  test("stitch joins screens on their overlap, and marks where they do not overlap", () => {
    expect(stitch(["a", "b", "c"], ["b", "c", "d", "e"], true)).toEqual(["a", "b", "c", "d", "e"]);
    expect(stitch(["c", "d"], ["a", "b", "c"], false)).toEqual(["a", "b", "c", "d"]);
    expect(stitch(["a"], ["x"], true)).toEqual(["a", READ_GAP, "x"]);
    expect(stitch(["x"], ["a"], false)).toEqual(["a", READ_GAP, "x"]);
    // OCR reads punctuation and spaces differently each time
    expect(stitch(["好的，明天见"], ["好的,明天 见", "嗯"], true)).toEqual(["好的，明天见", "嗯"]);
  });

  test("movingRows drops what stayed in place (a side list) and keeps what moved", () => {
    const prev = [{ text: "Chats", y: 10 }, { text: "hi", y: 300 }];
    const cur = [{ text: "Chats", y: 10 }, { text: "hi", y: 400 }, { text: "older", y: 300 }];
    expect(movingRows(prev, cur)).toEqual([[{ text: "hi", y: 300 }], [{ text: "hi", y: 400 }, { text: "older", y: 300 }]]);
  });

  const line = (text: string, y: number): OcrLine => ({ text, x: 600, y, width: 300, height: 30 });
  const side = line("会话列表", 100);
  test("scrolls up a screen at a time, joins what it read, and stops when nothing moves any more", async () => {
    const screens = [
      [side, line("消息三", 400), line("消息四", 500)],
      [side, line("消息二", 400), line("消息三", 500)],
      [side, line("消息一", 400), line("消息二", 500)],
      [side, line("消息一", 400), line("消息二", 500)],
    ];
    const { calls, run } = setup({ ocrScreens: screens });
    await run({ action: "screenshot" });
    const r = await run({ action: "read", x: 400, y: 250, amount: -10 });
    expect(r.isError).toBeFalsy();
    const t = firstText(r);
    expect(t).toContain("Read 3 screens by scrolling up");
    expect(t).toContain("reached the top");
    expect(t.endsWith("消息一\n消息二\n消息三\n消息四")).toBe(true);
    expect(t).not.toContain("会话列表");
    expect(calls.filter((c) => c.startsWith("scroll"))).toEqual(["scroll 800 500 -3", "scroll 800 500 -3", "scroll 800 500 -3"]);
  });

  test("reads downward without amount, and needs OCR", async () => {
    const { run } = setup({ ocrScreens: [[line("a", 400)]] });
    await run({ action: "screenshot" });
    expect(firstText(await run({ action: "read", x: 1, y: 1 }))).toContain("by scrolling down");
    expect((await run({ action: "read", x: 1, y: 1, amount: 1.5 })).isError).toBe(true);
    const plain = setup();
    await plain.run({ action: "screenshot" });
    expect(firstText(await plain.run({ action: "read", x: 1, y: 1, amount: 3 }))).toContain("needs OCR");
  });

  test("is explained to the reviewer as scrolling and reading", () => {
    expect(explainSteps({ action: "read", x: 5, y: 6, amount: -4 }, undefined)).toContain("Read 4 screens of (5, 6) in the active window by scrolling it up");
  });
});

describe("read picks the cheap way first", () => {
  const line = (text: string, y: number): OcrLine => ({ text, x: 600, y, width: 300, height: 30 });
  test("with a place, a window whose text can be read whole is read whole, without scrolling", async () => {
    const { calls, run } = setup({ page: { text: "whole page", truncated: false }, ocrScreens: [[line("a", 400)]] });
    await run({ action: "screenshot" });
    const r = await run({ action: "read", x: 400, y: 250, amount: 6 });
    expect(firstText(r)).toContain("whole page");
    expect(calls.some((c) => c.startsWith("scroll"))).toBe(false);
  });

  test("scrolls back and uses fewer notches when two screens do not overlap", async () => {
    // screens by scroll count: 0 start, 1 too far (no overlap), 2 back at start, 3 one notch on, 4 end
    const screens = [[line("一", 400), line("二", 500)], [line("五", 400), line("六", 500)], [line("一", 400), line("二", 500)], [line("二", 400), line("三", 500)], [line("二", 400), line("三", 500)]];
    const { calls, run } = setup({ page: null, ocrScreens: screens });
    await run({ action: "screenshot" });
    const r = await run({ action: "read", x: 400, y: 250, amount: 5 });
    expect(firstText(r).endsWith("一\n二\n三")).toBe(true);
    expect(firstText(r)).not.toContain("五");
    expect(calls.filter((c) => c.startsWith("scroll"))).toEqual(["scroll 800 500 3", "scroll 800 500 -3", "scroll 800 500 1", "scroll 800 500 1"]);
  });

  test("ends an actions list: the steps run, then the whole page is read", async () => {
    const { calls, run } = setup({ elements: FORM, page: { text: "the post", truncated: false } });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "click", element: 3 }, { action: "read" }] });
    expect(r.isError).toBeFalsy();
    expect(allText(r)).toContain("Done: clicked");
    expect(allText(r)).toContain("the post");
    expect(calls.indexOf("page 20000")).toBeGreaterThan(calls.findIndex((c) => c.startsWith("click")));
    expect((await run({ actions: [{ action: "read" }, { action: "click", element: 3 }] })).isError).toBe(true);
    expect((await run({ actions: [{ action: "click", element: 3 }, { action: "read", x: 1, y: 1 }] })).isError).toBe(true);
  });
});

describe("read says what the page text leaves out", () => {
  test("pictures and collapsed parts are pointed out before the text", async () => {
    const { run } = setup({ page: { text: "body", truncated: false, images: 3, expanders: [{ name: "展开全文", before: "说到一半…" }] } });
    const t = firstText(await run({ action: "read" }));
    expect(t).toContain("3 pictures");
    expect(t).toContain('1. "展开全文" after "说到一半…": the text before it breaks off');
    expect(t.endsWith("The text:\nbody")).toBe(true);
  });
  test("a collapsed part after a finished sentence is said to be already in the text", async () => {
    const expanders = [{ name: "展开全文", before: "…我们接下来到底该何去何从呢？" }];
    const t = firstText(await setup({ page: { text: "body", truncated: false, expanders } }).run({ action: "read" }));
    expect(t).toContain('1. "展开全文" after "我们接下来到底该何去何从呢？": the text before it ends whole');
    expect(t).toContain("no need to click");
  });
  test("folded replies are always said to be missing from the text, whatever comes before them", async () => {
    const expanders = [{ name: "展开剩余 5 条回复", before: "…感谢分享，已经用上了。", more: true }];
    const t = firstText(await setup({ page: { text: "body", truncated: false, expanders } }).run({ action: "read" }));
    expect(t).toContain('1. "展开剩余 5 条回复" after "感谢分享，已经用上了。": replies or comments folded away behind it are not in this text');
    expect(t).not.toContain("no need to click");
  });
  test("a page that loaded more while being read says so, and nothing about scrolling to the bottom", async () => {
    const t = firstText(await setup({ page: { text: "body", truncated: false, below: false, loaded: true } }).run({ action: "read" }));
    expect(t).toContain("Scrolling to the bottom while reading loaded more");
    expect(t).not.toContain("not scrolled to the bottom");
  });
  test("a page not scrolled to the bottom says how to load the rest", async () => {
    const t = firstText(await setup({ page: { text: "body", truncated: false, below: true } }).run({ action: "read" }));
    expect(t).toContain("not scrolled to the bottom");
    expect(t).toContain('{"action": "key", "keys": "end"}');
    expect(t).not.toContain("Content that loads only when scrolled to");
    const end = firstText(await setup({ page: { text: "body", truncated: false, below: false } }).run({ action: "read" }));
    expect(end).not.toContain("scrolled to");
  });
  test("pictures are listed with the text before each, and how to look at one", async () => {
    const pictures = [{ name: "paste-20261204-113410.webp", before: "看看这里呢" }, { name: "", before: "有没有人知道咋回事" }];
    const t = firstText(await setup({ page: { text: "body", truncated: false, images: 3, pictures } }).run({ action: "read" }));
    expect(t).toContain('1. "paste-20261204-113410.webp" after "看看这里呢"\n2. (no name) after "有没有人知道咋回事"\n… and 1 more');
    expect(t).toContain("A part you expand may hold only a picture");
    expect(t.endsWith("The text:\nbody")).toBe(true);
  });
  test("a plain page gets no notes", async () => {
    const t = firstText(await setup({ page: { text: "body", truncated: false } }).run({ action: "read" }));
    expect(t).not.toContain("picture");
    expect(t).not.toContain("collapsed");
  });
});

describe("read lists the links with their addresses", () => {
  test("links come after the text, title -> address", async () => {
    const links = [{ name: "给我的本田 NS125LA 摩托车手搓了一个无线投屏 App", url: "https://linux.sb/topic/36167" }];
    const t = firstText(await setup({ page: { text: "body", truncated: false, links } }).run({ action: "read" }));
    expect(t).toContain("do not make up addresses");
    expect(t.endsWith("给我的本田 NS125LA 摩托车手搓了一个无线投屏 App -> https://linux.sb/topic/36167")).toBe(true);
  });
  test("a page without links has no links part", async () => {
    const t = firstText(await setup({ page: { text: "body", truncated: false, links: [] } }).run({ action: "read" }));
    expect(t).not.toContain("Links on the page");
  });
});

describe("a rejected actions list says nothing was done", () => {
  test("a read with an element at the end", async () => {
    const { calls, run } = setup({ elements: FORM, page: { text: "the post", truncated: false } });
    await run({ action: "screenshot" });
    const before = calls.length;
    const r = await run({ actions: [{ action: "key", keys: "ctrl+l" }, { action: "read", element: 3 }] });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toStartWith("Nothing in this list was done");
    expect(calls.length).toBe(before);
  });
});

describe("elideOldReads", () => {
  const page = (title: string): Message[] => [
    { role: "assistant", content: [{ kind: "tool_use", id: title, name: "computer", input: { action: "read" }, origin: { by: "model", provider: "test", model: "test" }, trust: "trusted" }] },
    {
      role: "user",
      content: [
        {
          kind: "tool_result",
          toolUseId: title,
          isError: false,
          origin: { by: "tool", name: "computer" },
          trust: "untrusted",
          content: [{ kind: "text", text: `All the text of the page ${JSON.stringify(title)}, top to bottom\nThe text:\n${title} body`, origin: { by: "tool", name: "computer" }, trust: "untrusted" }],
        },
      ],
    },
  ];
  const texts = (ms: Message[]) => ms.filter((m) => m.role === "user").map((m) => ((m.content[0] as { content: Block[] }).content[0] as { text: string }).text);

  test("only the latest page texts stay; older ones say which page was removed", () => {
    const before = [...page("A"), ...page("B"), ...page("C")];
    const t = texts(elideOldReads(before, 2));
    expect(t[0]).toBe('(older page text "A" removed; only what you wrote in your replies is left of it)');
    expect(t[1]).toEndWith("B body");
    expect(t[2]).toEndWith("C body");
    expect(texts(before)[0]).toEndWith("A body");
  });
  test("returns the same messages when there is nothing to omit", () => {
    const before = [...page("A"), ...page("B")];
    expect(elideOldReads(before, 2)).toBe(before);
  });
});

describe("scroll to a text", () => {
  const button = { name: "展开全文", role: "button", count: 1, visible: true, before: [] as string[] };
  test("brings it on screen without a point, and the next call gets a new list", async () => {
    const { calls, run } = setup({ elements: FORM, reveal: button });
    await run({ action: "screenshot" });
    const r = await run({ action: "scroll", to: "展开全文" });
    expect(r.isError).toBeFalsy();
    expect(calls).toContain("reveal 展开全文");
    expect(firstText(r)).toStartWith('Done: scrolled button "展开全文" into view.');
  });
  test("says when several have the name, and when it could not be brought into view", async () => {
    const many = await setup({ reveal: { ...button, count: 3, before: ["有没有人知道咋回事", "看看这里呢", "#4 妹妹说"] } }).run({ action: "scroll", to: "展开全文" });
    expect(firstText(many)).toContain('the first of 3 with that name; the text just before each: 1. "有没有人知道咋回事", 2. "看看这里呢", 3. "#4 妹妹说"');
    expect(firstText(many)).toContain("scroll again with after:");
    const stuck = await setup({ reveal: { ...button, visible: false } }).run({ action: "scroll", to: "展开全文" });
    expect(stuck.isError).toBe(true);
    expect(firstText(stuck)).toContain("could not scroll it into view");
  });
  test("nothing with that name, or no support for it, is an error", async () => {
    const none = await setup({ reveal: "missing" }).run({ action: "scroll", to: "加载更多" });
    expect(none.isError).toBe(true);
    expect(firstText(none)).toContain('could not scroll to "加载更多": nothing with that name');
    const unsupported = await setup().run({ action: "scroll", to: "加载更多" });
    expect(firstText(unsupported)).toContain("not available on this system");
  });
  test("after picks the one that comes after a text", async () => {
    const { calls, run } = setup({ reveal: button });
    const r = await run({ action: "scroll", to: "展开全文", after: "看看这里呢" });
    expect(calls).toContain("reveal 展开全文 after 看看这里呢");
    expect(firstText(r)).toContain('scrolled button "展开全文" after "看看这里呢" into view');
  });
  test("top and bottom still scroll the place given", async () => {
    const { calls, run } = setup({ elements: FORM, reveal: button });
    await run({ action: "screenshot" });
    await run({ action: "scroll", element: 1, to: "bottom" });
    expect(calls.some((c) => c.startsWith("scrollto"))).toBe(true);
    expect(calls.some((c) => c.startsWith("reveal"))).toBe(false);
  });
  test("is explained to the reviewer", () => {
    expect(explainSteps({ action: "scroll", to: "展开全文" }, undefined)).toContain("until");
  });
});

describe("windows", () => {
  const wins: WindowInfo[] = [
    { id: 101, title: "Pull requests · vibeus/vibe-portal - Google Chrome", app: "chrome.exe", minimized: false, active: true },
    { id: 202, title: "烧饼社区 - Google Chrome", app: "chrome.exe", minimized: true, active: false },
    { id: 303, title: "微信", app: "Weixin.exe", minimized: false, active: false },
  ];
  const buttons: Element[] = [{ role: "button", name: "Submit", x: 80, y: 580, width: 40, height: 40 }];

  test("parseWindows reads the helper's reply", () => {
    const b = (t: string) => Buffer.from(t, "utf8").toString("base64");
    expect(parseWindows(`OK 101,a,${b("chrome.exe")},${b("a - Google Chrome")} 202,m,${b("Weixin.exe")},${b("微信")} 0,,,`)).toEqual([
      { id: 101, title: "a - Google Chrome", app: "chrome.exe", minimized: false, active: true },
      { id: 202, title: "微信", app: "Weixin.exe", minimized: true, active: false },
    ]);
    expect(parseWindows("OK")).toEqual([]);
  });

  test("the list numbers windows apart from elements and marks the active and minimized ones", () => {
    const text = describeWindows(wins);
    expect(text.startsWith(WINDOWS_HEAD)).toBe(true);
    expect(text).toContain('window 1: chrome.exe "Pull requests · vibeus/vibe-portal - Google Chrome" (active)');
    expect(text).toContain('window 2: chrome.exe "烧饼社区 - Google Chrome" (minimized)');
    expect(text).toContain('window 3: Weixin.exe "微信"');
  });

  test("the window list comes with the task, as data", async () => {
    const { driver } = fakeDriver({ windows: wins });
    const blocks = await computerTool({ driver: () => driver }).firstLook(new AbortController().signal);
    const list = blocks.find((b) => b.kind === "text" && b.text.startsWith(WINDOWS_HEAD));
    expect(list).toBeDefined();
    expect(list!.trust).toBe("untrusted");
  });

  test("a window step brings that window to the front; element numbers from before it are not used", async () => {
    const { calls, run } = setup({ windows: wins, elements: buttons });
    await run({ action: "screenshot" });
    expect(allText(await run({ action: "windows" }))).toContain("window 2:");
    const r = await run({ actions: [{ action: "window", window: 2 }, { action: "click", element: 1 }] });
    expect(calls).toContain("activate 202");
    expect(calls.some((c) => c.startsWith("click"))).toBe(false);
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain('brought window 2 "烧饼社区 - Google Chrome" to the front');
    expect(firstText(r)).toContain("another window was brought to the front");
  });

  test("a window step needs the list, and a number in it", async () => {
    const none = setup({ windows: wins });
    expect(firstText(await none.run({ action: "window", window: 1 }))).toContain("give action windows first");
    const { run, calls } = setup({ windows: wins });
    await run({ action: "windows" });
    const r = await run({ actions: [{ action: "key", keys: "ctrl+t" }, { action: "window", window: 4 }] });
    expect(firstText(r)).toContain("step 2: window must be a number from the latest window list (1..3). Nothing in this list was done.");
    expect(calls.some((c) => c.startsWith("key"))).toBe(false);
  });

  test("a window that cannot come to the front is a failed step, with a fresh screenshot", async () => {
    const { run } = setup({ windows: wins, activateFails: "that window is no longer open: list the windows again" });
    await run({ action: "windows" });
    const r = await run({ action: "window", window: 3 });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("Step 1 failed: that window is no longer open");
    expect(typeof r.content !== "string" && r.content.some((b) => b.kind === "image")).toBe(true);
  });

  test("without the driver's window functions, windows says so", async () => {
    const { run } = setup();
    const r = await run({ action: "windows" });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("not available");
  });

  test("the approval text names the window", () => {
    expect(explainSteps({ action: "window", window: 3 }, undefined, wins)).toContain('bring the window "微信" (Weixin.exe) to the front');
    expect(explainSteps({ action: "windows" }, undefined)).toContain("List the open windows");
  });
});

describe("computer tool: what a click did", () => {
  const b = (t: string) => Buffer.from(t, "utf8").toString("base64");

  test("parseHit reads the helper's reply", () => {
    expect(parseHit(`OK a ${b("chrome.exe")} ${b("x - Chrome")} button ${b("Send")}`)).toEqual({ active: true, app: "chrome.exe", title: "x - Chrome", element: { role: "button", name: "Send" } });
    expect(parseHit(`OK - ${b("explorer.exe")} ${b("Program Manager")} - `)).toEqual({ active: false, app: "explorer.exe", title: "Program Manager" });
    expect(parseHit("OK -    - ")).toEqual({ active: false, app: "", title: "" });
  });

  test("a click says what is under the point and when it is not on the active window, without repeating the listed element", async () => {
    expect(hitNote({ active: true, app: "a.exe", title: "A", element: { role: "button", name: "Submit" } }, 'on [3] button "Submit"')).toBe("");
    expect(hitNote({ active: true, app: "a.exe", title: "A", element: { role: "button", name: "表情" } }, 'on [12] text "资讯"')).toBe(' (under it: button "表情")');
    expect(hitNote({ active: false, app: "explorer.exe", title: "Program Manager" }, "at (5, 5)")).toBe(' (that point is on explorer.exe "Program Manager", not the active window)');
    const { run, calls } = setup({ elements: FORM, probe: { hit: { active: true, app: "a.exe", title: "A", element: { role: "menuitem", name: "Copy" } } } });
    await run({ action: "screenshot" });
    const r = await run({ action: "click", element: 3 });
    expect(firstText(r)).toContain('clicked left on [3] button "Submit" (under it: menuitem "Copy")');
    expect(calls).toContain("at 100 600");
  });

  test("the screenshot after a click marks where it was, and says so", async () => {
    const { run, calls } = setup({ probe: {} });
    await run({ action: "screenshot" });
    const r = await run({ action: "click", x: 100, y: 50 });
    expect(calls.at(-1)).toBe("shot 1280 q80 mark 200,100");
    expect(firstText(r)).toContain("The red ring in the screenshot marks where the last click was.");
    // 只按键：不画
    const k = await run({ action: "key", keys: "enter" });
    expect(calls.at(-1)).toBe("shot 1280 q80");
    expect(firstText(k)).not.toContain("red ring");
  });

  test("with ring: false the screenshot after a click has no ring and nothing mentions one", async () => {
    const { run, calls } = setup({ probe: { unchanged: true }, ring: false });
    await run({ action: "screenshot" });
    const r = await run({ action: "click", x: 100, y: 50 });
    expect(calls.at(-1)).toBe("shot 1280 q80");
    expect(firstText(r)).toContain("it probably landed on nothing, or missed what you aimed at)");
    expect(firstText(r)).not.toContain("red ring");
  });

  test("the same step done REPEAT_LIMIT times in a row with no change on screen is not done again", async () => {
    const { run, calls } = setup({ probe: { unchanged: true } });
    await run({ action: "screenshot" });
    // 中间 zoom、wait 不重新数（跨调用）
    for (let k = 0; k < REPEAT_LIMIT; k++) {
      const r = await run({ action: "key", keys: "end" });
      expect(firstText(r)).toContain("did not change");
      if (k === 0) await run({ actions: [{ action: "wait", ms: 10 }] });
    }
    const before = calls.filter((c) => c === "key end").length;
    const r = await run({ action: "key", keys: "end" });
    expect(calls.filter((c) => c === "key end").length).toBe(before);
    expect(firstText(r)).toContain(`this exact key was already done ${REPEAT_LIMIT} times in a row and the screen did not change`);
    // 换一步（按 Home）不受影响，之后再按 End 重新数
    await run({ action: "key", keys: "home" });
    await run({ action: "key", keys: "end" });
    expect(calls.filter((c) => c === "key end").length).toBe(before + 1);
  });

  test("a step that changed the screen does not count towards the repeat limit, nor does a scroll in between", async () => {
    const moving = setup({});
    await moving.run({ action: "screenshot" });
    for (let k = 0; k < REPEAT_LIMIT + 2; k++) await moving.run({ action: "key", keys: "left" });
    expect(moving.calls.filter((c) => c === "key left").length).toBe(REPEAT_LIMIT + 2);
    const still = setup({ probe: { unchanged: true } });
    await still.run({ action: "screenshot" });
    for (let k = 0; k < REPEAT_LIMIT; k++) await still.run({ action: "key", keys: "end" });
    await still.run({ action: "scroll", x: 100, y: 100, amount: -3 });
    await still.run({ action: "key", keys: "end" });
    expect(still.calls.filter((c) => c === "key end").length).toBe(REPEAT_LIMIT + 1);
  });

  test("when the screen does not change after a click, it waits a little longer and then says so", async () => {
    const { run, calls, settles } = setup({ probe: { unchanged: true } });
    await run({ action: "screenshot" });
    const r = await run({ action: "click", x: 100, y: 50 });
    expect(firstText(r)).toContain("clicked left at (100, 50) (the screen did not change within 1.2 s: it probably landed on nothing");
    expect(calls.filter((c) => c.startsWith("baseline"))).toEqual(["baseline", "baseline off"]);
    expect(settles.slice(-2)).toEqual(["200 1500 false", "0 1000 true avoid 0"]);
    const t = await run({ action: "type", text: "hi" });
    expect(firstText(t)).toContain("the window may not have taken the text");
  });

  test("a click into a text field that changes nothing says the cursor was already there, not that it missed", async () => {
    const { run } = setup({ elements: FORM, probe: { unchanged: true } });
    await run({ action: "screenshot" });
    expect(firstText(await run({ action: "click", element: 1 }))).toContain("the text cursor was already in this field");
  });

  test("a click that changed the screen gets no note and no extra wait", async () => {
    const { run, settles } = setup({ probe: {} });
    await run({ action: "screenshot" });
    const r = await run({ action: "click", x: 100, y: 50 });
    expect(firstText(r)).toBe("Done: clicked left at (100, 50). The red ring in the screenshot marks where the last click was. Screen now (1280x720):");
    expect(settles.slice(-1)).toEqual(["200 1500 false"]);
  });

  test("a window brought to the front that does not show on screen is a failed step, and the list says so", async () => {
    const wins: WindowInfo[] = [
      { id: 101, title: "F-Box", app: "F-Box.exe", minimized: false, active: true, hidden: true },
      { id: 202, title: "release - 文件资源管理器", app: "explorer.exe", minimized: true, active: false },
    ];
    expect(describeWindows(wins)).toContain('window 1: F-Box.exe "F-Box" (active, not showing on screen)');
    expect(parseWindows(`OK 101,ah,${b("F-Box.exe")},${b("F-Box")}`)[0]).toMatchObject({ active: true, hidden: true });
    const { run } = setup({ windows: wins, probe: { hiddenAfterActivate: true } });
    await run({ action: "windows" });
    const r = await run({ action: "window", window: 1 });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain('window 1 "F-Box" is in front but does not show on screen');
    expect(allText(r)).toContain(HIDDEN_NOTE);
  });

  test("a window the program hid is listed, and the window step says it showed it again", async () => {
    const wins: WindowInfo[] = [{ id: 101, title: "F-Box", app: "F-Box.exe", minimized: false, active: false, concealed: true }];
    expect(parseWindows(`OK 101,x,${b("F-Box.exe")},${b("F-Box")}`)[0]).toMatchObject({ concealed: true, minimized: false });
    expect(describeWindows(wins)).toContain('window 1: F-Box.exe "F-Box" (hidden by the program, for example to the notification area: a window step shows it again)');
    const { run } = setup({ windows: wins });
    await run({ action: "windows" });
    const r = await run({ action: "window", window: 1 });
    expect(firstText(r)).toContain('Done: showed window 1 "F-Box" again (the program had hidden it) and brought it to the front');
  });
});

describe("computer tool: numbers on the screenshot and zoom", () => {
  test("element numbers are drawn on the same screenshot, and the list says so", async () => {
    const { run, calls } = setup({ elements: FORM, probe: {} });
    const r = await run({ action: "screenshot" });
    expect(calls).toEqual(["shot 1280 q80", "labels 1@40,360 2@50,520 3@40,560 4@1000,1000"]);
    expect((r.content as { kind: string; source?: { data: string } }[])[1]!.source!.data).toBe(Buffer.from("labeled").toString("base64"));
    expect(allText(r)).toContain("(click one with element: <number>; the numbers are drawn on the screenshot too):");
  });

  test("with labels off, or nothing listed, nothing is drawn", async () => {
    const { driver, calls } = fakeDriver({ elements: FORM, probe: {} });
    const tool = computerTool({ driver: () => driver, labels: false });
    const r = await tool.execute({ action: "screenshot" }, { signal: new AbortController().signal } as never);
    expect(calls.some((c) => c.startsWith("labels"))).toBe(false);
    expect(allText(r)).not.toContain("drawn on the screenshot");
    const empty = setup({ probe: {} });
    await empty.run({ action: "screenshot" });
    expect(empty.calls.some((c) => c.startsWith("labels"))).toBe(false);
  });

  test("zoom enlarges a part around a point of the latest screenshot, with the elements in it, and clicks nothing", async () => {
    const { run, calls } = setup({ elements: FORM, probe: {} });
    await run({ action: "screenshot" });
    const before = calls.length;
    // 中心 (50, 300)，默认 320x180：截图里 (0, 210)–(320, 390)，屏幕上 (0, 420) 640x360，Email、勾选框、Submit 在里面
    const r = await run({ action: "zoom", x: 50, y: 300 });
    expect(r.isError).toBeFalsy();
    expect(calls.slice(before)).toEqual(["zoom 0,420 640x360 side 1280 k 0.5 boxes 1,2,3"]);
    expect(firstText(r)).toContain("Zoomed in on (0, 210)–(320, 390) of the latest screenshot, 2x");
    expect(firstText(r)).toContain("numbered boxes are elements of the latest list");
    // 不改最新的截图：之后按编号点的还是原来的列表
    expect(firstText(await run({ action: "click", element: 3 }))).toContain('clicked left on [3] button "Submit"');
  });

  test("zoom on an element, with a size, and its errors", async () => {
    const { run, calls } = setup({ elements: FORM, probe: {} });
    expect(firstText(await run({ action: "zoom", x: 5, y: 5 }))).toContain("Nothing was zoomed yet");
    await run({ action: "zoom", element: 4, width: 100 });
    expect(calls.at(-1)).toBe("zoom 944,988 200x112 side 1280 k 0.5 boxes 4");
    expect(firstText(await run({ action: "zoom", x: 5000, y: 5 }))).toContain("zoom needs element, or x and y");
    // 太小的框放大到 40（以前报错，白花一轮）
    const small = await run({ action: "zoom", x: 5, y: 5, width: 10, height: 24 });
    expect(small.isError).toBeFalsy();
    expect(calls.at(-1)).toStartWith("zoom 0,0 80x80 ");
    expect(firstText(await run({ action: "zoom", x: 5, y: 5, width: 0 }))).toContain("zoom width must be a positive integer");
    expect(firstText(await run({ action: "zoom", element: 9 }))).toContain("element must be a number from the latest list");
    const none = setup({ elements: FORM });
    await none.run({ action: "screenshot" });
    expect(firstText(await none.run({ action: "zoom", x: 5, y: 5 }))).toBe("zoom is not available here");
  });

  test("zoom regions look at several parts in one call, after checking all of them", async () => {
    const { run, calls } = setup({ elements: FORM, probe: {} });
    await run({ action: "screenshot" });
    const before = calls.length;
    const r = await run({ action: "zoom", regions: [{ x: 50, y: 300 }, { element: 4, width: 100 }] });
    expect(r.isError).toBeFalsy();
    expect(calls.slice(before)).toEqual(["zoom 0,420 640x360 side 1280 k 0.5 boxes 1,2,3", "zoom 944,988 200x112 side 1280 k 0.5 boxes 4"]);
    const blocks = r.content as { kind: string; text?: string }[];
    expect(blocks.map((b) => b.kind)).toEqual(["text", "image", "text", "image"]);
    expect(blocks[0]!.text).toStartWith("Region 1: zoomed in on (0, 210)–(320, 390)");
    expect(blocks[2]!.text).toStartWith("Region 2: zoomed in on");
    // 一块不对：哪一块也不截
    const n = calls.length;
    expect(firstText(await run({ action: "zoom", regions: [{ x: 50, y: 300 }, { element: 9 }] }))).toContain("region 2: element must be a number");
    expect(firstText(await run({ action: "zoom", regions: [{ x: 50, y: 300 }], x: 5 }))).toContain("not both");
    expect(firstText(await run({ action: "zoom", regions: Array.from({ length: ZOOM_MAX_REGIONS + 1 }, () => ({ x: 5, y: 5 })) }))).toContain(`1 to ${ZOOM_MAX_REGIONS}`);
    expect(calls.length).toBe(n);
  });

  test("the approval text for zoom names what it looks at", () => {
    expect(explainSteps({ action: "zoom", x: 10, y: 20 }, undefined)).toBe("Take an enlarged picture of the screen around (10, 20) (sent to the model provider). Nothing is clicked or typed.");
    expect(explainSteps({ action: "zoom", regions: [{ x: 10, y: 20 }, { element: 3 }] }, undefined)).toBe(
      "Take an enlarged picture of the screen around (10, 20), element [3] (sent to the model provider). Nothing is clicked or typed.",
    );
  });
});

describe("computer tool: holding keys and realtime", () => {
  test("key with ms holds the keys that long, then releases them", async () => {
    const { run, calls } = setup({ hold: true });
    const r = await run({ action: "key", keys: "d", ms: 30 });
    expect(firstText(r)).toContain("Done: held d for 30 ms.");
    expect(calls.filter((c) => c.startsWith("key"))).toEqual(["keydown d", "keyup d"]);
    expect(firstText(await run({ action: "key", keys: "d", ms: 99999 }))).toContain("key ms (how long to hold the keys down) must be between 1 and 5000");
  });

  test("key_down keeps a key down while other steps run, and key_up releases it", async () => {
    const { run, calls } = setup({ hold: true });
    const r = await run({ actions: [{ action: "key_down", keys: "d" }, { action: "key", keys: "j" }, { action: "key", keys: "j" }, { action: "key_up", keys: "d" }] });
    expect(firstText(r)).toContain("Done: holding d down, pressed j, pressed j, released d.");
    expect(calls.filter((c) => c.startsWith("key"))).toEqual(["keydown d", "key j", "key j", "keyup d"]);
  });

  test("keys still held when the list ends are released, and the result says so", async () => {
    const { run, calls } = setup({ hold: true });
    const r = await run({ actions: [{ action: "key_down", keys: "shift+d" }, { action: "key", keys: "j" }] });
    expect(firstText(r)).toContain("released shift+d (still held down at the end)");
    expect(calls.filter((c) => c.startsWith("key")).at(-1)).toBe("keyup shift,d");
  });

  test("keys held when the user stops computer use are released anyway", async () => {
    const { run, calls } = setup({ hold: true, stopOnType: true });
    const r = await run({ actions: [{ action: "key_down", keys: "d" }, { action: "type", text: "x" }] });
    expect(firstText(r)).toContain("The user stopped computer use");
    expect(calls).toContain("keyup d");
  });

  test("without the driver's key holding, those steps fail", async () => {
    const { run } = setup();
    const r = await run({ action: "key_down", keys: "d" });
    expect(r.isError).toBe(true);
    expect(firstText(r)).toContain("holding keys down is not available here");
  });

  test("realtime runs steps back to back: no settling, no change check, and wait sleeps exactly", async () => {
    const { run, settles, calls } = setup({ hold: true, probe: {} });
    await run({ action: "screenshot" });
    const r = await run({ realtime: true, actions: [{ action: "key_down", keys: "d" }, { action: "wait", ms: 20 }, { action: "key", keys: "j" }, { action: "key_up", keys: "d" }] });
    expect(firstText(r)).toContain("Done: holding d down, waited 20 ms, pressed j, released d.");
    expect(settles).toEqual([]);
    expect(calls.some((c) => c.startsWith("baseline"))).toBe(false);
  });

  test("the corner stop is checked during a wait, a key hold and a script's sleep, and held keys are released", async () => {
    const list = setup({ hold: true, stopAtCheck: 2 });
    let started = Date.now();
    const r = await list.run({ realtime: true, actions: [{ action: "key_down", keys: "d" }, { action: "wait", ms: 10_000 }, { action: "key_up", keys: "d" }] });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(firstText(r)).toContain("The user stopped computer use");
    expect(list.calls.filter((c) => c.startsWith("key") || c === "check")).toEqual(["keydown d", "check", "check", "keyup d"]);

    const hold = setup({ hold: true, stopAtCheck: 1 });
    started = Date.now();
    expect(firstText(await hold.run({ action: "key", keys: "d", ms: 5000 }))).toContain("The user stopped computer use");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(hold.calls).toContain("keyup d");

    const script = setup({ hold: true, stopAtCheck: 1 });
    started = Date.now();
    await script.run({ code: 'await act({action: "key_down", keys: "d"}); await sleep(10000); return "ok";', realtime: true });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(script.calls.filter((c) => c.startsWith("key"))).toEqual(["keydown d", "keyup d"]);
  });

  test("in a script a held key stays down across act() calls and sleeps, and is released when the script ends", async () => {
    const { run, calls } = setup({ hold: true });
    const r = await run({ code: 'await act({action: "key_down", keys: "d"}); await sleep(10); await act({action: "key", keys: "j"}); return "ok";', realtime: true });
    expect(calls.filter((c) => c.startsWith("key"))).toEqual(["keydown d", "key j", "keyup d"]);
    expect(firstText(r)).toContain("released d (still held down at the end)");
  });

  test("a list that holds keys runs as realtime unless realtime is false", async () => {
    expect(realtimeOf({ actions: [{ action: "key_down", keys: "d" }, { action: "key_up", keys: "d" }] })).toBe(true);
    expect(realtimeOf({ actions: [{ action: "key", keys: "j", ms: 500 }] })).toBe(true);
    expect(realtimeOf({ actions: [{ action: "key", keys: "j", ms: 500 }], realtime: false })).toBe(false);
    expect(realtimeOf({ actions: [{ action: "key", keys: "ctrl+a" }, { action: "key", keys: "enter" }] })).toBe(false);
    expect(realtimeOf({ code: 'await act({action: "key_down", keys: "d"})' })).toBe(false);
    const { run, settles } = setup({ hold: true, probe: {} });
    await run({ action: "screenshot" });
    const r = await run({ actions: [{ action: "key", keys: "j", ms: 10 }, { action: "wait", ms: 20 }, { action: "key", keys: "k" }] });
    expect(firstText(r)).toContain("Done: held j for 10 ms, waited 20 ms, pressed k.");
    expect(settles).toEqual([]);
    expect(explainSteps({ actions: [{ action: "key_down", keys: "d" }, { action: "wait", ms: 20 }] }, undefined)).toContain("Right after one another");
    const slow = setup({ hold: true, probe: {} });
    await slow.run({ action: "screenshot" });
    await slow.run({ realtime: false, actions: [{ action: "key", keys: "j", ms: 10 }, { action: "key", keys: "k" }] });
    expect(slow.settles.length).toBeGreaterThan(0);
  });

  test("the approval text says the steps run without waiting, and what is held", () => {
    const text = explainSteps({ realtime: true, actions: [{ action: "key_down", keys: "d" }, { action: "wait", ms: 200 }, { action: "key", keys: "j", ms: 300 }] }, undefined);
    expect(text).toContain("Right after one another, without waiting for the screen between steps:");
    expect(text).toContain("1. hold down d (released by a key_up, or at the end of the list)");
    expect(text).toContain("2. wait 200 ms");
    expect(text).toContain("3. hold down j for 300 ms");
  });
});

describe("computer tool: watch", () => {
  const video = (time: number, more: Partial<Media> = {}): Media => ({ x: 600, y: 100, width: 540, height: 960, time, duration: 45, paused: false, ended: false, muted: false, rate: 1, captions: [], danmaku: [], others: 0, ...more });

  test("watches the video playing in the page: one picture of frames, with its progress, captions and danmaku", async () => {
    const { run, calls } = setup({ elements: FORM, frames: true, media: [video(12), video(12.5, { captions: ["你好"] }), video(13, { captions: ["你好"], danmaku: ["哈哈哈"] })] });
    const r = await run({ action: "watch", seconds: 8 });
    expect(r.isError).toBeFalsy();
    expect(calls).toContain("frames 600,100 540x960 n 8 every 1000 side 1536 q70");
    expect(calls[0]).toBe("media");
    const t = firstText(r);
    expect(t).toContain("Watched the video in the page for 8 s: 8 pictures, one every 1.0 s");
    expect(t).toContain("Video: 0:12 →");
    expect(t).toContain("of 0:45, playing");
    expect(t).toContain("Video time of each picture: 1 0:12.0, 2 0:13.0");
    expect(t).toContain("[0:12] 你好");
    expect(t).toContain('"哈哈哈"');
    expect((r.content as Block[])[1]!.kind).toBe("image");
  });

  test("without a video it watches the active window; an element can be given; errors", async () => {
    const win = setup({ elements: FORM, frames: true, window: { x: 10, y: 20, width: 800, height: 600 } });
    const r = await win.run({ action: "watch", seconds: 3 });
    expect(win.calls).toContain("frames 10,20 800x600 n 4 every 750 side 1536 q70");
    expect(firstText(r)).toContain("Watched the active window (no playing video was found in the page itself; a video inside an embedded frame is not read) for 3 s: 4 pictures");
    expect(firstText(r)).not.toContain("Video:");

    const el = setup({ elements: FORM, frames: true });
    expect(firstText(await el.run({ action: "watch", element: 3 }))).toContain("Nothing was watched yet");
    await el.run({ action: "watch", element: 3, seconds: 30 });
    expect(el.calls.at(-1)).toBe("frames 40,560 120x80 n 16 every 1875 side 1536 q70");

    expect(firstText(await el.run({ action: "watch", seconds: 0.5 }))).toContain("from 1 to 60");
    expect(firstText(await el.run({ action: "watch", seconds: 61 }))).toContain("from 1 to 60");
    expect(firstText(await el.run({ action: "watch", x: 3, y: 4 }))).toContain("not x and y");
    expect(firstText(await setup({}).run({ action: "watch" }))).toBe("watch is not available here");
  });

  test("the report says when the video was paused, ended or started over", () => {
    const sheet = { cols: 4, rows: 1, times: [0, 1000, 2000, 3000] };
    const paused = watchReport("the video in the page", 4, sheet, 1000, [{ at: 0, m: video(5, { paused: true }) }, { at: 500, m: video(5, { paused: true }) }]);
    expect(paused).toContain("paused the whole time");
    expect(paused).toContain("1 0:05.0, 2 0:05.0");
    const loop = watchReport("the video in the page", 4, sheet, 1000, [{ at: 0, m: video(44) }, { at: 1000, m: video(45) }, { at: 1500, m: video(0.2) }]);
    expect(loop).toContain("started over (or jumped back) at about +1.5 s");
    const live = watchReport("the video in the page", 4, sheet, 1000, [{ at: 0, m: video(100, { live: true, duration: undefined, others: 2, muted: true }) }]);
    expect(live).toContain("live, playing, muted");
    expect(live).not.toContain("Video time of each picture");
    expect(live).toContain("2 other videos");
    expect(clock(3725.25, true)).toBe("1:02:05.3");
    expect(clock(65)).toBe("1:05");
  });

  test("for a model that cannot see images the report has no word about pictures", () => {
    const sheet = { cols: 4, rows: 1, times: [0, 1000, 2000, 3000] };
    const samples = [{ at: 0, m: video(5, { captions: ["你好"] }) }, { at: 3000, m: video(8) }];
    const t = watchReport("the video in the page", 4, sheet, 1000, samples, undefined, { to: 8, duration: 45, seen: [[0, 8]] }, true);
    expect(t).toContain("You cannot see its pictures");
    expect(t).not.toContain("one image of");
    expect(t).not.toContain("Video time of each picture");
    expect(t).toContain("[0:05] 你好");
    expect(t).toContain("not yet: 0:08–0:45");
  });

  test("the approval text for watch says what it watches and for how long", () => {
    expect(explainSteps({ action: "watch", seconds: 20 }, undefined)).toContain("Watch the video playing in the page (in jade's browser), or else the active window for 20 s");
    expect(explainSteps({ action: "watch" }, undefined)).toContain("for 10 s");
    expect(explainSteps({ action: "watch" }, undefined)).not.toContain("sound");
    expect(explainSteps({ action: "watch" }, undefined, undefined, true)).toContain("records the sound of the video (outside jade's browser, of the program in front, or all the computer's sound if that is not possible) meanwhile and turns it into text on this computer; only the text is sent");
  });

  test("with speech recognition installed it records the sound and reports what is said at its video time", async () => {
    let heard: string | undefined;
    const speech = {
      ready: () => true,
      install: "/computer speech",
      async transcribe(wav: string) {
        heard = wav;
        expect(existsSync(wav)).toBe(true);
        return { speech: [{ start: 0.2, end: 1.5, text: "这个收纳盒我用了三个月" }, { start: 2, end: 3, text: "链接在左下角" }] };
      },
    };
    const { run, calls } = setup({ elements: FORM, frames: true, media: [video(12), video(12.5), video(13)], speech, sound: { seconds: 4, peak: 0.5, program: { pid: 42, name: "chrome" } } });
    const r = await run({ action: "watch", seconds: 4 });
    expect(calls).toContain("frames 600,100 540x960 n 4 every 1000 side 1536 q70 wav");
    const t = firstText(r);
    expect(t).toContain("Speech heard meanwhile (the sound of chrome, the program in front, and its child processes, turned into text on this computer; the text may have recognition errors)");
    expect(t).toContain("[0:12] 这个收纳盒我用了三个月");
    expect(t).toContain("[0:13] 链接在左下角");
    // 录音用完就删
    expect(heard && existsSync(heard)).toBe(false);
  });

  test("speech notes: silent, not recordable, not installed, muted", async () => {
    const speech = (ready: boolean) => ({ ready: () => ready, install: "/computer speech", transcribe: async () => ({ speech: [] }) });
    const silent = setup({ elements: FORM, frames: true, media: [video(1)], sound: { seconds: 4, peak: 0.001 }, speech: speech(true) });
    expect(firstText(await silent.run({ action: "watch", seconds: 4 }))).toContain("No sound was playing on the computer meanwhile");
    const broken = setup({ elements: FORM, frames: true, media: [video(1)], sound: { error: "finding the speakers failed (0x80070490)" }, speech: speech(true) });
    expect(firstText(await broken.run({ action: "watch", seconds: 4 }))).toContain("The sound could not be recorded: finding the speakers failed (0x80070490).");
    const music = setup({ elements: FORM, frames: true, media: [video(1)], sound: { seconds: 4, peak: 0.5, fallback: "opening the program's sound failed (0x80070057)" }, speech: speech(true) });
    const mt = firstText(await music.run({ action: "watch", seconds: 4 }));
    expect(mt).toContain("no speech was recognized");
    expect(mt).toContain("all the sound playing on this computer, so other programs' sound may be in it (recording only the program in front failed: opening the program's sound failed (0x80070057))");
    const missing = setup({ elements: FORM, frames: true, media: [video(1)], speech: speech(false) });
    const m = await missing.run({ action: "watch", seconds: 4 });
    expect(missing.calls).toContain("frames 600,100 540x960 n 4 every 1000 side 1536 q70");
    expect(firstText(m)).toContain("speech recognition is not installed. If what is said matters, tell the user they can type /computer speech");
    const muted = setup({ elements: FORM, frames: true, media: [video(1, { muted: true })], speech: speech(false) });
    expect(firstText(await muted.run({ action: "watch", seconds: 4 }))).not.toContain("not installed");
    // 没有视频（看前台窗口）时按离开始几秒说
    const win = setup({ elements: FORM, frames: true, window: { x: 0, y: 0, width: 800, height: 600 }, speech: { ...speech(true), transcribe: async () => ({ speech: [{ start: 1.25, end: 2, text: "你好" }] }) } });
    expect(firstText(await win.run({ action: "watch", seconds: 4 }))).toContain("[+1.3s] 你好");
  }, 20_000);
});

describe("computer: speech", () => {
  test("parses the helper's sound field", () => {
    expect(parseSound("8.94,0.884,p:24680:msedge")).toEqual({ seconds: 8.94, peak: 0.884, program: { pid: 24680, name: "msedge" } });
    expect(parseSound("8.94,0.884,all")).toEqual({ seconds: 8.94, peak: 0.884 });
    expect(parseSound("1.00,0.100,all:opening%20failed")).toEqual({ seconds: 1, peak: 0.1, fallback: "opening failed" });
    expect(parseSound("!finding%20the%20speakers%20failed")).toEqual({ error: "finding the speakers failed" });
    expect(parseSound("")).toEqual({ error: "the sound could not be recorded" });
  });

  test("joins pieces split at short pauses back into sentences, up to 6 s", () => {
    // 按 0.3 s 的停顿切出来的（实测的数）
    const pieces = [
      { start: 1.126, end: 1.748 }, { start: 2.022, end: 4.276 }, { start: 4.998, end: 8.66 },
      { start: 9.382, end: 11.764 }, { start: 12.102, end: 13.492 }, { start: 14.214, end: 15.7 }, { start: 16.006, end: 17.172 },
    ];
    expect(mergeSegments(pieces)).toEqual([
      { start: 1.126, end: 4.276 }, { start: 4.998, end: 8.66 }, { start: 9.382, end: 13.492 }, { start: 14.214, end: 17.172 },
    ]);
    // 合起来超过 6 s 的不拼
    expect(mergeSegments([{ start: 0, end: 4 }, { start: 4.2, end: 7 }])).toHaveLength(2);
  });

  test("wav: decodes 16-bit and float, mixes to mono and resamples to 16 kHz", () => {
    const tone = new Float32Array(1600).map((_, i) => Math.sin(i / 10) * 0.5);
    const mono = decodeWav(encodeWav(tone));
    expect(mono.length).toBe(1600);
    expect(Math.abs(mono[100]! - tone[100]!)).toBeLessThan(0.001);
    const stereo = decodeWav(encodeWav(tone, true));
    expect(Math.abs(stereo[100]! - tone[100]!)).toBeLessThan(0.001);
    // 44.1 kHz 立体声 float
    const n = 4410, buf = Buffer.alloc(44 + n * 8);
    buf.write("RIFF", 0, "ascii"); buf.writeUInt32LE(36 + n * 8, 4); buf.write("WAVEfmt ", 8, "ascii"); buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(3, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(44100, 24); buf.writeUInt32LE(44100 * 8, 28); buf.writeUInt16LE(8, 32); buf.writeUInt16LE(32, 34);
    buf.write("data", 36, "ascii"); buf.writeUInt32LE(n * 8, 40);
    for (let k = 0; k < n; k++) { buf.writeFloatLE(0.25, 44 + k * 8); buf.writeFloatLE(0.75, 48 + k * 8); }
    const down = decodeWav(buf);
    expect(down.length).toBe(1600);
    expect(down[800]!).toBeCloseTo(0.5, 5);
    expect(() => decodeWav(Buffer.from("nope"))).toThrow("not a wav file");
  });
});

describe("while the user holds a key", () => {
  function scene(holding: () => boolean, interrupted?: () => string | undefined) {
    const { calls, driver } = fakeDriver({ elements: FORM });
    let asked = 0;
    driver.holding = async () => (asked++, holding());
    const tool = computerTool({ driver: () => driver, ...(interrupted ? { interrupted } : {}) });
    const run = (input: unknown) => tool.execute(input, { signal: new AbortController().signal } as never) as Promise<ToolResult>;
    return { run, asked: () => asked, clicks: () => calls.filter((c) => c.startsWith("click")) };
  }

  test("the next step waits until it is let go", async () => {
    let left = 3;
    const s = scene(() => left-- > 0);
    await s.run({ action: "screenshot" });
    left = 3;
    expect((await s.run({ action: "click", element: 3 })).isError).toBeFalsy();
    expect(s.clicks()).toHaveLength(1);
    expect(s.asked()).toBeGreaterThanOrEqual(4);
  });

  test("stopping jade while it waits for the key stops at once", async () => {
    const { calls, driver } = fakeDriver({ elements: FORM });
    let holding = false;
    driver.holding = async () => holding;
    driver.check = async () => {
      if (holding) throw new StoppedError("esc");
    };
    const tool = computerTool({ driver: () => driver });
    const run = (input: unknown) => tool.execute(input, { signal: new AbortController().signal } as never) as Promise<ToolResult>;
    await run({ action: "screenshot" });
    holding = true;
    const at = Date.now();
    await run({ action: "click", element: 3 }).catch(() => undefined);
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(calls.filter((c) => c.startsWith("click"))).toEqual([]);
  });

  test("what the user said meanwhile stops the step that was waiting", async () => {
    let said: string | undefined;
    let polls = 0;
    const s = scene(() => {
      if (++polls === 2) said = "the user has just said something";
      return true;
    }, () => said);
    await s.run({ action: "screenshot" });
    polls = 0;
    said = undefined;
    const r = await s.run({ actions: [{ action: "click", x: 50, y: 300 }] });
    expect(firstText(r)).toContain("the user has just said something");
    expect(s.clicks()).toHaveLength(0);
  });
});

describe("looking again before a click", () => {
  /** 白底，box（截图坐标）里涂黑 */
  const picture = (...boxes: [number, number, number, number][]) => {
    const data = Buffer.alloc(1280 * 720 * 4, 255);
    for (const [x, y, w, h] of boxes) for (let j = y; j < y + h; j++) data.fill(0, (j * 1280 + x) * 4, (j * 1280 + x + w) * 4);
    return Buffer.from(jpeg.encode({ data, width: 1280, height: 720 }, 80).data);
  };
  const blank = picture();

  /** 模型看过 before，过了 later 毫秒屏幕成了 after（控件成了 list） */
  async function scene(after: Buffer, o: { list?: Element[]; later?: number; recheck?: boolean; playing?: boolean; fail?: Error } = {}) {
    const { calls, driver } = fakeDriver({ elements: FORM });
    let data: Buffer = blank;
    // 在放动画：三帧轮着来，隔一张也不一样
    let frame = 0;
    const frames = [blank, after, picture([600, 190, 20, 60])];
    let list = FORM;
    const shot = driver.screenshot.bind(driver);
    driver.screenshot = async (...a) => ({ ...(await shot(...a)), data: o.playing && data !== blank ? frames[++frame % 3]! : data });
    let reads = 0;
    let fail: Error | undefined;
    driver.elements = async () => {
      reads++;
      if (fail) throw fail;
      return list;
    };
    const tool = computerTool({ driver: () => driver, ...(o.recheck === false ? { recheck: false } : {}) });
    const run = (input: unknown) => tool.execute(input, { signal: new AbortController().signal } as never) as Promise<ToolResult>;
    const real = Date.now;
    await run({ action: "screenshot" });
    data = after;
    list = o.list ?? FORM;
    fail = o.fail;
    reads = 0;
    calls.length = 0;
    // 每次点之前模型都想了这么久
    let late = 0;
    const click = async (input: object) => {
      late += o.later ?? 3000;
      Date.now = () => real() + late;
      try {
        return await run({ action: "click", ...input });
      } finally {
        Date.now = real;
      }
    };
    return { calls, click, reads: () => reads, clicks: () => calls.filter((c) => c.startsWith("click")) };
  }
  // Submit 在截图的 (20..80, 280..320)
  const OVER: [number, number, number, number] = [0, 250, 200, 100];

  test("a screen that did not change, or changed elsewhere, is clicked without reading the controls again", async () => {
    for (const after of [blank, picture([900, 100, 200, 200])]) {
      const s = await scene(after);
      const r = await s.click({ element: 3 });
      expect(r.isError).toBeFalsy();
      // 点完以后的那一次
      expect(s.reads()).toBe(1);
      expect(s.clicks()).toEqual(["click 100 600 left 1"]);
    }
  });

  test("an element is found again where it is now, or not clicked when it is gone", async () => {
    const moved = await scene(picture(OVER), { list: FORM.map((e) => (e.name === "Submit" ? { ...e, y: e.y + 200 } : e)) });
    await moved.click({ element: 3 });
    expect(moved.clicks()).toEqual(["click 100 800 left 1"]);

    const gone = await scene(picture(OVER), { list: FORM.slice(0, 2) });
    const r = await gone.click({ element: 3 });
    expect(r.isError).toBe(true);
    expect(allText(r)).toContain("is no longer there (it changed by itself since you looked)");
    expect(gone.clicks()).toEqual([]);
  });

  test("when the place changed and the controls cannot be read, an element is not clicked where it was; a stop is a stop", async () => {
    for (const [fail, said] of [[new Error("no window"), "could not be read again"], [new StoppedError("esc"), "stopped"]] as const) {
      const s = await scene(picture(OVER), { fail });
      const r = await s.click({ element: 3 }).catch((e: Error) => ({ isError: true, content: e.message }) as ToolResult);
      expect(r.isError).toBe(true);
      expect((typeof r.content === "string" ? r.content : allText(r)).toLowerCase()).toContain(said);
      expect(s.clicks()).toEqual([]);
    }
  });

  test("after doing something else, a place that was refused is refused again when it changes", async () => {
    const s = await scene(picture([590, 190, 60, 60]), { playing: true });
    expect((await s.click({ x: 600, y: 200 })).isError).toBe(true);
    expect((await s.click({ x: 900, y: 600 })).isError).toBeFalsy();
    expect((await s.click({ x: 600, y: 200 })).isError).toBe(true);
    expect(s.clicks()).toHaveLength(1);
  });

  test("coordinates whose place changed are refused once, then taken at the model's word", async () => {
    // 在放动画：每截一次都不一样
    const s = await scene(picture([590, 190, 60, 60]), { playing: true });
    const r = await s.click({ x: 600, y: 200 });
    expect(r.isError).toBe(true);
    expect(allText(r)).toContain("changed by itself since the screenshot you used");
    expect(s.clicks()).toEqual([]);
    // 这次给的坐标按拒绝时交回的截图（又是另一帧）：还是变了，照点
    expect((await s.click({ x: 602, y: 201 })).isError).toBeFalsy();
    expect(s.clicks()).toHaveLength(1);
  });

  test("coordinates on a control that is still there are clicked although it looks different", async () => {
    const s = await scene(picture(OVER));
    expect((await s.click({ x: 50, y: 300 })).isError).toBeFalsy();
    expect(s.clicks()).toEqual(["click 100 600 left 1"]);
  });

  test("right after the look, or turned off, nothing is compared", async () => {
    for (const o of [{ later: 0 }, { recheck: false }]) {
      const s = await scene(picture(OVER), { ...o, list: FORM.slice(0, 2) });
      expect((await s.click({ element: 3 })).isError).toBeFalsy();
      expect(s.clicks()).toHaveLength(1);
    }
  });

  test("a blinking caret is not a change, a button with another word is", () => {
    const img = (...b: [number, number, number, number][]) => jpeg.decode(picture(...b), { useTArray: true });
    const box = { x: 600, y: 300, width: 120, height: 40 };
    expect(changedShare(img(), img([610, 310, 2, 20]), box)).toBeLessThan(0.03);
    expect(changedShare(img(), img([630, 310, 40, 14]), box)).toBeGreaterThan(0.1);
    expect(changedShare(img(), img(), { x: 5000, y: 0, width: 5, height: 5 })).toBe(0);
  });
});

test("cancelling while the helper process starts fails the command and ends the helper", async () => {
  const ac = new AbortController();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "pipe", windowsHide: true });
  const exited = new Promise((r) => child.once("exit", r));
  const driver = helperDriver({
    name: "test helper",
    readyMs: 60_000,
    async start() {
      ac.abort(new Error("cancelled"));
      return child;
    },
  });
  const late = setTimeout(() => child.kill(), 3_000); // 没被结束时也不留下它
  const t0 = Date.now();
  await expect(driver.move(1, 2, ac.signal)).rejects.toThrow("cancelled");
  await exited;
  clearTimeout(late);
  expect(Date.now() - t0).toBeLessThan(3_000);
}, 10_000);

test("a closed helper stays closed: neither the note on the screen nor a command queued before starts it again", async () => {
  // 每行回一个 OK，慢一点：后面的排着队
  const code = `console.log("READY"); require("readline").createInterface({ input: process.stdin }).on("line", () => setTimeout(() => console.log("OK"), 50));`;
  const children: ReturnType<typeof spawn>[] = [];
  const driver = helperDriver({
    name: "test helper",
    readyMs: 20_000,
    mark: true,
    async start() {
      const child = spawn(process.execPath, ["-e", code], { stdio: "pipe", windowsHide: true });
      children.push(child);
      return child as never;
    },
  });
  const signal = new AbortController().signal;
  try {
    await driver.move(1, 1, signal);
    const running = driver.move(2, 2, signal);
    driver.status!("click");
    const queued = driver.move(3, 3, signal);
    driver.close();
    expect((await Promise.allSettled([running, queued])).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    await Bun.sleep(100);
    expect(children).toHaveLength(1);
    // 中途取消（不是关掉）时进程也没了：指示不为自己起一个
    await driver.move(1, 1, signal);
    const ac = new AbortController();
    const cut = driver.move(2, 2, ac.signal);
    driver.status!("click");
    setTimeout(() => ac.abort(new Error("cancelled")), 10);
    await expect(cut).rejects.toThrow("cancelled");
    await Bun.sleep(100);
    expect(children).toHaveLength(2);
  } finally {
    driver.close();
    for (const c of children) c.kill();
  }
}, 30_000);
