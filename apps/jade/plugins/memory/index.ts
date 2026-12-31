// jade/memory：跨会话的记忆（见 memory.ts）。memory 工具给模型增删，/memory 给用户查看和管理，
// 会话开始时经 prompts@1 把记忆放进系统提示词（会话中途的改动下一个会话才进提示词，这样提示缓存不失效；
// 用户在 /memory 里改了，下一次请求时附一条说明告诉模型）。
// 顶层会话每 reviewEvery 个用户轮次（这期间模型自己没用过 memory 工具）在后台回顾一次（见 review.ts），改了什么经 ui@1 告诉用户；
// 回顾的用量在下一次请求模型前记进日志（jade/memory/reviewed），/cost 算得到。

import type { ModelRequest, ModelResponse, Usage } from "uncarved";
import { definePlugin, type UI } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import type { Models } from "../models/types.ts";
import type { Prompts } from "../prompts/types.ts";
import type { Renderers } from "../renderers/types.ts";
import { Memory, MEMORY_SCOPES, memoryTool, projectRoot, type MemoryScope } from "./memory.ts";
import { review } from "./review.ts";
import { clip, dim, error, ok as success } from "./style.ts";

const DEFAULT_REVIEW_EVERY = 10;

const args = (input: unknown) => (input ?? {}) as { action?: string; scope?: string; text?: string; old?: string };

export default definePlugin({
  process(ctx) {
    const memory = new Memory(ctx.home, projectRoot(ctx.cwd));

    ctx.service<Renderers>("renderers@1")?.tool({
      tool: "memory",
      summary: (input) => {
        const i = args(input);
        return `${i.action}${i.scope ? ` ${i.scope}` : ""}: ${clip(String(i.text ?? ""), 120)}`;
      },
      preview: (input) => {
        const i = args(input);
        if (i.action === "replace") return [error("- "), String(i.old ?? ""), "\n", success("+ "), String(i.text ?? "")];
        if (i.action === "search" || i.action === "confirm") return String(i.text ?? "");
        return [i.action === "remove" || i.action === "archive" ? error("- ") : success("+ "), String(i.text ?? "")];
      },
    });

    ctx.service<Commands>("commands@1")?.register({
      name: "memory",
      args: "[text]",
      description: "see, remove and restore what jade remembers across sessions, or remember text",
      instant: true,
      async run(input, { ui, sessions, signal }) {
        const note = (text: string) => {
          const id = sessions.current?.id;
          // 用到的时候再取：可选服务在 process() 开头不一定已经有了
          if (id) ctx.service<Prompts>("prompts@1")?.note(id, text);
        };
        let text = input.trim();
        if (!text) {
          const entries = (
            await Promise.all(
              [false, true].flatMap((archived) => MEMORY_SCOPES.map(async (scope) => (await memory.entries(scope, archived)).map((e) => ({ scope, archived, ...e })))),
            )
          ).flat();
          const label = (e: (typeof entries)[number]) => [e.scope, ...(e.archived ? ["archived"] : []), ...(e.date ? [e.date] : [])].join(", ");
          if (!ui.interactive) return entries.length ? entries.map((e) => `${label(e)}: ${e.text}`).join("\n") : "jade does not remember anything yet";
          const choice = await ui.select(
            {
              title: entries.length ? "Memory: choose an entry to remove or restore it, or add one" : "jade does not remember anything yet",
              detail: dim(`user (all projects): ${memory.files.user}\nproject: ${memory.files.project}`),
              options: [{ label: "Add a memory…", value: "add" }, ...entries.map((e, i) => ({ label: e.text, value: String(i), hint: label(e) }))],
            },
            signal,
          );
          if (!choice) return;
          if (choice !== "add") {
            const entry = entries[Number(choice)]!;
            if (entry.archived) {
              const what = await ui.select(
                {
                  title: `This ${entry.scope} memory is archived (not in the system prompt)`,
                  detail: entry.text,
                  options: [
                    { label: "Keep it archived", value: "no" },
                    { label: "Restore it", value: "restore" },
                    { label: "Remove it", value: "remove" },
                  ],
                },
                signal,
              );
              if (what === "remove") {
                await memory.remove(entry.scope, entry.text, true);
                return success(`Removed from the ${entry.scope} archive: ${entry.text}`);
              }
              if (what !== "restore") return;
              await memory.confirm(entry.scope, entry.text);
              note(`The user restored this ${entry.scope} memory from the archive; follow it from now on: ${entry.text}`);
              return success(`Restored to ${entry.scope} memory: ${entry.text}`);
            }
            const ok = await ui.select(
              {
                title: `Remove this ${entry.scope} memory?`,
                detail: entry.text,
                options: [
                  { label: "No", value: "no" },
                  { label: "Yes, remove it", value: "yes" },
                ],
              },
              signal,
            );
            if (ok !== "yes") return;
            await memory.remove(entry.scope, entry.text);
            note(`The user removed this ${entry.scope} memory, so stop following it: ${entry.text}`);
            return success(`Removed from ${entry.scope} memory: ${entry.text}`);
          }
          text = (await ui.input({ title: "What should jade remember?", placeholder: "e.g. Reply in Chinese; run tests with bun test" }, signal)) ?? "";
          if (!text.trim()) return;
        }
        const scope = ui.interactive
          ? await ui.select<MemoryScope>(
              {
                title: "Remember it for",
                options: [
                  { label: "All projects", value: "user", hint: "user memory" },
                  { label: "This project only", value: "project", hint: "project memory" },
                ],
              },
              signal,
            )
          : "user";
        if (!scope) return;
        const added = await memory.add(scope, text);
        if (added) note(`The user saved a ${scope} memory; follow it from now on: ${text.replace(/\s+/g, " ").trim()}`);
        return added ? success(`Saved to ${scope} memory.`) : dim(`The ${scope} memory already has this.`);
      },
    });
  },

  async session(ctx) {
    const memory = new Memory(ctx.home, projectRoot(ctx.cwd));
    ctx.kernel.tool(memoryTool(memory));
    const text = await memory.prompt();
    // 段落随会话作用域撤销
    if (text) ctx.service<Prompts>("prompts@1")?.add({ text });

    const raw = ctx.config.reviewEvery ?? DEFAULT_REVIEW_EVERY;
    const every = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_REVIEW_EVERY;
    if (every !== raw) ctx.report(`reviewEvery must be a whole number of turns (0 turns the review off), got ${JSON.stringify(raw)}; using ${every}`);
    const models = ctx.service<Models>("models@1");
    // 子会话（子 Agent）不回顾：它的对话是父会话派下来的任务
    if (!every || !models || ctx.session.parent) return;

    /** 上次回顾（或模型自己用 memory 工具）之后的用户轮次 */
    let turns = 0;
    /** 最后一次发出的请求和它的回复 */
    let last: { request: ModelRequest; response?: ModelResponse } | undefined;
    let running = false;
    /** 回顾用掉、还没记进日志的用量 */
    let unlogged: Usage | undefined;

    // 排在其他改请求的插件之后：回顾沿用的是真正发出的请求，才读得到它的缓存
    ctx.kernel.hook({
      kind: "transform",
      point: "model.before",
      order: 1000,
      fn: async (request, hook) => {
        last = { request };
        if (!unlogged) return;
        const usage = unlogged;
        unlogged = undefined;
        await hook.emit("reviewed", { usage });
      },
    });
    ctx.kernel.hook({
      kind: "observe",
      point: "model.after",
      fn: (response) => {
        if (last) last.response = response;
        if (response.content.some((b) => b.kind === "tool_use" && b.name === "memory")) turns = 0;
      },
    });
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: (e) => {
        if (e.type === "input.received" && (e.data as { kind?: string }).kind === "message") turns++;
        if (e.type !== "turn.ended" || (e.data as { reason?: string }).reason !== "end") return;
        if (turns < every || running || !last?.response) return;
        turns = 0;
        const { request, response } = last;
        running = true;
        // 沿用的请求是会话的模型发的（缓存、思考的签名都是它的），所以用会话的模型，不用默认的
        // afterTurn 等它跑完才处理排队的输入，所以不 await：回顾在后台跑，用户接着说话
        ctx.session.afterTurn(() => {
          void review({ memory, request, response, complete: (req, o) => models.complete(req, { ...o, session: ctx.session.id }), signal: ctx.signal, id: ctx.plugin })
            .then(({ changes, usage }) => {
              if (usage) unlogged = usage;
              if (changes.length) ctx.service<UI>("ui@1")?.notify(`jade updated its memory: ${changes.join("; ")}`);
            })
            .catch((err: unknown) => {
              if (!ctx.signal.aborted) ctx.service<UI>("ui@1")?.notify(`memory review failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
            })
            .finally(() => {
              running = false;
            });
        });
      },
    });
  },
});
