// jade/todo：todo_write 工具，模型维护本轮任务的清单。每次调用给出完整清单，替换之前的。
//
// 清单本身就是工具调用的参数，已经在日志里，不另外保存：前端从调用的参数显示，
// 压缩插件可以从历史里找最后一份清单（latestTodos）写进摘要。从旧 jade 的 tools/todo.ts 移植。
//
// 模型常常写好清单就不再更新，做完才一次全标完成，用户在中途看不到进度。清单还有没做完的项、
// 连续 STALE_AFTER 次回复都没再调用 todo_write 时，在那次回复的一个工具结果后面提醒一句（todoReminder）。
// 提醒在 tool.after 里加，随工具结果写进日志（I-5）；接在上下文最后，不破坏前缀缓存。
//
// 模型也常常做完了最后一项、直接写回复，不再把它标完成（工具描述里说了也一样），对话里的清单就停在"2/3 · now: …"。
// 最终回复不调用工具，上面的提醒没有机会加。所以一轮正常结束、这次用户输入之后写的清单还有没做完的项时，
// 和 jade/continue 一样在 afterTurn 里用 session.send 发一条 [Note from jade]（finishNote），让模型标完成或说明还剩什么；
// 每次用户输入最多一次。子 Agent 不发：它的最后一条回复是交回去的报告，再说一轮会把报告换成"已标完成"。

import type { Block, LocalHookSpec, LogEvent, Message, Tool, UserInput } from "uncarved";
import { definePlugin, type SessionContext, type Span, type Text, type UI } from "@uncarved/jade-api";
import type { CardBlock, Renderers, ToolRenderer } from "@uncarved/jade/plugins/renderers/types";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface Todo {
  content: string;
  status: TodoStatus;
}

const MARK: Record<TodoStatus, string> = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };

export function renderTodos(todos: Todo[]): string {
  return todos.length ? todos.map((t) => `${MARK[t.status] ?? "[ ]"} ${t.content}`).join("\n") : "(empty)";
}

/** 完成了几项、一共几项、正在做的那一项 */
function progressOf(todos: Todo[]): { done: number; total: number; now?: string } {
  const now = todos.find((t) => t?.status === "in_progress")?.content;
  return { done: todos.filter((t) => t?.status === "completed").length, total: todos.length, ...(typeof now === "string" ? { now } : {}) };
}

/** "3/7 · now: 写测试"：对话里的一行 */
function progressLine(todos: Todo[]): string {
  const p = progressOf(todos);
  return `${p.done}/${p.total}${p.now !== undefined ? ` · now: ${p.now.replace(/\s+/g, " ")}` : ""}`;
}

/** onChange：清单换了（工具执行成功）时调用，给出新的清单 */
export function todoTool(onChange?: (todos: Todo[]) => void): Tool {
  return {
    name: "todo_write",
    description:
      "Maintain a task list for multi-step work. Each call replaces the whole list. " +
      "Use it when a task has three or more steps: write the plan, mark one item in_progress while working on it, " +
      "and mark items completed as soon as they are done, including the last one before you reply. Skip it for simple tasks, " +
      "and when the whole task goes to one sub-agent call (task, use_computer): you cannot update the list while that call runs, so it would only jump to all done at the end.",
    inputSchema: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["todos"],
      additionalProperties: false,
    },
    // 不碰文件和进程；可以和同一批的读并发（用到清单的地方按模型给出的顺序取最后一次调用，与执行顺序无关）
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute(input) {
      const todos = (input as { todos?: unknown }).todos;
      if (!Array.isArray(todos)) return { content: "todos must be an array", isError: true };
      const active = (todos as Todo[]).filter((t) => t?.status === "in_progress").length;
      const note = active > 1 ? "\nNote: keep only one item in_progress at a time." : "";
      onChange?.(todos as Todo[]);
      return { content: `Todo list updated:\n${renderTodos(todos as Todo[])}${note}` };
    },
  };
}

/** messages 里最后一次 todo_write 的清单 */
export function latestTodos(messages: Message[]): Todo[] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const use = messages[i]!.content.findLast((b) => b.kind === "tool_use" && b.name === "todo_write");
    if (use?.kind === "tool_use") return (use.input as { todos?: Todo[] }).todos;
  }
  return undefined;
}

/** 清单有没做完的项时，连续这么多次回复没更新就提醒 */
export const STALE_AFTER = 10;

/** 提醒模型更新清单的 hook：model.before 数回复次数，tool.after 加提醒，用户发新消息时清单作废（清单只管这一轮） */
export function todoReminder(id = "jade/todo", after = STALE_AFTER): LocalHookSpec[] {
  /** 模型调用的次数，每次调用模型前加一 */
  let calls = 0;
  /** 这一轮最后一份清单；undefined：这一轮还没写过 */
  let todos: Todo[] | undefined;
  /** 最近一次写清单或提醒时的 calls：从这里开始数 */
  let since = 0;
  const note = (n: number): Block => ({
    kind: "text",
    text:
      `[Note from jade] Your todo list has not changed in the last ${n} responses. ` +
      "If you finished an item, mark it completed and the next one in_progress now, in this response together with your other calls; if the plan changed, rewrite the list. Keep it current as you go, not only at the end.",
    origin: { by: "plugin", id },
    trust: "trusted",
  });
  return [
    {
      kind: "transform",
      point: "model.before",
      fn: () => {
        calls++;
      },
    },
    {
      kind: "transform",
      point: "tool.after",
      fn: (outcome) => {
        if (outcome.call.name === "todo_write") {
          const list = (outcome.call.input as { todos?: unknown } | null)?.todos;
          if (!outcome.isError && Array.isArray(list)) {
            todos = list as Todo[];
            since = calls;
          }
          return;
        }
        if (!todos || todos.every((t) => t?.status === "completed") || calls - since < after) return;
        // 同一次回复里只提醒一次：下一次从这次回复开始数
        const n = calls - since;
        since = calls;
        return { ...outcome, content: [...outcome.content, note(n)] };
      },
    },
    {
      kind: "observe",
      point: "event",
      fn: (e: LogEvent) => {
        if (e.type === "input.received" && (e as LogEvent<"input.received">).data.kind === "message") todos = undefined;
      },
    },
  ];
}

/** 一轮结束时清单还没做完：让模型标完成或说明还剩什么 */
export function finishNote(todos: Todo[]): string {
  const left = todos.filter((t) => t?.status !== "completed");
  return (
    `Your turn ended with ${left.length === 1 ? "this item" : "these items"} on your todo list not marked completed:
${renderTodos(left)}
` +
    "If you finished them, mark them completed with todo_write and do not repeat your answer. " +
    "If some are not done, either finish them or tell the user briefly what is left and why."
  );
}

/**
 * 一轮正常结束、这次用户输入之后写的清单还有没做完的项时，本轮结束后让模型更新一次（每次用户输入最多一次）。
 * 清单从日志里的事件看：todo_write 的参数（tool.decided）、执行成功（tool.completed）
 */
function finishReminder(ctx: SessionContext): void {
  const ui = ctx.service<UI>("ui@1");
  /** 这次用户输入之后最后一份清单 */
  let todos: Todo[] | undefined;
  /** 允许执行、还没有结果的 todo_write */
  const calls = new Map<string, Todo[]>();
  /** 这次用户输入之后提醒过没有 */
  let asked = false;
  /** 我们发出、还没收到的说明；收到它不算用户的新输入 */
  let pending: Block | undefined;
  /** 用户的输入来了几次：排在本轮后面的用户消息先跑完时，afterTurn 里的提醒已经过时，不发 */
  let inputs = 0;
  ctx.kernel.hook({
    kind: "observe",
    point: "event",
    fn: (e: LogEvent) => {
      if (e.type === "input.received") {
        const input = e.data as UserInput;
        if (input.kind !== "message") return;
        const first = input.content[0];
        const ours = pending !== undefined && input.content.length === 1 && first?.origin.by === "plugin" && first.origin.id === ctx.plugin;
        if (ours) pending = undefined;
        else {
          todos = undefined;
          asked = false;
          inputs++;
        }
        return;
      }
      if (e.type === "tool.decided") {
        const d = e.data as LogEvent<"tool.decided">["data"];
        const list = (d.input as { todos?: unknown } | null)?.todos;
        if (d.decision === "allow" && Array.isArray(list)) calls.set(d.toolUseId, list as Todo[]);
        return;
      }
      if (e.type === "tool.completed") {
        const d = e.data as LogEvent<"tool.completed">["data"];
        const list = calls.get(d.toolUseId);
        calls.delete(d.toolUseId);
        if (list && !d.isError) todos = list;
        return;
      }
      if (e.type !== "turn.ended") return;
      calls.clear();
      if ((e.data as { reason?: unknown }).reason !== "end" || asked || !todos || todos.every((t) => t?.status === "completed")) return;
      // 不能提问的前端（jade -p、--serve）把最后一条回复当结果：提醒引出的回复会盖掉真正的答案
      if (!ui?.interactive) return;
      asked = true;
      const text = finishNote(todos);
      const at = inputs;
      // 本轮完全结束之后再发；不能 await：afterTurn 跑完之后会话才处理排队的输入
      ctx.session.afterTurn(() => {
        if (inputs !== at) return;
        ui?.notify("[asking the model to update its todo list]");
        pending = { kind: "text", text: `[Note from jade] ${text}`, origin: { by: "plugin", id: ctx.plugin }, trust: "trusted" };
        ctx.session.send({ kind: "message", content: [pending] }).catch(() => {});
      });
    },
  });
}

// 带语义样式的文字（jade-api 的 Text）：怎么画由前端决定
const bold = (text: string): Span => ({ text, style: "bold" });
const args = (input: unknown) => (input !== null && typeof input === "object" ? input : {}) as Record<string, unknown>;
const list = (input: unknown) => (Array.isArray(args(input).todos) ? (args(input).todos as Todo[]) : []);

// 这一轮跑的时候完整的清单在输入框上方（ctx.panel），对话里每次更新只占一行，展开（ctrl+o、点击）看当时的完整清单。
// 前端没有那个位置时，对话里的一行照样能展开
export const todoRenderer: ToolRenderer = {
  tool: "todo_write",
  summary: (input) => progressLine(list(input)),
  call: (input) => [bold("Todos"), " ", progressLine(list(input))],
  details: (input) => renderTodos(list(input)),
  // 清单就是参数，结果不再显示（出错时照常显示）；桌面版的卡片里是清单的表格
  result: ({ isError, input }) => (isError ? undefined : { line: null, card: [todoTable(list(input))] }),
};

const STATUS: Record<TodoStatus, Span> = { pending: { text: "pending", style: "dim" }, in_progress: { text: "in progress", style: "accent" }, completed: { text: "done", style: "ok" } };

/** 桌面版卡片里的清单 */
export function todoTable(todos: Todo[]): CardBlock {
  return { type: "table", columns: ["Status", "Todo"], rows: todos.map((t) => [STATUS[t?.status] ?? STATUS.pending, String(t?.content ?? "")]) };
}

/** 输入框上方的一块：还有没做完的项时显示，全部做完或清空时去掉（一轮结束时也去掉） */
export function todoPanel(todos: Todo[]): Text | undefined {
  if (todos.every((t) => t?.status === "completed")) return undefined;
  const p = progressOf(todos);
  return [bold("Todos"), ` ${p.done}/${p.total}\n${renderTodos(todos).replace(/^/gm, "  ")}`];
}

export default definePlugin({
  process(ctx) {
    ctx.service<Renderers>("renderers@1")?.tool(todoRenderer);
  },
  session(ctx) {
    ctx.kernel.tool(todoTool((todos) => ctx.panel?.(todoPanel(todos))));
    for (const h of todoReminder(ctx.plugin)) ctx.kernel.hook(h);
    // 清单只在这一轮跑的时候显示：模型做完常常不再把最后一项标完成，留着就一直挡在输入框上方。
    // 一轮结束就收起，完整清单在对话里那一行展开看
    // 用事件，不用 afterTurn：它只执行一次，在这里登记的会话一打开就用掉了
    if (ctx.panel) {
      ctx.kernel.hook({
        kind: "observe",
        point: "event",
        fn: (e: LogEvent) => {
          if (e.type === "turn.ended") ctx.panel?.(undefined);
        },
      });
    }
    if (ctx.session.parent === undefined && ctx.config.finishReminder !== false) finishReminder(ctx);
  },
});
