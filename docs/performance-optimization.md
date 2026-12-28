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
| 只为取 `lastSeq` 克隆整个状态 | P3 | ✅ 2026-12-18（`Runtime.lastSeq`、`session.ts` 改用 `phase`/`lastSeq`） |
| Hook 索引 | P3 | ✅ 2026-12-18（`HookBus` 按扩展点缓存排序结果） |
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

### 5.3 只为取 `lastSeq` 克隆整个状态（已完成，2026-12-18）

`packages/kernel/src/runtime.ts` 新增 `Runtime.lastSeq` 访问器；`apps/jade/src/session.ts` 结束子会话时改用 `s.rt.lastSeq`，超时归因先读 `s.rt?.phase` 再取 `batch`，不再为读单字段克隆整份会话状态。`packages/kernel/test/kernel.test.ts` 已补回归测试。

### 5.4 Hook 索引（已完成，2026-12-18）

`packages/kernel/src/hooks.ts` 的 `HookBus` 按扩展点缓存排好序的 hook 列表，`add()` 时按扩展点失效；内部 `transform`/`gate`/`observe` 直接复用缓存，公开的 `ordered()` 返回浅拷贝以防调用方污染缓存。`packages/kernel/test/kernel.test.ts` 已补回归测试。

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

## 8. 启动与首屏优化（2026-12-18）

这一节记录 `jade --web`、`jade --desktop` 的启动和首屏基线、已经做的改动，以及还没有做的项。测量环境：Windows 11 10.0.22631、i5-1340P、31.7 GB RAM、Node 22.22.3、jade 0.9.2、Headless Chrome 159；干净的临时 `JADE_HOME` 和空工作区，测量脚本是临时的（未进仓库）。

### 8.1 实测基线

**启动时间（中位数，受机器负载有波动）：**

| 阶段 | 时间 | 说明 |
|---|---:|---|
| `node -e ""` | 60 ms | 纯 Node 进程启动和退出 |
| `jade --version` | 119 ms | Node + bin + `dist/main.js` 加载，不启动插件 |
| `jade --web` 启动到打印 URL | 286–332 ms | 首次冷启动约 332 ms，重复运行约 286 ms |
| `/ws` 连接 → `jade --desktop` `initialize` 回复 | 346–418 ms | 直接起 `jade --desktop` 约 310 ms，差约 35 ms 是 webui 和 WS 中继 |
| 进程就绪后再发 `initialize` | 46 ms → 12 ms（优化后） | 原来主要等 `git rev-parse` |
| 浏览器导航 → `load` | 102–126 ms | 新鲜浏览器缓存、首屏 JS/CSS 全部加载执行 |
| 浏览器导航 → splash 消失、界面可用 | 608–767 ms | 包含第一个工作区的 `jade --desktop` 启动和握手 |
| 完整：`jade --web` 启动 → 界面可用 | 约 0.97–1.16 s | 前端静态加载只占约 10%，主要成本是两个 jade 进程串行启动 |

**优化前 `jade --desktop` 的内部拆解（310 ms 左右）：**

| 阶段 | 时间 | 占比 |
|---|---:|---:|
| Node 启动到 `bin/jade.js` 入口 | 25 ms | 8% |
| bin 入口 → `main()` 开始（bin + `dist/main.js` 及 core 依赖） | 59 ms | 19% |
| `planPlugins`（43 个内置插件清单、配置、依赖解析） | 13 ms | 4% |
| 插件激活（43 个插件） | 137 ms | 44% |
| 其中模块加载/编译 / `process(ctx)` | 约 131 ms / 约 20 ms | 模块加载占绝大多数 |
| `initialize` 里的 `gitBranch`（其中 `git rev-parse` 约 28 ms） | 31 ms | 10% |
| 其他前端初始化 | <5 ms | — |
| Windows 进程创建、管道和调度差额 | 约 35–40 ms | 12% |

最慢的插件激活是 `jade/computer`（约 18 ms）、`jade/desktop`（约 15.5 ms）、`jade/fs`（约 13 ms）、`jade/web`（约 12 ms）、`jade/models`（约 9 ms）。`node --cpu-prof` 显示主要热点是 ESM `compileSourceTextModule`（68 ms self time，约 14%）、模块 loader/resolve 和文件 stat，不是插件 `process()` 执行本身。

**内存（工作集 / 私有字节，MB；Windows 上工作集把共享内存整份计入）：**

| 场景 | 工作集 | 私有字节 | 说明 |
|---|---:|---:|---|
| 仅 `jade --web` | 84.5 | 84.0 | Node 进程 73.9 / 78.7，另有 conhost 约 10.6 / 5.3 |
| 1 个工作区 | 166.3 | 166.3 | `jade --web` 约 74 MB + `jade --desktop` 约 71 MB + 两个 conhost |
| 2 个工作区 | 238.7 | 231.1 | 每多一个工作区约增加 71 MB 工作集 |
| 页面 JS 堆 | — | — | JSHeapUsed 3.7 MB，JSHeapTotal 约 6.3 MB，DOM 约 1186 节点 |
| Headless Chrome 整棵树 | 557 | 242 | 12 个进程；不代表 Tauri WebView2，外壳和 WebView2 还没测 |

**Web 首屏产物（优化后，2026-12-18）：** 首屏 JS 211.2 KB（gzip 74.8 KB）+ CSS 73.9 KB（gzip 14.4 KB），合计 285.1 KB（gzip 89.2 KB），相比基线（JS 500.3 KB / 174.5 KB gzip + CSS 81.3 KB / 16.3 KB gzip，合计 581.6 KB / 190.8 KB gzip）raw 减少 51.0%、gzip 减少 53.2%。`markdown`（103.6 KB / 43.7 KB gzip）、`hljs`（63.4 KB / 21.0 KB gzip）、`Conversation` / `Blocks` / `Panel` / `Settings` / `Trace`、`Temml-Local.css`（5.6 KB / 1.8 KB gzip）均已延后加载，`semver`（26.6 KB / 8.3 KB gzip）已移除；`Terminal`（334.2 KB / 84.4 KB gzip）和 `Temml`（204.5 KB / 60.7 KB gzip）保持延后加载。

### 8.2 已完成

- `apps/jade/webui`（提交 `ed4058d`、`50e5ee9`）：终端改成第一次开终端 tab 时才加载；拆分 vendor chunk；Temml 第一次渲染公式时才加载，加载完成后通过数学版本信号重渲染。
- `jade/fs`：`picomatch` 不再顶层导入，改成第一次编译 glob 时才 `await import("picomatch")`；`globMatcher` 改为异步，`glob` 和 JS `grep` 调用点相应 await。
- `jade/web`：`node:dns/promises` 不再顶层导入，改成第一次真正解析主机名时才加载；`htmlparser2` 原本就已在解析 HTML 时动态加载；进一步将搜索服务元数据与配置解析拆到 `providers.ts`，`web.ts`（`webTools`）改为 `session()` 时动态 import。
- `jade/desktop`：`thumb.ts` 不再顶层导入 jpeg-js/pngjs 的 vendor，改成第一次缩 PNG/JPEG 时按需取打包好的 vendor（保留同步 `thumbnail` / `withThumbs` API）；`activity.ts` 改为在 `activity` 请求时动态 import。
- `jade/computer`：拆出轻量的 `describe.ts`（`describeSteps`、`realtimeOf`、`KEEP_READS`、`USE_COMPUTER`），`delegate.ts` 不再静态依赖 `tool.ts`；`delegate`、`tool`、当前平台驱动、`browser`、`speech`、`lock` 全部改成在开启 computer use、进入会话、打开设置或真正执行时才加载。未开启 computer use 时，启动基本不加载 computer 的实现。
- `jade/desktop` 的 `initialize`：`gitBranch` 改为同步读 `.git/HEAD`，支持普通仓库、子目录、worktree/子模块（`.git` 文件的 `gitdir:`）、`GIT_DIR` 和分离 HEAD；不再每次握手 spawn `git rev-parse`。进程就绪后 `initialize` 从约 46 ms 降到约 12 ms。空仓库（还没有 commit）现在也能从 HEAD 读到分支名，不再因为 `git rev-parse` 报错而返回 `undefined`。
- `jade/models`：将 `ModelRef`、`serviceId`、`publicId`、`describeService`、`groupOf` 拆到轻量的 `ref.ts`；`configure.ts` 改为在 `quiet()` 与 `/model` 命令执行时动态 import，`images.ts` 改为在请求确实包含媒体块时与 `vendor.ts` 一起动态 import。
- Node 编译缓存（`apps/jade/bin/jade.js`）：在 Node ≥22.18 下自动调用 `module.enableCompileCache()`，默认缓存到 `$JADE_HOME/cache/node-compile`（Node 自动按版本/架构分目录并按内容失效；尊重 `NODE_DISABLE_COMPILE_CACHE` / `NODE_COMPILE_CACHE`，进程退出前调用 `flushCompileCache()`，只读目录静默降级）。
- `jade/webui` 首个工作区预热（`apps/jade/plugins/webui/server.ts`、`index.ts`）：启动时若已知目标工作区（命令行参数或非主目录的当前目录），监听就绪后立即在后台预热对应的 `jade --desktop` 子进程（沿用 `--safe`），首个匹配的 `/ws?cwd=...` 直接认领，无人认领则按空闲超时（默认 15 s）或关闭服务时回收。`apps/jade/test/webui.test.ts` 已补覆盖测试。
- Web 首屏减包与静态资源压缩/缓存：
  - `apps/jade/webui/src/updates.ts` 用内置 SemVer 2.0.0 比较替代 `semver`（省 26.6 KB / 8.3 KB gzip）；
  - `Temml-Local.css` 从 `web.tsx` 移入 `markdown.ts` 的 `loadMath()` 按需加载（省 5.6 KB CSS）；
  - `Shell.tsx` 对 `Conversation`、`Panel`、`Settings`、`Trace` 改为 `lazy(...)` + `<Suspense>`，并将 `markdown`（103.6 KB）和 `hljs`（63.4 KB）随之移出首屏（`Panel` 首次打开或有 tab 时挂载并保持常驻，不打断终端）；
  - `jade/webui` HTTP 服务为静态资源和插件 `client.js` 增加内存缓存 + gzip 压缩（`Vary: Accept-Encoding`）+ `ETag` / `If-None-Match` 304 校验与 `HEAD` 支持，插件 `client.js` 改为 `Cache-Control: private, no-cache` + `ETag`；
  - `apps/jade/scripts/build-plugins.ts` 增加首屏 JS/CSS 体积预算校验（当前限额 JS 280 KB / 100 KB gzip、CSS 95 KB / 22 KB gzip）。
- `jade --web` 轻量化启动（`Manifest.frontend.sessions: false`）：`apps/jade/src/host.ts` 对无会话前端只激活前端自身及其声明依赖（`jade/webui` 仅激活 1 个插件而非全部 43 个），`jade@1.plugins()` 仍基于 `plan.entries` 返回完整插件清单。同环境实测 `jade --web` 就绪时间从 **571–593 ms 降至 346–352 ms（约 -40%）**，端到端（`web` 就绪 + 100 ms 页面加载 + 预热 `/ws` 握手）从串行 **1306 ms 降至 1031 ms**。
- 通用插件懒激活（`Manifest.activation: "eager" | "session" | "on-demand"`）：`apps/jade/src/host.ts` 支持将不提供进程级服务/命令的插件延后到首次创建/打开会话（`prepareSession()`）或显式 `plugin/call`（`ensureActive()`）时按拓扑依赖再加载；已将 9 个会话级内置插件（`budget`/`continue`/`hooks`/`repeats`/`scratch`/`screenshot`/`ask`/`task`/`todo`）设为 `"activation": "session"`。
- 非首屏插件 `client.js` 清单懒加载（`Manifest.clientPages`）：`jade/models`、`jade/modes`、`jade/schedule`、`jade/settings` 在 `plugin.json` 声明静态页元数据，`apps/jade/webui/src/slots.ts` 启动时先按清单登记导航项与隐藏命令、不下载 `client.js`，首次打开该页时再按需动态 import 并无缝切换为真实页面，首屏再省 4 个请求与 96.6 KB（27.7 KB gzip），首屏总 HTTP 传输降至 **91.3 KB gzip**。
- 大仓库 `git check-ignore` 优化（`apps/jade/plugins/webui/files.ts`）：非 git 目录直接跳过不再 spawn `git`；同仓库并发/连续展开目录按 12 ms 微批合并为单次 `git check-ignore -z --stdin`；结果按目录与 `.gitignore` mtime 缓存 10 s。

### 8.3 待做

按目前收益和改动量排序：

1. **`jade/desktop` 剩余自身模块与更多懒激活插件**（P3）
   - `jade/desktop` 的 `frontend`/`items`/`trace`/`ui`/`usage` 仍在启动路径；`jade/models`/`jade/approval`/`jade/fs`/`jade/undo` 等核心插件后续按实际 profile 再评估进一步拆分或懒激活。

2. **运行时和长会话性能**（需要先 profile，P3）
   - 长会话（数百项、很多工具卡片/代码块）的渲染和重渲染成本、流式长回复最后两块的重解析成本；没有 profiling 证据前不引入虚拟列表（已有 `MAX_ITEMS = 500` 上限）。
   - 终端 `scrollback: 5000` 多终端时的内存。
   - 每个工作区 `jade --desktop` 常驻约 71 MB Node + conhost；如果内存成为目标，再按 `docs/design/desktop.md` 2.2 评估一个进程承载多个 `PluginHost` 的核心方案，不要为省几十 MB 破坏项目层插件隔离。

3. **完整桌面基准还没做**（`docs/design/desktop.md` 第 11 节第 7 步）
   - 本次只测了 `jade --web` + `jade --desktop` + Headless Chrome 页面；还没有在真实 Tauri 窗口里采样外壳 + WebView2 全部进程的内存和启动时间，也没有开 1 个工作区跑 N 轮、再开 3 个工作区的场景。
   - 下一步用真实桌面窗口采样，对照 G4（外壳 < 150 MB，一个窗口一个会话），把结果记进 `apps/jade/docs/benchmarks.md`；最好把可复现的基准脚本也放进仓库。

## 9. 工作区进程的内存（2026-12-27）

Windows 11、Node 24.19，`jade --desktop` 单个进程，两个真实会话的拷贝：打开、取两页对话项、空闲 13 秒。工作集，MB：

| 会话 | 阶段 | 改动前 | 改动后 |
|---|---|---:|---:|
| 190 张图（161 MB）、日志 1.2 MB | 打开后 | 358–547 | 285 |
| | 峰值 | 739 | 460 |
| | 看过历史、空闲 | 500–517 | 311 |
| 日志 3.9 MB，没有单独存放的图 | 打开后 | 119–123 | 91–107 |
| | 看过历史、空闲 | 83–88 | 84 |
| 新会话，说了一句话 | 刚说完 | 75 | 70 |
| | 空闲 | 67 | 67 |

取一页对话项的时间和改动前差不多：图多的会话第一页 3.3 s（原 3.4 s），往上翻一页 2.3 s（原 2.0 s），大头是解缩略图。

做法：

- **算好的对话项不挂原图**（`plugins/desktop/items.ts`）：`replayed` 一直留着，原来每个没解码的 image 块上挂着原图的 base64，图多的会话等于把全部图片多存一份。现在只记事件的 seq 和第几块，要发出去的那几张由 `warmThumbs` 单独读那条事件，同时最多 4 条。`jade/trace` 记着的事件也去掉了图片。
- **读日志可以不读图片**（`HistoryOptions.media: false`）：对话项、轨迹、`/cost`、`/rewind`、活动统计只要文字和用量。
- **工作区进程的 node 参数**（`plugins/webui/index.ts` 的 `workspaceNodeArgs`）：`--max-semi-space-size=2`，新生代的半区默认能涨到 16 MB，干活时和峰值少占几十 MB，空闲时没有差别；V8 启动后再设不起作用，所以只有 `jade --web` 起的进程有，直接运行的 `jade` 没有。分配很密的代码会慢一些（空转分配对象的极端情况约 1.5 倍）。

试过不要的：空闲时主动 `gc()`（`--expose-gc`）。V8 自己空闲约 8 秒就会回收，主动调用的反而收得不干净，新会话空闲时多占 5–9 MB。

量的时候容易看错的：

- 私有字节里有 32 MB 是 libuv 线程池的 4 个栈（Windows 上每个提交 8 MB），工作集只多 0.4 MB，不是真的占用。
- 裸 Node 的工作集就有约 56 MB，新会话的 jade 约 70 MB，再减启动时加载的模块收益很小。
- 取对话项后多出的几十 MB 是解缩略图的 worker，闲 10 秒自己结束。

剩下的大头：内核的 state 里留着历史消息的图片（上面 190 张图的会话约 215 MB）。发给模型的请求要用它们，要省得改成按需读，动到内核的状态和 hook 看到的内容，没有做。
