// updates@1（jade/update）的服务类型；只有类型，没有运行时值。

import type { AutoUpdateResult, Install, UpdateChannel, UpdateLog, UpdateStatus } from "@uncarved/jade-api";

/** updates@1.check() 返回的当前版本、安装方式和手动查到的新版本 */
export interface JadeUpdateCheck {
  version: string;
  install: Install["kind"];
  channel: UpdateChannel;
  latest?: string;
}

/** updates@1：让前端经 plugin/call 检查、安装 jade 更新并读取更新日志 */
export interface Updates {
  check(channel?: UpdateChannel): Promise<JadeUpdateCheck>;
  install(latest: string): Promise<AutoUpdateResult>;
  status(channel?: UpdateChannel): Promise<UpdateStatus>;
  log(lines?: number): Promise<UpdateLog>;
}
