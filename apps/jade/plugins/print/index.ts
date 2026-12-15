// jade/print：jade -p "<prompt>" 跑一轮就退出。模型的回复写到 stdout，工具调用和提示写到 stderr。
// 不能向用户提问：ui@1 的 select 总是返回 undefined，要审批的调用由审批插件拒绝。

import { stripVTControlCharacters } from "node:util";
import type { Block, LogEvent, RuntimeNotice, Usage } from "uncarved";
import { definePlugin, type Frontend, type UI } from "@uncarved/jade-api";
import type { SessionIndex } from "@uncarved/jade-api/services";

const USAGE = `usage: jade -p <prompt> [--resume <session id> | --continue] [--json]
       echo <prompt> | jade -p
       cat <file> | jade -p - <prompt>

With "-", what comes in on stdin is added after the prompt (without a prompt, stdin is the prompt).

Runs one prompt and exits. The reply goes to stdout; tool calls and notices go to stderr.
-c, --continue continues the most recent session in this directory.
--json prints one JSON object on stdout instead of the reply as it is written:
  {"session", "result" (the final reply), "reason" (why the turn ended), "error"?, "usage"}
Exit code: 0 when the turn ends normally, 1 on an error, 130 when interrupted.
jade's own commands (plugins, update, --safe): jade help`;

/** -p 的 ui@1（导出给测试） */
export const ui: UI = {
  interactive: false,
  notify(message, level = "info") {
    // 输出常常被重定向、交给别的程序：插件和工具带来的颜色、控制序列都去掉
    process.stderr.write(`${level === "info" ? "" : `[${level}] `}${stripVTControlCharacters(String(message))}\n`);
  },
  select: async () => undefined,
  input: async () => undefined,
};

/** --continue 用：process() 里记下的工作目录和会话索引（jade/sessions 的 sessions@1，用到的时候取） */
let here: { cwd: string; index(): SessionIndex | undefined } | undefined;

const frontend: Frontend = {
  async run({ argv, sessions }) {
    const args = parse(argv);
    if (typeof args === "string") {
      process.stderr.write(`${args}\n\n${USAGE}\n`);
      return 2;
    }
    if (args.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    // 有 prompt 参数时只在写了 "-" 时读 stdin：脚本启动 jade -p 时 stdin 常是没人关的管道，默认去读会一直等下去
    const piped = args.stdin || (args.prompt === undefined && !process.stdin.isTTY) ? (await readStdin()).trim() : "";
    const prompt = [args.prompt, piped].filter(Boolean).join("\n\n");
    if (!prompt) {
      process.stderr.write(`no prompt given\n\n${USAGE}\n`);
      return 2;
    }

    if (args.cont) {
      const latest = (await here?.index()?.list(here.cwd))?.[0]?.id;
      if (!latest) {
        process.stderr.write("jade: there is no earlier session in this directory to continue\n");
        return 2;
      }
      args.resume = latest;
    }
    let session: Awaited<ReturnType<typeof sessions.open>>;
    try {
      session = await sessions.open(args.resume ? { resume: args.resume } : {});
    } catch (e) {
      // 例如 --resume 的会话不存在：只说原因，不带插件名的包装
      process.stderr.write(`jade: ${args.resume ? `could not resume ${args.resume}` : "could not start a session"}: ${errorText(e)}\n`);
      return args.resume ? 2 : 1;
    }
    let ended: { reason: string; error?: string } | undefined;
    let midLine = false;
    /** --json：回复不边写边打印，最后一次回复的正文和用量合计在结束时一起输出 */
    let result = "";
    const used: Required<Usage> = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    // 写到终端时（不是交给别的程序）去掉能操纵终端的序列：模型可能照着读到的网页、文件说出切换备用屏幕、写剪贴板的序列
    const safe = process.stdout.isTTY ? terminalFilter() : undefined;
    const out = (text: string) => {
      if (args.json) return;
      if (safe) text = safe.push(text);
      if (!text) return;
      process.stdout.write(text);
      midLine = !text.endsWith("\n");
    };
    /** 这次模型调用推送过文字增量；没推送的（不流式的服务），回复到了再一次写出 */
    let streamed = false;
    const unsubscribe = session.subscribe((n: RuntimeNotice) => {
      if (n.type === "delta" && n.delta.kind === "text") {
        streamed = true;
        out(n.delta.text);
      }
      if (n.type !== "event") return;
      const e = n.event as LogEvent;
      if (e.type === "model.responded") {
        const { content, usage } = e.data as { content: Block[]; usage?: Usage };
        const text = content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n");
        if (text) result = text;
        for (const k of Object.keys(used) as (keyof Usage)[]) used[k] += usage?.[k] ?? 0;
        if (!streamed) for (const b of content) if (b.kind === "text") out(b.text);
        streamed = false;
        if (midLine) out("\n");
        for (const b of content) if (b.kind === "tool_use") process.stderr.write(`· ${b.name} ${summary(b.input)}\n`);
      }
      if (e.type === "tool.decided") {
        const d = e.data as { decision: string; reason?: string };
        if (d.decision === "deny") process.stderr.write(`  denied${d.reason ? `: ${stripVTControlCharacters(d.reason)}` : ""}\n`);
      }
      if (e.type === "tool.completed") {
        const d = e.data as { isError: boolean; content: Block[] };
        if (d.isError) process.stderr.write(`  failed: ${stripVTControlCharacters(firstLine(d.content))}\n`);
      }
      if (e.type === "turn.ended") ended = e.data as { reason: string; error?: string };
    });

    const interrupt = () => session.abort(new Error("interrupted"));
    process.once("SIGINT", interrupt);
    let failure: unknown;
    try {
      if (args.resume) await session.recover();
      await session.send({ kind: "message", content: [{ kind: "text", text: prompt, origin: { by: "user" }, trust: "trusted" }] });
      await session.idle();
    } catch (e) {
      failure = e;
    } finally {
      process.off("SIGINT", interrupt);
      unsubscribe();
    }
    if (midLine) out("\n");
    process.stderr.write(`session ${session.id}\n`);
    const end = ended as { reason: string; error?: string } | undefined;
    if (args.json) {
      const error = failure !== undefined ? errorText(failure) : end?.error;
      process.stdout.write(`${JSON.stringify({ session: session.id, result, reason: end?.reason ?? "error", ...(error ? { error } : {}), usage: used })}\n`);
    }
    if (end?.reason === "aborted") return 130;
    if (failure !== undefined || end?.reason === "error") {
      process.stderr.write(`error: ${failure !== undefined ? errorText(failure) : (end?.error ?? "the turn failed")}\n`);
      return 1;
    }
    return 0;
  },
};

export default definePlugin({
  process(ctx) {
    here = { cwd: ctx.cwd, index: () => ctx.service<SessionIndex>("sessions@1") };
    ctx.provide("ui@1", ui);
    ctx.provide("frontend@1", frontend);
  },
});

function parse(argv: readonly string[]): { prompt?: string; resume?: string; cont?: boolean; json?: boolean; help?: boolean; stdin?: boolean } | string {
  const out: { prompt?: string; resume?: string; cont?: boolean; json?: boolean; help?: boolean; stdin?: boolean } = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-p" || a === "--print") continue;
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "-") out.stdin = true;
    else if (a === "-c" || a === "--continue") out.cont = true;
    else if (a === "--json") out.json = true;
    else if (a === "--resume") {
      const id = argv[++i];
      if (!id) return "--resume needs a session id";
      out.resume = id;
    } else if (a.startsWith("-")) return `unknown option ${a}`;
    else words.push(a);
  }
  if (out.cont && out.resume) return "--continue and --resume both pick the session; use one of them";
  if (words.length > 0) out.prompt = words.join(" ");
  return out;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** 工具参数的一行摘要：常见的 path、command、pattern，其余是截断的 JSON */
function summary(input: unknown): string {
  const i = input as Record<string, unknown> | null;
  const s = typeof i?.command === "string" ? i.command : typeof i?.path === "string" ? i.path : typeof i?.pattern === "string" ? i.pattern : JSON.stringify(input);
  // 参数是模型写的：和提示一样去掉控制序列
  const line = plainLine((s ?? "").split("\n")[0]!);
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

/** 写到 stderr 的一行：转义序列和别的控制字符都去掉 */
const plainLine = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

/** 转义序列（CSI、OSC、DCS 这类字符串、其余 ESC 开头的）和换行、回车、制表符之外的控制字符（含 C1） */
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]P^_X][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[^[\]P^_X]?|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const SGR = /^\x1b\[[0-9;:]*m$/;
/** 末尾还没写完的转义序列：单独的 ESC、没有结束字节的 CSI、没有结束符的 OSC/DCS 这类字符串 */
const UNFINISHED = /\x1b(?:\[[0-?]*[ -/]*|[\]P^_X][^\x07\x1b]*)?$/;
/** 最多为一个没写完的序列留这么多字符 */
const MAX_HELD = 256;

/**
 * 写到终端的回复只留颜色（SGR）、换行、回车和制表符（同 jade/tui 的 terminalSafe）。
 * 回复是一段一段流式写出的：一段末尾没写完的转义序列留到下一段接上再过滤，不然后一半当成文字写出去
 */
function terminalFilter(): { push(text: string): string } {
  let held = "";
  return {
    push(text) {
      const whole = held + text;
      const found = whole.search(UNFINISHED);
      const cut = found >= 0 && whole.length - found <= MAX_HELD ? found : -1;
      held = cut >= 0 ? whole.slice(cut) : "";
      return (cut >= 0 ? whole.slice(0, cut) : whole).replace(CONTROL, (m) => (SGR.test(m) ? m : ""));
    },
  };
}

/** 经过膜的错误包成了 PluginError，带着插件名；用户要看的是原因 */
function errorText(e: unknown): string {
  const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e;
  return cause instanceof Error ? cause.message : String(cause);
}

function firstLine(content: Block[]): string {
  const text = content.find((b) => b.kind === "text");
  return text && "text" in text ? text.text.split("\n")[0]! : "(no message)";
}
