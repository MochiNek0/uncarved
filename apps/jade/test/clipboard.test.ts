// 终端界面的复制：OSC 52 总是发，GNOME 终端这类不认它的，Linux 上另外交给 wl-copy、xclip

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clipboardCommand, copyToClipboard } from "../plugins/tui/clipboard.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "jade-clip-"));
  const script = async (folder: string, name: string, body: string) => {
    await mkdir(path.join(dir, folder), { recursive: true });
    await writeFile(path.join(dir, folder, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  await script("wl", "wl-copy", `/bin/cat > "${dir}/got.tmp"; /bin/mv "${dir}/got.tmp" "${dir}/got"`);
  await script("x", "xclip", "exit 0");
  await script("bad", "wl-copy", "exit 1");
});
afterAll(() => rm(dir, { recursive: true, force: true }));
const env = (folder: string, more: Record<string, string> = {}) => ({ PATH: path.join(dir, folder), VTE_VERSION: "8000", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", ...more });

test.skipIf(process.platform === "win32")("the clipboard program fits the session, and is not used over ssh or outside Linux", () => {
  expect(clipboardCommand(env("wl"), "linux")).toEqual([path.join(dir, "wl", "wl-copy"), "--type", "text/plain"]);
  expect(clipboardCommand(env("x"), "linux")).toEqual([path.join(dir, "x", "xclip"), "-selection", "clipboard"]);
  expect(clipboardCommand(env("wl", { WAYLAND_DISPLAY: "" }), "linux")).toBeUndefined();
  expect(clipboardCommand(env("wl", { SSH_CONNECTION: "a b c d" }), "linux")).toBeUndefined();
  expect(clipboardCommand(env("wl"), "darwin")).toBeUndefined();
});

test("a VTE terminal without a clipboard program is not reported as copied; other terminals are", () => {
  let out = "";
  const write = (s: string) => void (out += s);
  expect(copyToClipboard("hi", write, () => {}, env("none"), "linux")).toBe(false);
  expect(copyToClipboard("hi", write, () => {}, env("none", { VTE_VERSION: "" }), "linux")).toBe(true);
  expect(out).toBe("\x1b]52;c;aGk=\x07".repeat(2));
});

test.skipIf(process.platform === "win32")("the text reaches the clipboard program as UTF-8; one that fails is reported", async () => {
  const text = "你好 😀\n第二行";
  expect(copyToClipboard(text, () => {}, () => {}, env("wl"), "linux")).toBe(true);
  for (let i = 0; i < 200 && !existsSync(path.join(dir, "got")); i++) await new Promise((r) => setTimeout(r, 20));
  expect(await readFile(path.join(dir, "got"), "utf8")).toBe(text);
  await new Promise<void>((failed) => expect(copyToClipboard(text, () => {}, failed, env("bad"), "linux")).toBe(true));
});
