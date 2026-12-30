// jade/prompts：在 context.build 里生成系统提示词。其他插件经 prompts@1 往里加段落。
// 也负责内核不写的、给模型看的说明：内容为空的错误工具结果在投影里补一句原因（results.ts）；
// 其他插件经 prompts@1 的 note 给模型留一句说明（notes.ts）。

import os from "node:os";
import path from "node:path";
import type { ContentSource, LogEvent, SystemSegment } from "uncarved";
import { definePlugin, type UI } from "@uncarved/jade-api";
import type { Models } from "../models/types.ts";
import type { PromptInstructions, Prompts } from "./types.ts";
import { Notes } from "./notes.ts";
import { allInstructions, environment, mainPrompt, plainEnvironment, realPath, type Instructions } from "./prompts.ts";
import { explainEmptyResults, whyEmpty, type Reasons, type Why } from "./results.ts";

interface Section {
  plugin: string;
  text: string;
  stable: boolean;
  trusted: boolean;
  /** 请求里有其中一个工具时才放 */
  tools?: readonly string[];
  /** 在会话里加的：只进这个会话的系统提示词。process() 里加的没有，进所有会话的 */
  session?: string;
}

const ID = "jade/prompts";

/**
 * 其他插件加的段落。模块每个进程只加载一次，进程级和会话级共用；会话里加的段落带着会话 id，只进那个会话的提示词。
 * 不能全给：段落里可能有这个会话自己的东西（jade/scratch 的临时目录），子 Agent 的段落会出现在主会话和别的子 Agent 的
 * 提示词里，它结束时又被去掉，正在跑的兄弟子 Agent 下一次请求的提示缓存从系统提示词起全部失效
 */
const sections: Section[] = [];
/** 打开着的会话 → 它读到的指令文件（prompts@1.instructions） */
const loaded = new Map<string, PromptInstructions[]>();
/** 会话 → 代替主体的提示词（prompts@1.base） */
const bases = new Map<string, { plugin: string; text: string; project: boolean }>();
/** 其他插件留给模型的说明 */
const notes = new Notes();
/**
 * 打开着的会话 → 它的环境信息和指令文件。子会话（子 Agent）沿用父会话的：同一个进程、同一个目录，
 * 不再跑一遍 git status、读一遍指令文件（开子 Agent 的大部分时间花在这里）；环境信息本来就写的是"会话开始时"
 */
const gathered = new Map<string, Promise<[string, Instructions[]]>>();

function segment(text: string, trust: SystemSegment["trust"] = "trusted", stability: SystemSegment["stability"] = "stable", by = ID, source?: ContentSource): SystemSegment {
  return { text, stability, origin: { by: "plugin", id: by, ...(source ? { source } : {}) }, trust };
}

/** 工作目录里的显示成相对路径，外面的显示绝对路径 */
function display(cwd: string, full: string): string {
  const rel = path.relative(cwd, full);
  const shown = rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : full;
  return shown.split(path.sep).join("/");
}

export default definePlugin({
  process(ctx) {
    ctx.provide("prompts@1", (caller): Prompts => ({
      add({ text, stable = true, untrusted = false, tools }) {
        if (typeof text !== "string" || !text) throw new Error("prompts.add: text must be a non-empty string");
        if (tools !== undefined && !Array.isArray(tools)) throw new Error("prompts.add: tools must be a list of tool names");
        const s: Section = {
          plugin: caller.plugin,
          text,
          stable,
          trusted: caller.layer !== "project" && untrusted !== true,
          ...(tools ? { tools } : {}),
          ...(caller.session !== undefined ? { session: caller.session } : {}),
        };
        sections.push(s);
        const remove = () => {
          const i = sections.indexOf(s);
          if (i !== -1) sections.splice(i, 1);
        };
        caller.onDispose(remove);
        return remove;
      },
      note(session, text) {
        if (typeof session !== "string" || !session) throw new Error("prompts.note: session must be a session id");
        if (typeof text !== "string" || !text) throw new Error("prompts.note: text must be a non-empty string");
        notes.add(session, { plugin: caller.plugin, text, trusted: caller.layer !== "project" });
      },
      base(session, { text, project = true }) {
        if (caller.layer === "project") throw new Error("prompts.base: plugins that come with the repository cannot replace the prompt");
        if (typeof session !== "string" || !session) throw new Error("prompts.base: session must be a session id");
        if (typeof text !== "string" || !text) throw new Error("prompts.base: text must be a non-empty string");
        const b = { plugin: caller.plugin, text, project };
        bases.set(session, b);
        const remove = () => {
          if (bases.get(session) === b) bases.delete(session);
        };
        caller.onDispose(remove);
        return remove;
      },
      instructions: (session) => (loaded.get(session) ?? []).map((i) => ({ ...i, source: { ...i.source } })),
    }));
  },

  async session(ctx) {
    const models = ctx.service<Models>("models@1");
    const parent = ctx.session.parent?.sessionId;
    const mine =
      (parent !== undefined ? gathered.get(parent) : undefined) ??
      Promise.all([environment(ctx.cwd), allInstructions(ctx.home, ctx.cwd, ctx.config.claudeInstructions === false ? null : os.homedir())]);
    gathered.set(ctx.session.id, mine);
    await ctx.effect(() => () => void gathered.delete(ctx.session.id));
    const [env, instructions] = await mine;
    loaded.set(ctx.session.id, instructions.map(({ text, trust, source }) => ({ text, trust, source })));
    await ctx.effect(() => () => void loaded.delete(ctx.session.id));
    const given = (list: Instructions[]) => list.map((i) => segment(i.text, i.trust, "stable", ID, i.source));
    const fixed = [segment(env), ...given(instructions)];
    // 不带项目信息的会话（prompts@1.base 的 project: false）
    const plain = [segment(plainEnvironment(ctx.cwd).join("\n")), ...given(instructions.filter((i) => i.source.layer !== "project"))];
    // 子会话（子 Agent）：角色由开它的插件给（SpawnOptions.system），这里只给环境信息、指令文件和其他插件的段落；也不再告诉用户一遍
    const child = ctx.session.parent !== undefined;
    // 告诉用户读了哪些指令文件，否则看不出它们生效了
    if (instructions.length > 0 && !child) ctx.service<UI>("ui@1")?.notify(`loaded instructions: ${instructions.map((i) => display(realPath(ctx.cwd), i.file)).join(", ")}`);

    // 内容为空的错误工具结果补上说明（results.ts）。原因记在 derived 里；同一批里可能有几个，
    // observe 并发执行、拿到的 derived 快照可能是旧的，所以在这里累积，每次记完整的一份。
    // 运行时不等 observe：紧接着的模型调用投影时记录可能还没落盘，所以投影也看这份累积的。
    // observe 在事件写入时就（以微任务）开始执行，早于之后的投影；下一轮之前记录一定已落盘，恢复会话时从 derived 读，
    // 所以投影只取决于日志，每次相同
    const reasonsKey = `${ID}/empty-results`;
    let reasons: Record<string, Why> | undefined;
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: async (e: LogEvent, hook) => {
        const found = whyEmpty(e);
        if (!found) return;
        reasons ??= { ...((hook.derived[reasonsKey] as Reasons | undefined) ?? {}) };
        reasons[found.toolUseId] = found.why;
        await hook.record(reasonsKey, { ...reasons });
      },
    });
    ctx.kernel.hook({
      kind: "transform",
      point: "context.project",
      // 出错时跳过（不补说明），不让这一轮失败
      optional: true,
      fn: (messages, hook) => explainEmptyResults(messages, { ...(hook.derived[reasonsKey] as Reasons | undefined), ...reasons }, ID),
    });

    ctx.kernel.hook(notes.hook(ctx.session.id, `${ID}/notes`));
    await ctx.effect(() => () => notes.drop(ctx.session.id));

    ctx.kernel.hook({
      kind: "transform",
      point: "context.build",
      fn: (req) => {
        const base = child ? undefined : bases.get(ctx.session.id);
        const main = child ? [] : [base ? segment(base.text, "trusted", "stable", base.plugin) : segment(mainPrompt(new Set(req.tools.map((t) => t.name))))];
        // 子会话可能用的是另一个模型（task、computer 的 model 配置）：按它自己的说，查不到时不说，免得说错
        const model = ctx.session.model ? models?.describe?.(ctx.session.model) : models?.current(ctx.session.id);
        // 说成"配置的模型"：服务商的别名、路由背后实际回复的可能是别的模型
        const modelLine = model?.model
          ? [segment(`Jade is configured to use the model "${model.model}" via ${model.via}. If the user asks which model you are, answer with this rather than guessing from your training.`)]
          : [];
        // 进程级的段落和这个会话自己加的；同一个插件的同一段只放一次
        const has = new Set(req.tools.map((t) => t.name));
        const once = new Set<string>();
        const unique = sections.filter((s) => {
          if (s.session !== undefined && s.session !== ctx.session.id) return false;
          if (s.tools && !s.tools.some((t) => has.has(t))) return false;
          const key = `${s.plugin}\u0000${s.trusted}\u0000${s.text}`;
          if (once.has(key)) return false;
          once.add(key);
          return true;
        });
        const extra = [...unique.filter((s) => s.stable), ...unique.filter((s) => !s.stable)].map((s) =>
          segment(s.text, s.trusted ? "trusted" : "untrusted", s.stable ? "stable" : "volatile", s.plugin),
        );
        return { ...req, system: [...main, ...(base?.project === false ? plain : fixed), ...modelLine, ...extra, ...req.system] };
      },
    });
  },
});
