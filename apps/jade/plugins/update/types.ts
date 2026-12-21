// updates@1（jade/update）的服务类型；只有类型，没有运行时值。

import type { AutoUpdateResult, Install, UpdateChannel, UpdateLog, UpdateStatus } from "@uncarved/jade-api";

/** updates@1.check() 返回的当前版本、安装方式和手动查到的新版本 */
export interface JadeUpdateCheck {
  version: string;
  install: Install["kind"];
  channel: UpdateChannel;
  latest?: string;
}

/** updates@1.state()：设置里"更新"页要的一切，不联网 */
export interface UpdateState {
  /** 正在运行的 jade */
  version: string;
  install: Install["kind"];
  /** 用户级设置（同插件页的 Jade updates）：自动检查、自动安装、通道 */
  enabled: boolean;
  auto: boolean;
  channel: UpdateChannel;
  /** 这个通道上次检查的时间 */
  checkedAt?: number;
  /** 别的 jade（或后台）正在安装 */
  busy: boolean;
  /** 已经装好、比正在运行的新、重启后生效的版本 */
  installed?: string;
  /** 最近一次安装失败了（日志经 log()） */
  failed?: true;
}

/** updates@1.configure() 能改的设置 */
export type UpdateSetting = { key: "enabled" | "auto"; value: boolean } | { key: "channel"; value: UpdateChannel };

/** updates@1：让前端经 plugin/call 检查、安装 jade 更新并读取更新日志。不给 channel 时用设置里的通道 */
export interface Updates {
  check(channel?: UpdateChannel): Promise<JadeUpdateCheck>;
  install(latest: string): Promise<AutoUpdateResult>;
  status(channel?: UpdateChannel): Promise<UpdateStatus>;
  log(lines?: number): Promise<UpdateLog>;
  state?(): Promise<UpdateState>;
  /** 改一项设置（写进 $JADE_HOME/config.json，所有文件夹共用） */
  configure?(key: UpdateSetting["key"], value: UpdateSetting["value"]): Promise<void>;
}
