// 没发出去的内容放回哪里（webui/src/drafts.ts）

import { afterEach, expect, test } from "bun:test";
import { type Draft, drafts, giveBack, type Taker, takers } from "../src/drafts.ts";
import { flushDrafts, savedDraft, saveDraft } from "../src/resume.ts";

afterEach(() => {
  drafts.clear();
  takers.clear();
  for (const k of ["a", "b"]) saveDraft(k, "");
  // 不留着定时器：不然写到后面的测试里去
  flushDrafts();
});
const draft = (text: string, image?: string): Draft => ({ text, images: image ? [{ data: "", mediaType: "image/png", name: image, url: "" }] : [], files: [] });

test("a message that was not sent goes back to its own session, not to the one being shown", () => {
  let box = draft("typing in b");
  const take: Taker = (key, add) => {
    if (key !== "b") return false;
    box = add(box);
    return true;
  };
  takers.add(take);
  giveBack("a", draft("for a", "1.png"));
  expect(box.text).toBe("typing in b");
  expect(drafts.get("a")).toEqual(draft("for a", "1.png"));
  expect(savedDraft("a")).toBe("for a");
});

test("what was written meanwhile is kept too, in the box and in a stored draft", () => {
  let box = draft("newer", "2.png");
  const take: Taker = (key, add) => key === "b" && ((box = add(box)), true);
  takers.add(take);
  giveBack("b", draft("older", "1.png"));
  expect(box.text).toBe("older\n\nnewer");
  expect(box.images.map((i) => i.name)).toEqual(["1.png", "2.png"]);
  expect(drafts.has("b")).toBe(false);

  saveDraft("a", "kept from before a reload");
  giveBack("a", draft("older"));
  expect(drafts.get("a")!.text).toBe("older\n\nkept from before a reload");
});
