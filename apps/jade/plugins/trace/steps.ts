// 浏览器一侧的轨迹状态（client.ts 用，不碰 DOM，测试也用）：步骤按 id 换掉、按 seq 放进去，最多留 MAX_STEPS 步；筛选和搜索。

import type { Step, StepDetails } from "./types.ts";

/** 最多留这么多步（同 trace@1.steps 一次给的），更早的丢掉 */
export const MAX_STEPS = 5000;

export interface TraceState {
  steps: Step[];
  /** 更早的步骤没取（太长的会话只给最近的） */
  more: boolean;
  /** 选中的一步，和取来的展开内容 */
  selected?: string;
  details: Record<string, StepDetails | { error: string }>;
}

/** 轨迹的几步到了：已有的换掉，新的按 seq 放进去 */
export function putSteps(t: TraceState, steps: readonly Step[]): void {
  for (const step of steps) {
    const at = t.steps.findIndex((x) => x.id === step.id);
    if (at !== -1) {
      t.steps[at] = step;
      continue;
    }
    let i = t.steps.length;
    while (i > 0 && t.steps[i - 1]!.seq > step.seq) i--;
    t.steps.splice(i, 0, step);
  }
  if (t.steps.length > MAX_STEPS) {
    t.steps.splice(0, t.steps.length - MAX_STEPS);
    t.more = true;
  }
}

export type Filter = "all" | "model" | "tools" | "problems";

/** 出了问题的步骤 */
export const PROBLEM = new Set(["error", "denied", "interrupted"]);

export function matches(step: Step, filter: Filter, query: string): boolean {
  if (filter === "model" && !["request", "system", "thinking", "text"].includes(step.kind)) return false;
  if (filter === "tools" && step.kind !== "tool") return false;
  if (filter === "problems" && !PROBLEM.has(step.state ?? "") && !(step.kind === "event" && /retr|error|fail/i.test(step.title))) return false;
  const q = query.trim().toLowerCase();
  return !q || step.title.toLowerCase().includes(q) || (step.preview ?? "").toLowerCase().includes(q);
}
