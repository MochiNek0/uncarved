// roles@1（jade/roles）的服务类型；只有类型，没有运行时值。
// 界面上叫"模式"：jade 在一个会话里扮演什么角色。权限（ask、auto……）是另一回事，见 modes@1。

/** 文字，或按语言码映射（要有 en） */
export type RoleText = string | ({ en: string } & Record<string, string>);

/** 一个模式：和标准的区别都写在这里，没写的和标准一样 */
export interface Role {
  /** 小写字母、数字、连字符；/role <id>，也记在会话日志里 */
  id: string;
  title: RoleText;
  /** 菜单里的一行说明 */
  description: RoleText;
  /** 换掉系统提示词的主体（"You are Jade, a coding agent…" 和做事的规矩） */
  prompt?: string;
  /** 加在系统提示词后面的一段；和 prompt 可以都有 */
  extra?: string;
  /** false：不带项目的信息（git 状态、目录、仓库里的指令文件）。要和 prompt 一起给 */
  project?: false;
  /** 只留这些工具：别的不列给模型，执行时也拒绝。不给时全部保留 */
  tools?: readonly string[];
  /** 只列这些 skill；[] 是一个都不列。不给时全部 */
  skills?: readonly string[];
  /** 离不开的工具：会话里没有它时不能选，菜单里显示 hint */
  needs?: { tool: string; hint: RoleText };
}

export interface RoleState {
  current: string;
  /** 已经有消息了，不能再换；没有这个会话时也是 true */
  locked: boolean;
  roles: { id: string; title: RoleText; description: RoleText; /** 不能选的原因 */ disabled?: RoleText }[];
}

/** roles@1 */
export interface Roles {
  /**
   * 登记一个模式，返回撤销函数；调用方的作用域关闭时自动撤销。在 process() 里登记。
   * id 不合法时抛错；已经有了时跳过并报告。项目层插件不能用：模式的提示词是可信的
   */
  add(role: Role): () => void;
  /** 这个会话的模式的 id；没选过、没有这个会话、它的插件不在了都是 "standard" */
  current(session: string): string;
  state(session: string): RoleState;
  /** 给一个还没有消息的会话选模式；没有这个会话、已经有消息、不能选时抛错 */
  choose(session: string, id: string): void;
  /** 某个会话的模式变了，或者从此不能再换时调用；返回取消订阅，调用方关闭时自动取消 */
  subscribe(fn: (session: string) => void): () => void;
}
