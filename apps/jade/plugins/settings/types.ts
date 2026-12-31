// settings@1（jade/settings）的服务类型；只有类型，没有运行时值。

import type { InstalledPlugin, PluginUpdate } from "../plugins/types.ts";

/**
 * 插件的设置在界面上的一项（桌面版设置里的"插件"页照着画，不认识具体插件）。key 在一个插件里唯一；
 * disabled 是改不了的原因（例如这台机器不支持、被环境变量盖住）
 */
export type SettingField =
  | { kind: "toggle"; key: string; label: string; hint?: string; value: boolean; disabled?: string }
  | { kind: "choice"; key: string; label: string; hint?: string; value: string; options: { label: string; value: string; hint?: string }[]; disabled?: string }
  /** secret：值不给出（value 是空的），saved 说有没有存着 */
  | { kind: "text"; key: string; label: string; hint?: string; value: string; placeholder?: string; secret?: true; saved?: boolean; disabled?: string }
  /** 一个按钮，按了调 run */
  | { kind: "action"; key: string; label: string; hint?: string; button: string; disabled?: string }
  /** 一段说明 */
  | { kind: "note"; text: string; tone?: "ok" | "warn" | "error" };

/** 一个插件的设置 */
export interface SettingsPanel {
  /** 标题，例如 "Prompt suggestions" */
  title: string;
  /** 一句话说它做什么 */
  description?: string;
  /** 现在的设置（每次打开设置页时取） */
  fields(): SettingField[] | Promise<SettingField[]>;
  /** 改一项（toggle 是 boolean，choice、text 是 string）：返回给人看的结果；值不对时抛出原因，什么都不改 */
  set(key: string, value: boolean | string): Promise<string | void> | string | void;
  /** 按了 action：progress 报进度；返回给人看的结果，失败时抛出原因 */
  run?(key: string, opts: { signal: AbortSignal; progress(line: string): void }): Promise<string | void>;
}

/** settings@1.plugins() 返回的一个插件的状态和它登记的设置 */
export interface PluginSettingEntry {
  id?: string;
  version?: string;
  layer: "bundled" | "user" | "project";
  dir: string;
  state: string;
  reason?: string;
  settings?: { title: string; description?: string; fields: SettingField[]; actions: boolean; error?: string };
  /** 装着的第三方插件（不是自带的），能更新、停用、删除；plugins@1 没有提供者时没有 */
  installed?: InstalledPlugin;
}

/** 对第三方插件做的事；改动在 jade 重启后生效 */
export type ManageAction =
  | { do: "add"; source: string }
  /** 不给 id 时更新用户层的全部。force：覆盖装好后手动改过的 */
  | { do: "update"; id?: string; project?: boolean; force?: boolean }
  | { do: "remove"; id: string; project?: boolean }
  | { do: "enable" | "disable"; id: string };

export interface ManageResult {
  /** 更新的结果，每个插件一条 */
  updates?: PluginUpdate[];
  /** 做完以后的列表，同 plugins() */
  plugins: PluginSettingEntry[];
}

/** settings@1.set() / run() 返回的结果 */
export interface SettingActionResult {
  message?: string;
  fields: SettingField[];
}

/** settings@1：插件登记自己的设置，前端照着画。一个插件一份，再登记换掉旧的；调用方关闭时自动撤销 */
export interface Settings {
  register(panel: SettingsPanel): () => void;
  /** 登记了的，按插件 id 排 */
  list(): { plugin: string; panel: SettingsPanel }[];
  /** 列出全部插件的状态，登记了设置的带上它的设置面板 */
  plugins?(): Promise<PluginSettingEntry[]>;
  /** 改某个插件的一项设置，返回更新后的字段和可选提示 */
  set?(plugin: string, key: string, value: boolean | string): Promise<SettingActionResult>;
  /** 执行某个插件的 action，返回更新后的字段和可选提示 */
  run?(plugin: string, key: string): Promise<SettingActionResult>;
  /** 正在执行的 action 最近一行进度文字 */
  progress?(plugin: string): string | undefined;
  /** 安装、更新、删除、启用、停用第三方插件（经 plugins@1）；失败时 reject，消息是原因 */
  manage?(action: ManageAction): Promise<ManageResult>;
  /** 正在执行的 manage 最近一行进度文字 */
  manageProgress?(): string | undefined;
}
