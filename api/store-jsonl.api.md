# @uncarved/store-jsonl 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`.`。

## index.d.ts

```ts
import type { LogEvent, LogStore, TrustRecord, TrustStore } from "uncarved";
export declare class CorruptLog extends Error {
    readonly sessionId: string;
    readonly line: number;
    constructor(sessionId: string, line: number, cause: unknown);
}
/** 同一个会话有另一个写入者（4.3） */
export declare class ConcurrentWrite extends Error {
    readonly sessionId: string;
    constructor(sessionId: string, detail: string);
}
export interface JsonlLogStoreOptions {
    /**
     * 事件里 { type: "base64", data } 形式的内容（图片块、文档块的 source），data 至少这么多个字符时，
     * 解码后存成 <dir>/blobs/<sha256>.<扩展名>，日志的那一行里只留 "$blob": 文件名。不给时全部写在行里。
     * 读出的事件和写入的一模一样（data 放回原来的位置），内核和插件看不出区别；文件按内容命名，同一张图只存一份；没有日志再引用时由 prune 删掉
     */
    blobMinChars?: number;
    /** 最后一次 append 之后锁和文件句柄留多久（毫秒），默认 1000；0 是每次 append 写完就放掉 */
    leaseIdleMs?: number;
}
export interface PruneOptions {
    /** 最后一次写入早于这个时间（毫秒时间戳）的日志过期 */
    before: number;
    /** 现在（测试用），默认 Date.now() */
    now?: number;
    /** 正在用的会话（例如刚恢复、还没写过的旧会话）：它那一组不删。在删之前才问 */
    keep?: (sessionId: string) => boolean;
}
export declare class JsonlLogStore implements LogStore {
    #private;
    readonly dir: string;
    constructor(dir: string, opts?: JsonlLogStoreOptions);
    /** 单独存放的大块内容所在的目录 */
    get blobDir(): string;
    append(sessionId: string, events: LogEvent[]): Promise<void>;
    /**
     * 会话离开后丢掉它的写入位置，放掉锁和句柄：常驻进程开过很多会话也不会越积越多。之后再写时从文件重新确认，和第一次写一样。
     * 排在已经开始的 append 后面；resolve 时锁已经删掉，别的进程可以接着写
     */
    release(sessionId: string): Promise<void>;
    /**
     * 分块读取，内存占用与日志长度无关。
     * options.media 为 false：单独存放的内容（图片、PDF）不读，那里的 data 是空字符串；没有单独存放的（小的）照样有。
     * options.types：只要这些类型的事件，别的行不解析（坏了也不报）
     */
    read(sessionId: string, fromSeq?: number, options?: {
        media?: boolean;
        types?: readonly string[];
    }): AsyncIterable<LogEvent>;
    /**
     * 全部会话的日志：ID（小写，同文件名）和一个版本号，日志变了版本号就变（大小和修改时间）。
     * 只读目录、不读内容；目录不存在时是空的。统计全部会话的插件（jade/activity）经 jade@1.logs 用它，版本没变的不用再读
     */
    list(): Promise<{
        sessionId: string;
        version: string;
    }[]>;
    /**
     * 删掉过期的日志，返回删掉的会话 ID。过期的是：最后写入早于 before 的，以及没收到过输入、已经离开的空会话。
     * 互相引用的会话（session.started 的 parent、tool.completed 的 child，3.4）算一组，整组都过期才删，引用总能解析到。
     * 正在写（有锁文件）的会话那一组不删。删完再删掉不再被任何日志引用的内容文件（blobs/）。
     * 要读一遍全部日志，调用方自己控制频率
     */
    prune(opts: PruneOptions): Promise<string[]>;
    /**
     * 删掉这些会话（用户要删的），连同它们的子会话（日志里 parent 是它的，一层层往下）；返回删掉的会话 ID。
     * 只顺着 parent 往下找，不像 prune 那样按任意引用连成组：复制出的会话（分叉）带着原会话的 child 引用，按组删会把原会话也删掉。
     * 子会话还被留下的日志引用（例如分叉里复制来的 child）时留着它，引用总能解析到。
     * 一个会话连同子会话里有正在写（有锁文件）或 keep 的时，这个会话整个不删。删完再清理它们用过、现在没人引用的内容文件；
     * 别的没人引用的留给 prune。第一次要读一遍全部日志，之后只读变了的；给空的列表就是先读好，接着的删除不用等
     */
    delete(sessionIds: readonly string[], opts?: {
        keep?: (sessionId: string) => boolean;
        now?: number;
    }): Promise<string[]>;
}
/** 信任确认记录（7.1）：一个 .jsonl 文件，一行一条记录，只追加 */
export declare class JsonlTrustStore implements TrustStore {
    readonly file: string;
    constructor(file: string);
    has(hash: string): Promise<boolean>;
    add(record: TrustRecord): Promise<void>;
}
```
