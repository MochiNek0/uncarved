// 测试时当作没有桌面会话：复制的测试不能真的写进开发机的剪贴板，结果也不随在哪个终端里跑而变。
// 在测试文件的顶层调用（原因同 clean-home.ts）

import { afterAll, beforeAll } from "bun:test";

export function useNoDesktop(): void {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const k of ["WAYLAND_DISPLAY", "DISPLAY", "VTE_VERSION"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  });
}
