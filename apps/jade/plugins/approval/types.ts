// approval@1（jade/approval）的服务类型；只有类型，没有运行时值。

import type { GatedToolCall } from "uncarved";
import type { SelectRequest } from "@uncarved/jade-api";

/** jade/approval 的权限模式 */
export type ApprovalMode = "ask" | "auto" | "plan" | "readonly" | "yolo";

/** 审批的回答：允许一次、本会话里总是允许、在这个工作目录里以后都允许、拒绝 */
export type Answer = "once" | "always" | "forever" | "deny";

export type Approver = (request: SelectRequest<Answer>, signal: AbortSignal) => Promise<Answer | undefined>;

/** approval@1 */
export interface Approval {
  mode(): ApprovalMode;
  setMode(mode: ApprovalMode): void;
  /** 读这个目录（绝对路径）里的文件不用问，例如 skill 的目录。返回撤销函数，调用方的作用域关闭时自动撤销。项目层插件不能用 */
  allowRead(dir: string): () => void;
  /** 这个目录（绝对路径）和工作目录同样对待：auto 模式下在里面改文件不用问，例如会话的临时目录。返回撤销函数，调用方的作用域关闭时自动撤销。项目层插件不能用 */
  allowWrite(dir: string): () => void;
  /**
   * 登记一个审批渠道（例如聊天机器人）：要问用户时，问题同时交给终端和所有渠道，先回答的算数，
   * 其余的经 signal 收到中止。渠道返回 undefined、不认识的值或出错，算它不回答，不算拒绝；
   * 终端里取消照旧算拒绝。有渠道时，不能提问的前端（-p）也会问。返回撤销函数，调用方的作用域关闭时自动撤销。
   * request.detail 是 Text（可能带样式片段），只能显示纯文字的渠道用 plainText(request.detail)。
   * 项目层插件不能用
   */
  addApprover(approver: Approver): () => void;
  /**
   * 这个调用（例如子 Agent 的）在会话 session 里能不能不问就执行。只读工具：按该会话"总是允许"的规则、
   * allowRead/allowWrite 登记的目录和 yolo 模式判断。其他工具（bash）：只读模式下也放行的才算（工作目录里的只读命令），
   * yolo 模式和"总是允许"的规则都不放宽。会话不存在时为 false
   */
  allows(session: string, call: GatedToolCall): boolean;
  /**
   * 会话 session（例如只读的子 Agent）只能做不改东西的事：allows 不放行的非只读调用，auto 模式下由审查按"只读"的标准判断，
   * 其他模式和审查关掉时拒绝。返回撤销函数。
   * 可选：approval@1 的提供者没有实现它时，调用方自己守只读（例如 jade/task 只放行 allows 认定为只读的调用）
   */
  readOnly?(session: string): () => void;
  /**
   * 登记用户在某个工具调用（例如 ask_user）里给出的回答，供 auto 模式的审查作为用户意图参考。
   * 项目层插件不能调用（不能冒充用户回答来放宽审查）
   */
  recordAnswer?(session: string, toolUseId: string, answers: readonly string[]): void;
}
