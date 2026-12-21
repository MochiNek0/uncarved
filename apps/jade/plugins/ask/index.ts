// jade/ask：ask_user 工具。模型拿不准、而答案会改变它要做的事时，先问用户再动手。
//
// 每个问题给几个选项让用户选，也可以自己输入回答。对话框经 ui@1，不再由宿主私下传入。
// 前端不能提问（-p、非终端）时不提供这个工具，提示词里也就不会提到它（jade/prompts 按工具是否存在取舍）。
// 从旧 jade 的 tools/ask.ts 和 main.ts 的 askUser 移植。

import type { Tool } from "uncarved";
import { definePlugin, type AskQuestion, type UI } from "@uncarved/jade-api";
import type { Approval } from "../approval/types.ts";
import type { Renderers, ToolRenderer } from "../renderers/types.ts";

export interface Question {
  question: string;
  /** 很短的标签：能把几个问题放在一起问的前端（UI.ask）用它当标题 */
  header?: string;
  options: { label: string; description?: string }[];
}

/** 问用户：每个问题一个回答；用户取消时返回 undefined */
export type AskUser = (questions: Question[], signal: AbortSignal) => Promise<string[] | undefined>;

const MAX_QUESTIONS = 4;
/** 选项的值是序号，"其他" 的值不会和它重复 */
const OTHER = "other";

/** 用户跳过了这一个问题（UI.ask 给的空回答） */
export const SKIPPED = "(skipped by the user)";

export const DISMISSED =
  "The user dismissed the questions without answering. Do not ask again: proceed with your best judgment and state your assumptions, or end your turn.";

/** 回到上一个问题 */
const BACK = "back";

/**
 * 用 ui@1 逐个问题让用户选一项，或者选"其他"自己输入。第二个问题起可以回到上一个问题改答案（已经答过的选项标着）；
 * 自己输入时取消回到这个问题的选项。选项对话框取消就算没有回答。signal 中止时抛出
 */
export function askVia(ui: UI): AskUser {
  return async (questions, signal) => {
    if (!ui.interactive) return undefined;
    // 前端能把几个问题放在一起问（桌面版）：交给它。前端可能按连没连上决定有没有 ask，所以每次问的时候看
    const together = ui.ask;
    if (together) {
      const got = await together.call(ui, { questions: questions.map(asked) }, signal);
      signal.throwIfAborted();
      if (got === undefined) return undefined;
      // 空的回答是用户跳过了这一个问题；前端少给了的当作没回答
      return questions.map((_, i) => (got[i] === undefined ? "(no answer)" : got[i]!.trim() || SKIPPED));
    }
    const answers: string[] = [];
    let i = 0;
    while (i < questions.length) {
      const q = questions[i]!;
      const previous = answers[i];
      const typed = previous !== undefined && !q.options.some((o) => o.label === previous) ? previous : undefined;
      const hint = (description: string | undefined, chosen: boolean) => {
        const text = [description, chosen ? "your answer" : undefined].filter(Boolean).join(" · ");
        return text ? { hint: text } : {};
      };
      const title = questions.length > 1 ? `${q.question} (${i + 1}/${questions.length})` : q.question;
      const choice = await ui.select(
        {
          title,
          options: [
            ...q.options.map((o, k) => ({ label: o.label, value: String(k), ...hint(o.description, o.label === previous) })),
            { label: "Other (type your answer)", value: OTHER, ...(typed ? { hint: `your answer: ${typed}` } : {}) },
            ...(i > 0 ? [{ label: "← Previous question", value: BACK }] : []),
          ],
        },
        signal,
      );
      signal.throwIfAborted();
      if (choice === undefined) return undefined;
      if (choice === BACK) {
        i--;
        continue;
      }
      const answer = choice === OTHER ? (await ui.input({ title: q.question, ...(typed ? { initial: typed } : {}) }, signal))?.trim() : q.options[Number(choice)]?.label;
      signal.throwIfAborted();
      // 自己输入时取消或什么都没写：回到这个问题重新选
      if (!answer) continue;
      answers[i] = answer;
      i++;
    }
    return answers;
  };
}

/** 交给 UI.ask 的问题：只要它认识的字段，header 去掉空白、截短 */
const asked = (q: Question): AskQuestion => {
  const header = typeof q.header === "string" ? q.header.trim().slice(0, 24) : "";
  return {
    question: String(q.question),
    ...(header ? { header } : {}),
    options: q.options.map((o) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) })),
  };
};

export function askUserTool(ask: AskUser): Tool {
  return {
    name: "ask_user",
    description:
      "Ask the user one to four questions and wait for the answers. Use it before starting work when the request is ambiguous in a way that changes what you would do " +
      "(scope, approach, a trade-off or preference only the user can decide). Do not ask about things you can find out from the code, docs or tools, " +
      "or that have a sensible default (pick it and say so). Each question offers 2-4 options; the user can also type their own answer. " +
      "Put your recommended option first and end its label with \" (Recommended)\".",
    inputSchema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "The complete question, ending with a question mark" },
              header: { type: "string", description: "Very short tag for the question (1-3 words), e.g. Database, Scope" },
              // 模型有时把短标题叫 label：收下但不用，免得整个调用被拒
              label: { type: "string", description: "Optional short tag; prefer header" },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "1-5 words" },
                    description: { type: "string", description: "What choosing it means, trade-offs" },
                  },
                  required: ["label"],
                  additionalProperties: false,
                },
              },
            },
            required: ["question", "options"],
            additionalProperties: false,
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
    // 不碰文件和进程：所有模式（包括 plan）都不用批准
    effect: "read",
    concurrency: "exclusive",
    idempotent: false,
    async execute(input, ctx) {
      const questions = (input as { questions?: unknown }).questions as Question[] | undefined;
      if (!Array.isArray(questions) || questions.length === 0 || questions.length > MAX_QUESTIONS) return { content: `questions must have 1-${MAX_QUESTIONS} items`, isError: true };
      const bad = questions.find((q) => !Array.isArray(q?.options) || q.options.length < 2 || q.options.length > 4);
      if (bad) return { content: `each question needs 2-4 options ("${bad.question}" has ${Array.isArray(bad.options) ? bad.options.length : 0})`, isError: true };
      const answers = await ask(questions, ctx.signal);
      if (answers === undefined) return { content: DISMISSED };
      return { content: questions.map((q, i) => `Q: ${q.question}\nA: ${answers[i] ?? "(no answer)"}`).join("\n\n") };
    },
  };
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
const args = (input: unknown) => (input !== null && typeof input === "object" ? input : {}) as Record<string, unknown>;

/** 问题和回答（结果文字里的 "Q: …\nA: …"），对上调用时的 header；跳过的没有 answer */
function answered(input: unknown, text: string): { question: string; header?: string; answer?: string }[] {
  const asked = Array.isArray(args(input).questions) ? (args(input).questions as { question?: unknown; header?: unknown }[]) : [];
  return [...text.matchAll(/^Q: (.*)\nA: (.*)$/gm)].map((m, i) => {
    const header = asked[i]?.question === m[1] && typeof asked[i]?.header === "string" ? (asked[i]!.header as string).trim() : "";
    const a = m[2]!;
    return { question: m[1]!, ...(header ? { header } : {}), ...(a === SKIPPED || a === "(no answer)" ? {} : { answer: a }) };
  });
}

export const askRenderer: ToolRenderer = {
  tool: "ask_user",
  summary: (input) => {
    const q = args(input).questions;
    return Array.isArray(q) && q.length === 1 ? clip(String((q[0] as { question?: unknown })?.question ?? ""), 120) : `${Array.isArray(q) ? q.length : 0} questions`;
  },
  // 结果显示用户的回答（旧 jade 每答一题在对话里记一行"问题 → 回答"）
  // 桌面版另有一块 answers 卡片：画成用户那一边的气泡
  result: ({ text, isError, input }) => {
    if (isError) return undefined;
    if (text === DISMISSED) return { line: "dismissed" };
    const pairs = answered(input, text);
    if (!pairs.length) return undefined;
    const shown = (a?: string) => a ?? "(skipped)";
    const details = pairs.map((p) => `${p.question} → ${shown(p.answer)}`).join("\n");
    return {
      line: clip(pairs.map((p) => shown(p.answer)).join(" · "), 200),
      ...(pairs.length > 1 ? { details } : {}),
      card: [{ type: "answers", text: details, answers: pairs }],
    };
  },
};

export default definePlugin({
  process(ctx) {
    ctx.service<Renderers>("renderers@1")?.tool(askRenderer);
  },
  session(ctx) {
    const ui = ctx.require<UI>("ui@1");
    if (!ui.interactive) return;
    // 用户的回答另外记成 jade/ask/answered 事件（来源是本插件，模型伪造不了），
    // 别的插件（auto 模式的审查）要认用户的回答时读它，不去解析工具结果里模型写的问题和回答混在一起的文本。
    // 工具执行时拿不到 emit，先按 toolUseId 存着，在 tool.after 里写（tool.completed 之前）
    // ask_user 是 exclusive 的，一个会话里不会同时有两个在问，所以记下最近一次的回答就够了
    const answers = new Map<string, string[]>();
    const viaUi = askVia(ui);
    let last: string[] | undefined;
    const tool = askUserTool(async (questions, signal) => (last = await viaUi(questions, signal)));
    ctx.kernel.tool({
      ...tool,
      async execute(input, tctx) {
        last = undefined;
        const r = await tool.execute(input, tctx);
        if (last && !r.isError) answers.set(tctx.toolUseId, last);
        return r;
      },
    });
    ctx.kernel.hook({
      kind: "transform",
      point: "tool.after",
      fn: async (out, hook) => {
        const got = answers.get(out.call.toolUseId);
        if (got === undefined) return out;
        answers.delete(out.call.toolUseId);
        ctx.service<Approval>("approval@1")?.recordAnswer?.(ctx.session.id, out.call.toolUseId, got);
        await hook.emit("answered", { toolUseId: out.call.toolUseId, answers: got });
        return out;
      },
    });
  },
});
