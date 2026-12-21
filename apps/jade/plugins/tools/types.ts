// tools@1（jade/tools）的服务类型；只有类型，没有运行时值。

import type { Tool } from "uncarved";

/**
 * 不推荐再用：开子 Agent 用 ctx.session.spawn（核心开的子会话，工具就是会话里的工具、经过同样的审批）。内置插件不再往这里登记。
 *
 * tools@1：给嵌套 Agent（子 Agent 之类）用的工具的注册表。主会话里的工具对象是各插件私有的，
 * 所以提供工具的插件在这里另登记一套实例，另起 Agent 的插件来取。登记的一方不用知道谁在用
 */
export interface Tools {
  /**
   * 登记一个工具，返回撤销函数；登记者的作用域关闭时自动撤销。工具名已被别的插件登记时跳过并报告（同 Commands.register）。
   * 登记的工具不经过主会话的关卡（审批、hook），所以只登记嵌套 Agent 用得着的：现在登记的都是只读的，
   * 或者由使用方把关的（jade/shell 的 bash）。
   * opts.when：每次 list 时调用，返回 false 时这次不给（例如没有配置搜索服务时的 web_search）
   */
  register(tool: Tool, opts?: { when?: () => boolean }): () => void;
  /**
   * 现在登记着的工具，同名的取最后登记的。使用方自己筛选、自己把关：这些工具在它的 Agent 里执行时没有主会话的关卡守着，
   * 工具声明的 effect 说明它会不会改东西
   */
  list(): Tool[];
}
