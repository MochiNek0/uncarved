// 试运行用的前端（见 ../../try.ts）：jade --try-plugin 时由它接管。按 $JADE_HOME/try.json 里的步骤逐个执行，
// 把看到的写进 $JADE_HOME/result.json：不用 stdout，插件可能往那里打印东西。
// 工具调用经过真的会话（审批、hook 都在），不是直接调 execute。

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Block, LogEvent, RuntimeNotice } from "uncarved";
import type { Frontend, Jade, ProcessContext, Session, Text, UI } from "@uncarved/jade-api";
import type { Commands } from "../../../commands/types.ts";
import type { Shared } from "../model/index.ts";

export type Step =
  | { tool: string; input?: unknown }
  | { command: string }
  | { message: string }
  | { service: string; method: string; args?: unknown[] };

export interface Job {
  /** 要试的插件 */
  id: string;
  steps: Step[];
  /** 依次回答插件问用户的问题 */
  answers: string[];
  stepMs: number;
}

export interface StepResult {
  ok: boolean;
  text: string;
  /** 这一步期间的提示、插件自己的事件 */
  notes: string[];
}

export interface Report {
  state: string;
  reason?: string;
  /** 因为它而没有加载的别的插件 */
  affected: string[];
  commands: string[];
  services: string[];
  /** 会话里的全部工具名 */
  tools: string[];
  /** 它往系统提示词里加的段落 */
  prompt: string[];
  status?: string;
  panel?: string;
  /** 步骤之外的提示 */
  notes: string[];
  steps: StepResult[];
}

const plain = (t: Text | undefined): string => {
  if (t === undefined || t === null) return "";
  if (typeof t === "string") return stripVTControlCharacters(t);
  if (Array.isArray(t)) return (t as readonly Text[]).map(plain).join("");
  return stripVTControlCharacters(String((t as { text?: unknown }).text ?? ""));
};
/** 经过膜的错误包着插件的名字，原因在 cause 里 */
const errorText = (e: unknown) => {
  const c = e instanceof Error && e.name === "PluginError" && e.cause instanceof Error ? e.cause : e;
  return c instanceof Error ? c.message : String(c);
};
const blocksText = (content: readonly Block[]) => content.map((b) => (b.kind === "text" ? b.text : `[${b.kind}]`)).join("\n");
const json = (v: unknown) => (typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? "undefined"));

export default {
  process(ctx: ProcessContext) {
    let notes: string[] = [];
    let answers: string[] = [];
    let status: string | undefined;
    let panel: string | undefined;
    let id = "";
    const note = (text: string) => void notes.push(text);
    const ui: UI = {
      interactive: true,
      notify: (message, level = "info") => note(`notify (${level}): ${plain(message)}`),
      async select(request) {
        const a = answers.shift();
        const hit = request.options.find((o) => o.value === a || plain(o.label) === a);
        note(`asked: ${plain(request.title)} [${request.options.map((o) => plain(o.label)).join(" | ")}] → ${hit ? plain(hit.label) : a === undefined ? "dismissed (no answer given)" : `dismissed (no option is called ${JSON.stringify(a)})`}`);
        return hit?.value;
      },
      async input(request) {
        const a = answers.shift();
        note(`asked: ${plain(request.title)} → ${a ?? "dismissed (no answer given)"}`);
        return a;
      },
      session: ({ plugin }) => ({
        status: (s) => void (plugin === id && (status = s === undefined ? undefined : typeof s === "string" ? plain(s) : s.text)),
        panel: (t) => void (plugin === id && (panel = t === undefined ? undefined : plain(t))),
        dispose() {},
      }),
    };
    ctx.provide("ui@1", ui);

    const frontend: Frontend = {
      async run({ sessions, signal }) {
        const job = JSON.parse(await readFile(path.join(ctx.home, "try.json"), "utf8")) as Job;
        id = job.id;
        answers = [...job.answers];
        const jade = ctx.require<Jade>("jade@1");
        const commands = ctx.service<Commands>("commands@1");
        const shared: Shared = ((globalThis as { __jadeTry?: Shared }).__jadeTry ??= { tools: [], n: 0 });
        const report: Report = { state: "missing", affected: [], commands: [], services: [], tools: [], prompt: [], notes: [], steps: [] };
        const look = () => {
          const all = jade.plugins();
          const me = all.find((p) => p.id === id && p.layer === "user") ?? all.find((p) => p.layer === "user" && p.state === "broken");
          report.state = me?.state ?? "missing";
          if (me?.reason) report.reason = me.reason;
          report.affected = all.filter((p) => p !== me && p.state !== "active" && p.reason?.includes(id)).map((p) => `${p.id}: ${p.reason}`);
          report.services = jade.services().filter((s) => s.provider === id).map((s) => s.service);
        };
        /** 每做完一点就写一次：插件把进程弄崩了，前面的结果还在 */
        const save = () => writeFile(path.join(ctx.home, "result.json"), JSON.stringify(report));
        look();
        await save();
        if (report.state !== "active") return 0;

        let session: Session;
        const events: LogEvent[] = [];
        try {
          session = await sessions.open();
        } catch (e) {
          look();
          report.notes = [...notes, `opening a session failed: ${errorText(e)}`];
          await save();
          return 0;
        }
        session.subscribe((n: RuntimeNotice) => {
          if (n.type !== "event") return;
          const e = n.event as LogEvent;
          events.push(e);
          if (e.type.startsWith(`${id}/`)) note(`event ${e.type}: ${JSON.stringify(e.data)}`);
          if (e.type === "derived.recorded") {
            const { key, value } = e.data as { key: string; value: unknown };
            if (key === "jade/core/system" && Array.isArray(value)) report.prompt = (value as { plugin: string; text: string }[]).filter((s) => s.plugin === id).map((s) => s.text);
          }
        });
        const say = async (text: string) => {
          events.length = 0;
          await session.send({ kind: "message", content: [{ kind: "text", text, origin: { by: "user" }, trust: "trusted" }] });
          await session.idle();
          const ended = events.findLast((e) => e.type === "turn.ended")?.data as { reason: string; error?: string } | undefined;
          return ended?.error ? { ok: false, text: `the turn failed: ${ended.error}` } : { ok: true, text: "the turn ended normally" };
        };
        // 先空跑一轮：系统提示词、工具表到第一次请求才有；还没做任何事就会坏的 hook 也在这里露出来
        const first = await say("hello").catch((e: unknown) => ({ ok: false, text: errorText(e) }));
        if (!first.ok) note(`a plain message without tool calls already fails: ${first.text}`);
        report.tools = shared.tools;
        report.commands = (commands?.list() ?? []).filter((c) => c.plugin === id).map((c) => `/${c.name}${c.args ? ` ${c.args}` : ""}`);
        report.notes = notes;
        await save();

        const step = async (s: Step, stop: AbortSignal): Promise<{ ok: boolean; text: string }> => {
          if ("tool" in s) {
            const call = { name: s.tool, input: s.input ?? {} };
            shared.call = call;
            const turn = await say(`(try_plugin calls ${s.tool})`);
            // 这一步超时之后才回来时，放着的已经是下一步的
            if (shared.call === call) delete shared.call;
            const decided = events.findLast((e) => e.type === "tool.decided")?.data as { decision: string; reason?: string; input: unknown } | undefined;
            if (decided?.decision === "deny") return { ok: false, text: `denied: ${decided.reason ?? "no reason given"}` };
            const done = events.findLast((e) => e.type === "tool.completed")?.data as { isError: boolean; content: Block[] } | undefined;
            if (!done) return { ok: false, text: turn.ok ? "the tool was not run" : turn.text };
            // 核心会把路径里的斜杠换成系统的写法，这不算 hook 改的
            const same = (v: unknown) => JSON.stringify(v).replaceAll("\\\\", "/");
            const changed = decided && same(decided.input) !== same(s.input ?? {}) ? `(a hook changed the input to ${JSON.stringify(decided.input)})\n` : "";
            return { ok: !done.isError && turn.ok, text: `${changed}${blocksText(done.content)}${turn.ok ? "" : `\n${turn.text}`}` };
          }
          if ("message" in s) return say(s.message);
          if ("service" in s) {
            if (!jade.call) return { ok: false, text: "this jade cannot call services" };
            return { ok: true, text: json(await jade.call(id, s.service, s.method, s.args ?? [])) };
          }
          const m = /^\/?(\S+)\s*([\s\S]*)$/.exec(s.command);
          const entry = m ? commands?.get(m[1]!) : undefined;
          if (!entry) return { ok: false, text: `there is no command ${s.command}` };
          const printed: string[] = [];
          const out = await entry.command.run(m![2]!, { signal: stop, ui, sessions, print: (t) => void printed.push(plain(t)) });
          if (out && typeof out === "object" && "prompt" in out) printed.push(`(sends this to the model) ${out.prompt}`);
          else if (out) printed.push(plain(out as Text));
          return { ok: true, text: printed.join("\n") || "(the command printed nothing)" };
        };
        for (const s of job.steps) {
          notes = [];
          let timer: ReturnType<typeof setTimeout> | undefined;
          const ac = new AbortController();
          const late = new Promise<{ ok: boolean; text: string }>((r) => {
            timer = setTimeout(() => {
              const why = new Error("try_plugin timed out");
              ac.abort(why);
              session.abort(why);
              r({ ok: false, text: `did not finish within ${job.stepMs / 1000}s` });
            }, job.stepMs);
          });
          const work = step(s, AbortSignal.any([signal, ac.signal])).catch((e: unknown) => ({ ok: false, text: errorText(e) }));
          const r = await Promise.race([work, late]);
          clearTimeout(timer);
          // 中止了的先停下来再做下一步，免得它的结果算到下一步头上；不听中止的不一直等
          if (ac.signal.aborted) await Promise.race([work, new Promise((r) => setTimeout(r, 2000))]);
          report.steps.push({ ...r, notes });
          look();
          if (status !== undefined) report.status = status;
          if (panel !== undefined) report.panel = panel;
          await save();
        }
        if (status !== undefined) report.status = status;
        if (panel !== undefined) report.panel = panel;
        await save();
        return 0;
      },
    };
    ctx.provide("frontend@1", frontend);
  },
};
