// ↑ ↓ 翻发过的消息（recall.ts）。

import { expect, test } from "bun:test";
import { recall, sentTexts } from "../src/recall.ts";

test("up goes back to the oldest message and stays, down returns to an empty input", () => {
  const sent = sentTexts(["one", " ", "two", "two", "three"]);
  expect(sent).toEqual(["one", "two", "three"]);
  expect(recall(sent, undefined, true)).toEqual({ at: 0, text: "three" });
  expect(recall(sent, 0, true)).toEqual({ at: 1, text: "two" });
  expect(recall(sent, 2, true)).toBeUndefined();
  expect(recall(sent, 1, false)).toEqual({ at: 0, text: "three" });
  expect(recall(sent, 0, false)).toEqual({ at: undefined, text: "" });
  expect(recall(sent, undefined, false)).toBeUndefined();
  expect(recall([], undefined, true)).toBeUndefined();
});
