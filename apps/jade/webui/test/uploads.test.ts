import { expect, test } from "bun:test";
import { titleOf } from "../../plugins/sessions/index.ts";
import { userMessages } from "../src/steps.ts";
import { sizeText, splitFiles, startUpload, withFiles } from "../src/uploads.ts";

test("files are written at the end of the message, and read back from it", () => {
  const files = [
    { name: "报告 (终).pdf", size: 1536, path: "C:\\Users\\a b\\.jade\\uploads\\x\\报告 (终).pdf" },
    { name: "a.zip", size: 5 * 1024 ** 2, path: "/home/a/.jade/uploads/y/a.zip" },
  ];
  const sent = withFiles("看这两个\n第二行", files);
  expect(splitFiles(sent)).toEqual({ text: "看这两个\n第二行", files: [{ ...files[0]!, size: "1.5 KB" }, { ...files[1]!, size: "5.0 MB" }] });
  expect(splitFiles(withFiles("", files)).text).toBe("");
  // 没有文件的一个字都不改
  expect(withFiles("hi", [])).toBe("hi");
  expect(splitFiles("[Attached file: something\nelse]").files).toEqual([]);
});

test("sizes", () => {
  expect([0, 1023, 1024, 20 * 1024, 1024 ** 2 - 1, 3 * 1024 ** 3].map(sizeText)).toEqual(["0 B", "1023 B", "1.0 KB", "20 KB", "1.0 MB", "3.0 GB"]);
});

test("an upload reports how far it is, where it was saved, and why it failed; a cancelled one is not a failure", async () => {
  const file = new File(["abc"], "a.txt");
  const ok = startUpload(file, async (_f, sent) => (sent(0.5), { path: "/x/a.txt" }));
  expect(ok.sent()).toBe(0.5);
  await Bun.sleep(0);
  expect(ok.path()).toBe("/x/a.txt");
  const bad = startUpload(file, async () => Promise.reject(new Error("disk full")));
  await Bun.sleep(0);
  expect(bad.failed()).toBe("disk full");
  const gone = startUpload(file, (_f, _s, signal) => new Promise((_, fail) => signal.addEventListener("abort", () => fail(new Error("aborted")))));
  gone.cancel();
  await Bun.sleep(0);
  expect(gone.failed()).toBeUndefined();
});

test("the session title and the outline show what the user wrote, or the file names when there is nothing else", () => {
  const files = [{ name: "a b.pdf", size: 10, path: "/u/a b.pdf" }, { name: "c.txt", size: 10, path: "/u/c.txt" }];
  const title = (text: string) => titleOf({ kind: "message", content: [{ kind: "text", text, origin: { by: "user" }, trust: "trusted" }] } as never);
  const outline = (text: string) => userMessages([{ kind: "user", id: "1", text } as never])[0]!.text;
  expect(title(withFiles("看这两个", files))).toBe("看这两个");
  expect(title(withFiles("", files))).toBe("a b.pdf c.txt");
  expect(outline(withFiles("看这两个", files))).toBe("看这两个");
  expect(outline(withFiles("", files))).toBe("a b.pdf, c.txt");
});
