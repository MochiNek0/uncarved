// prompts@1（jade/prompts）的服务类型；只有类型，没有运行时值。

import type { ContentSource } from "uncarved";

/** 一份指令文件（Prompts.instructions） */
export interface PromptInstructions {
  /** 带标题的全文，可以直接作为系统提示词的一段 */
  text: string;
  trust: "trusted" | "untrusted";
  /** 出处：配置层、路径、内容哈希 */
  source: ContentSource;
}

/** prompts@1 */
export interface Prompts {
  /**
   * 往系统提示词里加一段，排在主体、环境信息和指令文件之后，返回撤销函数；调用方的作用域关闭时自动撤销。
   * 在 session() 里取的 prompts@1 加的段落只进那个会话的系统提示词，process() 里取的进所有会话的：
   * 同时开着的会话（主会话和子 Agent）互不影响，一个会话关闭不会改掉别的会话的提示词（否则提示缓存从系统提示词起全部失效）。
   * stable（默认 true）的段落排在 volatile 的前面：会变的段落放在后面，前面的才能命中提示缓存。
   * tools：说的是这些工具怎么用时给，请求里一个都没有时不放这一段（例如聊天模式、只有几个工具的子 Agent）。
   * 项目层插件加的段落标为不可信；untrusted 为 true 时也标为不可信（内容来自外部，例如 MCP 服务的说明、仓库里的 skill）
   */
  add(section: { text: string; stable?: boolean; untrusted?: boolean; tools?: readonly string[] }): () => void;
  /**
   * 给模型留一句说明：下一次请求模型时以 "[Note from jade] …" 附在那个会话最后一条用户消息后面，并记进日志，
   * 之后的请求、恢复的会话里它都在同一个位置。用在命令里做了模型该知道的事（例如用户撤销了它改的文件）、
   * 又不该替用户发一条消息的时候。不发起新的一轮；会话没有再请求模型就关闭时，说明丢掉。
   * 项目层插件留的说明标为不可信
   */
  note(session: string, text: string): void;
  /**
   * 这个会话的系统提示词里的指令文件（用户的 AGENTS.md / CLAUDE.md、仓库里各级目录的），按放进提示词的顺序。
   * 给自己另起模型对话的插件用（例如子 Agent）：它们的提示词不经过 jade/prompts，要遵守同样的指令就从这里拿。
   * 仓库里的指令是不可信的，放进提示词时要保留 trust 和 source。会话不存在时为空
   */
  instructions?(session: string): PromptInstructions[];
  /**
   * 换掉一个会话的系统提示词的主体（"You are Jade, a coding agent…" 和做事的规矩），返回撤销函数；调用方的作用域关闭时自动撤销。
   * project: false 时也不带项目的信息：环境信息里只剩工作目录、系统和日期，仓库里的指令文件去掉（用户自己的留着）。
   * 一个会话只有一份，后来的盖掉前面的。子会话没有主体，不受影响。项目层插件不能用
   */
  base?(session: string, base: { text: string; project?: boolean }): () => void;
}
