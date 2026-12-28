import { expect, test } from "bun:test";
import { shrunkSize } from "../src/images.ts";

test("photos are scaled down to 2048 on the long side; small pictures stay as they are", () => {
  expect(shrunkSize(4032, 3024, 2_000_000)).toEqual({ width: 2048, height: 1536 });
  expect(shrunkSize(1000, 8000, 500_000)).toEqual({ width: 256, height: 2048 });
  expect(shrunkSize(1200, 800, 400_000)).toBeUndefined();
  // 不大但很占地方的：同样大小，换成 JPEG
  expect(shrunkSize(1800, 1200, 6_000_000)).toEqual({ width: 1800, height: 1200 });
});
