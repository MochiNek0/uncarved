# 设计：桌面版的协议（jade --desktop）

> 状态：协议的第一版在 jade 这一侧已实现（`apps/jade/plugins/desktop`，2026-12-07），卡片（4.3）、协议补齐、本轮改动（5.5）也做了。外壳（窗口）在 `apps/desktop`（Tauri 2 + SolidJS），第 6 步 6a–6e 都已做，加上几轮界面的修整（设置、轨迹、模型选择器、活动和状态栏，第 13 节）；第 7 步的内存基准还没做。第 13 节是实现时和草案不同的地方。
> 2026-12-07 修订（已随 6b–6e 实现）：界面以 deepseek-harness 的前端为参照——侧栏按"工作区 → 会话"、工具显示成卡片、每轮结束有"改了哪些文件"的卡片和 diff 审阅。为此加了多工作区（2.2）、卡片（4.3）、本轮改动（5.5）、附件、子 Agent 的对话、模型和模式的切换，改了 G4、G5
>
> 相关：[jade.md](./jade.md) 3.4（前端是插件）、4.3（插件的界面）；`apps/jade/plugins/serve`（无头、多会话，协议的起点）、`apps/jade/plugins/tui/frontend.ts`（终端界面用到的全部服务，协议要覆盖的范围）、`apps/jade/src/rpc.ts`（复用的 JSON-RPC）

## 1. 目标和约束

| # | 要求 |
|---|---|
| G1 | 桌面版的外壳（窗口）不含 jade：启动一个 `jade --desktop` 子进程，全部经 stdio 上的协议说话。jade 的核心和现有插件不改 |
| G2 | 能交互：审批、`ask` 的问题、`/model` 的选择都在窗口里回答。`--serve` 做不到（`ui.select` 总是 undefined） |
| G3 | 一个进程同时开几个会话（侧栏），用核心的 `sessions.start`，和 `--serve` 一样没有"当前会话" |
| G4 | 体量和内存：外壳安装包 < 10 MB。内存分开量：外壳 = 主进程加 WebView2 的全部子进程之和，空闲（一个窗口、一个打开的会话）< 150 MB；jade 每个活跃的工作区一个进程（2.2），单独记。外壳不存对话全文，大块内容（工具输出、展开的详情、diff、旧的历史）按需向 jade 取 |
| G5 | 界面上的东西还是来自插件：命令来自 `commands@1`，显示方式来自 `renderers@1`，补全来自 `completions@1`，状态栏和面板来自 `ui.session`。外壳认识一小组通用的卡片块（4.3：diff、代码、终端输出、图片……），不认识任何具体的工具或功能：哪个工具用哪种块由它的渲染器决定 |
| G6 | 一个窗口管全部工作区：侧栏按"工作区 → 会话"列出，不用为每个文件夹开窗口；进程怎么分（2.2）用户看不到 |

不做：远程连接（只走本机子进程的管道）。

## 2. 进程和传输

### 2.1 传输

- `jade --desktop`：新的前端插件 `jade/desktop`，`plugin.json` 里 `"frontend": { "name": "desktop", "flag": "--desktop" }`，提供 `frontend@1` 和 `ui@1`。
- stdin/stdout：JSON-RPC 2.0，一行一条，用 `@uncarved/jade-api/rpc` 的 `Rpc`（双向请求、`$/cancel`、按 LF 切分；核心和进程外插件之间用的也是它）。stderr：日志，外壳可以收进自己的日志文件，不显示。
- stdout 只能有协议。插件不该往 stdout 写（现在只有 `tui`、`serve`、`print` 写，都是前端）；`jade/desktop` 启动时把 `console.log`、`console.info` 改到 stderr，防止第三方插件弄坏协议。外壳收到不是协议的行（`Rpc.onGarbage`）记进日志，不断开。
- stdin 关闭 = 外壳没了：同 `--serve`，关掉全部会话（仍可恢复）后退出。

### 2.2 多个工作区：一个窗口，每个活跃的工作区一个进程

界面上是一个窗口（G6）：侧栏列出工作区，每个工作区下面是它的会话，"新会话"按钮在选中的工作区里开。工作区是外壳自己记的文件夹列表（用户"添加文件夹"加进来的），再加上会话索引里出现过的目录。

**进程：** jade 的 `cwd` 在进程启动时定死（`ctx.cwd`、项目层插件、`.jade/config.json` 都按它），所以外壳给每个**有会话开着**的工作区起一个 `jade --desktop`（`cwd` 设成那个文件夹），由外壳统一启停，用户看不到。工作区里没有打开的会话、也没有会话在跑，过 10 分钟结束它的进程，下次点开再起。一个进程约 60 MB 起步，平时同时活跃的工作区一般只有一两个。

**侧栏的列表不靠每个工作区都有进程：** 会话索引 `$JADE_HOME/state/sessions.jsonl` 是全局的，每行带 `cwd`（`jade/sessions` 的 `listAllSessions` 已经按目录分组）。新方法 `workspaces/list`（5.1）由任意一个 jade 进程回答，返回全部目录的会话。外壳启动时给最近用的工作区起进程，顺便拿到整个列表；一个工作区都没有时显示"选择文件夹"，不起进程。外壳不自己读 `sessions.jsonl`：格式属于 `jade/sessions`。

**跨工作区的状态**（哪个会话在跑、哪个在等你回答、未读）由外壳汇总：它握着全部进程的管道，每个通知都带 `session`，外壳记着会话属于哪个进程。

**为什么不做成一个进程服务全部工作区（deepseek-harness 是这样）：** `PluginHost` 本身能带 `cwd`（`HostOptions.cwd`），但项目层插件（`.jade/plugins`，要经过信任确认的代码）、项目配置、插件的模块级状态、`installProcessHandlers`、computer use 占的端口都是按进程的。要让它们按工作区隔开是核心改动（违反 G1），换来的只是省下第二个以后的工作区的内存。分进程还有一个好处：一个项目层插件崩了不影响别的工作区。以后内存真成了问题（第 11 节第 6 步的基准），再考虑一个进程里开多个 `PluginHost`。

### 2.3 找 jade

第一版不内置 Node：外壳在 PATH 里找 `jade`（全局 npm 装的那份），版本不对由握手的 `protocol` 提示。找不到时窗口中间是装 jade 的页（`src/ui/Setup.tsx`，外壳的 `jade_status`、`jade_install`）：有 Node 22.18 以上和 npm 时一键 `npm install -g @uncarved/jade`，也给出命令自己装；没有 Node 或太旧时指去 Node 的下载页。"重新检查"重算 PATH（Windows 上也读注册表里现在的 PATH），找到了就起 jade。安装包不装 jade：那要用户来选，安装包里没有地方问。启动时的自动升级仍由 `jade/update` 负责；设置 → 关于里的手动检查、更新经 `update/check`、`update/install` 调用同一份核心 `update@1` 服务。

## 3. 握手

外壳发的第一条请求必须是 `initialize`，之前的别的请求回 `-32002`（未初始化）。

```jsonc
// → initialize
{ "protocol": 1, "client": { "name": "jade-desktop", "version": "0.1.0" }, "features": ["ui/ask"] }  // features：外壳认识的可选请求（第 7 节），旧外壳不发
// ← 结果
{
  "protocol": 1,                       // jade 这一侧用的版本；外壳不支持时自己退出并提示升级
  "jade": "0.7.0",
  "cwd": "D:\\work\\proj", "home": "C:\\Users\\me\\.jade",
  "branch": "main",                    // 不在仓库里没有
  "model": { "kind": "anthropic", "model": "claude-...", "contextWindow": 200000 },  // models@1 的 current()，没配时没有
  "services": { "sessions": true, "steer": true, "withdraw": true, "completions": true, "undo": true, "modes": true }  // 可选服务有没有，外壳据此显示功能（steer 现在总是 true：工作中发的消息并进这一轮，宪法 4.4）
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
      result?: Text;                  // renderer.result 的 line（一行），卡片的标题行
      card?: Block[];                 // 卡片的内容（4.3）：渲染器给了才有
      child?: string;                 // 这次调用开的子会话（子 Agent），点开看它的对话（5.1）
      more?: boolean }                // 有展开的内容（details、完整结果、省略掉的块）：点开时 item/details 去取
  | { kind: "event"; id: string; seq: number; plugin: string; line: Text; card?: Block[]; more?: boolean; as?: "user" }   // 插件事件（renderers.forEvent）；as: "user" 画成用户气泡
  | { kind: "print"; id: string; after: number; text: Text; more?: boolean }   // 命令的 ctx.print、命令返回的文字；after 是它之前最后一项的 seq
  | { kind: "system"; id: string; after: number;                              // 发给模型的系统提示词，after 是那次 model.requested 的 seq
      sections: { plugin: string; source?: string; text: string; trusted: boolean; stable: boolean }[];
      changed?: true }                // 不是第一次：和上一次请求的不一样了（加了记忆、换了模式……）
  | { kind: "turn"; id: string; seq: number; reason: string; error?: string; usage?: Usage;
      changes?: FileChange[];         // 这一轮改了的文件（5.5），没改就没有
      untracked?: true;               // 这一轮跑过命令、又没有工作区快照：命令改的文件不在 changes 里
      ms?: number }                   // 这一轮用了多久（毫秒），按日志事件的时间算
```

- `id` 在一个会话里唯一，后来的更新（`item/update`）按 `id` 换掉整项。
- 工具的 `details`、完整结果、大的 diff 这些不随 Item 发，只给 `more: true`（G4）。
- `print` 不进日志（命令不进日志），只在这次打开的会话里有；`after` 让外壳把它插在对的位置，往上翻页时也不乱。重新打开会话后就没有了，这和终端一致。
- `system`：`model.requested` 只记 `requestHash`，所以 `jade/desktop` 在每个会话里挂一个排在最后的 `model.before` hook，发出的系统提示词和日志里上次记的（`derived` 的 `jade/desktop/system`）不一样时用 `record` 写进日志（`derived.recorded`，整份段落；第一次、变了时才写，同一份不重复）。它排在那次的 `model.requested` 之前，对话项和轨迹都从日志算：`model.requested` 之前新记了系统提示词就在这里放一项，第一次之后的标 `changed`。所以翻页、恢复、重启、子 Agent 结束后读日志都有它；`session/items` 的页按 `after` 算它的位置。每段注明哪个插件加的（`origin.id`）、来自哪个文件（`source.path`），不可信的、不稳定的标出来。没有 jade/desktop 跑过的请求（例如终端界面里的）没有记，也就没有这一项。

### 4.3 卡片的块（Block）

工具和插件事件在窗口里显示成卡片：标题行是 `call` 和 `result`，下面是 `card` 里的块。外壳只认识下面这几种块，每种有固定的画法；不认识的 `type` 当 `text` 画（有 `text` 字段就画它，没有就不画），所以以后加块不用升协议版本。

```ts
type Block =
  | { type: "text"; text: Text }                                    // 带样式的文字，退路
  | { type: "markdown"; text: string }
  | { type: "code"; lang?: string; path?: string; text: string; startLine?: number }   // 高亮、行号
  | { type: "diff"; path: string; added: number; removed: number; patch: string }    // unified diff；外壳可以切换并排显示
  | { type: "terminal"; command?: string; output: string; exitCode?: number }        // shell 一类的输出，等宽；ANSI 颜色在 jade 这一侧去掉（同 4.1）
  | { type: "image"; ref: string; width?: number; height?: number; alt?: string }    // ref 是缩略图的 data URL（最长边 256 px），原图经 item/details
  | { type: "files"; files: FileChange[] }                          // 文件列表，点一行打开 diff 审阅（5.5）
  | { type: "table"; columns: string[]; rows: Text[][] }
  // 任何块都可以带 omitted: true：太大没发，只有 type 和标题字段（path、command、added/removed）；展开时 item/details 取完整的
type FileChange = { path: string; status: "added" | "modified" | "deleted"; added: number; removed: number }
```

- **块从哪来：** `renderers@1` 的 `ToolRenderer.result` 和 `EventRenderer.render` 的返回值加一个可选的 `card?: Block[]`（jade-api 加可选字段，升小版本）。终端界面不看 `card`，照旧用 `line` 和 `details`；只给了 `details` 的渲染器在窗口里是一个 `text` 块，所以没改的插件照样能显示。`EventRenderer` 还可以在注册时声明 `as: "user"`（这种事件记的是用户说的话）：桌面版把 `line` 画成用户气泡、不收进过程组，轨迹里是 User，活跃度算消息。项目层插件的这个声明不算数（`jade/renderers`）。现在只有旧版 `jade/steer` 记下的 `said` 事件用它；工作中发的消息本身是 `input.received`，不用任何标记（宪法 4.4，`mid-turn-input.md`）。
- **内置插件给的块：** 写文件的工具（`write_file`、`edit` 一类）给 `diff`（`before` 已经有了）；`bash` 一类给 `terminal`；`read` 给 `code`；`grep`、`glob` 给 `files` 或 `code`；`web_fetch` 给 `markdown`；computer use 的截图给 `image`；`todo` 给 `table` 或 `markdown`。这些是改各插件的渲染器，不改工具。
- **大小：** 一项的 `card` 序列化后超过 16 KB 时，jade 这一侧从后往前把块换成 `omitted: true`，并标 `more: true`。`terminal` 的输出只留最后 200 行，完整的经 `item/details`。
- **卡片默认折叠**成标题行，正在运行、出错、等审批的展开；"详细"开关（外壳的设置）让所有卡片默认展开。

## 5. 外壳 → jade 的请求

### 5.1 会话

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `workspaces/list` | `{ limit?, limits?: { [cwd]: number } }` | `{ workspaces: [{ cwd, sessions: SessionSummary[], more }] }` | 会话索引里全部目录的会话（2.2），每个目录最近的 `limit` 个（默认 30；`limits` 里有的目录按它的数目，键是这里返回过的 `cwd`），目录按最近用过排。外壳把它和自己记的文件夹列表合起来画侧栏 |
| `activity` | `{}` | `{ messages, turns, interrupted, tokens, costs: { [货币]: { "YYYY-MM-DD": number } } }` | 空白页的方块图，全部目录的，按本机时区分天，外壳可以切换看哪个指标（默认正常完成的轮次）。`messages`：人工消息（`input.received` 的 `message` 里有人发的块，加上 `jade/steer/said`；插件自动续写、提醒不算）。`turns`：正常完成的轮次（`turn.ended` 的 `reason` 是 `end`）。`interrupted`：中断或报错的轮次。`tokens`：模型的输入加输出 Token（包含插件请求；缓存命中和写入算在输入里）。`costs`：带用量的事件按 `jade/cost` 的单价（按事件时间）折算的金额，不同货币分开；没有单价的模型只计 Token，不计费用。消息、轮次、用量和 Token 都来自 `$JADE_HOME/sessions` 的日志；子 Agent 的对话不计消息、轮次和用量。被输出上限截断（`max_tokens`）后由插件续写的轮次算同一个任务；截断后没有续写的算中断。认哪些事件的用量、怎么折算、金额怎么写在 `@uncarved/jade-api/usage`（`jade/cost` 用同一份）。每个日志文件按大小和修改时间缓存在 `cache/desktop-activity.json`，没变的不再读；用量按（半小时, 模型）合计后缓存，费用在取的时候按那个半小时开头的单价算。`initialize` 的 `services.activity` |
| `session/list` | `{ limit? }` | `SessionSummary[]` | `sessions@1` 的 `list(cwd)`；没有这个服务时 `-32601` |
| `session/open` | `{ resume?: id } \| { fork: { session, before } } \| {}` | `{ session, title?, model?, messages, held? }` | `sessions.start`。`held` 是插件清单变化（见 5.4）。`model` 是这个会话用的模型（同 `initialize` 的 `model`；恢复的会话是它原来用的，可能和默认不同） |
| `session/close` | `{ session }` | `{}` | `StartedSession.close`，仍可恢复；超时规则同 `--serve` |
| `session/rename` | `{ session, title }` | `{}` | 给会话改名（`sessions@1.rename`），不改它在侧栏的顺序；空的 `title` 回到自动的标题（模型起的，或第一条消息的开头）。索引是全局的，哪个 jade 都能改，还没发过消息的会话也行（发了第一条后生效）。`initialize` 的 `services.rename` 说能不能改；之后发 `sessions/changed` |
| `session/delete` | `{ sessions: id[] }` | `{ deleted: id[], kept: id[] }` | 删掉这些会话的日志，连同它们的子 Agent 的会话，恢复不了（`SessionManager.delete`）。开着的（这个 jade 的标签页里、别的 jade 里）不删，列在 `kept`；外壳先关掉自己开着的。`initialize` 的 `services.delete` 说能不能删 |
| `session/items` | `{ session, before?: seq, limit }` | `{ items: Item[], more: boolean }` | 分页取已有的对话，从新往旧。外壳打开会话时只取最近一屏，往上滚再取（G4） |
| `item/details` | `{ session, id }` | `{ details?: Text, card?: Block[] }` | 展开一项：完整的块（没有 `omitted`）、原图。jade 这一侧超过 200 KB 的截断并说明 |
| `session/watch` | `{ session: 子会话 id }` | `{ items: Item[], more }` | 打开子 Agent 的对话（只读，从工具项的 `child` 来）：先给最近一屏，之后这个子会话的 `item/*`、`delta`、`progress` 通知带 `session: 子会话 id` 发过来，直到 `session/unwatch`。没 watch 的子会话不发这些通知（G4）。往上翻页用 `session/items`，它也接受子会话的 id |
| `session/unwatch` | `{ session: 子会话 id }` | `{}` | |

### 5.2 输入

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `session/submit` | `{ session, text, images?: [{ data, mediaType }] }` | `{ as: "command" \| "joined" \| "queued" \| "sent" }` | 和终端里按回车一样：简写（`!`）、斜杠命令、模型工作时并进这一轮（`Session.send` 的 `join`：先进内核的收件箱，在下一批工具结果之后交给模型；正在跑命令、前面有排着的时候照旧排队）、否则发出。马上返回，过程看通知。`images` 是粘贴或拖进来的图片（base64），作为消息里的图片块发给模型；模型看不了图（`models@1` 的 `vision` 是 false）或者这一行是命令时回 1004 |
| `session/abort` | `{ session }` | `{}` | 同终端里的 esc：中止命令、交给 `withdraw@1`（被撤回的文字经 `draft/set` 放回输入框）、中止这一轮。第二次（3 s 内）把排队的消息放回输入框 |
| `session/unqueue` | `{ session }` | `{}` | 排队的消息放回输入框（`draft/set`） |
| `draft/changed` | `{ session, text }`（通知） | — | 输入框变了，节流 200 ms（每个会话各自节流，200 ms 内换到别的会话时前一个的也照样发出）。`Draft.text()` 是同步的，jade 这一侧只能读这份副本 |

- **附件：** 图片走 `images`；拖进来的文件（不是图片）外壳在输入框里插入 `@路径`，由 `jade/mentions` 照常处理，协议不另加。`InputController.submit` 要加一个可选的图片参数，排队和并进这一轮的消息也带着图片（jade-api 加可选参数）。
- **@ 引用：** 输入框里打 `@` 用 `completions/candidates` 补全路径，和终端一样。

"排队、并进这一轮、简写、命令、esc"这段逻辑在 `@uncarved/jade-api/frontend` 的 `InputController` 里（原来写在 `tui/frontend.ts` 的 `run` 里），tui 和 desktop 共用。放在 jade-api 而不是某个插件里，是因为内置插件之间不能互相 import（`test/boundaries.test.ts`），第三方前端也能用同一份。前端只实现 `InputView`（怎么显示忙、排队的消息、提示、命令的输出、输入框）。

### 5.3 命令、补全、键、模型

| 方法 | 参数 | 结果 |
|---|---|---|
| `commands/list` | `{}` | `commands.list()` 加上前端自己的 `help`，全部列出；外壳显示成命令面板，自己有界面的（侧栏和新会话、模型选择、权限模式、复制、花费、建议、电脑操作、搜索、插件页：`resume`、`clear`、`model`、`mode`、`copy`、`cost`、`suggest`、`computer`、`search`、`plugins`）不列，打出来照样能用。名单在外壳里（`app.ts` 的 `WINDOW_HAS`）：哪些功能做成了窗口的界面只有外壳知道，jade/desktop 不认识别的插件的命令（2026-12-16 改，之前由 jade 去掉） |
| `completions/list` | `{}` | `[{ trigger, label, hint? }]` |
| `completions/candidates` | `{ trigger, dir? }` | `string[]` |
| `keys/list` | `{}` | `keys.list()`：外壳把能对上的组合键绑上 |
| `keys/run` | `{ key }` | `{ found: boolean }` |
| `job/stop` | `{ job }` | `{}` |
| `job/output` | `{ job }` | `{ output: Text }`，后台任务的完整输出（只按需取） |

会话标题栏上有模型选择器和权限模式的切换（同 deepseek-harness），不用每次打命令：

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `model/options` | `{ session? }` | `{ current?, saved: string[], groups?: ModelGroup[] }` | `models@1` 的 `current(session)`、`saved()`、`catalog(session)`，只读本地文件；外壳打开选择器时才取。给了 `session` 时 `current` 和 `groups` 里标的是那个会话用的模型，否则是新会话的默认。原来还有联网取的 `available`（`list()`，最多等 10 秒），选择器用不上，去掉了 |
| `model/choose` | `{ group, name, effort?: string \| null, session? }` | `{}` | 不经对话框换成已保存的模型（`models@1` 的 `choose`），给了 `effort` 再设思考强度（`setEffort`，`null` 是回到默认）。换成的模型是新会话的默认；给了 `session` 时那个会话也从下一轮起改用它，别的会话（包括正在跑的）不变。窗口的选择器在会话里给 `session`，没开会话时（设置页、空白页）不给，只换默认。失败回 1006 |
| `model/use` | `{ session, name? }` | `{}` | 在这个会话的标签页里执行 `/model <name>`：没配过的模型照样经 `ui/select`、`ui/input` 问服务和密钥。不给 `name` 就是 `/model`（添加模型）。换好后照常发 `model` 通知。窗口现在不用它（见下面的设置页） |
| `model/services` | `{}` | `{ services: ModelService[] }` | `models@1` 的 `services()`：保存过的服务（`id`、`name?`、`label`、`kind`、`baseURL?`、`hasKey`、`current`、`models: [{ name, current?, contextWindow?, maxTokens?, vision? }]`）。密钥不给出 |
| `model/save` | `{ service: { id?, name?, kind, baseURL?, apiKey?, models } }` | `{ id }` | `saveService`：没有 `id` 是新加；`apiKey` 不给时沿用保存过的，空字符串删掉；模型的 `price`（`ModelPrice`：币种、四项单价、按时间的规则）不给时沿用，`null` 删掉，给了的要整个写对（写错的规则不悄悄丢掉）。改的是正在用的服务时跟着换（模型删掉了就用它的第一个），还没配置模型时用它。不对时回 1006，什么都不改 |
| `plugins/list` | `{}` | `{ plugins: [{ id?, version?, layer, dir, state, reason?, settings?: { title, description?, fields, actions, error? } }] }` | 设置里的"插件"页：`jade@1` 的每个插件和状态；用 `settings@1` 登记了设置的带上它现在的字段（`SettingField`：toggle、choice、text（secret 的不给值，只说 saved）、action、note）。`initialize` 的 `services.plugins` |
| `plugins/set` | `{ plugin, key, value: boolean \| string }` | `{ message?, fields }` | 改一项，回插件的新字段；插件拒绝时 1007 带原因，什么都不改 |
| `plugins/run` | `{ plugin, key }` | `{ message?, fields }` | 按一个 action；进度经 `plugins/progress { plugin, key, line }` 通知。失败 1007 |
| `schedule/list` | `{}` | `{ tasks: ScheduledTask[] }` | 窗口的定时任务页：`schedule@1` 的全部任务（全部目录的，`id`、`title`、`prompt`、`cron`、`recurring`、`cwd`、`status`、`next?`、`lastRun?`、`createdAt`、`updatedAt`），和 `/schedule` 是同一份。`initialize` 的 `services.schedule`；没有 jade/schedule 时 `-32601` |
| `schedule/create` | `{ prompt, cron, cwd, title?, recurring? }` | `{ task }` | 新建；cron 写错、永远不触发时 1008 |
| `schedule/edit` | `{ id, action: "update" \| "pause" \| "resume" \| "delete", prompt?, cron?, title?, recurring? }` | `{ task? }` | 改、暂停、恢复、删除（删除时没有 `task`）；没有这个任务、cron 写错时 1008 |
| `schedule/preview` | `{ cron, count? }` | `{ next: string[] }` | cron 从现在起的下几次（ISO，默认 3 次，最多 10）；写错时 1008 带原因，编辑时显示在 cron 下面 |
| `schedule/message` | `{ id }` | `{ text }` | "立即运行"发的消息，和到点时发的一样；外壳在任务的文件夹里开新会话发出去，不移动下一次 |
| `model/forget` | `{ id }` | `{}` | `deleteService`：连同密钥删掉；正在用的不能删（1006） |
| `model/fetch` | `{ service: { id?, kind, baseURL?, apiKey? } }` | `{ models: string[], limits?: { [name]: { contextWindow?, maxTokens? } } }` | `listService`（没有时 `fetchModelList`）：问服务要模型列表，密钥不给时用 `id` 那个服务的。`limits` 是服务在列表里写了的上下文窗口、输出上限（例如 OpenRouter 的 `context_length`、vLLM 的 `max_model_len`）；没有内置的模型表，服务不写就没有。外壳 Update list 时把它们填进新加的和空着的格子，Apply 之前能改。取不到回 1006 |
| `mode/list` | `{ session }` | `{ current, modes: [{ name, description }] }` | `modes@1`；没有这个服务时 `-32601` |
| `mode/set` | `{ session, mode }` | `{}` | `modes.set`，从下一个工具调用起生效；变化经 `mode` 通知 |
| `update/check` | `{ channel?: "stable" \| "prerelease" }` | `{ version, channel, install: "npm" \| "bun" \| "pnpm" \| "yarn" \| "dev", latest? }` | 设置里的 Jade 更新：核心 `update@1.newer(true, channel)`，绕过缓存和自动检查开关立即查 npm；稳定版取 `latest`（必须是正式版），预发布取 `latest` 和 `next` 里更新的那个（`next` 落后或没有时照样拿到正式版）。失败把原因作为 RPC 错误返回。`initialize` 的 `services.update` |
| `update/install` | `{ latest }` | `{ status: "installed" } \| { status: "skipped", why: "busy" \| "failed-recently" \| "unsupported" \| "installed" } \| { status: "failed", log }` | 核心 `update@1.upgrade(latest, true)` 后台安装指定的确切版本；手动操作不受自动升级开关和失败重试冷却限制。安装完成后由用户点"重启工作区"：有回复或后台任务在跑时先确认；外壳关闭当前工作区的会话、等旧进程退出（最多 8 s，过了照样起新的）再启动新进程，再重新打开原来开着的会话，其他工作区不受影响 |
| `update/status` | `{ channel?: "stable" \| "prerelease" }` | `{ busy, checkedAt?, attempt?: { version, at, ok }, logPath }` | 安装锁（比安装超时还旧的锁不算 busy）、这个通道的上次检查和最近一次完成记录；外壳在 busy 时每 3 秒再查一次；`attempt` 是持久记录，重开设置也能知道是否已有版本待重启 |
| `update/log` | `{ lines?: number }` | `{ busy, checkedAt?, attempt?, logPath, lines: string[], truncated }` | 安全读取 `$JADE_HOME/update.log` 末尾（最多 80 行、64 KB），不接受调用方给出的路径 |

模型是整个进程（工作区）共用的配置，模式按会话（`modes@1` 按调用方给实例）。

设置里的"模型"页照 deepseek-harness 的 Settings → Models：服务一行一个（绿点是存了密钥，红点是没有），点开在原地改名字、协议（OpenAI-compatible、Anthropic、OpenAI）、地址、密钥、模型（上下文窗口、输出上限、能不能看图），"Fetch available models"取服务的列表勾选，Update list 才换进去；Apply 保存（出错时原因留在卡片上），Delete 在卡片上再确认一次。模型选择器只换保存过的模型，"Manage models…"打开这一页。`initialize` 的 `services.models` 说有没有这几个方法。

### 5.4 插件清单变化

`session/open` 返回 `held` 时，外壳问用户要不要接受，再发 `session/plugins { session, approved }`；`held.resolution` 是 `abort` 时只显示原因。这和终端界面的 `adopt` 相同。

### 5.5 本轮改动和 diff 审阅

每一轮结束，`turn` 项带上这一轮改了的文件（`changes`），外壳在这一轮最后画一张"改了 N 个文件"的卡片（前 4 行，多的折叠）。点一行，右侧打开 diff 审阅：文件选择、unified / 并排、换行开关、"用默认程序打开"（外壳的事）。

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `turn/diff` | `{ session, turn: id, path? }` | `{ files: [{ ...FileChange, patch?: string, binary?: true, tooLarge?: true }] }` | 这一轮的 diff；给 `path` 只取一个文件。单个文件的 patch 超过 1 MB 时只给 `tooLarge` |

**改动从哪来：** 不从工具结果里倒推（第 13 节说的 `before` 会丢），而是从 `jade/undo` 已经存着的东西来：它在写文件的工具执行前记下原来的内容（`Checkpoint.before`），shell 命令改的文件靠每轮前后的工作区快照。这些按会话存在磁盘上，恢复会话后还在。要补的：

- `undo@1` 加两个可选方法（jade-api 升小版本）：`changes(session, toolUseIds)` 返回这些调用（`jade/desktop` 给出这一轮的全部工具调用 id）改了的文件 `FileChange[]`；`diff(session, toolUseIds, path)` 返回这个文件这一轮开始前和结束后的内容。
- `Checkpoint` 现在只存 after 的哈希，要再存 after 的内容（和 before 同样的存法），否则文件之后又被改过时这一轮的 diff 就不对了。磁盘多一倍，跟着会话日志一起清理（已有的 `keepSessionDays`）。
- shell 命令改的文件：在 git 仓库里从两张快照算；不在仓库里时这一轮的 `changes` 只有写文件工具改的，卡片上注明"命令改的文件不在里面"（和 `/undo` 的 `SHELL_NOTE` 一致）。
- 子 Agent 改的算在根会话的这一轮里（`Checkpoint.via`，同 `/undo`）。
- 没有 `undo@1`（插件停用）时 `turn` 项不带 `changes`，`turn/diff` 回 `-32601`；写文件工具自己卡片里的 `diff` 块照样有。

### 5.6 轨迹

对话只给人看结果；轨迹照日志的顺序列出 jade 每一步做了什么（同 deepseek-harness 的 Trajectory）：每次模型请求（模型、用量、为什么停）、请求回来的思考、文字和工具调用（谁放行的、用时、子 Agent），插件记的事件，每轮结束。会话标题栏上的 Chat / Trace 切换。

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `session/trace` | `{ session }` | `{ steps: Step[], more: boolean }` | 整个会话的轨迹，最多最近的 5000 步（`more` 说前面还有）；之后的经 `trace` 通知来 |
| `trace/details` | `{ session, id }` | `{ input?, output? }` | 一步完整的输入、输出（每段最多 200 KB）；没有这一步回 1003 |

`Step` 是 `{ id, seq, turn, kind, at, end?, title, preview?, state?, parent?, model?, usage?, stopReason?, decidedBy?, child? }`（`apps/jade/plugins/desktop/trace.ts`）。`kind` 是 input、request、system、thinking、text、tool、event、turn、session；回复里的块、工具调用和 system 的 `parent` 是那次请求。工具的用时从放行（或用户批准）算起，等审批的时间不算。system 是这次请求发出的系统提示词，只在第一次和变了时有（同对话里的 `system` 项，4.2）：预览是段数和字数，或者加了、去掉了哪个插件的段落（"+ jade/modes"）；`trace/details` 的 `input` 是整份，`output` 是和上一次比加了、去掉了的段落。和对话项一样从日志里的 `derived.recorded`（4.2）算，重启、恢复后仍在。一轮进行中收到的消息（宪法 4.4）是这一轮里的 `User` 步骤，不开新的一轮（`turn` 不加）。渲染器声明了 `as: "user"` 的插件事件（旧版 `jade/steer` 的 `said`）也按 `User` 输入步骤显示，不显示插件事件类型；事件 `data` 里自己写的 `as` 不算。

## 6. jade → 外壳的通知

所有和会话有关的都带 `session`。

| 通知 | 参数 | 说明 |
|---|---|---|
| `item/add` | `{ session, item }` | 新的一项 |
| `item/update` | `{ session, item }` | 按 `item.id` 换掉（工具从 running 变成 done、加上 result） |
| `delta` | `{ session, kind: "text" \| "thinking", text }` | 流式输出。jade 这一侧攒 30 ms 发一次；模型回复完整后以 `item/add` 的 assistant 为准，外壳丢掉攒的增量。`reset` 时发 `{ kind: "reset" }` |
| `progress` | `{ session, toolUseId, line?: Text }` | `renderer.progress` 算出的一行；`line` 没有就是去掉 |
| `command/progress` | `{ session, text?: Text }` | 命令运行中的临时显示（`CommandContext.progress`） |
| `session/phase` | `{ session, busy?: "Working" \| "Running" \| "Interrupting", since?: number, queued: string[] }` | 忙不忙、排着队等正在做的事做完再发的消息（并进这一轮的不在这里：它们已经是对话里的用户消息）。`since`：正在跑的这一轮从什么时候开始（毫秒时间戳，日志事件的时间）；刚提交、日志里还没有这一轮时不带，外壳从收到 busy 时算 |
| `status` | `{ session, plugin, segment?: StatusSegment }` | 状态栏上插件的一段；没有就是去掉 |
| `usage` | `{ session, context?, speed?, cache?, spent?: { input: number, output: number } }` | 状态栏的用量：最近上下文、输出速度、缓存命中率、本会话累计输入输出；没带的部分不变。恢复会话时从日志重算后先发一次 |
| `panel` | `{ session, plugin, text?: Text }` | 输入框上方插件的一块 |
| `draft/set` · `draft/insert` · `draft/hint` | `{ session, text? }` | 插件改输入框（`withdraw`、`suggest`）。外壳改完后照常发 `draft/changed` |
| `notify` | `{ session?, message, level }` | 没有 `session` 的显示在当前窗口 |
| `notice` | `{ id, session?, message, level }` | `UI.notice`：同一个 `id` 原地改写 |
| `job/add` · `job/update` · `job/remove` | `{ job, session, kind, title, status?, done?, tail?: Text }` | `UI.job`。只发输出的末尾（最多 4 KB），完整的用 `job/output` 取 |
| `model` | `{ session?, model? }` | `models.subscribe` 触发时发：不带 `session` 的一条是新会话的默认（`current()`，带 `effort`），每个打开的会话再发一条带 `session` 的（`current(session)`）。外壳把带 `session` 的记在那个会话上，选择器和上下文用量看它，没有时看默认。（2026-12-16 改）带 `session`、不带 `model` 的（`session/open`、`session/replaced` 没给 `model` 而工作区有默认的也一样）是那个会话记着的模型已经不在保存的模型里了：它的请求会失败，所以外壳不拿默认顶替，选择器写"模型不在了"（提示说请换一个），状态栏不显示上下文上限。子 Agent 的对话看打开它的会话的模型 |
| `trace` | `{ session, steps: Step[] }` | 新的或变了的步骤（5.6），按 `id` 换掉或插入 |
| `mode` | `{ session, mode }` | `modes.subscribe` 触发时发 |
| `session/attention` | `{ session, waiting: boolean }` | 这个会话有对话框在等回答（`ui/select`、`ui/input` 发出、答完或撤回）。外壳据此在侧栏标"等你回答"，后台的标签页也能看到。子会话的问题算在顶层会话上 |
| `copy` | `{ text }` | `UI.copy`：外壳写系统剪贴板。`copy` 立即返回 true |
| `sessions/changed` | `{ session }` | 会话索引里这个会话变了（`sessions@1.subscribe`）：进了索引（第一条消息）、改了名、模型起了名。外壳过 100 ms 重新取一次 `workspaces/list`，开着的会话的标题跟着换 |

## 7. jade → 外壳的请求（要等回答）

| 方法 | 参数 | 结果 |
|---|---|---|
| `ui/select` | `{ session?, title, detail?: Text, options: [{ label, value, hint?, group?, current? }] }` | `{ value?: string }`：取消时没有 `value` |
| `ui/input` | `{ session?, title, initial?, placeholder?, mask? }` | `{ value?: string }` |
| `ui/ask` | `{ session?, from?, questions: [{ question, header?, options: [{ label, description? }] }] }` | `{ answers?: string[] }`：每个问题一个回答（选项的 label 或用户写的文字），跳过时没有 `answers`。`UI.ask`（jade-api），`jade/ask` 的 ask_user 一次问的几个问题。只发给在 `initialize` 的 `features` 里写了 `ui/ask` 的外壳，别的外壳照旧收到一个个 `ui/select`、`ui/input`。`from` 是子 Agent 的标签。外壳把问题显示在那个会话的输入框的位置（输入框藏起来不清空），不盖住对话，一次一题、能翻页（照 dsh 的问题卡片）；空字符串是用户跳过了那一题，jade 告诉模型 `(skipped by the user)`；选项名字末尾的 `(Recommended)` 显示成"推荐"并预先选上，回答里不带它。算在 `session/attention` 里。回答后 ask_user 的结果带一块 `answers` 卡片（问题、header、回答，跳过的没有回答），外壳画成用户那一边的问答气泡 |
| `window/conceal` | `{ on: boolean }` | `{}`：`on: true` 的等窗口真的不出现在截图里了才回答。`UI.conceal`（jade-api），`jade/computer` 拿到屏幕锁后、操作屏幕前发 `on: true`，用完发 `on: false`（不等回答）。外壳按每个 jade 进程数着，全都用完（或那个 jade 退出了）才恢复；设置里关了"操作电脑时不出现在截图里"时照样回答、不藏。jade 等它最多 3 s，旧外壳不认识也照常往下走 |

- 调用方的 `signal` 中止（另一个渠道先回答了、这一轮被中止）时 `Rpc` 发 `$/cancel`，外壳收起对话框。
- **`session` 从哪来：** `jade/desktop` 用 `ctx.provide("ui@1", (caller) => …)` 的函数形式，按调用方给 UI 实例；`caller.session` 就是发问的会话。审批插件在 `session()` 里取 `ui@1`（`approval/index.ts:117`），所以审批的问题都带会话。在 `process()` 里取的（少数）没有 `session`，显示在当前窗口。
- **子会话：** 子 Agent 的问题带的是子会话的 id。`jade/desktop` 在自己的 `session()` 里记下 `ctx.session.parent`，发出去之前把子会话换成它的顶层会话，再加上 `label`（子 Agent 的标签）放在标题前面。
- `mask: true` 的输入（密钥）外壳不写进任何日志。
- 同一个会话同时只显示一个对话框，后来的排队；不同会话的各自显示在自己的标签页里，侧栏标上"等你回答"。开着的会话里的 `ui/select`、`ui/input`、`ui/ask`（审批、`/model` 的提问、ask_user）画在那个会话的输入框的位置，不盖住对话（输入框藏起来，草稿留着）；窗口自己问的确认（删除前）和不属于开着的会话的照旧是盖在窗口上的对话框。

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
| 1004 | 带不了图片：模型看不了图，或者这一行是命令 |
| 1005 | 没有这一轮，或这一轮没有这个文件的改动（`turn/diff`） |
| 1006 | 换模型、改服务失败（`model/choose`：没保存这个模型、思考强度不对；`model/save`、`model/forget`、`model/fetch`：内容不对、在用、取不到列表） |
| 1007 | 插件的设置改不了（`plugins/set`、`plugins/run`：插件拒绝或失败） |
| 1008 | 定时任务改不了（`schedule/*`：cron 写错、没有这个任务、存储的锁拿不到） |

`message` 是给人看的，外壳可以直接显示。经过膜的 `PluginError` 取 `cause` 的消息（同 `tui/frontend.ts` 的 `errorText`）。

## 9. 内存和流量

- **外壳只保存看得见的内容：** 每个会话最多留 500 项（`apps/desktop/src/store.ts` 的 `MAX_ITEMS`），滚出去的丢掉，往回滚再用 `session/items` 取；没有用虚拟列表（[performance-optimization.md](../performance-optimization.md) 4.1）。详情、完整的工具输出、后台任务的完整输出都只在展开时取。
- **jade 这一侧只存算好的对话项：** 从日志重放出的对话项按会话记着算到的 `seq`，之后的事件到了接着算，翻页、取展开内容不再重读日志；工具项的 diff 块按工具调用记着（`plugins/desktop/frontend.ts` 的 `replayed`、`withWritten`）。`plugins.changed` 时丢掉重算。见 [performance-optimization.md](../performance-optimization.md)。
- **流式输出合批：** `delta` 每 30 ms 一条，后台任务的输出每 100 ms 一条（同 `tui` 的 `JOB_REDRAW_MS`）。
- **截图：** computer use 的截图结果在 Item 里是 `image` 块，只放缩略图（最长边 256 px 的 data URL），原图用 `item/details` 取。
- **diff：** 卡片里的 `diff` 块受 4.3 的 16 KB 限制；"本轮改动"的完整 diff 只在打开审阅时经 `turn/diff` 一个文件一个文件地取。外壳超过 5000 行的 diff 不再高亮。
- **子会话：** 只 `session/watch` 着的子会话才发通知。
- **没在看的会话：** 外壳可以对一个很久没看、也不在跑的会话发 `session/close`；它在侧栏里留着，点开时再 `session/open { resume }`。

## 10. 和 computer use 的关系

- 窗口要排除在截图之外（Windows：`SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`；mac：`NSWindow.sharingType = .none`），否则模型会看见并去点 jade 自己。已做（6e，第 13 节）：Tauri 窗口的 `contentProtected`，只在有 jade 操作电脑时开（第 7 节的 `window/conceal`），设置里能关。
- 命令行里的 jade 和桌面版同时运行时会争浏览器扩展的端口（47615）；现有的 30 s 重试已经能处理，不另加协议。
- **屏幕锁：** 只有一块屏幕，工具的 `exclusive` 只管同一个会话。每个 `use_computer` 调用从开始到结束持有 `$JADE_HOME/state/locks/computer`（里面是进程号，`wx` 新建，同会话锁），跨会话、跨进程（多个工作区、命令行）都排队。拿不到时进度显示"waiting: another session is using the screen"，每 0.5 s 再试，等满 10 分钟给模型一个错误结果；持有它的进程已经不在时接过来。同一轮里接着用的子会话在两次调用之间放掉锁，别的会话可能插进来，它下一次从新的截图看起。（`plugins/computer/lock.ts`）

## 11. 实现顺序

1. ~~把 `tui/frontend.ts` 里的输入处理拆成共用模块~~：已做，`@uncarved/jade-api/frontend` 的 `InputController`，测试在 `apps/jade/test/input.test.ts`。jade-api 下次发布要升小版本（新的子路径导出）。
2. ~~`plugins/desktop`~~：已做，连同原来第 3 步的命令、补全、键、job、`session/items` 分页、`item/details`。端到端测试 `test/desktop.test.ts`（真的启动 `jade --desktop`），`ui@1` 的测试 `test/desktop-ui.test.ts`（子会话的问题带顶层会话、`$/cancel`、job）。
3. 卡片（4.3）：jade-api 给 `ToolRenderer.result` 和 `EventRenderer.render` 的返回值加 `card`；`jade/desktop` 发 `card`、做 16 KB 的省略和 `item/details` 的完整块；内置插件的渲染器逐个加块（先 写文件 → shell → read/grep → 截图）。终端界面的测试不变。**已做**：写文件给 `diff`，`bash` 给 `terminal`，`read_file`、`grep`、`glob` 给 `code`，`web_fetch` 给 `markdown`，`todo_write` 给 `table`；结果里的图片由 `jade/desktop` 统一出 `image` 块（第 13 节）。测试 `test/desktop-items.test.ts`、`renderers-fs`、`renderers-shell`、`todo`、`web`、`desktop.test.ts`。
4. 协议补齐：`workspaces/list`、`session/watch`、`images`（连同 `InputController.submit` 的图片参数）、`model/*`、`mode/*`、`session/attention`、`print` 的 `after`。**已做**（第 13 节）。
5. 本轮改动（5.5）：`jade/undo` 存 after 的内容、`undo@1` 加 `changes`、`diff`；`turn` 项带 `changes`、`turn/diff`。**已做**（第 13 节）。测试 `test/undo.test.ts`、`desktop.test.ts`。
6. 外壳（Tauri）：单会话能对话、能审批、卡片 → 多工作区侧栏和进程管理（2.2）→ 本轮改动和 diff 审阅 → 模型和模式切换、附件、子 Agent → 截图排除、打包。分成 6a–6e。**6a 已做**（`apps/desktop`，第 13 节）：一个文件夹一个 jade、对话和流式输出、审批和输入的对话框、全部卡片的块、展开取 `item/details`、会话列表、恢复和往上翻页、状态栏、提示；测试 `apps/desktop/test`。**6b 已做**：侧栏按工作区列会话（用户加的文件夹加上索引里的目录），每个工作区按需起自己的 jade，闲了结束，加、拿掉文件夹，记住加过的文件夹。**6c 已做**："改了 N 个文件"的卡片点一行打开右侧的 diff 审阅（文件选择、unified / 并排、换行、用默认程序打开）。**6d 已做**：标题栏上的模型选择器和权限模式，图片附件（粘贴、选、拖进来）和拖进来的文件插入 `@路径`，"/" 的命令列表和补全（`completions@1`），插件的键，状态栏上的后台任务，子 Agent 的对话（只读）；窗口里的图标统一用 Lucide。**6e 已做**：窗口排除在截图之外（设置里能关），NSIS 安装包 1.25 MB（第 13 节）。
7. 内存基准：开一个工作区一个会话跑 N 轮，再开到三个工作区，采样外壳（含 WebView2 的全部进程）和每个 jade 进程的常驻内存，记进 `apps/jade/docs/benchmarks.md`，对照 G4。

## 12. 待定

- ~~外壳写 Item 用哪种 markdown 渲染：要能增量~~：已做，流式输出时完成的块只渲染一次，只重新解析最后两块（`apps/desktop/src/markdown.ts` 的 `streamMarkdown`）。
- ~~`session/items` 现算的速度、要不要第 9 节的缓存~~：量过，加了（第 9 节，[performance-optimization.md](../performance-optimization.md)）。
- 要不要给 `UI` 加 `edit`（第 7 节），让 `jade/editor` 在桌面版里也能用。
- 外壳打开的文件夹不是 git 仓库、或者在 WSL 里时，`jade` 用哪一份（Windows 的还是 WSL 的）。
- 右侧面板除了 diff 审阅以外要不要文件树、终端、网页预览（deepseek-harness 都有）。文件树和预览外壳自己能做，不用协议；终端要 jade 这一侧给伪终端，量比较大，先不做。
- ~~外壳记的工作区列表放哪~~：放在外壳这边（第 13 节，6b）。

## 13. 实现时和草案不同、或者草案没写到的

- **`Rpc` 挪进了 jade-api**（`@uncarved/jade-api/rpc`）：插件不能 import 核心的模块（`test/boundaries.test.ts`）。`src/rpc.ts` 只是从那里转出。处理函数抛出带整数 `code` 的错误（`RpcFailure`）时对方收到这个错误码，第 8 节的错误码靠它。
- **通知可能比 `session/open` 的回复先到：** 会话打开时插件就加入、设状态栏和面板（`status`、`panel`），这时外壳还不知道这个会话的 id。外壳按会话 id 先收着。恢复的会话要继续的工作在回复之后才开始，所以对话项不会先到。（2026-12-16 补）以前外壳其实没有收着，先到的直接丢了。现在窗口还不认识的会话的通知（`item/*`、`delta`、`progress`、`command/progress`、`session/phase`、`status`、`usage`、`panel`、`session/attention`、`draft/*`、`trace`、`model`）按会话先收着，每个会话最多 500 条、60 s，会话建好（`session/open` 回来、`session/replaced` 到了）时按顺序补上；那个会话关掉、被换掉或它的 jade 退出、被停掉时丢掉。（2026-12-16 又补）`notify`、`notice` 也收着：以前不认识会话的直接当提示，新会话打开时插件发的 info 通知（`jade/prompts` 的 "loaded instructions"，它在会话打开时就发，比回复先到）每次都弹成提示，不是对话里的一行（`app.test.ts` 用真的 jade 在有 AGENTS.md 的文件夹里复现）。会话建好后照原来的规矩落（info 是对话里的一行，notify 的 warning、error 是提示）；会话没建成（回复前关掉、被换掉、jade 没了）时丢掉，不为一个用户已经关掉的会话弹提示；收够 60 s 会话还没出现的（不是窗口开的会话），里面的提示照旧显示成提示，不丢。job 不收着：它按工作区记、带着 `session`，状态栏按 `session` 找，会话后来才建好也找得到；没建成的会话的 job 在 jade 关掉它时由 `job/remove` 去掉。另外：notify 的说明行和 notice 的说明行以前 id 都是 `note:<数字>`、各自从 1 数，会话里第一条 notice 会改写掉第一条 notify 的那行，现在分成 `note:notify:…`、`note:notice:…`；不带会话的 notice 的提示按"工作区#id"认，两个 jade 的 notice 1 不再互相改写。
- **标签页里换会话：** `/clear`、`/resume`、`/rewind` 在同一个标签页里换掉会话。旧会话离开（仍可恢复），外壳收到 `session/replaced { session: 旧 id, next: { session, title?, messages, held? } }`，之后用新 id。命令弹的对话框属于标签页现在的会话。（2026-12-16 改）`next` 和 `session/open` 的结果一样（`describe`，带 `model`）：jade 在换之前算好它，换好、开始跟新会话的事件后马上发 `session/replaced`，中间不等，所以新会话的对话项不会比它先到（会话开的时候的 `status`、`panel` 照旧可能先到，外壳收着）。外壳把新会话标成加载中，用 `next.model`（没给时同 `session/open`，标"模型不在了"），取它的第一页对话，`held` 时照 5.4 问用户；以前新会话的对话是空的、模型显示默认的，有 `held` 的恢复会话也一直不继续。标签页在 jade 等着开新会话时被 `session/close` 关掉的，新会话也关掉；关掉了的标签页不再开会话，恢复会话的 usage 重放和继续工作只在标签页还是那个会话时做。
- **`/exit`、`/quit`** 关掉这个标签页的会话，外壳收到 `session/closed { session }`。
- **命令的回显：** 用户的消息由日志里的 `input.received` 变成 `user` 项；命令不进日志，回显成一个 `print` 项（`› /cost`，dim）。
- **`turn` 项每一轮都有**，`reason` 是 `end` 也发，外壳自己决定显不显示；`usage` 是这一轮里模型回复的用量之和。
- **`progress`：** 工具项离开 `running`（变成 done、error、interrupted）时外壳自己去掉它的进度行，jade 不再发一条空的。`tool_input` 的增量不发。
- **展开的内容：** jade 这一侧最多记 300 项的展开内容，最早的先丢；丢了的（和恢复之前的）`item/details` 从日志重新算，这时没有执行前的 `before`（例如 diff 只剩结果）。修订后，卡片里的 `diff` 块在这种情况下改从 `undo@1` 的 `written` 取（5.5，第 13 节），只有 `jade/undo` 停用时才只剩结果。
- **`session/submit`** 在会话停在插件清单变化上时回 1002。
- **job：** `job/add`、`job/update` 带 `canStop` 和输出的末尾 `tail`（4 KB，100 ms 合一次）；`job/output` 取完整的（最多 100 KB）；`job/stop` 回 `{ stopped }`。
- **`keys/run`** 在后台执行，出错时发 `notify`（warning）。
- **卡片（第 3 步）：** jade-api 里块的类型叫 `CardBlock`（`Block` 已经是消息内容块的名字），连同 `FileChange` 在 `@uncarved/jade-api/services`。`ToolRenderer.result` 的 `line` 改成可选：只给 `card` 时结果行照默认的显示，终端界面完全照旧（`bash`、`read_file`、`grep`、`glob` 就是这样，终端的显示不变）；桌面版这时用卡片代替默认的展开内容（完整的结果文字），所以这些工具的项没有 `more`，除非卡片被省略。
- **省略的块**留下 `type`、`omitted: true` 和有的标题字段（`path`、`command`、`added`、`removed`、`exitCode`）。被省略或 `terminal` 被截到 200 行时，完整的卡片和 `details` 一起记着（同样最多 300 项），`item/details` 回 `{ details?, card? }`；`card` 里的长文字（`text`、`patch`、`output`）合起来超过 200 KB 时截断并注明，图片不截。
- **`diff` 块的 `patch`** 是各段（`@@ -a,b +c,d @@` 开头），不带 `---`/`+++` 文件头（路径在 `path` 里）；最多 5000 行，多的最后一行写 `\ … N more lines`。写文件的工具结果有多的行（例如编辑后检查的输出）时，它们在 `diff` 前面成一个 `terminal` 块。
- **图片：** 渲染器不管图片（`result` 只拿到文字）。`jade/desktop` 把任何工具结果里的图片（computer use、截图、`read_file` 读的图片、`web_fetch` 取的图片）换成卡片最后的 `image` 块，`width`、`height` 是原图的大小。缩略图在 jade 这一侧做（`plugins/desktop/thumb.ts`，用纯 JavaScript 的 `jpeg-js`、`pngjs`，经 `vendor.ts` 打进一个文件，只在 `--desktop` 时加载）：PNG 缩成 PNG，JPEG 缩成 JPEG，按面积平均；GIF、WebP 解不了，不超过 48 KB 的原样用，否则是 `{ type: "image", omitted: true }`。缩略图按调用记着（最多 200 张），往回翻页不用再解码；第一次打开图片很多的会话时要都解一遍，慢了再说。
- **缩略图不算在 16 KB 里**，省略块时也跳过 `image`：一张 256 px 的缩略图本身就可能接近 16 KB。
- **原图不记在内存里：** 有图片的项总是 `more: true`，`item/details` 从日志重新算这一项，`card` 里的 `image` 块带原图的 data URL（不截）。
- **`line: null`：** 渲染器返回 `{ line: null, card }` 时不显示结果行（同返回 `null`），只是桌面版有卡片。`todo_write` 就是这样：终端里结果照旧隐藏。
- **`workspaces/list`** 用 `sessions@1` 新加的可选方法 `all()`（按目录分组，最近用过的目录在前；日志已经被清理的会话不列），每组的 `cwd` 取最近那个会话记的写法。没有 `all()` 时回 `-32601`。
- **图片（`session/submit` 的 `images`）：** `mediaType` 只收 png、jpeg、gif、webp；`text` 可以是空的。带图片的消息和文字一样，模型工作时并进这一轮；`takeBack`（esc 两次、`session/unqueue`）只能把文字放回输入框，图片丢掉。这一行是命令（包括简写）时 `InputController.submit` 抛错，回 1004；`models@1` 的 `vision` 不是 true 时也回 1004。`user` 项带上图片的缩略图（`card` 里的 `image` 块，同工具结果），原图经 `item/details`。
- **模式是整个进程的，不是按会话：** `jade/modes` 把模式记在 `approval@1` 上，一个进程只有一个。所以 `mode/list`、`mode/set` 不用 `session`（给了也不看），`mode` 通知是 `{ mode }`，不带 `session`；`initialize` 的结果带 `mode`，`services.modes` 说有没有。`modes@1` 在 `run()` 开始时才取：`jade/desktop` → `jade/modes` → `approval@1` → `jade/desktop` 的 `ui@1` 经可选依赖成环，环在 desktop 这里断开，它的 `process()` 里还拿不到。
- **`model/options`** 回 `{ current?, saved, available }`，`current` 是模型名；`saved()` 不支持时是空的，`list()` 出错时也是空的。**`model/use`** 就是在那个标签页里提交 `/model <name>`（会回显成一个 `print` 项），没有 `/model` 命令时回 `-32601`。
- **`session/attention`** 按会话数着还没回答的 `ui/select`、`ui/input`：从 0 变 1 时发 `waiting: true`，回到 0 时发 `waiting: false`（答了、取消了、被撤回都算）。不属于任何会话的问题不发。
- **`print` 的 `after`** 是它之前最后一个日志事件的 `seq`（标签页跟着会话的事件记，打开、换会话时取 `state.lastSeq`）。
- **`session/watch` 和核心的一处改动（G1 的例外）：** 子 Agent 的对话要读它的日志，结束了的子 Agent 只剩日志，插件读不到别的会话的日志。所以核心的会话管理器加了只读的 `SessionManager.history?(id)`（jade-api 加可选方法），不打开会话，没有这个会话时是空的。用户 2026-12-07 同意了这个例外。
- **工具项的 `child`：** 子会话打开时 `jade/desktop` 的 `session()` 也在里面执行，记下它的父会话、`parent.eventId`（父会话里那次调用的决定所在的事件：`tool.decided` 或审批的回答）和订阅；前端据此给父会话里还在跑的那次调用加上 `child`（`item/update`）。结束了的调用从 `tool.completed` 的 `child` 来，恢复的会话、`session/items` 也有。
- **`session/watch` 怎么跟：** 子会话还开着时先订阅，再读日志建好状态（这时不发通知），读日志期间到的通知按 `seq` 去重后接上。子会话的插件在它的 Runtime 建好之前就加入，所以刚开的子会话日志可能还是空的：开着的照样能 watch，之后的都经通知来；没开着、日志也是空的回 1001。子会话结束后订阅自动断开，watch 还在（`session/items`、`item/details` 仍可用），直到 `session/unwatch`。已经结束的子 Agent 也能 watch，只是没有通知。标签页里开着的会话不能 watch（`-32602`）。
- **子会话里的 `user` 项：** 父会话交给子 Agent 的话（`task` 的 prompt）的 origin 是 `runtime`，在子会话的对话里也显示成 `user` 项；顶层会话里 `runtime` 的说明（例如自动续写）照旧不显示。
- **本轮改动（5.5）：** `undo@1.changes(session, toolUseIds)` 回 `{ files, snapshot }`，不只是 `FileChange[]`：`snapshot` 说这一轮有没有工作区快照。`jade/desktop` 据此和这一轮调用过的工具（`meta.shell`）给 `turn` 项加 `untracked: true`（跑过命令、又没有快照），外壳在卡片上注明命令改的文件不在里面；一个文件都列不出的一轮不画卡片（2026-12-17：只读的一轮跑过 shell 命令也是 `untracked`，原来写成"改了 0 个文件"）。路径是工作目录里的相对路径，`diff(session, toolUseIds, path)` 收同样的写法。工作目录外面的文件（jade/scratch 的临时文件之类）不列。快照记下拍 tree、after 时项目仓库的 HEAD（`head`、`headAfter`）：这一轮 HEAD 变了时，开始是旧 HEAD 检出的样子、结束是新 HEAD 检出的样子（`cat-file --filters`）的文件只是切分支带来的（例如切到另一个分支去 review），不列；这一轮里新做的提交动过的文件照样列（命令改完又提交的）。
- **改动怎么算：** 命令改的文件取这一轮的工作区快照（第一次跑命令之前）到结束时的快照之间变了的，行数由 `git diff-tree --numstat` 算，不读内容；结束时的快照没有（进程中途退出）时和工作区现在的样子比。只有文件工具改的按最早一次写入前、最后一次写入后的内容算（`Checkpoint.after`，新存的）。第一次跑命令之前文件工具就写过的文件，开始前的内容取那次写入之前的。这之前存的快照没有 `after`：文件之后没再变时用现在的内容，变了就不列。被 `.gitignore` 忽略、只被命令改过的文件不在里面（同 `/undo`）。
- **`turn` 项的 `changes` 晚一步到：** `turn` 项照旧在 `turn.ended` 时发出，`jade/undo` 补拍结束时的快照在这之后（event 的 observe），所以 `changes` 算好后经 `item/update` 补上；`session/items` 的页里直接带着。算过的按会话和轮次记着。子会话（`session/watch`）的 `turn` 项不带：子 Agent 的改动算在父会话那一轮里。
- **`turn/diff`** 只收标签页里开着的会话。`patch` 同 `diff` 块的写法（各段，不带文件头），但不限 5000 行，超过 1 MB 个字符时只给 `tooLarge`；内容里有 NUL 的算二进制（`binary`，行数是 0）。
- **外壳（6a）：** （2026-12-18 改，web.md 第 5 节：窗口现在打开 `jade --web` 给的页面，每个工作区的 `jade --desktop` 由 jade --web 起，经 WebSocket 交给页面；Rust 只起 jade --web，下面说的逐行转发、`jade_start`、`read_image`、`list_dir`、`read_text`、`open_file` 都搬进了 `apps/jade/plugins/webui`，shim 和结束进程的规则照旧用在 jade --web 上。）Rust 一侧只管进程（找 `jade`、按文件夹起 `jade --desktop`、逐行经 Tauri 的 `Channel` 交给窗口、stderr 写进日志），JSON-RPC 全在窗口的 TypeScript 里，用的就是 `@uncarved/jade-api/rpc` 的 `Rpc`。窗口的状态（`apps/desktop/src/store.ts`）是普通对象加上落通知的函数，不用窗口就能测；`app.test.ts` 让控制器对着真的 `jade --desktop` 跑一轮。开发时 `JADE_DESKTOP_JADE` 指向仓库里的 jade。（2026-12-16 补）Windows 上 npm 装的是 `jade.cmd`，直接起它时子进程是 cmd.exe、node 是孙子进程，结束 cmd.exe 会留下 node 一直跑；所以认得出 npm 的 .cmd（最后一行的 `"%dp0%\…\jade.js"`）时改成直接起 node 跑那个脚本（node 用 .cmd 旁边的 node.exe，没有就从 PATH 找），子进程就是 node，同 macOS、Linux；认不出的（pnpm、yarn 的 .cmd 写的是 `%~dp0\`，bun 的 `jade.exe` 加 `jade.bunx`，volta 的 `jade.exe`）照旧起它本身。（2026-12-16 又补）这些 shim 不再靠解析：Windows 上结束 jade（`lib.rs` 的 `kill`：jade_stop 过了 5 s、关窗口）时，子进程不是 node.exe、bun.exe 就先结束它直接起的进程（进程快照里父进程号是它、而且比它晚起的，就是 jade 本身），再结束它。实测没有控制台时（同 jade_start 的 `CREATE_NO_WINDOW`）结束 .cmd 的 cmd.exe 会留下 node 一直跑（`killing_a_cmd_shim_also_ends_the_program_it_runs` 在改之前失败），本机 bun 的 shim 被结束时 node 也跟着退出，但它的源码里没有 job，不靠它。只往下一层，不用 `taskkill /T`、也不把 jade 放进 KILL_ON_JOB_CLOSE 的 Job Object：jade 没 detached 的子进程随 node 一起结束（libuv 把它们放进自己的 KILL_ON_JOB_CLOSE 的 job），detached 的自动升级（`update.ts` 的 npm install）本来就要比 jade 活得久、不然包装了一半，而 node 的 detached 不 breakaway，整棵树或者 job 都会把它一起结束。这和 macOS、Linux 上只结束 node 一样（那边子进程就是 node：jade 是 `#!/usr/bin/env node` 的脚本或到它的链接，npm、pnpm 的 sh shim 用 `exec`），所以那边不变。依赖加了 `windows-sys`（tauri 已经带着的 0.61，只在 Windows 上）。jade 退出看进程本身（每 100 ms `try_wait`），不看管道读没读完：它起的进程继承了管道、活得比它久时以前要等它们也退出才报告；退出后最多再等 2 s 读完它最后的输出，之后的行不再交给窗口。关窗口时（`stop_jades`）关掉 stdin 等 5 s，还没退的结束它。Rust 依赖按 1.93 固定（`tauri` 2.12、`tauri-plugin-dialog` 2.8），npm 的 `@tauri-apps/*` 跟着它。
- **卡片和 details：** 有卡片的工具项展开时只画卡片：`details` 里是终端界面画的同一份内容（写文件的 diff 文字），不再显示一遍。恢复的会话里写文件的卡片从 `undo@1` 补 diff：`undo@1` 加可选的 `written(session, toolUseId)`，给这一次写文件的调用写的文件（相对路径）和它写之前、之后的内容（按这次调用自己的快照，之后文件又改了也对；命令、读文件的调用和旧的没存写入后内容、文件又变了的快照给 undefined）。`session/items` 里做完的工具项、从日志重新算的 `item/details` 的完整卡片，没有 `diff` 块时 `jade/desktop` 用它补一块，和跑的时候写文件的渲染器给的一样。子 Agent 的对话（`session/watch`）不补。
- **多工作区（6b）：** 工作区的键是路径去掉末尾的分隔符，Windows 的路径再统一成反斜杠、小写，所以用户选的写法和索引里记的写法算一个。用户加的文件夹记在窗口的 `localStorage`（在 Tauri 的 app data 目录里，jade 不知道），按加的顺序排在侧栏前面；只从索引来的目录排在后面，最近用过的在前。启动时起命令行给的文件夹的 jade，没给就起加过的第一个（不是"最近用的"：外壳不记每个文件夹的使用时间）；一个都没加过时在用户目录起一个（同 deepseek-harness 在用户目录起它的服务），不选中、不算用户加的，用户目录自己没有会话时侧栏不列它，闲够了照常结束，侧栏的其余部分由它的 `workspaces/list` 回答；之后每有一个 jade 握手完、每一轮结束都重新取一次。闲着的判断是这个工作区没有会话开着、也没有对话框在等（会话在跑时一定开着），每分钟查一次，闲够 10 分钟结束它的 jade，侧栏点它或在它里面开会话时再起。（2026-12-16 改）还没做完的 job、还没回来的请求（`plugins/run`、`update/install` 这些可能很久）也算不闲。jade 自己退出时它的会话从窗口里去掉，工作区显示原因和"重试"，不自动重启。（2026-12-16 补）jade 退出、被停掉（闲够了、拿掉文件夹）或重启工作区时，那个工作区的 job 去掉、等着回答的对话框（窗口自己问的也算）当取消收起、先收着的通知丢掉：新进程的 job 编号又从 1 开始，不和旧的混，重启时也不把死了的 job 当成在忙。（2026-12-16 又补）外壳让它退出（停掉、重启）的 jade 关掉 stdin 之后还会发一阵通知（关会话时的 `job/remove`、提示），以前照收：旧进程的 `job/remove 1` 会删掉已经起来的新进程的 job 1，`job/add` 把收掉的旧 job 又加回来，工作区一直不闲。现在这样的连接发来的通知不再认，提问当取消（`window/conceal` 照旧认，免得窗口一直藏着）。拿掉一个文件夹会关掉它的会话、结束它的 jade；索引里还有它的会话时它仍在侧栏，只是不再是用户加的。模型、模式和 job 都按工作区记（模式本来就是进程的，job 的编号每个进程各自从 1 开始）。
- **diff 审阅（6c）：** 打开时把那一轮的 `changes` 抄进审阅（那个 `turn` 项之后可能被挤出对话），选中的文件才经 `turn/diff { path }` 取，取过的记着，审阅关掉就丢。审阅属于一个会话：看别的会话时收起来，关掉、换掉（`session/replaced`）那个会话或它的 jade 退出时关掉。unified / 并排和换行在窗口开着时记着，不存。并排时连着的删除和添加一行对一行，多出来的那边空着。"打开"由 Tauri 一侧的 `open_file { cwd, path }` 用系统的默认程序打开（Windows 上是 `explorer.exe`）；用默认程序打开就会执行的文件（`.exe`、`.bat`、`.cmd`、`.ps1`、`.js`、`.vbs`、`.lnk` 等）只在文件夹里选中，不打开。删除了的文件不能打开。
- **模型、模式、命令、键、job、附件、子 Agent（6d）：** 握手后每个工作区取一次 `commands/list`、`completions/list`、`keys/list`、`mode/list`（`initialize` 的 `services` 说没有的不取），之后插件变了不再取。模型选择器打开时才取 `model/options`；用着的模型不在 `saved`、`available` 里时单独列出来；"Add a model…" 是不带 `name` 的 `model/use`。**补全：** `mentionAt`、`mentionDir`、`mentionText` 和排序从 `tui/mentions.ts` 挪进 `@uncarved/jade-api/frontend`（jade-api 下次发布升小版本），终端界面和桌面版用同一份；排序原来带着模块级的缓存，这个包不带模块级的状态，所以改成 `createPathRanker()` 返回的函数，缓存在函数里，每个输入框一个。"/" 开头、还没有空格时列命令（名字开头的在前，包含的在后）：Tab 补上名字，回车对不带参数的命令直接发送。**键：** 只接 `keys/list` 里有的，窗口编辑文字要用的 ctrl+v、ctrl+x、ctrl+z、ctrl+y 登记了也不接；有对话框时不接。**附件：** 粘贴的图片在窗口里读；选的、拖进来的由 Tauri 一侧的 `read_image { path }` 读，只读 png、jpeg、gif、webp，最大 20 MB，字节不经 JSON（`ipc::Response`）。拖进来的不是图片的文件插入 `@路径`，在工作区里的写成相对路径。消息没发出去（例如 1004：模型看不了图）时文字和图片放回输入框。拖放用 `tauri://drag-drop` 事件，不用 `getCurrentWebview()`：后者要带上整个窗口模块（多 17 KB）。**子 Agent：** 工具项有 `child` 时卡片上有"Sub-agent"，打开后是只读的对话（没有输入框），标题栏上回到打开它的会话；它在不在跑看父会话里那次调用的状态（子会话的 `session/phase` 不发）。窗口先建好子会话的状态再发 `session/watch`，订阅之后、回复之前到的通知也落得进来。关掉父会话、它被换掉或关掉时，从它打开的子 Agent 的对话一起去掉（并 `session/unwatch`）。子 Agent 也是 `task` 登记的 job，状态栏的后台任务里也有它。**图标：** 窗口里的图标都是 Lucide（`lucide-solid`，ISC），经 `ui/icons.tsx` 统一成 15 px、线宽 1.75，在跑的转起来；窗口自己不用 emoji 和符号字符当图标。jade 发来的文字（工具的进度行、job 的输出里的 `↳`、`⎿`、`●`）是终端界面的写法，照原样显示。
- **界面的修整（6d 之后，6e 之前）：** 侧栏底部的设置按钮打开设置（外观：主题、字号、侧栏；现在这个文件夹的 jade 用的模型和权限模式；文件夹列表；版本），外观记在窗口的 `localStorage`（`jade.prefs`）。侧栏能收起（Ctrl+B，插件登记了这个键时让给插件）、拖宽（200–420 px）；窗口窄于 720 px 时侧栏变成抽屉，diff 审阅和轨迹的详情占满。提示改成底部居中的一条深色条，最多 3 条，info 4 s、其余 8 s 后消失，鼠标停在上面时不走，点一下关掉。空页居中。轨迹见 5.6。**模型选择器**照 deepseek-harness：一层是"模型"和"思考强度"，模型那层按服务分组（`model/options` 的 `groups`），多于 4 个时能搜索；没保存的 `available` 列在"<服务> · not saved"组里，选了照旧走 `model/use`。
- **`models@1` 加了可选方法**（jade-api 升小版本）：`catalog()` 按服务分组列出保存的模型（带可选的思考强度、现在的、默认的），`choose(group, name)` 不问用户直接换，`setEffort(group, name, effort?)` 写 `JADE_EFFORT`；`current()` 多了 `effort`。`model/options` 多了 `groups`（没有 `catalog` 时没有），`initialize` 的 `model` 和 `model` 通知带 `effort`。
- **会话锁：** 同一个会话不能在两个 jade 里同时开着（以前桌面版恢复了终端里正在跑的会话，两边都往日志里写，终端那边的写入因 ConcurrentWrite 失败）。`Sessions` 打开、恢复会话前在 `$JADE_HOME/state/locks/<id>` 里写上自己的 pid（`wx` 新建）；文件已经在、pid 还活着时拒绝："session … is open in another jade (process …); close it there first"。pid 已经不在（进程崩了）或是自己时接过来。同一个进程里按次数记，离开时减，到 0 删掉。
- **只换了前端时不问：** 终端界面和桌面版用的前端插件不同（`jade/tui`、`jade/desktop`），在另一边恢复会话时插件清单一定变。恢复时如果停在插件清单变化上（`resolution` 是 `ask`），而变了的都是前端插件、且它们的核心插件没有工具和钩子，`Sessions` 直接回答 approved。前端插件由 host 的 `frontends()` 给出（清单里有 `frontend` 的）。插件被拿掉时内核照旧要问。
- **删除会话（6d 之后的修整）：** 核心的会话管理器加了 `SessionManager.delete?(ids)`（jade-api 加可选方法，G1 的例外，同 `history`；用户 2026-12-07 选了"真删日志"而不是只从列表拿掉）。它用 `JsonlLogStore.delete`：和过期清理同一套分组，要删的会话和互相引用的子 Agent 的会话整组删掉，一组里有正在写（日志锁）、这个进程开着或别的 jade 拿着会话锁（`state/locks`）的就整组不删；删完清掉没人引用的内容文件。`jade/undo` 的快照照旧在它下次整理时跟着没了日志的会话删掉；`jade/sessions` 的索引本来就不列日志不在了的会话。只有核心自己的日志存储能删，`store@1` 换掉了时 `delete` 抛错。侧栏：会话那一行、文件夹那一行鼠标停上去有删除按钮，先问（默认选中 Cancel，说明文件夹和文件不动）；删文件夹是删掉它的全部会话（`workspaces/list` 取全部）再从侧栏拿掉。
- **`models@1` 要在 `run()` 里取：** `jade/models` 可选地要 `ui@1`（`jade/desktop` 提供），环在 desktop 这里断开，它的 `process()` 里还没有 `models@1`；以前在 `process()` 里取，真的 `jade/models` 下每个文件夹都是 No model、图片一律被拒。现在和 `modes@1`、`undo@1` 一样取的时候再取。
- **界面的又一轮修整：** 窗口不用系统的标题栏（`decorations: false`），最小化、最大化、关闭是窗口自己画的（`ui/Window.tsx`，直接调 `plugin:window|…` 的命令，不带 `@tauri-apps/api/window`），标题栏和侧栏顶部是拖动区域（`data-tauri-drag-region`，双击最大化）。打开会话时先显示它的标题和"加载中"，`session/open` 和第一页回来再填上（2026-12-16 补：回复之前用户关掉了它时，jade 那边其实已经开了、当时的 `session/close` 找不到它，所以回复到了再发一次 `session/close`，不报错；再点开同一个会话时等前一次关好了再开。子 Agent 的对话同样：`session/watch` 回来之前离开了的，再发一次 `session/unwatch`。问插件清单变化的时候会话关掉了或 jade 没了，不再发 `session/plugins`，免得为它再起一个 jade。新会话回来之前用户去看了别的，会话照样建好，不把用户拉回来）；启动时侧栏的列表回来之前不显示欢迎页。会话的 info 级 `notify`、`notice`（例如"loaded instructions"）放进对话成一行淡色的字（窗口自己加的 `print` 项，id 是 `note:…`，不算进分页），不再弹提示；warning、error 和不属于会话的照旧是提示。文件夹那一行点整行展开、收起，不再显示 jade 进程的状态点（只在起不来时显示错误标记）。侧栏收起、展开有滑动动画。思考默认收起，展开用和别处一样的箭头图标。
- **又一轮修整（启动、侧栏、设置、模型、系统提示词）：** 没有欢迎页了：第一次用也不先要求选文件夹，侧栏的工作区那块空着，第一次的列表到之前是几行闪动的占位；中间没选文件夹时是用户目录的 jade 的空白页，直接打字就在用户目录开会话（同 deepseek-harness），选中的用户目录也不列进侧栏。侧栏收起后左上角是吉祥物，指上去才变成侧栏的图标。设置分成 General、Models、Permissions、Folders、About：模型和权限模式没开会话也能改，没选文件夹时经用户目录的 jade，它闲着结束了就再起来。模型的加、改、删在 Models 页（5.3），`models@1` 加了可选的 `services`、`saveService`、`deleteService`、`fetchModelList`（jade-api 升小版本）：服务的 `id` 是类型、地址、密钥的哈希的前 12 位，密钥不出 `jade/models`；错误经 `cause` 取原因，不带宿主包的"plugin … (models@1.…)"。模型选择器不再列"not saved"、不再有经对话框的"Add a model…"。系统提示词是对话里一个能展开的 `system` 项（4.2）。对话、侧栏、审阅、轨迹、设置的滚动区都留着滚动条的位置（`scrollbar-gutter: stable`，对话两边都留，和下面的输入框仍然对齐），出不出现滚动条内容都不挪。
- **又一轮修整（滚动条、侧栏分页、重试、模型页、轨迹里的系统提示词）：** 滚动条改成细的圆角条，没有两头的箭头，轨道透明，亮色、暗色各一套颜色。侧栏先列 8 个工作区（现在看的那个排在后面也列），"Show more folders"再列 8 个；每个工作区先列 10 个会话，它下面的"Show more"只给它多列 10 个（`workspaces/list` 的 `limits`）。会话的 `notice` 不管什么级别都放进对话成一行，同一个 `id` 原地改写，warning、error 着色：模型请求失败后的重试（`jade/models` 的倒计时）只占一行，数字在原地变，不再弹提示；不带会话的、`notify` 的警告照旧是提示。模型页改成分组的样子：用着的模型一行，服务列成一组（名字、协议 · 主机 · 模型数），点开的卡片上字段名在上、两列排，模型是一张表（输入框平时没有框），出错是卡片上一条红底的说明；设置窗口放大到 880 × 640。轨迹里有了系统提示词（5.6）。
- **又一轮修整（命令、菜单、删除确认、模型页、系统提示词记进日志、窗口居中、焦点）：** `commands/list` 不列 `resume`、`clear`、`model`、`mode`：窗口里有侧栏、新会话、模型选择器和权限模式菜单，这些命令在终端界面照旧有，在窗口里打出来也照旧能用，只是 "/" 的列表里不出现。弹出菜单打开时量一下，超出最近的有滚动或裁切的祖先（没有就是窗口）时换到另一边对齐，设置里的模型选择器不再被截断。删除会话、文件夹的确认是单独的对话框：左边红色的垃圾桶图标，标题、说明，右下角 Cancel（默认选中）和红色的删除按钮，Esc 取消。模型页的服务列表不变；点开的服务铺一层底色、不加框，字段名在上、一列排开，输入框和按钮加高、间距放宽（照 deepseek-harness 的编辑器）；模型一个一张小卡，平时只有模型 ID（改过的上下文窗口、输出上限、图片在右边淡色列一句），齿轮按钮展开这三项，能不能看图用和别处一样的弹出菜单，不用系统的下拉框；"Add a model"和"Fetch available models"在列表下面。系统提示词从内存改为记进日志（4.2、5.6），重启后对话和轨迹里都还在。窗口启动时在屏幕中间（`center`）。按钮、勾选框、输入框、下拉框获得焦点时都不画外圈（`outline`），输入框获得焦点只是边框变成强调色。
- **又一轮修整（启动画面、方块图、插件页、单价、命令、样式）：** 窗口先不显示（`visible: false`），页面加载完（`on_page_load` 的 `Finished`）才显示，不再先出现一块白的；`index.html` 里自带启动画面（吉祥物和三个点，主题由 `public/theme.js` 在第一帧前从 `jade.prefs` 定下，CSP 不许内联脚本），侧栏第一次的列表到了之后淡出，最多等 10 s。启动时不再选中任何文件夹（命令行给了的除外）：只起一个 jade 回答侧栏（加过的第一个文件夹的，没有时用户目录的），中间是 Overview——活跃度的方块图（同 GitHub：一列一周、颜色按有消息的天的四分位分四档，过去一年的消息数、活跃天数、连续天数、最多的一天，数据来自 `activity`）和最近的文件夹、"Choose a folder…"，选了文件夹才有输入框；侧栏左上的标志回到这一页，没选文件夹时"New session"先要选文件夹。设置里问的 jade：现在看的，没有时起着的任意一个，都没有时用户目录的。设置去掉 Folders，加 Plugins（照 dsh 的插件面板）：登记了设置的插件一个一张卡片，照字段画开关、选择、密钥、按钮、说明，改了马上存（和命令存的是同一份）；下面是全部插件和状态，可以搜。新的注册表插件 `jade/settings` 提供 `settings@1`（jade-api 1.9），`jade/suggest`（开关、预测的模型）、`jade/computer`（开关、浏览器扩展的状态、装语音识别）、`jade/web`（每个搜索服务的密钥）登记了设置。`commands/list` 又不列 `copy`、`cost`、`suggest`、`computer`、`search`、`plugins`（回复上有复制按钮，花费在状态栏，其余在插件页）。模型页的齿轮里能填单价：美元或人民币，每百万 token 的输入、输出、缓存读、缓存写，加上按时间的单价（星期几、时段、时区，基础价的百分比或者逐项写；"Add a time-based price"先填好 00:30–08:30 半价）；收起时那一行和模型选择器里显示单价，jade/cost 照旧按请求的时间算进状态栏。设置的每一页同一种样子：分节的标题、说明，一张圆角卡片里一行一项（名字和说明在左，开关、分段、菜单在右），权限模式是整行的单选，布尔值是开关。
- **对话里的过程收成一组（`src/steps.ts`）：** 连着的工具调用、思考、插件事件是一组，平时只有一行：几次工具调用，后面按工具名、插件名计数（外壳不认识工具，只数名字）；点开是一行一步，不带框，用正文字体，成功的一步不写结果、对勾是灰的，点一行展开它的块。正在跑时摘要转圈，下面是当前那一步。要人看的工具项（等审批、出错、被拒、`card` 里有 `diff`）不收进组，照旧是卡片，把组断开；只有一步的不成组。4.3 的"正在运行的卡片展开"只对这些卡片：组里正在跑的那一步不自己展开。同时样式定了刻度：字号 12、13、正文、16 四档，圆角 6、10、14 三档，间距只用 2、4、6、8、12、16、20、24（`styles.css` 的 `:root`）。
- **状态栏不重复权限模式，空会话不留白：** `jade/desktop` 不转发 `jade/modes` 的状态段（`ui.ts` 的 `WINDOW_SHOWS`）：输入框下面有权限模式的菜单，状态栏上再写一遍 `auto (shift+tab)`，还是警告的黄色，像出了问题。刚开的会话里还什么都没有时（没在加载、没在跑、没有项），中间和没开会话时一样是吉祥物、问句和输入框，不是一大片空白下面一个输入框。另外侧栏的文件夹名从 600 降到 500、会话标题不再是灰的；空白页的宽度和对话一栏一样（860），方块图放得下，不出横向滚动条；"Folders" 卡片里的列表不再套一层框。
- **配色、滚动条、出错的一步、对话框、侧栏间距：** 颜色从吉祥物取：强调色亮色 `#009861`、暗色 `#34cf8e`（暗色里强调色和红色上面的字是深色，`--on-accent`、`--on-error`），中性色更干净，红和黄更亮；启动画面跟着换。滚动条平时不画：滚动的元素加 `.scrolling`（`src/scrollbars.ts`），停下 1 秒去掉；只去掉类时 WebView2 不重画，所以顺手把 overflow 换一下逼它重建。出错、被拒的工具项不收进组，也不是卡片，是一行红字，点开看问题。jade 问的选择、输入和删除确认是同一种对话框（大圆角、标题 16、选项是没框的行）。侧栏的文件夹和会话都是 32 高，会话标题和文件夹名左边对齐，开着的会话前面的点平时是强调色。概览的文件夹行指上去时是直角，只有卡片的底角是圆的。
- **截图排除只在操作电脑时（2026-12-09）：** 原来窗口一直排除在截图之外，用户自己截图、录屏也看不到它。现在 `tauri.conf.json` 不再开 `contentProtected`，jade 的 `use_computer` 拿到屏幕锁后经 `window/conceal` 请外壳藏起窗口、用完恢复；设置项改叫"操作电脑时不出现在截图里"（还是 `hideFromCapture`，默认开）。
- **截图排除和打包（6e）：** 窗口排除在截图之外用 Tauri 窗口的 `contentProtected`（Windows 上 tao 调 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`），`tauri.conf.json` 里默认开着，窗口一出现就是排除的。它也让用户自己的截图、录屏、共享屏幕看不见这个窗口，所以设置的 General 里有一项 "Hide from screen capture"（默认开，记在 `jade.prefs` 的 `hideFromCapture`），关了马上调 window 插件的 `set_content_protected`（`main.tsx`，权限 `core:window:allow-set-content-protected`）。打包照第 2.3 节不带 Node：`bunx tauri build` 出 NSIS 安装包，`Jade_0.1.0_x64-setup.exe` 1.25 MB、`jade-desktop.exe` 3.5 MB（G4 要 < 10 MB），装好的程序照旧在 PATH 里找 `jade`，版本不对由握手的 `protocol` 提示。没做代码签名。自动更新后来用 `tauri-plugin-updater` 做了（`src-tauri/src/update.rs`，更新包用自己的密钥签名，见 `apps/desktop/README.md`）。
- **右栏改成 tab（2026-12-14）：** 原来的改动栏只能看一轮的 diff，平时是空的。现在右栏是一排 tab，按工作区分开（`src/panel.ts`，不存下来）：改动（还是 5.5 的 diff 审阅，跟着 `AppState.review`，在对话里点改了的文件时打开并选中）、工作区文件（文件树，展开到哪层才读哪层）、文件预览（只读：代码高亮，Markdown 可切源码，四种图片，二进制和超过 1 MB 的只给“用默认程序打开”）、终端。没有 tab 时照 deepseek-harness 右栏的“开始”：淡色的指南针水印下面两张入口卡片（工作区文件、终端，终端用默认的 shell），“+”随时能开，菜单里分“浏览”和“新建终端”两组、每个 shell 一行。右栏整块白底，tab 栏和对话的标题栏同高、连成一条线，右栏的开关只在对话的标题栏最右边。窗口不够宽时（`panelLayout`，照 deepseek-harness 的 `computeColumns`）：右栏从不盖在对话上，先缩右栏（最窄 320），对话至少留 400；右栏开着、三个还放不下时侧栏让出来当抽屉（用户的侧栏设置不动，右栏关了或窗口宽回来就回到原样）；窄窗口（≤ 720 px）右栏盖满，标题栏上的开关被盖住，右栏自己的 tab 栏右端多一个隐藏按钮。这些都是窗口自己的事，不经过 jade、不改协议：Rust 一侧的 `src-tauri/src/panel.rs` 列目录、读文件（路径必须是工作区里的相对路径，解开链接后也要在工作区里，`.git` 不列），终端用 `portable-pty`（Windows 上是 ConPTY）起 shell，前端用 xterm.js；shell 只能是 `term_shells` 列出的几个（Windows 上 PowerShell、pwsh、cmd、Git Bash，别处是登录 shell），前端只给 id。全部 tab 一直挂着、只显示选中的，所以切 tab、换会话、收起右栏都不断终端，关掉 tab 才结束 shell；窗口关时结束全部终端。焦点在终端里时窗口的快捷键（Ctrl+B 等）不拦，都给 shell。安装包多了 xterm.js（压缩后约 100 KB）和 pty 的库。
- **右栏又修整一轮（2026-12-15）：** 移除文件夹时关掉它在右栏的全部 tab（终端随之结束，原来要到关窗口才停）；取 shell 列表失败不再记成空的，下回再问。文件预览学 VS Code 的预览 tab：在文件树里单击打开的是没固定的 tab（斜体），点下一个文件时在原位被换掉；双击文件或这个 tab 才固定成自己的 tab。一轮结束、改了文件（`turn` 项带 `changes`，或 `untracked`）时，那个工作区的文件树（根和展开着的文件夹）和开着的预览自动重读，读到前照旧显示，不闪"正在加载"。tab 排不下时选中的那个滚进视野，竖着的滚轮在 tab 栏上横着滚。文件树指上去一行时右边有"复制相对路径"，文件夹还有"在这里开终端"（默认 shell，tab 名后面标上文件夹名）。预览的"长行换行"存进窗口的设置（`previewWrap`）。终端的 shell 退出了（或起不来）时 tab 的图标和名字调暗，终端里提示按回车重新启动：在同一个文件夹用同一种 shell 再起一个，接着原来的输出往下写；退出期间别的键不发出去。渲染后的 Markdown 显示工作区里的图片：相对路径从 md 所在的文件夹算，"/" 开头的从工作区算（`resolveRel`），出了工作区的不读；经 `read_image` 读（同样只认四种图片、限大小），点了放大。预览 .md 文件时认 README 里写的 HTML（`<p align="center">`、`<img width>`、`<details>` 等；对话里仍不认）：另一个开了 `html` 的 markdown-it（`renderMarkdownFile`），渲染结果在 `<template>` 里过 `sanitize` 的白名单才插进页面，只留常用的标签和 `align`、`width`、`alt`、`href`、`src` 等属性，`script`、`iframe`、`form`、`style`、`on*`、`id`、`javascript:` 都删（CSP 已经挡了脚本，这是第二层）。网上的图片（http、https）不经窗口的 CSP 直接显示，由 Rust 的 `fetch_image`（`src-tauri/src/remote_image.rs`）代为下载：连接 5 秒、整个 15 秒超时，最大 5 MB，只收 PNG、JPEG、GIF、WebP、SVG（看内容），放进应用缓存目录的 `remote-images`，7 天内再用不再下，过期的在用到时和每次启动时删掉。reqwest、rustls 和更新的插件用的是同一份，安装包不变大。文件树里 git 忽略了的（.gitignore、`.git/info/exclude`、全局的忽略规则；跟踪着的不算）显示成淡的：`list_dir` 列完一层后起一次 `git check-ignore -z --stdin` 问这一层的名字（不在主线程上），已知被忽略的文件夹里面的不再问、直接是淡的；不是 git 仓库、没装 git 时都不淡。HTML 文件预览时渲染（可切源码），照 dsh 默认是静态预览：iframe 是 `sandbox=""`，脚本不跑，网上的东西不加载，只显示工作区里的 css、图片、字体；工具栏上是三选一"预览 | 运行脚本 | 源码"，"运行脚本"换成 `sandbox="allow-scripts"` 的 iframe（每次打开都从静态预览开始）。文件由 127.0.0.1 上的一个只读静态服务给（`src-tauri/src/preview.rs`，照 ZCode 的 loopback lease、dsh-desktop 的 127.0.0.1），网址是 `http://127.0.0.1:<随机端口>/<128 位随机令牌>/<工作区 id>/<相对路径>`（2026-12-16 改：工作区 id 原来是文件夹路径的 FNV 哈希，运行脚本的页面知道令牌和端口，就能算出别的工作区的网址、读它们的文件；现在是每次启动、每个文件夹各一个 128 位的随机值，同一次启动里同一个文件夹不变。所以服务给的 `Access-Control-Allow-Origin: *`——页面的 origin 是 null，要靠它——也不让页面读到别的工作区），只认 Host 是它自己的请求（DNS rebinding），只给 `preview_root` 登记过的工作区里的文件（同 `inside`，`.git` 下的不给），只认 GET、HEAD。为什么不用自己注册的协议：Tauri 把那种网址当本地页面、能调命令，Windows 上 WebView2 又把 Tauri 的脚本注进每个 iframe（实测 iframe 里有 `__TAURI_INTERNALS__` 和 `chrome.webview`，调用没执行只是因为 wry 不听 iframe 的消息）；127.0.0.1 对 Tauri 是外面的网址，没有 capability 放行，调命令被 ACL 拒绝。另外两层：iframe 不给 `allow-same-origin`（origin 是 null），服务给的页面都带 CSP（`connect-src` 里没有 ipc、`frame-src` 里没有窗口自己、`form-action 'none'`；静态模式 `default-src 'none'`，只许这个服务上的样式、图片、字体）。窗口的 CSP 加了 `frame-src http://127.0.0.1:*`。运行脚本时网上的资源照常加载，页面能读同一个工作区里的文件（同本地起个静态服务器看）；origin 是 null，用 localStorage 的页面会报错。tab 没在显示时 iframe 卸掉，页面的脚本不在后台跑；刷新、一轮改了文件时重新加载。
- **删除确认和模型菜单的间距（2026-12-16）：** 删除会话、文件夹的确认原来把会话标题整个放进标题（`删除「…」？`），长标题占三四行粗体。现在标题是固定的一句（"删除这个会话？"、"从 Jade 里移除这个文件夹？"），图标和标题一行；要删的东西单独一块灰底显示在下面（会话标题，文件夹是完整路径），最多两行，指上去看全文（`Dialog.confirm.subject`）。重启工作区的确认用刷新图标，不再是垃圾桶（`confirm.icon`）。模型选择器里"‹ 模型"、搜索框和列表之间留出间距，搜索框和下面的行一样宽。
- **公式（2026-12-16）：** 对话和 .md 预览里的 `$…$`、`\(…\)`（行内）和 `$$…$$`、`\[…\]`（单独一行，或独占几行）渲染成公式：`markdown.ts` 里的 markdown-it 规则把 TeX 交给 Temml 转成 MathML，由 WebView 自己排版（字体用系统的 Cambria Math，只带 Temml 9 KB 的花体字体；JS 多约 170 KB，比 KaTeX 带一套字体小，G4）。行内规则排在 escape 和反引号前面：公式里的 `\` 不是转义，`` ` `` 也不配成行内代码（原来 `$$y` -\iff p(y`)$$` 显示成一段乱掉的代码）。单个 `$` 照 Pandoc 的规矩，钱数（`$5 和 $10`）不当公式；`\$` 是普通的 $；没收尾的、中间有空行的不算，流式输出时没写完的公式先照文字显示，写完了再变（仍只重新解析最后两块）。写错的公式原样显示成红色的代码，指上去看 Temml 的报错。独占几行的放在 `.math-block` 里，太宽时横向滚动。.md 预览的 `sanitize` 白名单加了 MathML 的标签和属性（`annotation-xml` 连内容删掉）。
- **链接（2026-12-16）：** 对话和 .md 预览里的链接原来点了没反应：`markdown.ts` 给它们加了 `target="_blank"`，但 WebView 里新窗口什么也不做。现在窗口接住 `.md` 里的链接点击（`Shell.tsx`），http、https、mailto 交给 Rust 的 `open_link` 用默认浏览器（邮件程序）打开，别的写法（相对路径、`#` 锚点）不打开也不让窗口跳走。`open_link` 自己再查一遍：只收这三种开头、没有空白和控制字符的网址；Windows 上经 `rundll32 url.dll,FileProtocolHandler` 打开，不用 explorer（它把逗号当参数分隔，带逗号的网址会被截断）。`open_url` 照旧只放行发布页和 Node 的下载页。
- **会话的名字（2026-12-16）：** 会话原来只能用第一条消息的开头当标题。现在可以自己起名：侧栏会话那一行指上去有铅笔（也可以双击标题），标题变成输入框，回车或点到别处保存、Esc 取消，留空回到自动的标题；终端里是 `/rename [标题]`（不带标题时弹输入框）。名字记在会话索引里（`sessions.jsonl` 追加 `{ id, by: "user", title, named }`，没有 `at`，旧 jade 读的时候跳过），改名不改侧栏的顺序。新插件 `jade/titles`（默认关，设置里"插件"页的 Session titles 开，可以选模型）在会话第一轮结束后让模型起一个短标题（`by: "model"`），用户起过名字的不起，起了也盖不过用户的；用掉的 token 记成 `jade/titles/titled` 事件（带 `byModel`），`/cost` 和方块图按起名的模型算钱。jade-api 1.14 的 `sessions@1` 加可选的 `rename`、`subscribe`，`SessionSummary` 加 `titledBy`；协议加 `session/rename`、`sessions/changed`（会话一进索引就发，侧栏不用等这一轮结束）、`services.rename`。起名不放在 `jade/sessions` 里：它要 `models@1`，`jade/models` → `ui@1`（前端提供）→ `sessions@1` 成环，激活顺序会变，`$JADE_HOME/commands/clear.md` 这样的自定义命令就会抢在 `/clear` 前面登记。
- **定时任务页（2026-12-17）：** 定时任务原来只能在输入框里打 `/schedule`。现在侧栏"新会话"下面、文件夹上面有"定时任务"，点开后中间是一页（盖住会话和空白页，选会话、文件夹、回方块图时关掉；`AppState.page`）：全部文件夹的任务按文件夹分组（侧栏里有的按侧栏的顺序在前），一行写名称、什么时候、下次或"已暂停""已结束"、上次运行，右边是立即运行、暂停或恢复、编辑、删除（删除先在行里问一句）。新建、编辑在原地展开一张卡片：提示、名称、文件夹（新建时选，之后不能改：jade/schedule 的任务不能换目录）、时间。时间先选常用的一种——每天、工作日、每周（选星期几）、每小时（第几分）、一次（日期和时刻）——由 `src/schedule.ts` 换成 cron，编辑时从 cron 认回来；认不出的是"自定义"，直接写 cron，可以勾"只运行一次"。下面写接下来三次的时间，由 jade 的 `schedule/preview` 算（cron 写错时显示它给的原因）。"立即运行"取 `schedule/message`，在任务的文件夹里开新会话发出去，不移动下一次。开着这页时每 30 秒重新取一次列表。jade 这边 jade/schedule 提供 `schedule@1`（jade-api 1.15），jade/desktop 可选地用它回答 `schedule/*`（`initialize` 的 `services.schedule`）；问的是设置用的那个 jade（任务是整个 JADE_HOME 的）。`/schedule` 加进外壳的 `WINDOW_HAS`，输入框的 / 列表里不再列（打出来照样能用），模型的 `schedule_*` 工具不变。到点的任务照旧只发给那个文件夹里开着的会话。
- **一轮的用时、正文和代码块、文件链接（2026-12-17，照 DeepSeek Harness 的做法）：** `turn` 项带 `ms`：这一轮从用户的消息（没有时从第一次请求模型）到结束用了多久，按日志事件的时间算，重新打开会话也有；一轮中间追加的消息不算新的开始。一轮结束后最后一行淡色写"已完成，用时 1分3秒"，被中断的写进"已中断，用时 …"，出错的不写。在跑时对话最后一行写"Working · 12秒"，每秒走一下，从 `session/phase` 的 `since` 算（没有时从窗口收到 busy 时算）。**代码块：** 浅底不带框（浅色 `#f7f8f9`，深色 `#1b1b1e`），字号比正文小 3px（默认 11px；里面的 `<code>` 以前被全局的 `code { font-size }` 定成 13px），上面一条左边是语言、右边是"换行"开关和"复制"，一直显示（以前复制按钮指上去才出现）；默认长行换行，开关只管这一块、不记着，关了时横向滚动。高亮换成 dsh 的配色（`--hl-*` 变量，浅色深色各一份）。正文行高 1.7，行内代码小一号、带一道很淡的边，链接是蓝色、指上去点状下划线。**文件链接：** 对话里（不是右栏预览的 .md）目标是本地路径的 Markdown 链接，和像路径的行内代码（要有扩展名，没有 / 时扩展名要是常见的，`props.app` 不算），点了在右栏预览那个文件，带行号（`#L42`、`#L42-L50`、`:42`、`:42:7`、`:42-50`）时滚到那一行、那一行的底色 2 秒淡掉；Markdown、HTML 先切到源码。代码块里的不链接。jade/desktop 经 `prompts@1` 给顶层会话（子 Agent 不加）的提示词加一条（`FILE_LINKS`，照 dsh）：本机的文件（工作目录内外都算）写成 `[app.ts:42](</绝对路径/app.ts#L42>)`，链接的字只写文件名。路径从会话的工作区算，绝对路径要在工作区里。画出来后先看文件在不在（列它所在的文件夹，每个文件夹记 5 s；文件夹太大没列全时当成在）：在的才变成链接，不在的换回原来的字（完整路径留在提示里）；工作区外的绝对路径（装好的依赖包的源码，2026-12-17 起）也认：右栏只读地预览它（Rust 的 `panel::resolve`：`read_text`、`list_dir` 收绝对路径，同 `read_image` 不限目录；HTML 预览服务仍只给工作区里的，这类 HTML 看源码），出了工作区的相对路径照旧换回字；确认之前和普通的字一样，不闪。**右栏预览**默认换行（设置的键改名为 `previewNoWrap`：旧的 `previewWrap: false` 是当时的默认，不再照它）。
