// jade/trace：会话日志换成轨迹（docs/design/desktop.md 5.6，原来在 jade/desktop）：每一步做了什么、什么时候、花了多久、用了多少 token。
// 对话（items.ts）只给人看结果；轨迹照日志的顺序列出每次请求、请求回来的思考、文字和工具调用，以及插件记的事件。
// 每一步只带一行预览，完整的输入、输出经 trace@1.details 取。

import type { Block, EventDataMap, LogEvent, Usage } from "uncarved";
import { type SystemSection, SystemTracker } from "@uncarved/jade-api";

/** 一次请求发出的系统提示词（第一次和变了时才记进日志，见 system.ts），按请求的 seq 放进轨迹 */
export interface SystemSnapshot {
  sections: SystemSection[];
  /** 上一次记的；第一次没有 */
  previous?: SystemSection[];
}
import type { Step, StepDetails, StepKind, StepState } from "./types.ts";

export type { Step, StepDetails, StepKind, StepState };

const PREVIEW = 200;
/** details 每一段最多这么多字符 */
export const MAX_STEP_DETAILS = 200_000;

const oneLine = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > PREVIEW ? `${t.slice(0, PREVIEW)}…` : t;
};
const clip = (s: string) => (s.length > MAX_STEP_DETAILS ? `${s.slice(0, MAX_STEP_DETAILS)}\n… (${s.length - MAX_STEP_DETAILS} more characters)` : s);
const json = (v: unknown) => {
  try {
    return JSON.stringify(v, null, 2) ?? "";
  } catch {
    return String(v);
  }
};

/** 块的文字：图片、文档只写一个标记 */
function blocksText(blocks: readonly Block[]): string {
  return blocks
    .map((b) => {
      if (b.kind === "text" || b.kind === "thinking") return b.text;
      if (b.kind === "image") return "[image]";
      if (b.kind === "document") return "[document]";
      if (b.kind === "video") return "[video]";
      if (b.kind === "tool_result") return blocksText(b.content);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** 事件的 data 里去掉图片之类的大块（base64），换成标记 */
function lighten(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.length > 4096 && /^[A-Za-z0-9+/=]+$/.test(v.slice(0, 200)) ? `[${v.length} characters of data]` : v;
  if (Array.isArray(v)) return v.map((x) => lighten(x, depth + 1));
  if (v && typeof v === "object" && depth < 20) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, lighten(x, depth + 1)]));
  return v;
}

const MEDIA = new Set(["image", "document", "video"]);
const hasMedia = (b: Block): boolean => MEDIA.has(b.kind) || (b.kind === "tool_result" && b.content.some(hasMedia));
const lightBlock = (b: Block): Block =>
  MEDIA.has(b.kind) ? ({ ...b, source: { type: "base64", data: "" } } as Block) : b.kind === "tool_result" ? { ...b, content: b.content.map(lightBlock) } : b;

/** 用户消息、工具结果里图片、文档、视频的 base64 去掉：详情里只显示 [image] 这样的标记，记着的事件不留它们 */
function withoutMedia(e: LogEvent): LogEvent {
  const content = (e.data as { content?: unknown } | null)?.content;
  if (!Array.isArray(content) || !content.some(hasMedia)) return e;
  return { ...e, data: { ...(e.data as object), content: content.map(lightBlock) } } as LogEvent;
}

/**
 * 按日志顺序一条条喂事件（add），记着每一步；add 返回这条事件新建或改动的步骤。
 * 展开的内容不常用，只记着产生它的事件，details 时再算
 */
export class Trace {
  readonly steps: Step[] = [];
  #byId = new Map<string, Step>();
  #sources = new Map<string, LogEvent[]>();
  #turn = 0;
  /** 有一轮正在跑：这时收到的消息是并进这一轮的（宪法 4.4），不开新的一轮 */
  #open = false;
  /** 这种插件事件记的是用户说的话（渲染器声明了 as: "user"，例如旧版 jade/steer 的 said） */
  readonly #userEvent: (type: string) => boolean;

  constructor(userEvent: (type: string) => boolean = () => false) {
    this.#userEvent = userEvent;
  }
  #requests = 0;
  /** 发出去还没回来的请求 */
  #pending: Step | undefined;
  /** 请求的 seq → 那次新记的系统提示词（日志里的 derived.recorded，见 system.ts） */
  readonly #systems = new Map<number, SystemSnapshot>();
  readonly #system = new SystemTracker();

  add(e: LogEvent): Step[] {
    const changed: Step[] = [];
    const put = (s: Step, source: LogEvent) => {
      this.steps.push(s);
      this.#byId.set(s.id, s);
      this.#sources.set(s.id, [withoutMedia(source)]);
      changed.push(s);
      return s;
    };
    const touch = (s: Step, source: LogEvent) => {
      this.#sources.get(s.id)?.push(withoutMedia(source));
      if (!changed.includes(s)) changed.push(s);
    };
    const base = (kind: StepKind, title: string, id = `e${e.seq}`): Step => ({ id, seq: e.seq, turn: this.#turn, kind, at: e.at, title });

    switch (e.type) {
      case "session.started":
      case "session.detached":
      case "session.ended":
      case "plugins.changed":
        put({ ...base("session", e.type), end: e.at }, e);
        break;
      case "derived.recorded": {
        const d = e.data as EventDataMap["derived.recorded"];
        this.#system.recorded(d.key, d.value);
        break;
      }
      case "input.received": {
        const d = e.data as EventDataMap["input.received"];
        if (d.kind === "message") {
          if (!this.#open) this.#turn++;
          this.#open = true;
          const text = blocksText(d.content);
          const images = d.content.filter((b) => b.kind === "image").length;
          put({ ...base("input", e.origin.by === "user" ? "User" : `Input (${e.origin.by})`), end: e.at, preview: oneLine(text || (images ? `${images} image${images > 1 ? "s" : ""}` : "")) }, e);
        } else if (d.kind === "approval") {
          const tool = this.#byId.get(`t${d.toolUseId}`);
          if (tool) {
            tool.decidedBy = "user";
            tool.state = d.approved ? "running" : "denied";
            // 从批准算起：等人回答的时间不算工具的
            if (d.approved) tool.at = e.at;
            else tool.end = e.at;
            touch(tool, e);
          }
        } else {
          // /retry 也开始一轮（只在空闲时收）：之后中途说的话是这一轮的
          if (d.kind === "retry" && !this.#open) {
            this.#turn++;
            this.#open = true;
          }
          put({ ...base("session", d.kind === "retry" ? "retry" : `plugins ${d.approved ? "approved" : "not approved"}`), end: e.at }, e);
        }
        break;
      }
      case "model.requested": {
        const req = (this.#pending = put({ ...base("request", `Request ${++this.#requests}`), state: "running" }, e));
        // 这次请求的系统提示词是第一次发、或者变了：在请求下面一步，说清楚加了、去掉了哪几段
        const sys = this.#system.take();
        if (sys) this.#systems.set(e.seq, sys);
        if (sys) put({ ...base("system", sys.previous ? "System prompt changed" : "System prompt", `s${e.seq}`), end: e.at, parent: req.id, preview: systemPreview(sys) }, e);
        break;
      }
      case "model.responded": {
        const d = e.data as EventDataMap["model.responded"];
        let req = this.#pending;
        this.#pending = undefined;
        if (!req) req = put({ ...base("request", `Request ${++this.#requests}`) }, e);
        else touch(req, e);
        req.end = e.at;
        req.state = "done";
        req.stopReason = d.stopReason;
        if (d.usage) req.usage = d.usage;
        const origin = d.content.find((b) => b.origin.by === "model")?.origin as { model?: string } | undefined;
        if (origin?.model) req.model = origin.model;
        req.preview = oneLine(d.content.map((b) => (b.kind === "text" ? b.text : b.kind === "tool_use" ? b.name : "")).filter(Boolean).join(" · "));
        d.content.forEach((b, i) => {
          if (b.kind === "thinking" || b.kind === "text") {
            if (!b.text.trim()) return;
            put({ ...base(b.kind, b.kind === "thinking" ? "Thinking" : "Reply", `e${e.seq}.${i}`), end: e.at, parent: req!.id, preview: oneLine(b.text) }, e);
          } else if (b.kind === "tool_use") {
            put({ ...base("tool", b.name, `t${b.id}`), parent: req!.id, state: "running", preview: oneLine(json(b.input)) }, e);
          }
        });
        break;
      }
      case "tool.decided": {
        const d = e.data as EventDataMap["tool.decided"];
        const tool = this.#byId.get(`t${d.toolUseId}`);
        if (!tool) break;
        if (d.decidedBy) tool.decidedBy = d.decidedBy;
        tool.preview = oneLine(json(d.input));
        if (d.decision === "allow") {
          // 从放行算起：等审批的时间不算工具的
          tool.at = e.at;
          tool.state = "running";
        } else if (d.decision === "deny") {
          tool.state = "denied";
          tool.end = e.at;
        } else tool.state = "awaiting";
        touch(tool, e);
        break;
      }
      case "tool.completed": {
        const d = e.data as EventDataMap["tool.completed"];
        const tool = this.#byId.get(`t${d.toolUseId}`);
        if (!tool) break;
        if (tool.state !== "denied") tool.state = d.isError ? "error" : "done";
        tool.end = e.at;
        if (d.child) tool.child = d.child.sessionId;
        touch(tool, e);
        break;
      }
      case "tool.interrupted": {
        const d = e.data as EventDataMap["tool.interrupted"];
        const tool = this.#byId.get(`t${d.toolUseId}`);
        if (!tool) break;
        tool.state = "interrupted";
        tool.end = e.at;
        touch(tool, e);
        break;
      }
      case "turn.ended": {
        const d = e.data as EventDataMap["turn.ended"];
        this.#open = false;
        if (this.#pending) {
          this.#pending.state = "interrupted";
          this.#pending.end = e.at;
          touch(this.#pending, e);
          this.#pending = undefined;
        }
        put({ ...base("turn", `Turn ended: ${d.reason}`), end: e.at, ...(d.error ? { preview: oneLine(d.error), state: "error" as const } : {}) }, e);
        break;
      }
      default: {
        // 插件记的事件：类型是 插件id/名字。渲染器说它是用户说的话的，在轨迹里是 User
        const data = e.data as { text?: unknown } | null;
        if (data && typeof data.text === "string" && this.#userEvent(e.type)) {
          put({ ...base("input", "User"), end: e.at, preview: oneLine(data.text) }, e);
        } else {
          const preview = oneLine(json(lighten(e.data)));
          put({ ...base("event", e.type), end: e.at, ...(preview && preview !== "{}" ? { preview } : {}) }, e);
        }
      }
    }
    return changed;
  }

  /** 一步的完整输入、输出；没有这一步时 undefined */
  details(id: string): StepDetails | undefined {
    const step = this.#byId.get(id);
    const sources = this.#sources.get(id);
    if (!step || !sources) return undefined;
    const out: StepDetails = {};
    switch (step.kind) {
      case "input": {
        const data = (sources[0]!.data ?? {}) as { content?: unknown; text?: unknown };
        out.input = clip(typeof data.text === "string" ? data.text : Array.isArray(data.content) ? blocksText(data.content as Block[]) : json(lighten(data)));
        break;
      }
      case "session":
      case "turn":
      case "event":
        out.input = clip(json(lighten(sources[0]!.data)));
        break;
      case "system": {
        const sys = this.#systems.get(step.seq);
        if (!sys) break;
        out.input = clip(sectionsText(sys.sections));
        if (sys.previous) {
          const { added, removed } = systemDiff(sys);
          out.output = clip([added.length ? `Added:\n\n${sectionsText(added)}` : "", removed.length ? `Removed:\n\n${sectionsText(removed)}` : ""].filter(Boolean).join("\n\n"));
        }
        break;
      }
      case "thinking":
      case "text": {
        const i = Number(id.slice(id.indexOf(".") + 1));
        const b = (sources[0]!.data as EventDataMap["model.responded"]).content[i];
        if (b && (b.kind === "text" || b.kind === "thinking")) out.output = clip(b.text);
        break;
      }
      case "request": {
        const responded = sources.find((s) => s.type === "model.responded");
        if (responded) {
          const d = responded.data as EventDataMap["model.responded"];
          out.output = clip(
            d.content
              .map((b) => (b.kind === "text" || b.kind === "thinking" ? `[${b.kind}]\n${b.text}` : b.kind === "tool_use" ? `[tool_use ${b.name}]\n${json(b.input)}` : `[${b.kind}]`))
              .join("\n\n"),
          );
        }
        break;
      }
      case "tool": {
        const decided = [...sources].reverse().find((s) => s.type === "tool.decided");
        const use = (sources[0]!.data as EventDataMap["model.responded"]).content.find((b) => b.kind === "tool_use" && `t${b.id}` === id) as Extract<Block, { kind: "tool_use" }> | undefined;
        out.input = clip(json(lighten(decided ? (decided.data as EventDataMap["tool.decided"]).input : use?.input)));
        const reason = decided ? (decided.data as EventDataMap["tool.decided"]).reason : undefined;
        const done = sources.find((s) => s.type === "tool.completed");
        if (done) out.output = clip(blocksText((done.data as EventDataMap["tool.completed"]).content));
        else if (reason) out.output = reason;
        break;
      }
    }
    return out;
  }
}

const sectionKey = (x: SystemSection) => `${x.plugin}\u0000${x.text}`;

/** 和上一次比，加了、去掉了的段落（同一个插件改了内容算去掉一段、加了一段） */
function systemDiff(sys: SystemSnapshot): { added: SystemSection[]; removed: SystemSection[] } {
  const before = new Set((sys.previous ?? []).map(sectionKey));
  const now = new Set(sys.sections.map(sectionKey));
  return { added: sys.sections.filter((x) => !before.has(sectionKey(x))), removed: (sys.previous ?? []).filter((x) => !now.has(sectionKey(x))) };
}

/** 轨迹上一行：第一次是段数和字数，变了的是加了、去掉了哪个插件的段落 */
function systemPreview(sys: SystemSnapshot): string {
  if (!sys.previous) return `${sys.sections.length} sections · ${sys.sections.reduce((n, x) => n + x.text.length, 0).toLocaleString("en-US")} characters`;
  const { added, removed } = systemDiff(sys);
  return oneLine([...added.map((x) => `+ ${x.plugin}`), ...removed.map((x) => `− ${x.plugin}`)].join(" · "));
}

/** 段落的全文：每段前面一行是插件和文件 */
const sectionsText = (list: readonly SystemSection[]) =>
  list.map((x) => `## ${[x.plugin, x.source, x.trusted ? "" : "untrusted", x.stable ? "" : "volatile"].filter(Boolean).join(" · ")}\n\n${x.text}`).join("\n\n");

/** 整段日志的轨迹；userEvent 同 Trace 的构造参数 */
export function traceOf(events: readonly LogEvent[], userEvent?: (type: string) => boolean): Trace {
  const t = new Trace(userEvent);
  for (const e of events) t.add(e);
  return t;
}
