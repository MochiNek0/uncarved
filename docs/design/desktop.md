# 设计：桌面版的协议（jade --desktop）

> 状态：jade 这一侧已实现（`apps/jade/plugins/desktop`，2026-12-07），外壳（窗口）另写。第 13 节是实现时和草案不同的地方
>
> 相关：[jade.md](./jade.md) 3.4（前端是插件）、4.3（插件的界面）；`apps/jade/plugins/serve`（无头、多会话，协议的起点）、`apps/jade/plugins/tui/frontend.ts`（终端界面用到的全部服务，协议要覆盖的范围）、`apps/jade/src/rpc.ts`（复用的 JSON-RPC）

## 1. 目标和约束

| # | 要求 |
|---|---|
| G1 | 桌面版的外壳（窗口）不含 jade：启动一个 `jade --desktop` 子进程，全部经 stdio 上的协议说话。jade 的核心和现有插件不改 |
| G2 | 能交互：审批、`ask` 的问题、`/model` 的选择都在窗口里回答。`--serve` 做不到（`ui.select` 总是 undefined） |
| G3 | 一个进程同时开几个会话（侧栏），用核心的 `sessions.start`，和 `--serve` 一样没有"当前会话" |
| G4 | 体量和内存：外壳 < 10 MB 安装包、空闲 < 80 MB；外壳不存对话全文，大块内容（工具输出、展开的详情、旧的历史）按需向 jade 取 |
| G5 | 界面上的东西还是来自插件：命令来自 `commands@1`，显示方式来自 `renderers@1`，补全来自 `completions@1`，状态栏和面板来自 `ui.session`。外壳不认识任何具体功能 |

不做：远程连接（只走本机子进程的管道）、多个窗口共用一个进程（一个工作目录一个进程，见 2.2）。

## 2. 进程和传输

### 2.1 传输

- `jade --desktop`：新的前端插件 `jade/desktop`，`plugin.json` 里 `"frontend": { "name": "desktop", "flag": "--desktop" }`，提供 `frontend@1` 和 `ui@1`。
- stdin/stdout：JSON-RPC 2.0，一行一条，用 `@uncarved/jade-api/rpc` 的 `Rpc`（双向请求、`$/cancel`、按 LF 切分；核心和进程外插件之间用的也是它）。stderr：日志，外壳可以收进自己的日志文件，不显示。
- stdout 只能有协议。插件不该往 stdout 写（现在只有 `tui`、`serve`、`print` 写，都是前端）；`jade/desktop` 启动时把 `console.log`、`console.info` 改到 stderr，防止第三方插件弄坏协议。外壳收到不是协议的行（`Rpc.onGarbage`）记进日志，不断开。
- stdin 关闭 = 外壳没了：同 `--serve`，关掉全部会话（仍可恢复）后退出。

### 2.2 一个工作目录一个进程

jade 的 `cwd` 在进程启动时定死（`ctx.cwd`、项目层插件、`.jade/config.json` 都按它），所以外壳每打开一个文件夹起一个 `jade --desktop`（`cwd` 设成那个文件夹）。一个进程约 60 MB 起步，外壳应当在一个文件夹的窗口关掉、而且没有会话在跑一段时间（默认 10 分钟）后结束它的进程，下次打开再起。

### 2.3 找 jade

第一版不内置 Node：外壳在 PATH 里找 `jade`（全局 npm 装的那份），用 `jade --version` 检查版本。找不到或太旧时提示怎么装、怎么升级。jade 的升级仍由 `jade/update` 负责，外壳不管。

## 3. 握手

外壳发的第一条请求必须是 `initialize`，之前的别的请求回 `-32002`（未初始化）。

```jsonc
// → initialize
{ "protocol": 1, "client": { "name": "jade-desktop", "version": "0.1.0" } }
// ← 结果
{
  "protocol": 1,                       // jade 这一侧用的版本；外壳不支持时自己退出并提示升级
  "jade": "0.7.0",
  "cwd": "D:\\work\\proj", "home": "C:\\Users\\me\\.jade",
  "branch": "main",                    // 不在仓库里没有
  "model": { "kind": "anthropic", "model": "claude-...", "contextWindow": 200000 },  // models@1 的 current()，没配时没有
  "services": { "sessions": true, "steer": true, "withdraw": true, "completions": true }  // 可选服务有没有，外壳据此显示功能
}
```

协议版本只是一个整数：加方法、加可选字段不升；改已有方法的含义或删掉方法才升。双方都要忽略不认识的字段和通知。

## 4. 数据形状

### 4.1 Text

插件给的 `Text`（字符串、`Span`、嵌套数组）原样当 JSON 发，外壳按 `TextStyle` 画样式。字符串里旧写法的 ANSI 颜色在 jade 这一侧去掉（`stripVTControlCharacters`），外壳不解析 ANSI。

### 4.2 对话里的一项（Item）

外壳显示的对话是一串 Item，由 jade 这一侧用 `renderers@1` 算好；外壳不认识工具，也不看 LogEvent。

```ts
type Item =
  | { kind: "user"; id: string; seq: number; text: string }
  | { kind: "assistant"; id: string; seq: number; text: string }          // markdown
  | { kind: "thinking"; id: string; seq: number; text: string }
  | { kind: "tool"; id: string; seq: number; toolUseId: string; name: string;
      call: Text;                     // renderer.call，或 "名字(summary)"
      state: "running" | "awaiting" | "done" | "error" | "denied" | "interrupted";
      result?: Text;                  // renderer.result 的 line（一行）
      more?: boolean }                // 有展开的内容（details、完整结果）：点开时 item/details 去取
  | { kind: "event"; id: string; seq: number; plugin: string; line: Text; more?: boolean }   // 插件事件（renderers.forEvent）
  | { kind: "print"; id: string; text: Text; more?: boolean }             // 命令的 ctx.print、命令返回的文字
  | { kind: "turn"; id: string; seq: number; reason: string; error?: string; usage?: Usage }
```

- `id` 在一个会话里唯一，后来的更新（`item/update`）按 `id` 换掉整项。
- 工具的 `details`、完整结果、diff 这些可能很大的内容不随 Item 发，只给 `more: true`（G4）。

## 5. 外壳 → jade 的请求

### 5.1 会话

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `session/list` | `{ limit? }` | `SessionSummary[]` | `sessions@1` 的 `list(cwd)`；没有这个服务时 `-32601` |
| `session/open` | `{ resume?: id } \| { fork: { session, before } } \| {}` | `{ session, title?, messages, held? }` | `sessions.start`。`held` 是插件清单变化（见 5.4） |
| `session/close` | `{ session }` | `{}` | `StartedSession.close`，仍可恢复；超时规则同 `--serve` |
| `session/items` | `{ session, before?: seq, limit }` | `{ items: Item[], more: boolean }` | 分页取已有的对话，从新往旧。外壳打开会话时只取最近一屏，往上滚再取（G4） |
| `item/details` | `{ session, id }` | `{ details: Text }` | 展开一项。jade 这一侧超过 200 KB 的截断并说明 |

### 5.2 输入

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `session/submit` | `{ session, text }` | `{ as: "command" \| "steer" \| "queued" \| "sent" }` | 和终端里按回车一样：简写（`!`）、斜杠命令、运行中交给 `steer@1`、否则排队。马上返回，过程看通知 |
| `session/abort` | `{ session }` | `{}` | 同终端里的 esc：中止命令、交给 `withdraw@1`（被撤回的文字经 `draft/set` 放回输入框）、中止这一轮。第二次（3 s 内）把排队的消息放回输入框 |
| `session/unqueue` | `{ session }` | `{}` | 排队的消息放回输入框（`draft/set`） |
| `draft/changed` | `{ session, text }`（通知） | — | 输入框变了，节流 200 ms。`Draft.text()` 是同步的，jade 这一侧只能读这份副本 |

"排队、steer、简写、命令、esc"这段逻辑在 `@uncarved/jade-api/frontend` 的 `InputController` 里（原来写在 `tui/frontend.ts` 的 `run` 里），tui 和 desktop 共用。放在 jade-api 而不是某个插件里，是因为内置插件之间不能互相 import（`test/boundaries.test.ts`），第三方前端也能用同一份。前端只实现 `InputView`（怎么显示忙、排队的消息、提示、命令的输出、输入框）。

### 5.3 命令、补全、键、模型

| 方法 | 参数 | 结果 |
|---|---|---|
| `commands/list` | `{}` | `commands.list()` 加上前端自己的 `help`；外壳显示成命令面板 |
| `completions/list` | `{}` | `[{ trigger, label, hint? }]` |
| `completions/candidates` | `{ trigger, dir? }` | `string[]` |
| `keys/list` | `{}` | `keys.list()`：外壳把能对上的组合键绑上 |
| `keys/run` | `{ key }` | `{ found: boolean }` |
| `job/stop` | `{ job }` | `{}` |
| `job/output` | `{ job }` | `{ output: Text }`，后台任务的完整输出（只按需取） |

模型的切换走 `/model` 命令（它会经 `ui/select` 问），外壳不另做。

### 5.4 插件清单变化

`session/open` 返回 `held` 时，外壳问用户要不要接受，再发 `session/plugins { session, approved }`；`held.resolution` 是 `abort` 时只显示原因。这和终端界面的 `adopt` 相同。

## 6. jade → 外壳的通知

所有和会话有关的都带 `session`。

| 通知 | 参数 | 说明 |
|---|---|---|
| `item/add` | `{ session, item }` | 新的一项 |
| `item/update` | `{ session, item }` | 按 `item.id` 换掉（工具从 running 变成 done、加上 result） |
| `delta` | `{ session, kind: "text" \| "thinking", text }` | 流式输出。jade 这一侧攒 30 ms 发一次；模型回复完整后以 `item/add` 的 assistant 为准，外壳丢掉攒的增量。`reset` 时发 `{ kind: "reset" }` |
| `progress` | `{ session, toolUseId, line?: Text }` | `renderer.progress` 算出的一行；`line` 没有就是去掉 |
| `command/progress` | `{ session, text?: Text }` | 命令运行中的临时显示（`CommandContext.progress`） |
| `session/phase` | `{ session, busy?: "Working" \| "Running" \| "Interrupting", queued: string[] }` | 忙不忙、等着发的消息（steer 的在前） |
| `status` | `{ session, plugin, segment?: StatusSegment }` | 状态栏上插件的一段；没有就是去掉 |
| `panel` | `{ session, plugin, text?: Text }` | 输入框上方插件的一块 |
| `draft/set` · `draft/insert` · `draft/hint` | `{ session, text? }` | 插件改输入框（`withdraw`、`suggest`）。外壳改完后照常发 `draft/changed` |
| `notify` | `{ session?, message, level }` | 没有 `session` 的显示在当前窗口 |
| `notice` | `{ id, session?, message, level }` | `UI.notice`：同一个 `id` 原地改写 |
| `job/add` · `job/update` · `job/remove` | `{ job, session, kind, title, status?, done?, tail?: Text }` | `UI.job`。只发输出的末尾（最多 4 KB），完整的用 `job/output` 取 |
| `model` | `{ model? }` | `models.subscribe` 触发时发新的 `current()` |
| `copy` | `{ text }` | `UI.copy`：外壳写系统剪贴板。`copy` 立即返回 true |

## 7. jade → 外壳的请求（要等回答）

| 方法 | 参数 | 结果 |
|---|---|---|
| `ui/select` | `{ session?, title, detail?: Text, options: [{ label, value, hint?, group?, current? }] }` | `{ value?: string }`：取消时没有 `value` |
| `ui/input` | `{ session?, title, initial?, placeholder?, mask? }` | `{ value?: string }` |

- 调用方的 `signal` 中止（另一个渠道先回答了、这一轮被中止）时 `Rpc` 发 `$/cancel`，外壳收起对话框。
- **`session` 从哪来：** `jade/desktop` 用 `ctx.provide("ui@1", (caller) => …)` 的函数形式，按调用方给 UI 实例；`caller.session` 就是发问的会话。审批插件在 `session()` 里取 `ui@1`（`approval/index.ts:117`），所以审批的问题都带会话。在 `process()` 里取的（少数）没有 `session`，显示在当前窗口。
- **子会话：** 子 Agent 的问题带的是子会话的 id。`jade/desktop` 在自己的 `session()` 里记下 `ctx.session.parent`，发出去之前把子会话换成它的顶层会话，再加上 `label`（子 Agent 的标签）放在标题前面。
- `mask: true` 的输入（密钥）外壳不写进任何日志。
- 同一个会话同时只显示一个对话框，后来的排队；不同会话的各自显示在自己的标签页里，侧栏标上"等你回答"。

`UI.suspend` 不提供：`jade/editor` 会提示"这个前端不能把终端交给编辑器"（`editor/index.ts:46`）。以后可以加一个 `ui/edit { text } → { text? }`，由外壳在窗口里编辑，到时再加进 `UI` 的可选方法。

## 8. 错误码

| code | 含义 |
|---|---|
| -32601 | 方法不存在，或依赖的可选服务没有（例如没有 `sessions@1` 时的 `session/list`） |
| -32602 | 参数不对 |
| -32002 | 还没 `initialize` |
| 1001 | 没有这个会话（没开或已经关了） |
| 1002 | 会话停在插件清单变化上，要先 `session/plugins` |
| 1003 | 没有这一项的详情（`item/details` 的 id 不对或已经不在了） |

`message` 是给人看的，外壳可以直接显示。经过膜的 `PluginError` 取 `cause` 的消息（同 `tui/frontend.ts` 的 `errorText`）。

## 9. 内存和流量

- **外壳只保存看得见的内容：** 对话用虚拟列表，每个会话最多留约 500 项，滚出去的丢掉，往回滚再用 `session/items` 取。详情、完整的工具输出、后台任务的完整输出都只在展开时取。
- **jade 这一侧不另存一份：** `session/items` 和 `item/details` 每次从 `Session.history()` 和 `renderers@1` 现算。如果太慢，再给每个会话加一份按 `seq` 的小缓存（只存 Item，不存详情），会话关掉时扔掉。
- **流式输出合批：** `delta` 每 30 ms 一条，后台任务的输出每 100 ms 一条（同 `tui` 的 `JOB_REDRAW_MS`）。
- **截图：** computer use 的截图结果在 Item 里只放缩略图（最长边 256 px 的 data URL），原图用 `item/details` 取。
- **没在看的会话：** 外壳可以对一个很久没看、也不在跑的会话发 `session/close`；它在侧栏里留着，点开时再 `session/open { resume }`。

## 10. 和 computer use 的关系

- 窗口要排除在截图之外（Windows：`SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`；mac：`NSWindow.sharingType = .none`），否则模型会看见并去点 jade 自己。这是外壳的事，不在协议里。
- 命令行里的 jade 和桌面版同时运行时会争浏览器扩展的端口（47615）；现有的 30 s 重试已经能处理，不另加协议。

## 11. 实现顺序

1. ~~把 `tui/frontend.ts` 里的输入处理拆成共用模块~~：已做，`@uncarved/jade-api/frontend` 的 `InputController`，测试在 `apps/jade/test/input.test.ts`。jade-api 下次发布要升小版本（新的子路径导出）。
2. ~~`plugins/desktop`~~：已做，连同原来第 3 步的命令、补全、键、job、`session/items` 分页、`item/details`。端到端测试 `test/desktop.test.ts`（真的启动 `jade --desktop`），`ui@1` 的测试 `test/desktop-ui.test.ts`（子会话的问题带顶层会话、`$/cancel`、job）。
3. （并进第 2 步）
4. 外壳（Tauri）：单会话能对话、能审批 → 多会话侧栏 → 截图排除、打包。
5. 内存基准：开一个会话跑 N 轮，采样外壳和 jade 两个进程的常驻内存，记进 `apps/jade/docs/benchmarks.md`。

## 12. 待定

- 外壳写 Item 用哪种 markdown 渲染：要能增量（只重新解析最后一段）。
- `session/items` 现算的速度：要拿一个几 MB 的真实会话量一下，决定要不要第 9 节的缓存。
- 要不要给 `UI` 加 `edit`（第 7 节），让 `jade/editor` 在桌面版里也能用。
- 外壳打开的文件夹不是 git 仓库、或者在 WSL 里时，`jade` 用哪一份（Windows 的还是 WSL 的）。

## 13. 实现时和草案不同、或者草案没写到的

- **`Rpc` 挪进了 jade-api**（`@uncarved/jade-api/rpc`）：插件不能 import 核心的模块（`test/boundaries.test.ts`）。`src/rpc.ts` 只是从那里转出。处理函数抛出带整数 `code` 的错误（`RpcFailure`）时对方收到这个错误码，第 8 节的错误码靠它。
- **通知可能比 `session/open` 的回复先到：** 会话打开时插件就加入、设状态栏和面板（`status`、`panel`），这时外壳还不知道这个会话的 id。外壳按会话 id 先收着。恢复的会话要继续的工作在回复之后才开始，所以对话项不会先到。
- **标签页里换会话：** `/clear`、`/resume`、`/rewind` 在同一个标签页里换掉会话。旧会话离开（仍可恢复），外壳收到 `session/replaced { session: 旧 id, next: { session, title?, messages, held? } }`，之后用新 id。命令弹的对话框属于标签页现在的会话。
- **`/exit`、`/quit`** 关掉这个标签页的会话，外壳收到 `session/closed { session }`。
- **命令的回显：** 用户的消息由日志里的 `input.received` 变成 `user` 项；命令不进日志，回显成一个 `print` 项（`› /cost`，dim）。
- **`turn` 项每一轮都有**，`reason` 是 `end` 也发，外壳自己决定显不显示；`usage` 是这一轮里模型回复的用量之和。
- **`progress`：** 工具项离开 `running`（变成 done、error、interrupted）时外壳自己去掉它的进度行，jade 不再发一条空的。`tool_input` 的增量不发。
- **展开的内容：** jade 这一侧最多记 300 项的展开内容，最早的先丢；丢了的（和恢复之前的）`item/details` 从日志重新算，这时没有执行前的 `before`（例如 diff 只剩结果）。
- **`session/submit`** 在会话停在插件清单变化上时回 1002。
- **job：** `job/add`、`job/update` 带 `canStop` 和输出的末尾 `tail`（4 KB，100 ms 合一次）；`job/output` 取完整的（最多 100 KB）；`job/stop` 回 `{ stopped }`。
- **`keys/run`** 在后台执行，出错时发 `notify`（warning）。
