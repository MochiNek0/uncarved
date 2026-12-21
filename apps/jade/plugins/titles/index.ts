// jade/titles：会话的第一轮结束后让模型起一个短标题，经 sessions@1.rename 的 by: "model" 记进会话索引，
// /resume 和桌面版的侧栏用它代替第一条消息的开头。用户起过名字（/rename、侧栏改名）的不起，起了也盖不过用户的。默认关着（enabled）。
//
// 模型经 models@1：配置 model 是 /model 保存过的模型名或当前服务上的模型名，不设时用会话的模型。
// 桌面版设置里的"插件"页开关、选模型，记在 $JADE_HOME/state/titles.json，盖过 config.json 里的 enabled 和 model。
// 起名在后台进行；用掉的 token 记成 titled 事件（usage 合计、byModel 按起名的模型），jade/cost 和方块图按那个模型的单价算钱。
// 事件只能在 hook 里写：下一轮结束或会话离开时写上；会话离开之前进程就退出了的，这次的用量不记。
// 和 jade/sessions 分开：它若要 models@1，jade/models → ui@1（前端提供）→ sessions@1 成环，激活顺序会变，
// 用户自己的同名命令（$JADE_HOME/commands/clear.md）就会抢在 /clear 前面登记。

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Message, ModelRequest, Usage } from "uncarved";
import { definePlugin } from "@uncarved/jade-api";
import type { Models } from "../models/types.ts";
import type { SessionIndex } from "../sessions/types.ts";
import type { Settings as PluginSettings } from "../settings/types.ts";

export const SYSTEM = [
  "You write a short title for a conversation between a user and an AI assistant. It names the conversation in a list of past sessions.",
  "Rules:",
  '- Say what the user wanted to get done, as a short noun phrase or instruction (e.g. "Fix login redirect loop", "Session titles in the sidebar", "修复登录跳转").',
  "- Write in the language the user writes in. If the user writes Chinese, answer in Chinese.",
  "- At most 8 words, or 16 CJK characters.",
  '- No quotes, no final period, no Markdown, no prefix like "Title:".',
  "Output only the title, on one line.",
].join("\n");

/** 给起名的模型看的对话（字符）：从开头取，标题说的是这个会话一开始要做什么 */
const CONTEXT_CHARS = 4000;
/** 每条消息最多这么多字 */
const MESSAGE_CHARS = 1500;
/** 标题最多这么多字（同 jade/sessions 存名字的上限） */
const TITLE_CHARS = 80;
/** 起一次名的时限 */
const TIMEOUT_MS = 60_000;

/** 对话的开头整理成给起名的模型看的文字：用户消息只取用户自己打的字，回复只取文字；相邻同一方的合并。用户还没说过话时 undefined */
export function frame(messages: readonly Message[]): string | undefined {
  const entries: { role: string; text: string }[] = [];
  for (const m of messages) {
    const text = m.content
      .flatMap((b) => (b.kind === "text" && b.text.trim() && (m.role === "assistant" || b.origin.by === "user") ? [b.text.trim()] : []))
      .join("\n");
    if (!text) continue;
    const last = entries.at(-1);
    if (last?.role === m.role) last.text += `\n${text}`;
    else entries.push({ role: m.role, text });
  }
  if (!entries.some((e) => e.role === "user")) return undefined;
  const lines: string[] = [];
  let used = 0;
  for (const e of entries) {
    const body = e.text.length > MESSAGE_CHARS ? `${e.text.slice(0, MESSAGE_CHARS)}\n…` : e.text;
    const line = `<${e.role}>\n${body}\n</${e.role}>`;
    if (lines.length > 0 && used + line.length > CONTEXT_CHARS) break;
    lines.push(line);
    used += line.length;
  }
  return ["The conversation so far, oldest first:", "", lines.join("\n\n"), "", "Write the title."].join("\n");
}

const LEADING_LABEL = /^(?:title|标题)\s*[:：]\s*/i;
const WRAPPING = /^["'“”‘’`「『《*#\s]+|["'“”‘’`」』》*\s]+$/g;
const FINAL_PERIOD = /[.。]+$/;

/** 模型的回复整理成标题：第一行非空的，去掉 "Title:"、包着的引号和句末的句号，太长的截断；空的时候 undefined */
export function tidy(reply: string): string | undefined {
  const line = reply
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  const t = line.replace(LEADING_LABEL, "").replace(FINAL_PERIOD, "").replace(WRAPPING, "").replace(FINAL_PERIOD, "").replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  return t.length > TITLE_CHARS ? `${t.slice(0, TITLE_CHARS - 1)}…` : t;
}

/** 生效的设置：model 为 undefined 时用会话的模型 */
export interface Settings {
  enabled: boolean;
  model: string | undefined;
}

/** process() 里读好、设置页改的，session() 里每轮结束时读 */
let settings: Settings = { enabled: false, model: undefined };

/** state/titles.json 里设置页记下的设置；没有、读不了或格式不对的键不算 */
async function readState(file: string): Promise<Partial<Settings>> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as { enabled?: unknown; model?: unknown };
    return {
      ...(typeof data.enabled === "boolean" ? { enabled: data.enabled } : {}),
      // 空字符串表示用会话的模型
      ...(typeof data.model === "string" ? { model: data.model.trim() || undefined } : {}),
    };
  } catch {
    return {};
  }
}

async function writeState(file: string, s: Settings): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ enabled: s.enabled, model: s.model ?? "" }, null, 2)}\n`);
  await rename(tmp, file);
}

export default definePlugin({
  async process(ctx) {
    const file = path.join(ctx.home, "state", "titles.json");
    const raw = ctx.config.model;
    if (raw !== undefined && typeof raw !== "string") ctx.report(`model must be a model name, got ${JSON.stringify(raw)}; using the session's model`);
    settings = {
      enabled: ctx.config.enabled === true,
      model: typeof raw === "string" && raw.trim() ? raw.trim() : undefined,
      ...(await readState(file)),
    };
    const models = ctx.require<Models>("models@1");
    const update = async (next: Partial<Settings>) => {
      settings = { ...settings, ...next };
      await writeState(file, settings);
      return settings.enabled ? `New sessions are named by ${settings.model ? `the model ${settings.model}` : "the session's model"}.` : "Sessions are listed under the start of their first message.";
    };
    /** 能选的模型：/model 保存过的，加上当前服务提供的 */
    const choices = async () => {
      const [saved, listed] = await Promise.all([models.saved?.() ?? ([] as string[]), models.list().catch((): string[] => [])]);
      return { saved, names: [...new Set([...saved, ...listed])] };
    };

    // 桌面版设置里的"插件"页
    ctx.service<PluginSettings>("settings@1")?.register({
      title: "Session titles",
      description: "Sessions are listed under the start of their first message. A model can write a short title instead, after the first turn. A name you give a session yourself always stays.",
      async fields() {
        const { saved, names } = await choices();
        // 设过的模型不在列表里了（服务换了）：照样列出来，免得显示成别的
        const all = settings.model && !names.includes(settings.model) ? [settings.model, ...names] : names;
        return [
          { kind: "toggle", key: "enabled", label: "Let a model name new sessions", hint: "One more short model request per session.", value: settings.enabled },
          {
            kind: "choice",
            key: "model",
            label: "Model that names them",
            hint: "A small, fast model is enough.",
            value: settings.model ?? "",
            options: [{ label: "The session's model", value: "" }, ...all.map((m) => ({ label: m, value: m, ...(saved.includes(m) ? {} : { hint: "offered by the current service" }) }))],
          },
        ];
      },
      async set(key, value) {
        if (key === "enabled" && typeof value === "boolean") return update({ enabled: value });
        if (key === "model" && typeof value === "string") {
          const name = value.trim();
          if (name && models.saved && !(await choices()).names.includes(name)) throw new Error(`${name} is not a saved model or one the current service offers`);
          return update({ model: name || undefined });
        }
        throw new Error(`unknown setting ${key}`);
      },
    });
  },

  session(ctx) {
    // 子会话（子 Agent）不进会话索引
    if (ctx.session.parent) return;
    const models = ctx.require<Models>("models@1");
    const index = ctx.require<SessionIndex>("sessions@1");
    if (!index.rename) return;
    const id = ctx.session.id;
    /** 本进程里起过名（或者索引里已经有名字）：不再起 */
    let done = false;
    /** 正在起名 */
    let busy = false;
    /** 起名用掉的、还没记进日志的用量 */
    let owed: { title: string; usage: Usage; byModel: Record<string, Usage> } | undefined;
    const stop = new AbortController();
    ctx.signal.addEventListener("abort", () => stop.abort());

    async function name() {
      const listed = (await index.list(ctx.cwd)).find((x) => x.id === id);
      // 还没进索引（这一轮没有用户打的字，例如只有 /retry）：下一轮再看
      if (!listed) return;
      done = true;
      if (listed.titledBy) return;
      const text = frame(ctx.session.state().messages);
      if (!text) return;
      const model = settings.model;
      const origin = { by: "plugin" as const, id: ctx.plugin };
      const request: ModelRequest = {
        system: [{ text: SYSTEM, stability: "stable", origin, trust: "trusted" }],
        messages: [{ role: "user", content: [{ kind: "text", text, origin, trust: "trusted" }] }],
        tools: [],
      };
      let title: string | undefined;
      try {
        const res = await models.complete(request, {
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(TIMEOUT_MS)]),
          retries: 2,
          // 没指定模型时用这个会话的模型，不是新会话的默认
          ...(model ? { model } : { session: id }),
        });
        title = tidy(res.content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join(""));
        if (res.usage) owed = { title: title ?? "", usage: res.usage, byModel: { [res.model]: res.usage } };
      } catch (e) {
        // 会话关了不说；别的（配置不对、服务出错）说一声，否则开着却总是第一条消息，看不出为什么
        if (!stop.signal.aborted) ctx.report(`could not name the session (${model ? `model ${model}` : "the session's model"}): ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      // 等回复的时候用户起了名字：rename 不写模型的
      if (title && !stop.signal.aborted) await index.rename!(id, title, { by: "model" });
    }

    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: async (e, hook) => {
        if (owed && (e.type === "turn.ended" || e.type === "session.detached")) {
          const o = owed;
          owed = undefined;
          // usage 是合计，byModel 按起名的模型（usagesIn 据此按它的单价算钱）
          await hook.emit("titled", { title: o.title, usage: o.usage, byModel: o.byModel });
        }
        // 不 await：hook 有时限，起名在后台进行
        if (e.type === "turn.ended" && settings.enabled && !done && !busy) {
          busy = true;
          void name()
            .catch(() => {})
            .finally(() => (busy = false));
        }
      },
    });
  },
});
