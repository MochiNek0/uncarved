# 设计：插件彻底解耦——做功能不改 jade 本身

> 状态：都已做完 · 2026-12-22（PR #14，jade 0.10.0、jade-api 2.0.0 已发布，树外验收用 npm 上的包通过）。第 6 节末尾的完成标志要靠之后的发版周期检验。第 7 节缺口表已清空
>
> 相关：[jade.md](./jade.md) 第 2 节（原则）、3.3–3.5（服务、核心消费的契约、API 包）、5.1（dsh 的问题）、第 10 节（uncarved 可能缺的）；[web.md](./web.md)（插槽、`plugin/call`）；[desktop.md](./desktop.md)（桌面协议）；宪法 1.3

## 1. 目标

**做一个功能，不改 jade 本身；改机制的次数少，而且有版本号管着。**

jade 收到的改动分两类，本设计只追求消灭第一类：

| 类别 | 例子 | 目标 |
|---|---|---|
| 功能 | 定时任务、审批、模型选择、todo、界面上的一个按钮 | 只写插件，不碰核心、kernel、jade-api、webui 外壳、桌面版 |
| 机制 | 一轮中途插话、子会话、工具并发 | 只改核心，按宪法 1.3 判断该不该做，每次升版本号 |

dsh 什么都能改，代价是把内部全暴露给插件。jade.md 5.1 记下了 dsh 的六个问题，其中一条是"两百多个内部包直接暴露给插件，版本漂移严重"。jade 不走这条路：插件能做的事要多，但只能经过膜、服务和带版本号的约定去做。

## 2. 现状

插件之间的代码依赖已经断干净了。`test/boundaries.test.ts` 强制规定：跨插件只能做 type-only import，而且只能引对方的 `types.ts`；运行时一律通过 `ctx.service("xxx@1")?.` 获取服务。但最近 300 个提交里，有 136 个改了核心，说明"做功能要改 jade 本身"仍然很常见：

| 区域 | 最近 300 个提交里改动的次数 |
|---|---|
| `apps/jade/plugins` | 229 |
| `apps/jade/src`（核心） | 136 |
| `packages/jade-api` | 55（其中 23 次升了版本号） |
| `apps/desktop` | 51 |
| `packages/kernel` | 42 |
| `apps/jade/webui/src` | 17（PR13 才新建） |

（2026-12-21 在 `feat/webui` 上用 `git log --oneline -300 -- <目录>` 统计。）

做功能时不得不改插件以外的代码，原因有四种：

1. **插件之间的约定放在中心包里。** 例如 `ui@1` 加 `ask`、`commands@1` 加 `suggest`、`models@1` 加 `listService`，本来只是插件之间多了一个可选方法，却都要给 jade-api 升版本、跟着 jade 一起发版。PR13 第 5 步已经把服务类型挪进了各插件的 `types.ts`，但 `ui@1`、`commands@1` 和 `frontend.ts` 的辅助函数还留在 jade-api 里。
2. **前端知道具体有哪些功能。** 这是现在最大的一块：`jade/desktop` 的协议有 33 个专用方法，加一种界面能力往往要加一个方法；`webui/src/app.ts` 有 1429 行，模型选择器、权限模式、设置页、状态栏都写在里面；插槽有 7 类，只有 `page` 真正在用。
3. **核心的扩展点不够用。** 例如"插件加给系统提示词的一段只进这个会话"（906b07c）、"子会话报告自己的模型"（fbb9f5c）、"在子 Agent 里选的'总是允许'记进父会话的日志"（a51841a），都是插件拿不到需要的东西，才改了 `session.ts`（1514 行）。
4. **外壳和协议版本绑定。** 协议一变，桌面版就得和 jade 一起发版，PR13 就是这样。

## 3. 验收标准：树外插件

先定一个能检查的标准，"彻底解耦"才不靠感觉判断。

- 从 `apps/jade/plugins` 搬一两个真实功能到仓库外，例如 `jade/schedule` 和 `jade/todo`。
- 它们只能依赖**已经发布到 npm** 的 `@uncarved/jade-api` 和 `@uncarved/jade/plugins/*/types`，不能走 workspace 引用。
- CI 里安装它们，跑端到端测试。

做法（2026-12-21）：`scripts/out-of-tree.mjs`（`bun run test:out-of-tree`，CI 在 `bun run build` 之后跑）。

- schedule、todo 的源码只有一份，仍然内置；它们引别家服务类型时写包名（`@uncarved/jade/plugins/commands/types`、`.../renderers/types`），不写 `../commands/types.ts`。`test/boundaries.test.ts` 允许内置插件 type-only 地引这一种写法，别的 `@uncarved/jade` 路径照旧不行。
- 脚本用 `bun pm pack` 打出 `uncarved`、`@uncarved/jade-api`、`@uncarved/jade`，把两个插件复制到临时目录，id 改成 `oot/schedule`、`oot/todo`，加上 `replaces` 顶替内置的；依赖只装打出来的包（`file:`），`@uncarved/jade` 只解开来给类型用（相当于 `npm i -D`），然后在仓库外用 `tsc` 检查。
- 最后跑 `test/out-of-tree.test.ts`：用 `jade plugins add` 装进一个 JADE_HOME，`jade plugins list` 显示它们在用、内置的让位，经 `jade --desktop` 的协议建定时任务、跑一轮用 `todo_write` 的对话。
- **用 npm 上的包**（2026-12-22）：`bun run test:out-of-tree:npm`（脚本加 `--npm`）三个包都从 npm 取仓库里写的版本，端到端也用从 npm 装的 jade（`JADE_TEST_BIN`）。jade 0.10.0 发布后用它跑通：`uncarved@0.2.1`、`@uncarved/jade-api@2.0.0`、`@uncarved/jade@0.10.0`。它是发版后的验收（见 `docs/release.md`）；CI 每次提交仍跑本地打包，检查的是将要发布的代码，只用 npm 的话就只能检查上一次发布的东西。
- 跑出来的第二个坑：要发的 `uncarved` 新版本还不在 npm 上时，前一次 `jade plugins add` 让 bun 缓存了 npm 上的 `uncarved` 清单，下一次按它解析 jade-api 的 peer 会一直卡住不报错。测试里每次安装用一份空的 bun 缓存（`BUN_INSTALL_CACHE_DIR`）。
- 跑出来的一个坑：插件目录里有 npm 写的 `package-lock.json`、依赖是 `file:` 相对路径时，`jade plugins add` 复制到暂存目录后按冻结的 lock 文件装会失败。只影响本地 `file:` 依赖，脚本里不写 lock 文件绕过。

规则：做任何功能之前，先问能不能写成树外插件。做不了，缺的就是一个扩展点，记进第 7 节的缺口表，再按宪法 1.3 决定补不补。

## 4. 方案

### 4.1 约定归提供者，jade-api 只放核心

- jade-api 只保留：`definePlugin`、`ctx`、膜、核心自己消费的约定（jade.md 3.4）、RPC。
- 其他插件间的约定都搬到提供者插件的 `types.ts`，版本跟着插件走（`commands@1`、`models@1`、`cost@1`、`undo@1` 等，以及 `frontend.ts` 的输入处理搬进 `jade/commands`）；`ui@1`、`frontend@1` 是核心自己消费的约定（jade.md 3.4），连同插槽契约 `@uncarved/jade-api/web` 留在 jade-api。第三方通过 `@uncarved/jade/plugins/<name>/types` 拿到插件约定。
- 新增可选方法不再给整个包升版本：调用方按方法检测，靠 `exposes` 和 `svc.method?.()`。
- 真正不兼容的改动开 `xxx@2`，和 `@1` 并存一个版本周期后再删掉 `@1`。

做完之后，jade-api 的版本号一年应该只变几次。

### 4.2 前端只负责画，不知道有哪些功能

这一项收益最大。

- 桌面协议冻结成一组通用原语：会话和对话项（已有）、`plugin/call`（已有），再加一个 `plugin/event` 让插件主动推送。以后加功能不再加协议方法。
- webui 的模型选择器、模式切换、状态栏段、设置分组，全部改成插件的 client 通过插槽提供；`app.ts` 只剩布局、连接管理和插槽宿主。
- 前端只按 `initialize` 报告的 `providers` 调用插件，不猜内置插件的 id；没有提供者就把入口藏起来。第一步已在 `feat/webui` 完成（去掉 `DEFAULT_PROVIDERS`）。
- 对话里的卡片继续由 `renderers@1` 决定，新工具不改前端也能显示。
- 冻结 `jade-api/web` 之前，已投入使用的插槽都要至少有一个真实用户；尚未验证的 6 类插槽（`sidebar`、`toolbar`、`block`、`messageAction`、`theme`、`strings`）在 2.0.0 中继续保留 `@experimental` 标记。

进度（2026-12-21）：

- **`plugin/event` 已做**。核心的 `jade@1` 多一个可选的 `subscribe(plugin, service, listener)`，检查和 `call` 共用（`host.ts` 的 `#pluginServiceMethod`），方法固定是 `subscribe`、也要列在 `exposes` 里。协议多了 `plugin/subscribe`、`plugin/unsubscribe` 两个请求和 `plugin/event` 通知，`initialize` 用 `services.pluginEvents` 报告；浏览器一侧是 `WebContext.on(service, fn)`，跟着上下文的工作区走，jade 重启后自动重订。这是一次机制改动：jade-api 只加了可选方法，下次发版升 minor。
- **`WebContext.menu` 已加**：宿主风格的下拉面板（翻边、点外面和 Esc 收起），插件的 composer、status 控件不用各自再写一遍。`openPage` 也能打开设置里的页了。
- **模型选择器迁进 `jade/models`**（`plugins/models/picker.ts`，`composer` 插槽，右侧），**权限模式菜单迁进 `jade/modes`**（`composer` 插槽，左侧）。webui 删掉了 `ModelPicker`、`ModeMenu`、`modelOptions`、`chooseModel`、`modelServices`、`setMode`、`price.ts`、`rankModels`，`protocol.ts` 不再 import `plugins/models/types.ts`；`jade/desktop` 不再依赖 `modes@1`，协议去掉了 `mode` 通知、`initialize.mode` 和 `services.modes`。`composer` 插槽因此有了两个真实用户。这两个插件的 `client.js` 改为启动时就加载（去掉了 `clientPages`），因为它们的控件在首屏。
- **状态栏用量段迁进 `jade/cost`**。用量表（`plugins/cost/meter.ts`，原来是 `jade/desktop/usage.ts`）在 `jade/cost` 的 `session()` 里跟着运行时通知算，子 Agent 的会话也算；`cost@1` 多了 `usage(session)` 和 `subscribe`（经 `plugin/event` 推给浏览器），带上会话所用模型的上下文窗口（`limit`）。每轮结束时快照记进 derived（`jade/cost/meter`），恢复、分叉出来的会话从它接着算；这个改动之前的会话没有快照，第一次问它的用量时从 `$JADE_HOME/sessions/<id>.jsonl` 重算一次。浏览器一半（`plugins/cost/client.ts`）用 `status` 插槽画输入输出、上下文、速度、缓存四段。协议去掉了 `usage` 通知，`jade/desktop` 不再算用量，界面删掉了 `UsageSegments` 和 `SessionState.usage`。
- **`status` 插槽能收起了**：插槽里带 `data-status-part` 的元素在一行放不下时一段段收进 ⋯ 菜单，`data-status-order` 定先后（宿主的压缩 10、分支 20、花费 40，插件文字段 100；用量段沿用原来的 30、50、60）。宿主只看插槽里的变化，且能收的段和文字都没变时不重算（⋯ 菜单自己的 DOM 也在状态栏里）。`status` 插槽因此有了真实用户，去掉了 `@experimental`。
- **去掉了 `model` 通知**。模型选择器搬走以后界面已经不看它（附图由服务端检查，模型看不了图时 `session/submit` 回 1004，界面把文字和图片放回输入框），协议去掉了 `model` 通知、`initialize.model`、`session/open` 和 `session/replaced` 的 `model`；界面删掉了 `ModelInfo`、`modelOf`、`modelFields`、`SessionState.model`/`modelMissing`、`WorkspaceState.model`。要会话模型的插件经 `models@1`（`options(session)`，`ctx.on("models@1")`）取。
- **Jade 更新迁进 `jade/update`**（`plugins/update/client.ts`，设置里的"更新"页）。原来是界面"关于"页里的一行（`Settings.tsx` 的 `JadeVersion`），自动检查、通道跟着桌面版自己的开关同步过去（`syncJadeUpdates`）；现在这一页自己改（`updates@1` 多了可选的 `state()`、`configure()`，和插件页的 Jade updates 共用一份逻辑），桌面版的开关只管桌面版。装好后重启经新的 `WebContext.restart()`：宿主定范围（`ctx.restarts`：桌面版是 `"app"`，连 jade --web 一起重启；浏览器里是 `"workspace"`），插件不再知道外壳。协议去掉了 `services.update`，`protocol.ts` 不再 import `plugins/update/types.ts`，"关于"页只剩 Jade 版本号、协议、主目录和桌面版的更新。这是一次机制改动：jade-api 的 `WebContext` 多了 `restart`、`restarts`，下次发版升 minor。
- **`SessionControl.history()` 已加**（可选方法，缺口表那一项）：会话日志里的全部事件，从存储读，`session()` 里也能调用，离开了的会话的上下文 reject `StaleContext`。`jade/cost` 给没有快照的旧会话重算用量时改用它，不再读 `$JADE_HOME/sessions/<id>.jsonl`。机制改动：jade-api 只加了可选方法，下次发版升 minor。
- **方块图迁进新插件 `jade/activity`**：统计（原来的 `jade/desktop/activity.ts`）成了 `activity@1.summary()`，画图（原来 `Overview.tsx` 里的一张卡片和 `webui/src/activity.ts`）成了它的浏览器一半，用 `overview` 插槽；插槽卡片改为排在宿主的文件夹卡片前面（原来方块图就在那里），`overview` 插槽因此有了真实用户，去掉了 `@experimental`。协议去掉了 `activity` 方法和 `services.activity`，`jade/desktop` 不再要 `cost@1`，界面删掉了 `loadActivity` 和 `AppState.activity`。停用 `jade/activity` 时概览页只有文件夹。
- **轨迹迁进新插件 `jade/trace`**，为此加了两个机制。`jade@1` 多了可选的 `history(session, from?)`：读任意会话的日志（包括结束了的子 Agent 会话），不打开它，项目层插件不能用。jade-api/web 多了会话视图插槽 `view`（标题栏里"对话"后面的标签，选中时代替对话、收起输入框，上下文的 `session` 固定是那个会话）和 `WebContext.openSession(id)`（切到开着的会话，或打开上下文会话里的子 Agent 会话）。`trace.ts` 从 `jade/desktop` 搬过去，成了 `trace@1.steps`、`details`，开着的会话的新步骤经 `subscribe`（`plugin/event`）推送；`Trace.tsx` 改写成插件的 DOM 版本（`plugins/trace/client.ts`），样式沿用宿主的 `trace-*`。系统提示词那一步原来读 `jade/desktop` 记在日志里的 `jade/desktop/system`，停用 `jade/desktop` 就没有；现在由核心记（4.3 的清点）。协议去掉了 `session/trace`、`trace/details` 和 `trace` 通知，界面删掉了 `Trace.tsx`、`TraceState`、`selectStep`，`SessionState.view` 变成插槽 id。没有插件视图时标题栏不显示"对话"标签。
- **diff 审阅迁进 `jade/undo`**。`undo@1` 多了 `turnDiff(session, turn, path?)`：从会话日志（`jade@1.history`）找出这一轮的工具调用，再按 `changes`、`diff` 算，二进制、超过 1 MB 的照旧只标出来。右栏插槽 `panel` 有了真实用户（去掉 `@experimental`），多了 `turnChanges`（用户在对话里点一轮改了的文件时宿主打开这种 tab，`render` 的第三个参数是 `WebTurnChanges`）和 `openPanel(id, args)`；`WebContext` 多了 `renderBlock`（用宿主的画法画卡片块，diff 认并排、换行；画法的代码用到时才加载）和 `openWithDefault`。`Review.tsx` 改写成 `plugins/undo/client.ts`，换文件经 `openPanel` 交回宿主，对话里那一轮的卡片照旧标出选中的文件。协议去掉了 `turn/diff`（错误码 1005 不再用），界面删掉了 `Review.tsx`、`ReviewFile`、`reviewFile`、`loadReviewFile`；`AppState.review` 只剩会话、轮、选中的文件和改动列表。停用 `jade/undo` 时没有改动列表；有改动列表但没有 `turnChanges` 的 tab 时，点文件是在右栏预览它。
- **协议方法列表锁住了**：名字集中在 `plugins/desktop/protocol.ts`（`METHODS`、`NOTIFICATIONS`、`JADE_REQUESTS`），分派只认 `METHODS`（别的回 `-32601`），发通知的函数只收 `NOTIFICATIONS` 里的名字（类型检查，`switch` 的分支同理）。`test/protocol.test.ts` 冻住三张表，逐个确认表里的方法都有人接、删掉的旧方法（`activity`、`turn/diff`、`session/trace`……）都回 `-32601`，jade 向外壳发的请求不出表。
- **`app.ts` 清点完了**：界面不再按服务名调插件（删掉 `serviceCall`，只剩测试自己的小函数）；`/cost` 不再写死在 `WINDOW_HAS` 里，改由 `jade/cost` 的状态栏段声明（`WebStatusItem.commands`，同 `WebPage.commands`），`WINDOW_HAS` 只剩窗口自己有界面的 `resume`、`clear`、`copy`。剩下的 `info.services.*` 是协议方法的能力开关（`completions`、`keys`、`rename`、`delete`、`pluginEvents`……），属于宿主。
- **4.1 jade-api 只放核心**（2026-12-21）：删掉 `@uncarved/jade-api/services`、`/frontend`、`/usage`、`/diff`（和 `mentions.ts`）——类型早已拆到各插件的 `types.ts`，这里删的是 1.x 兼容副本，不留别名。`InputController` 是两个前端共用的运行时代码，按 web.md 第 7 节"几个插件共用的变成服务"，搬进 `jade/commands`，成了 `commands@1.input(setup)`（可选方法；撤回用的 `withdraw@1` 由 `jade/commands` 自己取，前端不再传）；类型（`InputView`、`InputSetup`、`Input`、`ImageInput`、`Submitted`）在 `plugins/commands/types.ts`。`suggested`、`suggestion` 只有终端界面用，跟着它走；`errorText` 认的是膜包出来的 `PluginError`，进了 jade-api 主入口。为此修了膜：普通对象里的 getter 经过膜原来会被当场取值冻住（`SessionManager.current` 在 `/clear` 之后就读不到新会话），现在留成 getter、每次读都以主人的身份重新取。`ui@1`、`frontend@1` 是核心自己用的（jade.md 3.4），留在 jade-api。
- **命令的优先级不再看激活顺序**：`commands@1.register(command, { fallback: true })` 垫在同层的普通命令下面，不论先后。`jade/custom-commands` 的命令文件用它。原来同是 bundled 层、先注册的赢，`commands/clear.md` 能不能抢走 `/clear` 取决于两个插件谁先激活；`jade/commands` 多了一个可选依赖（`withdraw@1`）就改变了顺序，测试因此抓到。
- **收尾**（2026-12-21）：用量段回到花费段之前——靠右的状态栏插槽项 `order` 小于 0 时排在插件的文字段（`ctx.status`）前面，`jade/cost` 的用量段用 -10。终端界面的用量（上下文、缓存命中率、速度、累计输入输出）不再自己算，改用 `cost@1.usage` 和 `subscribe`（`jade/tui` 的可选依赖），和桌面版同一份计算；停用 `jade/cost` 时两个界面都没有用量，功能跟着插件走。"通用"页（外观）和"关于"页仍是宿主自己的，它们只有窗口自己的设置，不迁

### 4.3 核心只加通用扩展点，不加功能

- 每次因为某个功能要改核心时，先问：能不能换成一个通用扩展点，让这一类功能以后都不用改核心？
- 例子一：不加"会话级系统提示词"这一个特例，而是让每个服务调用都带上它所在的会话。这一步已经做了（`Caller` 带 session）。
- 例子二：要往日志里记新东西时，用带命名空间的 `derived` 事件配上投影 hook（宪法 3.2 已经允许），不再给核心加字段。
- 清点（2026-12-21）：`apps/jade/src` 里没有点名任何插件、也没有某个功能的特例。留在核心的三样是有意的：没有审批插件时的兜底关卡（第 8 节，不交给插件）；子会话的委派说明 `DELEGATION`（说的是"子会话看不到父会话"这个机制本身，`jade/task`、`jade/computer` 共用）；`src/update.ts`（`jade update` 是插件坏了也要能用的救援路径，`jade/update` 经核心的 `update@1` 用它）。以后再出现"插件拿不到需要的东西"，按这一节先找通用扩展点，记进第 7 节
- 收口（2026-12-22）：插件之间最后几处隐性的依赖换成了核心的通用扩展点。
  - **系统提示词进日志归核心**：原来是 `jade/desktop` 在 `model.before` 里把发出的系统提示词记成 `jade/desktop/system`，`jade/trace` 读同一个键，停用 `jade/desktop` 时轨迹里就少一步，`SystemTracker` 也有两份。"发给模型的是什么"是循环本身的事，改由核心的兜底插件在每个会话里记（`derived` 的 `jade/core/system`），格式和读它的 `SystemTracker`、`SYSTEM_KEY` 在 jade-api；旧日志里的 `jade/desktop/system` 照样认。哪个前端跑的会话都有记录。
  - **全部会话的日志**：`jade@1.logs()` 列出全部会话和版本号（日志变了就变），配上 `history(session, from)` 增量读；store@1 多了可选的 `list()`（`JsonlLogStore` 实现），`read(session, fromSeq)` 跳过前面的行不再逐行解析。`jade/activity` 改用它们，按会话记下数到的位置，不再直接读 `$JADE_HOME/sessions/*.jsonl`，也不认日志的文件格式。
  - **界面不 import 插件**：`CardBlock`、`FileChange` 是宿主的画法，搬进 `@uncarved/jade-api/web`（`renderers/types` 照样导出）；`SessionSummary` 是协议里的形状，界面的 `protocol.ts` 自己写一份。`test/boundaries.test.ts` 加了一条：`webui/src` 不 import 任何插件，连类型也不。
- 核心和 jade-api 的公开接口做快照测试：任何对公开接口的改动都必须在 diff 里显式出现。已做（2026-12-21）：`scripts/public-api.mjs` 给每个发布的包（`uncarved`、`@uncarved/jade-api`、`@uncarved/jade`、store、provider、plugin-stdio）从 `exports` 的入口出发，用 `tsc` 只输出声明、顺着相对 import 收集用得到的 `.d.ts`，连同 `@uncarved/jade` 的 `plugins/*/types.ts`，写成 `api/<包>.api.md`；`packages/jade-api/test/public-api.test.ts` 比对，接口要改时 `bun run api:update` 连同快照一起提交。说明注释也在快照里，改公开接口的说明同样会出现在 diff 里。

## 5. 稳定性：用测试守住

可扩展性越大，越需要测试来证明它没有破坏稳定性。这正是 jade 比 dsh 强的地方。

| 测试 | 断言 | 状态 |
|---|---|---|
| 逐个停用插件 | 停用任一内置插件（desktop、commands、renderers 除外），`jade --desktop` 都能握手、开会话、跑完一轮，stderr 没有错误 | 已加（`test/desktop.test.ts`）；首次运行就抓到了 `jade/desktop` 退出时用已关闭作用域的竞态，已修 |
| 故障注入 | 每个 hook、每个服务方法依次抛错或超时，这一轮都能结束，进程不退出，只隔离出错的那个插件 | 已加（2026-12-21，`test/faults.test.ts`）：11 个 hook 点各让一个用户层插件的 hook 抛错、超时；先干净地跑一轮（读一个文件再回答），记下经过的服务方法（含启动、开会话），再经测试用的 `HostOptions.inject` 逐个让它抛错、让异步的永不返回。要求这一轮结束（挂住的按 esc 中止后结束）、之后再发一条也结束、没有归不到插件的错误、停掉的插件只有这次调用的双方。首次运行抓到两处：可选服务（`renderers@1`、`commands@1`）在激活时抛错会拖垮调用方，连带硬依赖它的插件——核心改为对调用方隐藏这个服务再激活一次（jade.md 5.3）；`jade/sessions` 把 `commands@1` 列为必需，命令出错时会话索引和 `jade/titles` 一起没了——改为可选 |
| 约定一致性 | 每个服务一套测试，`replaces` 内置插件的第三方插件必须通过 | 已加（2026-12-21，`test/contracts.test.ts`）：内置插件提供的 25 个服务每个一份检查，核心的约定在 `src/contracts/`（`ui@1`、`frontend@1`、`provider@1`），插件的在 `plugins/<name>/contract.ts`；检查是不依赖测试框架的函数（违反时抛 `AssertionError`），经 `@uncarved/jade/contracts/*`、`@uncarved/jade/plugins/*/contract` 给第三方用。测试在真实宿主里用一个探针插件经膜调用服务；`ui@1`、`frontend@1` 对五个前端各跑一遍；每份检查还要认出一个故意违反约定的实现；新增服务没有检查时测试失败。检查不联网、不改用户配置，要真的跑一轮才看得到的行为（审批、撤回、轨迹内容）仍由各插件的端到端测试守着 |
| 隐性耦合 | 插件的代码里不出现别家插件的 id（按 id 判断、认它的事件名），不自己拼会话日志的路径；已有的列在测试里，新的不加 | 已加（2026-12-30，`test/boundaries.test.ts`）；还剩 `cost` 认 `jade/compact` 的事件、`sessions` 认 `jade/withdraw` 的事件、`undo` 按路径看日志在不在，和两处配置、帮助。按工具名判断的（`repeats`、`compact` 等）查不到 |
| 公开接口快照 | 核心和 jade-api 的导出不会悄悄改变 | 已加（`api/*.api.md`，`packages/jade-api/test/public-api.test.ts`） |
| 层级信任 | 项目层插件替换不了审批插件，没有审批插件时兜底关卡拒绝写操作 | 已有（`test/distro.test.ts`） |

## 6. 实施顺序

1. **PR13 合并后马上做 4.2**：PR13 已经搭好插槽和 `plugin/call`，接着把模型、模式、状态栏迁成插槽。这一步消掉的耦合最多，也让桌面版以后基本不用跟着 jade 发版。前一大半已做（4.2 末尾的进度）。
2. **做第 3 节的树外验收**，把标准固定进 CI。已做，先用本地打包的包（第 3 节）。
3. **4.3 的公开接口快照**：已做（4.3）。之后每一步对公开接口的改动都在 `api/` 的 diff 里看得到。

2026-12-21 定下：**整个设计做完之后统一发一次大版本**（每个包都升主版本，协议升到 3），中途不发版。所以不兼容的改动不用再留过渡期，前面写的"下次发版升 minor"都并进这次大版本。剩下的顺序：

4. **4.2 收口**：方块图（`activity`）、`turn/diff`、轨迹（`session/trace`、`trace/details`）变成插件（三项都已做）的服务和插槽；加一条测试锁住协议的方法列表；清点 `webui/src/app.ts` 里还剩的功能。
5. **4.1**：插件之间的约定（`commands@1`、`frontend.ts` 的输入处理等）搬到提供者插件，直接从 jade-api 删掉旧子路径（`ui@1`、`frontend@1` 属核心契约留在 jade-api）；同时给全部 25 个服务写第 5 节的约定一致性测试。
6. **第 5 节的故障注入测试。**（已做，2026-12-21）
7. **发大版本的准备**（前两项已做，2026-12-21：`@uncarved/jade` 去掉了 `.` 入口，只剩 `./plugins/*/types`、`./plugins/*/contract`、`./contracts/*`；`@uncarved/jade-api` 2.0.0，核心只接受 `api: "^2"` 的插件；`@uncarved/jade` 0.10.0；桌面协议 3；没改动的包不升）：用户发布之后树外验收已改用 npm 上的包跑通（第 3 节）。

完成的标志：连续一个发版周期里，新功能的提交只改 `apps/jade/plugins`（或树外插件），`apps/jade/src`、`packages/jade-api`、`apps/jade/webui/src`、`apps/desktop` 只因为机制改动或 bug 修复而变。

## 7. 缺口表

树外插件做不了的功能记在这里，格式同 jade.md 第 10 节。

| 项 | 现状 | 倾向 |
|---|---|---|
| （空） | | |

已补上的：

- 消息是做什么的（2026-12-30）：插件替用户发的消息用 `withPurpose(block, "request" | "continuation")` 标上用途，别的插件用 `purposeOf` 看。`jade/approval` 的审查原来认 `jade/schedule` 的 id，`jade/budget` 认 `jade/shell` 的，换掉那个插件（`replaces`）就悄悄不对了：定时任务被当成没人要求的，后台命令结束让步数重新计。标记在块的 `ext` 里，不改内核；项目层插件不能发消息，也就标不了。
- 只读几类事件、读不全就报错（2026-12-30）：`HistoryOptions` 的 `types`、`strict`。`jade/sessions` 的内容搜索、`jade/desktop` 清理上传的文件改用 `jade@1` 的 `logs`、`history`，不再自己读 `sessions/*.jsonl`。清理要用 `strict`：`history` 平时读不了时给空的，当成"没有日志提到"就会删掉还在用的文件。
- 全部会话日志的统计（2026-12-22）：`jade@1.logs()` 给全部会话和版本号，`history(session, from)` 增量读；`jade/activity` 不再直接读日志文件（4.3 的收口）。
- 删日志之前的通知（2026-12-23）：`jade@1.beforeDelete(fn)`，核心清理过期会话、用户删会话之前等 `fn` 做完（最多 30 秒，出错照样删）。`jade/activity` 用它把还没数的数完，存进 `state/activity-archive.jsonl`，方块图不再随会话清理变空。
- 没开会话时往输入框里放字（2026-12-24）：`WebContext.insertDraft(text)` 在当前显示的输入框光标处插入，不发送；知道是哪个会话时仍用服务端的 `ctx.input`。`jade/voice` 用它在点"新会话"之前听写。
- 输入框里单独一行（2026-12-25）：`composer` 插槽的 `align: "above"`，在操作栏上面，没画东西时不占地方。`jade/voice` 用它显示录音时的波形和听到的字。
- 输入框外面的上方（2026-12-30）：`composer` 插槽的 `align: "top"`，靠左排一行，没画东西时不占地方。`jade/roles` 的模式菜单用它。
- 标题栏上自己画的控件（2026-12-30）：`toolbar` 插槽加了 `render`，和 `run` 二选一。`jade/voice` 的朗读、通话用它。
- 窗口不在前面时的按键和提示（2026-12-24）：`WebContext.onHoldKey("ControlRight", fn)` 在任何窗口里按住一个键，`WebContext.screenNote(text)` 在屏幕底部显示一行字，桌面版的外壳做。能用的键由外壳定死，插件看不到别的键。`jade/voice` 的按住说话用它们。
- 给一个请求设思考力度（2026-12-23）：`models@1.withEffort(request, effort, { unlessSet })`，各家的请求体怎么写、`JADE_EFFORT`、`JADE_THINKING` 怎么算都留在 `jade/models` 里；`jade/computer` 不再自己拼 Anthropic 的 `output_config`。

## 8. 不做的事

- **不把内部模块暴露给插件。** 插件拿不到核心的类和内部状态，只能拿到服务和 `ctx`。这条是 dsh 版本漂移问题的解法，不为扩展性让步。
- **不放开层级信任。** 项目层插件不能替换审批插件，兜底关卡不能被插件关掉（jade.md 第 7 节）。
- **不追求机制改动为零。** 改循环本身的事（宪法第 4、6 章）只能在核心做，按宪法 1.3 判断。
- **依赖图运行期间不变**（jade.md 原则 4）。热插拔插件会让"停用一个插件，系统还稳定"这件事无法静态检查，不做。
