// 流式输出的文字匀速放出来（src/pace.ts）

import { describe, expect, test } from "bun:test";
import { Pacer, SEEN_CHARS } from "../src/pace.ts";

const FRAME = 16;

/** 每 every 毫秒来 size 个字符，来 chunks 段；返回来第一段之后每一帧多显示了几个字符 */
function play(every: number, size: number, chunks: number): number[] {
  const p = new Pacer();
  const grown: number[] = [];
  let text = "";
  let next = 0;
  let had = 0;
  for (let now = 0; now < every * chunks; now += FRAME) {
    if (now >= next) {
      text += "x".repeat(size);
      p.feed(text, now);
      next += every;
    }
    const n = p.step(now).length;
    grown.push(n - had);
    had = n;
  }
  return grown;
}

describe("pacing streamed text", () => {
  test("a burst every 300 ms is spread over the frames between bursts", () => {
    // 过了开头几段（还不知道多久来一段）之后
    const late = play(300, 60, 20).slice(Math.ceil(3000 / FRAME));
    expect(Math.max(...late)).toBeLessThanOrEqual(8);
    // 不会放完了干等：连着没有新字的帧很少
    expect(late.filter((n) => n === 0).length / late.length).toBeLessThan(0.1);
  });

  test("steady small chunks stay close behind the model", () => {
    const p = new Pacer();
    let text = "";
    for (let now = 0; now < 3000; now += 30) p.feed((text += "abcde"), now);
    // 每秒 167 个字符：落后不到 0.2 秒
    expect(text.length - p.step(3000).length).toBeLessThan(34);
  });

  test("everything is shown in the end, and a finished reply catches up quickly", () => {
    const p = new Pacer();
    p.feed("y".repeat(300), 1000);
    // 完整的回复去掉了末尾的空白，仍然接着放
    p.feed(`${"y".repeat(300)} \n`, 1010);
    p.feed("y".repeat(300), 1010, true);
    expect(p.shown.length).toBeLessThan(40);
    expect(p.pending).toBe(true);
    expect(p.step(1260).length).toBe(300);
    expect(p.pending).toBe(false);
  });

  test("a conversation opened in the middle of a reply shows what is there at once", () => {
    const p = new Pacer();
    p.feed("z".repeat(SEEN_CHARS + 1), 0);
    expect(p.step(0).length).toBe(SEEN_CHARS + 1);
  });

  test("other text starts over, and an emoji is never cut in half", () => {
    const p = new Pacer();
    p.feed("first", 0);
    p.step(1000);
    p.feed("🙂🙂🙂🙂", 1000);
    for (let now = 1000; now <= 1200; now += 5) expect(p.step(now)).toMatch(/^(🙂)*$/u);
    expect(p.shown).toBe("🙂🙂🙂🙂");
  });

  test("a finished reply that is not what was streamed is shown at once, not played again", () => {
    const p = new Pacer();
    p.feed("streamed", 0);
    p.feed("something else", 50, true);
    expect(p.shown).toBe("something else");
  });
});
