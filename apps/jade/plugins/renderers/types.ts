// renderers@1（jade/renderers）的服务类型；只有类型，没有运行时值。

import type { Text } from "@uncarved/jade-api";
import type { CardBlock } from "@uncarved/jade-api/web";

// 卡片的块是宿主的画法（jade-api/web），renderers@1 只是产出它们的地方
export type { CardBlock, FileChange } from "@uncarved/jade-api/web";

export interface ToolRenderer {
  tool: string;
  /** 调用行 "● 工具名(…)" 括号里的摘要，只显示第一行；默认是 path 参数或参数的 JSON */
  summary?(input: unknown): Text | undefined;
  /** 摘要省略了的参数（例如很长的命令），展开调用行后显示在最前面，可以多行 */
  details?(input: unknown): Text | undefined;
  /** 执行时显示的内容，代替默认的 "工具名(摘要)"：第一行跟在 "● " 后面，其余的行原样显示在下面，不折叠 */
  call?(input: unknown): Text | undefined;
  /**
   * 运行中的进度：工具用 ToolContext.progress 推送的一项换成一行，显示在对话的最后，工具结束时去掉；返回 undefined 不显示。
   * 没有这个函数时，{ text } 形式的进度按输出逐行显示，其他的不显示
   */
  progress?(update: unknown, call: { toolUseId: string; summary(tool: string, input: unknown): string }): Text | undefined;
  /** 请用户批准时显示的预览，可以多行；默认是参数的 JSON */
  preview?(input: unknown): Text | undefined | Promise<Text | undefined>;
  /**
   * auto 模式的审查（jade/approval）除了参数之外还要看的说明，例如参数里只有编号、坐标的工具（computer 的 element: 5）
   * 说明它指的是哪个控件、在哪个窗口。参数本身说得清的工具（命令、路径）不要登记，免得每次审查白花 token
   */
  review?(input: unknown): Text | undefined | Promise<Text | undefined>;
  /** 工具执行之前同步调用（例如记下修改前的文件，好在结果里显示 diff），返回值交给 result 的 before */
  before?(input: unknown): unknown;
  /**
   * 结果：line 接在调用行的 "⎿ " 后面（一行），details 是展开后的内容（可以多行）；
   * 返回 null 时不显示结果；默认显示结果文字的第一行，多出的行折叠起来。
   * card 是桌面版卡片里的内容（见 CardBlock），终端界面不看。只给 card 不给 line 时结果行照默认的显示，
   * 终端界面的展开内容也照默认的；桌面版用 card 代替默认的展开内容（完整的结果文字）。
   * line 是 null 时和返回 null 一样不显示结果，只是桌面版还有 card。
   * 结果里的图片由桌面版自己加在卡片最后（缩略图），渲染器不用管
   */
  result?(r: { toolUseId: string; input: unknown; text: string; isError: boolean; before?: unknown }): { line?: Text | null; details?: Text; card?: CardBlock[] } | null | undefined;
}

/** 插件自己的事件（hook 的 ctx.emit 写入的）怎么显示。只能为自己的事件注册：event 不带 "<插件 id>/" 前缀 */
export interface EventRenderer {
  event: string;
  /**
   * 这种事件记的是用户说的话（例如旧版 jade/steer 记下的、一轮中途说的话）：前端画成用户的消息，轨迹里是 User，
   * 活跃度算作用户的消息；line 是那句话的原文。项目层插件的这个声明不算数（它们不能替用户说话）。
   * 新写的插件用不到它：一轮中途的话现在是内核里的用户消息（Session.send 的 join）
   */
  as?: "user";
  /** line 显示成一行，details 是展开后的内容，card 是桌面版卡片里的内容（同 ToolRenderer.result）；返回 undefined 时不显示 */
  render(data: unknown): { line: Text; details?: Text; card?: CardBlock[] } | undefined;
}

export interface Renderers {
  /** 为一个工具登记显示方式，返回撤销函数。同一个工具已有登记时跳过并报告（同 Commands.register） */
  tool(renderer: ToolRenderer): () => void;
  /** 为自己的一种事件登记显示方式，返回撤销函数 */
  event(renderer: EventRenderer): () => void;
  /** 前端查找 */
  forTool(tool: string): { renderer: ToolRenderer; plugin: string } | undefined;
  /** 前端按完整的事件类型（"<插件 id>/<event>"）查找 */
  forEvent(type: string): { renderer: EventRenderer; plugin: string } | undefined;
}
