# @uncarved/store-jsonl

[uncarved](https://www.npmjs.com/package/uncarved) 的文件存储：每个会话一个 `.jsonl` 文件，一行一个事件。另有信任确认记录的文件存储。

## 安装

```sh
npm install uncarved @uncarved/store-jsonl
```

## 用法

```ts
import { Runtime } from "uncarved";
import { JsonlLogStore, JsonlTrustStore } from "@uncarved/store-jsonl";

const store = new JsonlLogStore(".sessions"); // 目录，不存在时自动创建

const rt = await Runtime.create({ store, provider, plugins, sessionId: "demo" });
// ……进程重启后：
const resumed = await Runtime.resume({ store, provider, plugins, sessionId: "demo" });

// 截图、PDF 这类大块 base64 存成单独的文件（见下面"大块内容"）
const lean = new JsonlLogStore(".sessions", { blobMinChars: 4096 });

// 会话离开后放掉它的锁和文件句柄（见下面"单写入者"）
await store.release("demo");

// 项目层插件的信任确认记录
const trust = new JsonlTrustStore(".uncarved/trust.jsonl");
```

## 保证

- **持久化**：`append` 写入后 fsync（新建文件时还会 fsync 所在目录），resolve 即代表已落盘。
- **只追加**：已写入的事件不会被修改。删除只能整个会话删，见下面"删除"。
- **崩溃安全**：崩溃可能在文件末尾留下不完整的一行。那次写入从未 resolve，读取时忽略它，下次 `append` 前截掉。中间某行损坏则抛出 `CorruptLog`，不做任何修复。
- **单写入者**：`append` 持有 `<id>.jsonl.lock`（独占创建）。另一个进程或实例也在写同一个会话时抛出 `ConcurrentWrite`。持锁进程已经不在、或者锁超过 60 秒没有刷新时，锁视为失效并被接管。
- **锁和句柄按会话租用**：一次 `append` 之后锁和日志的文件句柄先留着，接着的 `append` 只检查文件大小、写入、fsync，不再建锁、打开文件（Windows 上这两样比 fsync 还贵）。空闲 `leaseIdleMs`（构造选项，默认 1000 毫秒，`0` 是每次写完就放掉）、调用 `release(sessionId)`、写入失败时放掉；拿得久的锁每 20 秒刷新一次时间，不会被当成失效；进程退出时删掉还拿着的锁。代价是别的写入者最多多等 `leaseIdleMs`。同一个实例里对同一个会话的 `append` 和 `release` 在内存里排队。`release` 返回的 promise resolve 时锁已经删掉。
- **内存占用与日志长度无关**：`read` 分块读取；`append` 前检查末尾残行时只从文件末尾往前读。

## 大块内容

构造时给 `blobMinChars`：事件里 `{ type: "base64", data }` 形式的内容（图片块、文档块的 `source`），`data` 至少这么多个字符时，解码后存成 `<目录>/blobs/<sha256>.<扩展名>`（`jpg`、`png`、`pdf`……，直接能打开），行里只留 `"$blob": "<文件名>"`，键的位置不变。

- **读出的事件不变**：`read` 把内容放回 `data`，和写入的逐字节一样。读总是认引用，不管实例有没有开这个选项。
- **先落盘内容，再写行**：内容文件先写临时文件、fsync、改名，之后才写引用它的行。文件按内容命名，同一张图只存一份；`prune`、`delete` 删完日志后，删掉不再被任何日志引用的内容文件。
- **只认规范的 base64**：有空白、填充不对的 `data` 解码再编码回不到原样，照旧写在行里。
- **不要图片内容时**：`read(id, fromSeq, { media: false })` 不读单独存放的文件，那里的 `data` 是空字符串；写在行里的（小的）照样有。
- **引用的文件不见了**：`read` 抛出 `CorruptLog`（带行号）。复制、备份日志时要连 `blobs` 目录一起。
- **旧版本读不了**：不认 `$blob` 的旧版本读到的图片块没有 `data`。

## 删除

- `prune({ before, keep? })`：删掉过期的日志（最后写入早于 `before` 的，以及没收到过输入就离开的空会话），返回删掉的会话 ID。互相引用的会话（`session.started` 的 `parent`、`tool.completed` 的 `child`）算一组，整组都过期才删。要读一遍全部日志，调用方自己控制频率。
- `delete(sessionIds, { keep? })`：删掉这些会话和它们的子会话（顺着 `parent` 往下找）。子会话还被别的留下的日志引用时留着它。
- 两者都不删正在写（有锁文件）或 `keep` 返回 true 的会话。

## 限制

- **只支持本机文件系统。** 锁是否失效靠锁文件里的 pid 判断（`process.kill(pid, 0)`），pid 只在同一台机器、同一个 pid 命名空间里有意义。不要把存储目录放在 NFS、SMB 等网络文件系统上，也不要让不同容器（各自的 pid 命名空间）共享同一个目录：别的机器或容器上的写入者会被误判为已退出，锁被接管，单写入者的保证就失效了。
- **崩溃后 pid 被别的进程占用。** 持锁进程崩溃后，如果它的 pid 恰好分给了另一个仍在运行的进程，锁要等到超过 60 秒才会被接管，在此之前 `append` 等待 10 秒（加上最多 `leaseIdleMs`）后抛出 `ConcurrentWrite`。急用时可以手动删除 `<id>.jsonl.lock`。（重启后 pid 和崩溃前相同的情况，例如容器里的 pid 1，会立即被识别为失效的锁。）
- **会话 ID 不区分大小写。** 文件名一律用小写，`abc` 和 `ABC` 在所有平台上都是同一个会话（Windows、macOS 默认的文件系统本来就不区分大小写，统一之后各平台行为一致）。Windows 的设备名（`con`、`nul`、`com1` 等）不能用作会话 ID。

## 错误

| 类 | 何时抛出 |
|---|---|
| `CorruptLog` | 日志中间某行无法解析，或者它引用的内容文件不见了。带 `sessionId`、`line` |
| `ConcurrentWrite` | 同一个会话有另一个写入者。带 `sessionId` |

## 许可证

MIT
