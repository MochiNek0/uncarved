// 模型与服务的轻量引用：index.ts 启动路径只需这些小工具，不必加载完整的 configure.ts。

import { createHash } from "node:crypto";
import { isBuiltinKind, KEY_KEY, providerInfo } from "./provider.ts";
import type { Env, SavedService } from "./saved.ts";

/** 服务的类型、地址和密钥都相同的算同一个；配置无效时返回 undefined */
export function serviceId(env: Env): string | undefined {
  try {
    const i = providerInfo(env);
    if (!isBuiltinKind(i.kind)) return undefined;
    return `${i.kind}|${i.baseURL ?? ""}|${env[KEY_KEY[i.kind]] ?? ""}`;
  } catch {
    return undefined;
  }
}

/** 会话记录里用的服务 id：类型、地址、密钥的散列，不带密钥本身 */
export const publicId = (env: Env): string => createHash("sha256").update(serviceId(env) ?? "").digest("hex").slice(0, 12);

/** 一个会话用的模型：服务（publicId）、当时服务的名字（找不到 id 时按名字找，例如换了密钥）、模型名 */
export interface ModelRef {
  service: string;
  group: string;
  model: string;
}

/** 选择列表里服务的说明：类型和地址的主机名 */
export function describeService(service: SavedService): string {
  const i = providerInfo(service.env);
  let host = i.baseURL ?? "";
  try {
    host = new URL(host).host;
  } catch {}
  return [i.kind, host].filter(Boolean).join(" · ");
}

/** 分组的标题：用户起的显示名，否则服务的 ID；还没保存的服务（没有 ID）是类型和主机名 */
export const groupOf = (s: SavedService) => s.name ?? (s.id || describeService(s));

/** ref 用的是 services 里的哪个：按 id 找，找不到时（例如换了密钥）按名字。服务还没有 ID 的时候，日志里记的名字是类型和主机名 */
export const serviceOfRef = (services: SavedService[], ref: ModelRef): SavedService | undefined =>
  services.find((s) => publicId(s.env) === ref.service) ?? services.find((s) => groupOf(s) === ref.group) ?? services.find((s) => describeService(s) === ref.group);
