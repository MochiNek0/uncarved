// jade 和插件经协议送来的英文（"/" 命令的说明、要用户决定的事的标题和选项）在中文界面里怎么显示：
// 按英文原文查译文，查不到（第三方插件）照原样显示。原文改了要连这里一起改（test/translate.test.ts 核对每条还在插件的源码里）。
// 模型写的字（ask_user 的问题）、命令、文件内容不经过这里。

import { locale } from "./i18n.ts";
import type { Text } from "./protocol.ts";

export const HOST_ZH: Readonly<Record<string, string>> = {
  // "/" 命令的说明；设置页、状态栏已经有的命令不列出来（slots.hiddenCommands），这里也不写
  "checks jade runs after the agent edits files (type checker, linter)": "agent 改了文件后 jade 跑的检查（类型检查、linter）",
  "compact the history before the next request; text after the command tells the summary what to pay attention to":
    "下次请求前压缩对话历史；命令后面可以写摘要要重点保留什么",
  "copy the last reply to the clipboard as it was written (code: only its last code block)": "把最后一条回复的原文复制到剪贴板（code：只要最后一个代码块）",
  "MCP servers: status and tools; add or remove one": "MCP 服务器：状态和工具；添加或删除",
  "see, remove and restore what jade remembers across sessions, or remember text": "查看、删除、恢复 jade 跨会话记住的内容，或者记住一段话",
  "name this session (an empty name goes back to the automatic title)": "给这个会话起名字（留空就回到自动标题）",
  "start a new session (the current one stays resumable)": "开一个新会话（现在这个以后还能继续）",
  "continue an earlier session in this directory": "继续这个目录里以前的会话",
  "go back to before one of your messages, in a copy of this session (files stay as they are; to restore them, /undo in the session before rewinding)":
    "在会话的副本里回到你某条消息之前（文件不变；要恢复文件，先在这个会话里用 /undo）",
  "ask the model again after a failed request": "请求失败后再问一次模型",
  "run a shell command yourself (short form: !<command>); then the agent continues with its output": "自己运行一条 shell 命令（简写：!<命令>），agent 看着它的输出接着做",
  "list the background commands the agent started, or stop one": "列出 agent 启动的后台命令，或者停掉一个",
  "skills the agent can use; install them from git, npm or a directory": "agent 能用的技能；可以从 git、npm 或目录安装",
  "restore the files the agent changed in its last turn; in a git repository that includes what its shell commands changed (run again to go further back)":
    "恢复 agent 上一轮改过的文件；在 git 仓库里也包括它的 shell 命令改的（再运行一次就再往前退）",
  // 定时任务
  'Scheduled task "{0}" is running in a new session': "定时任务“{0}”正在新会话里运行",
  'Scheduled task "{0}" is running in its session': "定时任务“{0}”正在它的会话里运行",
  'scheduled task "{0}" could not start: {1}': "定时任务“{0}”没能开始：{1}",
  'Scheduled task "{0}"': "定时任务“{0}”",
  // "@" 补全
  files: "文件",
  "the file's content is sent with the message": "文件内容会随消息一起发送",
  // 审批
  "Allow {0}?": "允许 {0}？",
  "Allow once": "允许这一次",
  "Always allow in this session": "这个会话里总是允许",
  "Always allow in this directory, in every session": "在这个目录里总是允许，所有会话都算",
  Deny: "拒绝",
  "Deny, and say what to do instead": "拒绝，并说明该怎么做",
  "What should the agent do instead?": "agent 应该改做什么？",
  // 计划模式
  "Execute this plan?": "执行这个计划？",
  "Yes, in auto mode": "执行，用 auto 模式",
  "edits and safe commands run without asking": "改文件和安全的命令不用问",
  "Yes, and ask before each edit": "执行，每次改文件前先问",
  "mode ask": "ask 模式",
  "No, keep planning": "先不执行，继续计划",
  "type what to change": "写下要改什么",
  // 步数上限、检查、MCP
  "Jade has made {0} model responses in this turn. Keep going?": "这一轮模型已经回复了 {0} 次。继续吗？",
  "Continue for {0} more": "再继续 {0} 次",
  "Stop and summarize": "停下来总结",
  "Run {0} after the agent edits files, and show it the problems found?": "agent 改了文件后运行 {0}，把发现的问题给它看？",
  "Yes, in this project from now on": "好，这个项目以后都这样",
  "No, not in this session": "不，这个会话里不要",
  'MCP server "{0}" from {1} is new or changed. Start it?': "{1} 里的 MCP 服务器“{0}”是新的或者改过。启动它？",
  "Yes, start it": "启动",
  No: "不",
  // 写插件
  "Install the plugin {0}?": "安装插件 {0}？",
  "Replace the installed plugin {0}?": "替换已经装着的插件 {0}？",
  Install: "安装",
  // /undo
  "Undo the agent's last turn of changes ({0} files)?": "撤销 agent 上一轮的改动（{0} 个文件）？",
  "{0} changed since the agent wrote it. Undo anyway and discard those changes too?": "agent 写完之后 {0} 又改过。仍然撤销，连那些改动一起丢掉？",
  "{0} changed since the agent wrote them. Undo anyway and discard those changes too?": "agent 写完之后 {0} 又改过。仍然撤销，连那些改动一起丢掉？",
  "{0} changed since your command {1} ran. Undo it anyway and discard those changes too?": "你的命令 {1} 运行之后 {0} 又改过。仍然撤销，连那些改动一起丢掉？",
  "Undo your command {0} ({1} file)?": "撤销你的命令 {0}（{1} 个文件）？",
  "Undo your command {0} ({1} files)?": "撤销你的命令 {0}（{1} 个文件）？",
  "Undo the agent's last turn ({0} file)? It ran shell commands: these files go back to how they were before the first command.":
    "撤销 agent 的上一轮（{0} 个文件）？它运行过 shell 命令：这些文件会回到第一条命令之前的样子。",
  "Undo the agent's last turn ({0} files)? It ran shell commands: these files go back to how they were before the first command.":
    "撤销 agent 的上一轮（{0} 个文件）？它运行过 shell 命令：这些文件会回到第一条命令之前的样子。",
  "Undo the agent's last turn ({0} file)? It ran shell commands: these files go back to how they were before the first command, and edits you made to them since then are lost too.":
    "撤销 agent 的上一轮（{0} 个文件）？它运行过 shell 命令：这些文件会回到第一条命令之前的样子，你在那之后对它们的改动也会丢掉。",
  "Undo the agent's last turn ({0} files)? It ran shell commands: these files go back to how they were before the first command, and edits you made to them since then are lost too.":
    "撤销 agent 的上一轮（{0} 个文件）？它运行过 shell 命令：这些文件会回到第一条命令之前的样子，你在那之后对它们的改动也会丢掉。",
  "Yes, undo": "撤销",
  "Yes, undo anyway": "仍然撤销",
  // /resume、/rewind、/memory
  "Resume which session?": "继续哪个会话？",
  "(untitled)": "（没有标题）",
  "Rewind to before which message?": "回到哪条消息之前？",
  "your last message": "你的上一条消息",
  "{0} messages ago": "往前第 {0} 条",
  "Memory: choose an entry to remove or restore it, or add one": "记忆：选一条删除或恢复，或者添加一条",
  "jade does not remember anything yet": "jade 还没有记住任何东西",
  "Add a memory…": "添加一条记忆…",
  "This user memory is archived (not in the system prompt)": "这条用户记忆已归档（不在系统提示词里）",
  "This project memory is archived (not in the system prompt)": "这条项目记忆已归档（不在系统提示词里）",
  "Keep it archived": "保持归档",
  "Restore it": "恢复",
  "Remove it": "删除",
  "Remove this user memory?": "删除这条用户记忆？",
  "Remove this project memory?": "删除这条项目记忆？",
  "Yes, remove it": "删除",
  "What should jade remember?": "要 jade 记住什么？",
  "e.g. Reply in Chinese; run tests with bun test": "例如：用中文回复；用 bun test 跑测试",
  // 对话里的事件行、状态栏
  "[withdrawn: the model will not see this message]": "[已撤回：模型不会看到这条消息]",
  "[compacted {0} messages, ~{1} tokens before]": "[压缩了 {0} 条消息，压缩前约 {1} token]",
  "[cleared old tool output, ~{0} tokens]": "[清理了旧的工具输出，约 {0} token]",
  "[attached {0}]": "[已附上 {0}]",
  "[@{0} not attached: {1}]": "[@{0} 没有附上：{1}]",
  "compacts at {0}": "到 {0} 时压缩",
  "retrying in {0}": "{0} 后重试",
};

/** text 的译文：先整句查，再查带 {0} 的（会变的部分原样放回译文）；表里没有时是 text 本身 */
export function translate(table: Readonly<Record<string, string>>, text: string): string {
  if (Object.hasOwn(table, text)) return table[text]!;
  for (const [key, to] of Object.entries(table)) {
    if (!key.includes("{0}")) continue;
    const parts = key.split(/\{\d\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const m = new RegExp(`^${parts.join("([\\s\\S]*?)")}$`).exec(text);
    // 原文里的空按 {0}、{1}…… 的顺序写
    if (m) return to.replace(/\{(\d)\}/g, (_, n: string) => m[Number(n) + 1] ?? "");
  }
  return text;
}

/** 按界面语言显示的一句话 */
export const hostText = (text: string): string => (locale() === "zh" ? translate(HOST_ZH, text) : text);

/** 事件行：字符串、带样式的一段、或者它们的数组，一段一段地译，样式不变 */
export function hostLine(t: Text): Text {
  if (typeof t === "string") return hostText(t);
  if (Array.isArray(t)) return (t as readonly Text[]).map(hostLine);
  const span = t as Exclude<Text, string | readonly Text[]>;
  return { ...span, text: hostText(span.text) };
}

/** 选项是用户自己的内容的（会话的标题、发过的消息、记忆）：只有这几个固定的选项是 jade 的话，别的不译（消息 "No" 不是"不"） */
const OWN_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  "Resume which session?": ["(untitled)"],
  "Rewind to before which message?": [],
  "Memory: choose an entry to remove or restore it, or add one": ["Add a memory…"],
};

/** 标题是 title 的选择里，一个选项显示的字 */
export const optionText = (title: string, label: string): string => {
  const own = Object.hasOwn(OWN_OPTIONS, title) ? OWN_OPTIONS[title]! : undefined;
  return own && !own.includes(label) ? label : hostText(label);
};

const COVERS = '"Always allow" covers: ';
const EXACT = ", this exact command only\n\n";

/**
 * 审批的正文：只译开头"总是允许"管到哪里的那一句，后面的命令、diff 一个字都不动。
 * 正文第一段就是这一句时才译（没有这一句的审批，开头就是要批准的内容）
 */
export function hostDetail(t: Text | undefined): Text | undefined {
  if (t === undefined || locale() !== "zh") return t;
  if (Array.isArray(t)) return t.length ? [hostDetail(t[0] as Text)!, ...(t.slice(1) as Text[])] : t;
  if (typeof t !== "string" || !t.startsWith(COVERS)) return t;
  const end = t.indexOf("\n\n");
  if (end < 0) return t;
  const head = t.slice(COVERS.length, end + 2);
  const covers = head.endsWith(EXACT) ? `${head.slice(0, -EXACT.length)}，只限这一条命令\n\n` : head;
  return `“总是允许”的范围：${covers}${t.slice(end + 2)}`;
}
