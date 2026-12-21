# @uncarved/plugin-stdio 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`.`。

## index.d.ts

```ts
import { type Layer, type Plugin, type TrustOptions } from "uncarved";
export interface SpawnOptions {
    command: string;
    args?: string[];
    /** 追加到当前进程环境变量之上；inheritEnv 为 false 时就是插件的全部环境变量 */
    env?: Record<string, string>;
    /**
     * 默认 true：插件继承宿主的全部环境变量，包括 API key 之类的密钥。
     * false 时只传 env 里的变量，需要的 PATH 等要自己放进 env
     */
    inheritEnv?: boolean;
    cwd?: string;
    /** 默认 "distro"。"project" 时必须提供 trust，启动前先确认（7.1） */
    layer?: Layer;
    /** 确认的内容：启动规格 + dir 目录的内容哈希 */
    trust?: TrustOptions & {
        dir: string;
    };
    /** 等待 initialize 回复的时间，默认 10 秒 */
    initTimeoutMs?: number;
    /**
     * 插件发来的单条消息（一行）的上限，超过时结束插件进程。默认 64 MiB。
     * 也是发给插件、插件还没读走的数据的上限：插件不读 stdin 时数据会堆在宿主内存里，超过时同样结束进程
     */
    maxMessageBytes?: number;
    /** 插件进程的 stderr，不属于协议 */
    onStderr?: (text: string) => void;
}
export interface StdioPlugin extends Plugin {
    /** 插件对 initialize 的完整回复：宿主可以从中读自己认识的字段（例如 jade 的 commands） */
    readonly manifest: Readonly<Record<string, unknown>>;
    /**
     * 发一个宿主自己定义的请求（方法名请带上宿主的前缀，例如 "jade/command"），返回插件的回复。
     * 内核的方法（initialize、hook、shutdown、$/ 开头的）不能用
     */
    request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
    /** 进程退出时 resolve。内核不自动重启，是否重新启动由发行版决定 */
    readonly exited: Promise<{
        code: number | null;
        signal: string | null;
    }>;
    close(): Promise<void>;
}
export declare class PluginProcessError extends Error {
    constructor(detail: string);
}
export declare function spawnPlugin(opts: SpawnOptions): Promise<StdioPlugin>;
```
