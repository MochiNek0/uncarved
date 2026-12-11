# Jade / Desktop 性能优化

> 首次审查：2026-12-09；同日按代码复核并实施第一批
> 第二次复核：2026-12-11，实施第二批；按实测重定 JSONL 写入的方案，同日实施（3.6）
> 范围：`apps/jade`、`apps/desktop`、`packages/kernel`、`packages/jade-api`、`packages/store-jsonl`

## 1. 结论

卡顿主要来自三类原因：

1. **长内容全量重算**：流式 Markdown 每次刷新都重新解析全文；RPC 接收大消息时反复复制缓冲区。
2. **长会话全量重放**：桌面后端每次翻页、取详情都要重读并重放整个会话日志，还要为页里每个工具项重读全部文件快照。
3. **逐条同步 I/O 与深拷贝**：JSONL 每个事件单独加锁、打开文件、写入、`fsync`；内核事件写入和通知时各 `structuredClone` 一次。

第一批、第二批解决了前两类。第三类按真实日志测过，主要开销不在 `fsync`，而在每次都加锁、打开文件；已改成按会话租用锁和句柄（3.6）。内核 group commit 实测收益小，暂不做（5.1）。

## 2. 状态总览

| 项 | 优先级 | 状态 |
|---|---|---|
| RPC 接收缓冲线性化 | P0 | ✅ 第一批 |
| Desktop 流式 Markdown 增量渲染 | P0 | ✅ 第一批 |
| Desktop 后端 `itemsOf` 结果缓存 | P1 | ✅ 第一批 |
| 翻页补写文件 diff：快照只读一次，结果按调用缓存 | P1 | ✅ 第二批 |
| 重放结果接着算新事件（原"历史增量索引"） | P1 | ✅ 第二批 |
| JSONL 写入：锁和文件句柄按会话租用 | P1 | ✅ 第二批 |
| 内核 group commit | P3 | 暂不做，实测收益小（5.1） |
| 内核事件深拷贝边界 | P2 | 待做，收益有限 |
| 只为取 `lastSeq` 克隆整个状态 | P3 | 顺手可做 |
| Hook 索引 | P3 | 顺手可做 |
| 远程插件 stderr 批量 | P3 | 低优先 |
| Desktop 虚拟列表 | P3 | 暂不做，需要 profiling 证据 |
| CLI 流式折行缓存 | — | 已经是增量的，删除此项 |
| Diff 计算上限 | — | 已有，不需要再做 |

## 3. 已完成

### 3.1 RPC 接收缓冲线性化

**位置**：`packages/jade-api/src/rpc.ts` `Rpc.feed`

**原问题**：每来一块数据都执行 `this.#buf += chunk`，然后从缓冲区开头找 `\n`，每处理一行再 `slice` 剩下的部分。一条大消息分成很多小块到达时是 O(n²)。

**做法**：未完成的一行分块存在 `#parts` 数组里。只在新到的这一块里找换行，因为之前的块里一定没有换行。找到换行时才 `join` 拼成一行。`\r\n` 跨块、空行、垃圾行的处理方式不变。

**结果**（16 MiB 单条消息）：

| 分片 | 改前 | 改后 |
|---|---:|---:|
| 16 KiB | 1301 ms | 10 ms |
| 64 KiB | 350 ms | 9 ms |
| 256 KiB | 89 ms | 8 ms |

**测试**：`packages/jade-api/test/rpc.test.ts`，覆盖逐字符喂入、CRLF 跨块、空行、垃圾行、U+2028、未结束的行，以及 16 MiB 消息的耗时上限。

### 3.2 Desktop 流式 Markdown 增量渲染

**位置**：`apps/desktop/src/markdown.ts` `streamMarkdown`；`apps/desktop/src/ui/Conversation.tsx` `StreamingMarkdown`

**原问题**：流式回复和流式思考每次刷新都对全文执行 `renderMarkdown`（含代码高亮），然后整段设置 `innerHTML`。后端本来就按 30 ms 合并 delta（`frontend.ts` `DELTA_FLUSH_MS`），所以初稿里"合帧"这一步不需要再做；问题在于每帧都处理全文。

**做法**：
- 用 `md.parse` 解析尚未固定的部分。倒数第二个顶层块之前的 token 渲染一次，追加到页面上，之后不再动。每次只重新解析、渲染最后两块。
- 要留两块而不是一块，是因为 `1. a\n\n2` 会被解析成"列表 + 段落"，等 `. b` 到达后，那个 `2` 又接回前面的列表。setext 标题、表格分隔行、懒惰续行这些往回影响的写法，最远也只够得着最后一两块。
- 页面上块直接放在 `.md` 元素下面，不加包裹层，因为样式里的 `.md > :last-child` 等选择器要能选中它们。
- 文本不是上次的延续时（`reset`）整段重建。
- 已知例外：写在后面的链接引用定义（`[x]: url`）流式期间不生效。回复完成后，最终的 assistant 项会整段重新渲染，那时就正确了。

**结果**（5 万字符，每次增加 1k 字符，累计耗时，含高亮）：约 700 ms → 约 26 ms。浏览器的 HTML 解析和布局也从"每次整段"变成"每次最后两块"。

**测试**：`apps/desktop/test/markdown.test.ts`。用标题、列表续号、引用、代码围栏、表格、缩进代码、CRLF 等样例，分别按 1、3、7、40 个字符一块喂入，每一步都断言"已固定的 + tail"与整段渲染的结果逐字节相同。

### 3.3 Desktop 后端 `itemsOf` 结果缓存

**位置**：`apps/jade/plugins/desktop/frontend.ts` `replayed`

**原问题**：`session/items`（翻页）、`session/watch`、`item/details`、`turn/diff` 每次都执行 `itemsOf(await history())`，也就是重读整个 JSONL 日志、重放成对话项。

**做法**：
- 重放结果记在会话的 `Feed`（标签页或被 watch 的子会话）上，连同算到的 seq。
- `/clear`、`/resume` 换了会话时清掉缓存。标签页关闭后缓存随之释放。
- 需要原图的 `item/details`（`originals: true`）不走缓存，这种请求很少。

第一批里，来了新事件缓存就失效、整段重算。第二批改成接着算，见 3.5。

**测试**：`apps/jade/test/desktop.test.ts`。恢复的会话先翻页、取详情（会写入缓存），再跑新的一轮，断言 `session/items` 返回的是新内容。

### 3.4 翻页补写文件 diff：快照只读一次，结果按调用缓存

**位置**：`apps/jade/plugins/undo/checkpoint.ts` `Checkpoints.list`；`apps/jade/plugins/desktop/frontend.ts` `withWritten`

**原问题**：从日志重放出的写文件卡片没有 diff，`session/items` 给页里每个已完成的工具项调用 `undo@1.written` 来补。`written` 每次都执行 `checkpoints.list`：读取并 `JSON.parse` 这个会话的全部快照文件，每个文件都带着写入前后的完整内容。然后每项再算一次 `diffLines`。每页的开销是"工具项数 × 快照数"，而且 3.3 的缓存管不到这一段，每次翻页都重来。

**做法**：
- `Checkpoints.list` 对同一个目录的并发调用共用一次读取。正在读的时候如果又存了新快照，之后的调用不再共用这次读取，所以存好之后再查一定能看到新快照。存快照的计数放在模块级，插件实例和每个会话的实例共用。
- `withWritten` 按 `toolUseId` 把算好的 diff 块（或者"没写文件"）记在 `Feed.written` 上。执行完的调用写了什么不会再变。`/clear`、`/resume` 时清掉。

**结果**（每页 50 个工具项，每个快照约 20 KB）：

| 快照数 | 改前 | 改后（第一次翻到） | 改后（翻回看过的） |
|---:|---:|---:|---:|
| 100 | 180 ms | 28 ms | 不读快照 |
| 300 | 610 ms | 72 ms | 不读快照 |

**测试**：`apps/jade/test/undo.test.ts` `Checkpoints.list`：同时要的共用同一次读取，每个调用方拿到各自的数组；另一个实例存了快照后，即使之前的读取还没结束，再要也能看到新快照。`desktop.test.ts` 已有的"恢复后写文件卡片的 diff 和执行时一样"继续通过。

### 3.5 重放结果接着算新事件

**位置**：`apps/jade/plugins/desktop/items.ts` `replayOf`；`frontend.ts` `notice`、`replayed`

**原问题**：3.3 的缓存在会话跑着的时候每来一个事件就失效。初稿想用 `LogStore.read(sessionId, fromSeq)` 只读新增的事件，但 JSONL 的 `read(fromSeq)` 也是从文件开头逐行 `JSON.parse`，再跳过旧事件（`store-jsonl` `read`），省不了多少。

**做法**：不读日志。`itemsOf` 本来就是逐个事件喂给 `Items` 的，拆出 `replayOf`，保留 `Items` 和按 id 存的对话项。`notice` 收到事件时：
- 事件的 seq 正好是缓存算到的 seq + 1 时，接着喂给缓存；
- seq 不大于缓存算到的 seq 时跳过：读日志时它已经落盘，已经算进去了；
- 接不上时丢掉缓存，下次重算；
- 收到 `plugins.changed` 时也丢掉缓存：renderer 可能变了，旧的项要按新的 renderer 重算，和以前整段重算的结果一样。

`replayed` 记下的 seq 是读到的日志里最后一个事件的 seq，而不是请求开始时 `feed.lastSeq` 的值。读完日志后、回到 `replayed` 之前又到了事件的，这次结果不记。

**结果**：只在第一次翻页、取旧详情时读日志、重放一次，之后会话不管跑没跑都不再读日志。

**测试**：`apps/jade/test/desktop-items.test.ts` `replayOf`：一段含文字、工具调用（成功和失败）、结束的日志，在每个位置切开，前一段重放、后一段接着喂，对话项和展开内容都和整段重放相同。`desktop.test.ts` 中"恢复的会话先翻页，再跑新的一轮"现在走的是接着算的路径。

### 3.6 JSONL 写入：锁和文件句柄按会话租用

**位置**：`packages/store-jsonl/src/index.ts` `JsonlLogStore.append`、`release`；`apps/jade/src/session.ts` 会话结束、离开时 `await release`

**原问题**：每个事件都要建锁文件、打开日志、`stat`、写入、`fsync`、关闭、删锁文件。Windows 上锁和打开、关闭比 `fsync` 本身还贵（4.4）。

**做法**：
- 拿到锁之后先不放，日志句柄也开着。接着的 `append` 不再建锁、打开文件，只 `fstat` 比对大小、写入、`fsync`。每次 `append` 仍然要等 `fsync` 完成才返回，持久化保证不变。比对大小照旧，别的写入者照样被发现（`ConcurrentWrite`）。
- 以下情况放掉锁和句柄：最后一次 `append` 之后空闲 `leaseIdleMs`（默认 1 s，计时器不拖住进程退出）、`release(sessionId)`、写失败（同时丢掉记着的结尾，下次从文件重新确认）。`leaseIdleMs: 0` 是原来的行为。
- 一直在写、锁持有超过 20 s 时，下次 `append` 用 `utimes` 更新锁文件的时间，别的进程不会按 `LOCK_STALE_MS`（60 s）把活着的锁当成失效的。
- 同一实例对同一会话的 `append`、`release` 在内存里排队，一次一个。原来靠锁文件互斥：同一进程的第二个 `append` 每 10 ms 轮询一次锁。
- 进程退出（`exit` 事件）时同步删掉还租着的锁文件，免得 `prune`、`delete` 把这些会话一直当成正在写。`kill -9` 之类来不及删的，锁里是已经不在的 pid，下一个进程照旧接管。
- `release` 改为返回 Promise，resolve 时锁已经删掉。`session.ts` 先 `await release` 再放会话锁（`#unlock`），别的进程接着打开这个会话时不用等。

**语义变化**：
- 别的实例、进程要写同一个会话时，最多多等 `leaseIdleMs`。同一会话本来就只有一个写入者（会话锁），这只在出错时才会遇到。
- `prune`、`delete` 把租着的会话当作正在写，不删。打开着的会话本来就靠 `keep` 不删，会话离开时已经 `release`。

**结果**（同一台机器上新旧版本交替跑三次，每次写 300 个单事件）：每事件 3.5 ms → 1.6 ms。按每轮约 107 个事件算，一轮少花约 0.2 s；在机器负载高、杀毒软件扫描新文件时，原来建锁、删锁要贵得多（同一个测试曾测到 6.6 ms）。

**测试**：`packages/store-jsonl/test/store.test.ts`：
- 写完锁还在，接着写不再拿锁，空闲后锁没了；活着的进程持锁时等待，死掉的进程的锁直接接管；
- 另一个实例等租约空闲放掉后能写；本实例之后再写时发现文件变了，报 `ConcurrentWrite`，然后从文件重新确认结尾，接着写对的 seq；`release` 之后锁立刻没了；
- 一直在写时锁文件的时间会更新；
- 同一实例同时追加同一个会话：排队写，重复的 seq 照样被拒绝；
- 租着的会话 `prune`、`delete` 都不删，`release` 之后照常删；
- 子进程写完不放锁直接退出：退出码 0（计时器没拖住），锁文件被删掉。

准备 `prune`、`delete` 测试用的日志的 store 改成 `leaseIdleMs: 0`。原有的两个实例交替写、并发写同一个 seq 的测试不改也通过，只是会多等一个 `leaseIdleMs`。

## 4. 复核时修正的判断

### 4.1 虚拟列表：从 P0 降到 P3

初稿以"5000 条历史会话的 DOM 节点数有界"作为验收标准。但 `apps/desktop/src/store.ts` 已经有 `MAX_ITEMS = 500` 上限和分页，DOM 数量本来就是有界的。变高虚拟列表需要处理图片、代码块、折叠卡片和宽度变化后的重新测量，风险高。

要等 profiling 证明 500 项的渲染、布局成本确实是瓶颈再做。

### 4.2 Diff：已经有上限，删除此项

初稿说"`apps/desktop/src/diff.ts` 使用完整动态规划"，这不对。那个文件只是解析 patch。真正计算 diff 的是 `packages/jade-api/src/diff.ts`，它已经：

- 先去掉相同的开头和结尾，只对中间部分求 LCS；
- 中间部分行数乘积超过 400 万（`MAX_CELLS`）时，整段显示为删除加新增；
- 后端在 `turn/diff` 中，patch 超过 1 MB 时只返回 `tooLarge`。

2000×2000 行全变化约 31 ms，正好在上限以内。这已经是最坏情况，可以接受。

### 4.3 CLI 流式折行：已经是增量的，删除此项

`apps/jade/plugins/tui/tui.ts` 的 `live` 只留最后一行没写完的文本，写完的行逐行交给 `markdownStream`（`flushLive`），不会重排全文。思考收起时只排最后一行（`thinkingRow`），每 50 ms 合并重绘一次。没有要优化的地方。

### 4.4 JSONL：慢在锁和打开文件，内核 group commit 收益小

初稿把逐条写入的开销归给 `fsync`，并提出在内核里 group commit。第二次复核实测后，两点都要修正。

**实测一：开销在哪**（Windows，本机 SSD，逐步计时，每事件）：

| 步骤 | 耗时 |
|---|---:|
| 建锁文件、写入 pid、关闭 | 1.2–1.4 ms |
| 打开日志 | 0.5–0.7 ms |
| `stat` + 写入 | 0.3 ms |
| `fsync` | 1.5–1.6 ms |
| 关闭日志 | 0.2 ms |
| 删锁文件 | 0.6–0.7 ms |
| 合计 | 4.2–4.9 ms |

`fsync` 只占三分之一左右；加锁、解锁和打开、关闭文件占了一半以上。

**实测二：真实会话里写入是什么样的**（`~/.jade/sessions` 里 45 个会话，10797 个事件，101 轮）：

- 平均每轮约 107 个事件，大多在关键路径上：先写 `model.requested` 才调模型，先写 `tool.decided` 才执行工具，先写 `tool.completed` 才进下一步。
- 35% 的事件在上一条写完后 15 ms 内就写入，看上去像能合批。但主要是 `tool.decided`（这类事件里 77% 是紧跟着写的），而内核是逐个 `await #decideTool` 的（`#execute` 的 `DecideTools` 分支）：下一个调用要等上一个落盘后才开始审批。这是串行链，不是排队，group commit 合并不了。
- 真正同时排队的只有并行工具同时完成、插件 observe 写入这类情况，紧跟着写的连续段多数只有 2 条。

所以先做存储层的租约（3.6），它对每个事件都有效，也不改内核；内核 group commit 降为 P3（5.1）。

## 5. 待做

### 5.1 内核 group commit（P3）

**位置**：`packages/kernel/src/runtime.ts` `#write`

只对同时排队的写入有用（4.4），要乐观地对排队事件先算 `step`、写失败时整批回滚，碰的是内核持久化语义。租约做完后，先统计每轮写日志的总耗时，以及 `#writes` 队列里同时排队的深度。只有并行工具多的轮次仍然明显慢时才做，前提不变：先补恢复测试，写失败时状态不提前提交，关闭会话时写完没写完的批次。

### 5.2 内核事件深拷贝边界（P2）

**位置**：`packages/kernel/src/runtime.ts` `#write`（写入前 `structuredClone(data)`，通知时 `structuredClone(event)`）

两次拷贝都有用途：第一次防止调用方之后修改日志内容（I-5），第二次防止订阅者修改状态。只有大工具输出、图片时才明显。如果要做，先明确所有权约定，并加上"订阅者修改事件不影响状态"的回归测试，不能直接删掉。

### 5.3 只为取 `lastSeq` 克隆整个状态（P3）

`Runtime.state` 每次都 `structuredClone` 整个状态，包括全部消息和图片。有几处只为取一个字段也用了它：`session.ts` 会话结束时取 `lastSeq`、超时提示时取 `phase` 和 `batch`（取了两次），`desktop/frontend.ts` 打开和恢复会话时取 `lastSeq`，`jade/approval` 每次 `awaiting` 时取 `batch`。这些都不在热路径上，但加一个 `lastSeq` 访问器（和现有的 `phase` 一样）就能省掉，零风险。

### 5.4 Hook 索引（P3）

**位置**：`packages/kernel/src/hooks.ts` `ordered`

每次分发 hook 都要过滤并排序全部 hook。改成在 `add` 时失效、按扩展点缓存排好序的列表，改动很小。但插件只有几十个，收益也小，可以顺手做。

### 5.5 远程插件 stderr 批量（P3）

**位置**：`apps/jade/src/remote.ts`

只有插件大量刷 stderr 时才会感觉到，用环形缓冲区按时间批量上报即可。

## 6. 暂不建议

- 不全局重构 Solid store，也不更换状态管理方案。
- 不直接删除 `structuredClone`。
- 不在 `fsync` 之前就让 `append` 返回，也不让多个工具的审批并行起来去重叠 `fsync`：两者都改变持久化或审批顺序的语义。
- 测量排队深度之前，不做内核 group commit。
- 没有 profiling 证据之前不引入虚拟列表。
- 现在不优化安装包体积，主要矛盾是交互链路和事件循环阻塞。

## 7. 验证方式

每个优化项合入前：

```bash
bun run typecheck
bun test
```

涉及桌面端渲染的改动，还要在真实窗口里验证：

- 5 万字符以上的流式回复和流式思考：代码围栏、列表、引用、表格显示正确，结束后与整段渲染一致；
- 长会话往上翻页、展开旧工具详情；
- 图片、代码块、Diff、折叠卡片混合的会话；窗口宽度变化。

涉及内核和存储的改动，还要验证：崩溃恢复、写失败时状态不提前提交、事件 seq 连续、插件修改订阅到的对象不会污染状态、锁被正确接管和释放。

测量脚本（不进仓库）：真实日志里事件间隔的统计按事件的 `at` 算；`at` 是轮到这个事件写入时才取的，所以排队等写入的事件会紧跟着上一条落盘的时间。
