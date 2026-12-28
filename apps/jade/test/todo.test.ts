// jade/todo：todo_write 和它的显示。从旧 jade 的 todo 工具和 ui/renderers.ts 移植。

import { describe, expect, test } from "bun:test";
import type { Message, ToolContext } from "uncarved";
import todo, { latestTodos, renderTodos, STALE_AFTER, todoPanel, todoRenderer, todoTool } from "../plugins/todo/index.ts";
import { msg, resultText, say, scripted, turn, use } from "./scripted-host.ts";

/** 只测别的行为时关掉一轮结束时的提醒（它会再发一轮） */
const NO_FINISH = { "jade/todo": { finishReminder: false } };

const ctx: ToolContext = { sessionId: "s", toolUseId: "t", signal: new AbortController().signal, parent: { sessionId: "s", eventId: "e" }, progress: () => {} };
// 插件给的是带样式的文字（Text）：只比文字
import { plain } from "../plugins/tui/screen.ts";

describe("todo_write", () => {
  test("replaces the list and warns about more than one item in progress", async () => {
    const todos = [
      { content: "read", status: "completed" },
      { content: "edit", status: "in_progress" },
      { content: "test", status: "in_progress" },
      { content: "ship", status: "pending" },
    ];
    const r = await todoTool().execute({ todos }, ctx);
    expect(r.content).toBe("Todo list updated:\n[x] read\n[~] edit\n[~] test\n[ ] ship\nNote: keep only one item in_progress at a time.");
    expect(renderTodos([])).toBe("(empty)");
    expect(todoTool().effect).toBe("read");
    // 和同一批的读并发，不把它们拖成串行
    expect(todoTool().concurrency).toBe("safe");
  });

  test("latestTodos finds the last list in the history", () => {
    const call = (todos: unknown): Message => ({ role: "assistant", content: [{ kind: "tool_use", id: "x", name: "todo_write", input: { todos }, origin: { by: "model", provider: "p", model: "m" }, trust: "trusted" }] });
    expect(latestTodos([call([{ content: "a", status: "pending" }]), call([{ content: "b", status: "completed" }])])).toEqual([{ content: "b", status: "completed" }]);
    expect(latestTodos([])).toBeUndefined();
  });

  test("each update is one line in the transcript, the full list folded under it; a successful result is hidden", () => {
    const input = { todos: [{ content: "read", status: "completed" }, { content: "edit  the\nfile", status: "in_progress" }, { content: "test", status: "pending" }] };
    expect(todoRenderer.summary!(input)).toBe("1/3 · now: edit the file");
    expect(plain(todoRenderer.call!(input)!)).toBe("Todos 1/3 · now: edit the file");
    expect(todoRenderer.details!(input)).toBe("[x] read\n[~] edit  the\nfile\n[ ] test");
    // 结果行不显示（line 是 null）；桌面版的卡片里是清单的表格
    expect(todoRenderer.result!({ toolUseId: "t", input, text: "ok", isError: false })).toEqual({
      line: null,
      card: [
        {
          type: "table",
          columns: ["Status", "Todo"],
          rows: [
            [{ text: "done", style: "ok" }, "read"],
            [{ text: "in progress", style: "accent" }, "edit  the\nfile"],
            [{ text: "pending", style: "dim" }, "test"],
          ],
        },
      ],
    });
    expect(todoRenderer.result!({ toolUseId: "t", input, text: "bad", isError: true })).toBeUndefined();
    expect(todoRenderer.summary!(null)).toBe("0/0");
  });

  test("the panel above the input shows the list until everything is done", () => {
    expect(plain(todoPanel([{ content: "read", status: "completed" }, { content: "edit", status: "in_progress" }])!)).toBe("Todos 1/2\n  [x] read\n  [~] edit");
    expect(todoPanel([{ content: "read", status: "completed" }])).toBeUndefined();
    expect(todoPanel([])).toBeUndefined();
  });

  test("a successful call updates the panel; a bad one leaves it alone", async () => {
    const seen: unknown[] = [];
    const tool = todoTool((t) => seen.push(t));
    await tool.execute({ todos: [{ content: "one", status: "pending" }] }, ctx);
    await tool.execute({ todos: "nope" }, ctx);
    expect(seen).toEqual([[{ content: "one", status: "pending" }]]);
  });

  test("the panel is put away at the end of every turn", () => {
    const panels: unknown[] = [];
    const hooks: { point: string; fn: (e: unknown) => unknown }[] = [];
    void todo.session!({
      plugin: "jade/todo",
      config: { finishReminder: false },
      session: { id: "s", afterTurn: () => {} },
      kernel: { tool: () => {}, hook: (h: (typeof hooks)[number]) => void hooks.push(h) },
      panel: (t: unknown) => panels.push(t),
    } as never);
    const emit = (type: string) => hooks.filter((h) => h.point === "event").forEach((h) => h.fn({ type, data: {} }));
    emit("tool.completed");
    expect(panels).toEqual([]);
    emit("turn.ended");
    emit("turn.ended");
    expect(panels).toEqual([undefined, undefined]);
  });

  test("runs in a session without asking", async () => {
    const todos = [{ content: "one", status: "pending" }];
    const { host, requests } = await scripted([use(["u1", "todo_write", { todos }]), say("done")], { config: NO_FINISH });
    try {
      const s = await host.sessions.open();
      await turn(s, msg("plan it"));
      expect(requests[0]!.tools.map((t) => t.name)).toContain("todo_write");
      expect(resultText(requests[1]!.messages.at(-1)!.content[0])).toBe("Todo list updated:\n[ ] one");
    } finally {
      await host.close();
    }
  });

  describe("reminds the model when the list goes stale", () => {
    const read = (i: number) => use([`r${i}`, "read_file", { path: `missing-${i}.txt` }]);
    const reads = (from: number, n: number) => Array.from({ length: n }, (_, k) => read(from + k));
    const noted = (m: Message | undefined) => (m?.content ?? []).some((b) => resultText(b).includes("Your todo list has not changed"));

    test("after STALE_AFTER responses without todo_write, once, then counting again", async () => {
      const todos = [{ content: "one", status: "in_progress" }, { content: "two", status: "pending" }];
      // 第 1 次回复写清单，之后都是读文件
      const { host, requests } = await scripted([use(["u1", "todo_write", { todos }]), ...reads(2, STALE_AFTER * 2), say("done")]);
      try {
        const s = await host.sessions.open();
        await turn(s, msg("plan it"));
        const hits = requests.map((r, i) => (noted(r.messages.at(-1)) ? i : -1)).filter((i) => i >= 0);
        // 第 1+STALE_AFTER 次回复的结果里提醒，再过 STALE_AFTER 次回复再提醒一次
        expect(hits).toEqual([STALE_AFTER + 1, STALE_AFTER * 2 + 1]);
      } finally {
        await host.close();
      }
    });

    test("not when everything is done, and updating the list starts the count over", async () => {
      const done = [{ content: "one", status: "completed" }];
      const open = [{ content: "one", status: "in_progress" }];
      const half = STALE_AFTER / 2;
      const { host, requests } = await scripted([
        use(["u1", "todo_write", { todos: done }]),
        ...reads(2, STALE_AFTER + 1),
        use(["u2", "todo_write", { todos: open }]),
        ...reads(100, half),
        use(["u3", "todo_write", { todos: open }]),
        ...reads(200, STALE_AFTER - 1),
        say("done"),
      ]);
      try {
        const s = await host.sessions.open();
        await turn(s, msg("plan it"));
        expect(requests.some((r) => noted(r.messages.at(-1)))).toBe(false);
      } finally {
        await host.close();
      }
    });

    test("a list from an earlier turn does not count", async () => {
      const todos = [{ content: "one", status: "in_progress" }];
      const { host, requests } = await scripted([use(["u1", "todo_write", { todos }]), say("stopping"), ...reads(2, STALE_AFTER + 1), say("done")], { config: NO_FINISH });
      try {
        const s = await host.sessions.open();
        await turn(s, msg("plan it"));
        await turn(s, msg("something else"));
        expect(requests.some((r) => noted(r.messages.at(-1)))).toBe(false);
      } finally {
        await host.close();
      }
    });
  });

  describe("asks once when a turn ends with the list not done", () => {
    const left = [
      { content: "write the parser", status: "completed" },
      { content: "run the tests", status: "in_progress" },
    ];
    const done = left.map((t) => ({ ...t, status: "completed" }));
    const isNote = (m: Message | undefined) => m?.role === "user" && m.content.some((b) => b.kind === "text" && b.text.startsWith("[Note from jade] Your turn ended"));

    test("the model gets a note naming what is left, once per user message", async () => {
      // 第二轮（说明）里模型还是不标完成：不再追问
      const { host, requests } = await scripted([use(["u1", "todo_write", { todos: left }]), say("here you go"), say("all done"), say("ok")]);
      try {
        const s = await host.sessions.open();
        await turn(s, msg("do it"));
        expect(requests.length).toBe(3);
        const note = requests[2]!.messages.at(-1)!;
        expect(isNote(note)).toBe(true);
        const text = note.content.map((b) => (b.kind === "text" ? b.text : "")).join("");
        expect(text).toContain("[~] run the tests");
        expect(text).not.toContain("write the parser");
        // 下一条用户消息、没有写清单：不提醒
        await turn(s, msg("thanks"));
        expect(requests.length).toBe(4);
        expect(isNote(requests[3]!.messages.at(-1))).toBe(false);
      } finally {
        await host.close();
      }
    });

    test("no note when the list ends done, when it came from an earlier turn, or when turned off", async () => {
      const a = await scripted([use(["u1", "todo_write", { todos: left }]), use(["u2", "todo_write", { todos: done }]), say("finished")]);
      try {
        const s = await a.host.sessions.open();
        await turn(s, msg("do it"));
        expect(a.requests.length).toBe(3);
      } finally {
        await a.host.close();
      }
      const b = await scripted([use(["u1", "todo_write", { todos: left }]), say("stop")], { config: NO_FINISH });
      try {
        const s = await b.host.sessions.open();
        await turn(s, msg("do it"));
        expect(b.requests.length).toBe(2);
      } finally {
        await b.host.close();
      }
    });

    test("no note under a frontend that cannot ask (jade -p): the last reply is the result", async () => {
      const { host, requests } = await scripted([use(["u1", "todo_write", { todos: left }]), say("the answer")], { flags: ["-p"] });
      try {
        const s = await host.sessions.open();
        await turn(s, msg("do it"));
        expect(requests.length).toBe(2);
      } finally {
        await host.close();
      }
    });

    test("a failed todo_write does not count", async () => {
      const { host, requests } = await scripted([use(["u1", "todo_write", { todos: "nope" }]), say("done")]);
      try {
        const s = await host.sessions.open();
        await turn(s, msg("do it"));
        expect(requests.length).toBe(2);
      } finally {
        await host.close();
      }
    });
  });
});
