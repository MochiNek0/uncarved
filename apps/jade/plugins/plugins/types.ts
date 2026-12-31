// plugins@1（jade/plugins）的服务类型；只有类型，没有运行时值。

/** 装着的一个插件（用户层或项目层，不含自带的） */
export interface InstalledPlugin {
  /** 交给 update、remove、enable、disable 的名字：插件 id；清单坏了读不出 id 时按目录名推 */
  id: string;
  /** 磁盘上的版本；清单读不出时没有 */
  version?: string;
  layer: "user" | "project";
  dir: string;
  /** 从哪里装的（用户写的来源）；手动放进去的没有 */
  source?: string;
  kind?: "local" | "npm" | "git" | "link";
  /** 下次启动加载它：没有被停用（包括因为连续崩溃自动停用的） */
  enabled: boolean;
  /** 磁盘上的和这次启动加载的不一样：重启 jade 后才生效的改动 */
  change?: "added" | "updated" | "removed" | "enabled" | "disabled";
}

/**
 * 更新一个插件的结果。current：已经是最新；linked：链接来的本地目录，不用更新；unmanaged：手动放进去的，不知道来源；
 * modified：装好后被手动改过，没有动它（force 才覆盖）
 */
export interface PluginUpdate {
  id: string;
  status: "updated" | "current" | "linked" | "unmanaged" | "modified" | "failed";
  from?: string;
  to?: string;
  error?: string;
}

export interface ManageOptions {
  /** 当前工作目录的 .jade/plugins，不写是 $JADE_HOME/plugins */
  project?: boolean;
  signal?: AbortSignal;
  /** 进度（下载、装依赖） */
  log?(line: string): void;
}

/**
 * plugins@1：管理装着的第三方插件，和 `jade plugins …` 是同一套代码。改动都在 jade 重启后生效。
 * 失败时 reject，消息是给人看的原因
 */
export interface Plugins {
  installed(): Promise<InstalledPlugin[]>;
  /** 从本地目录、npm 包或 git 仓库安装；返回给人看的结果 */
  add(source: string, opts?: ManageOptions & { force?: boolean }): Promise<string>;
  /** 按安装来源重新下载；ids 是空的时更新这一层全部。单个插件失败写在它自己的结果里，不 reject */
  update(ids: readonly string[], opts?: ManageOptions & { force?: boolean }): Promise<PluginUpdate[]>;
  remove(id: string, opts?: ManageOptions): Promise<string>;
  enable(id: string): Promise<string>;
  disable(id: string): Promise<string>;
}
