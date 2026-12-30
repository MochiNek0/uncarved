// skills@1（jade/skills）的服务类型；只有类型，没有运行时值。

/** skills@1：插件带自己的 skill。插件停用时它的 skill 一起消失 */
export interface Skills {
  /**
   * 登记一个放 skill 的目录（绝对路径），里面每个 `<名字>/SKILL.md` 是一个 skill，返回撤销函数；调用方的作用域关闭时自动撤销。
   * 一般在 process() 里 `add(fileURLToPath(new URL("./skills", import.meta.url)))`，所有会话都有；在 session() 里取的服务加的只给那个会话。
   * 优先级最低：用户、项目里同名的 skill 覆盖它；插件之间，用户层的覆盖自带的，项目层的最低。
   * 目录在每次请求模型之前重新读，现在还不存在也行。
   * 项目层插件只能加仓库里的目录，它的 skill 标为不可信；路径不对时抛错
   */
  add(dir: string): () => void;
  /**
   * 一个会话只列这些名字的 skill（不分大小写，[] 是一个都不列），别的对它不存在，从下一次请求模型起生效；返回撤销函数，调用方的作用域关闭时自动撤销。
   * 一个会话只有一份名单，后来的盖掉前面的
   */
  only?(session: string, names: readonly string[]): () => void;
}
