# 设计：jade

> 状态：草案；第 11 节第 1–7 步已实现（含从 npm、git 和本地目录安装/更新插件），第 8 步改名已提前完成（2026-11-05）。
>
> 范围：从零重写 jade 层（`apps/jade`）。旧 jade（0.1.3）曾归档在 `.archive/jade`，2026-12-11 删除；下文的"旧 jade"和旧文件路径指它，代码在提交 `a8e1051` 里。uncarved 内核原则上不动；实现过程中发现内核缺的东西，记在第 10 节，逐项决定进不进内核。
>
> 参考：pi（earendil-works/pi，原 badlogic/pi-mono）的扩展系统；dsh（DeepSeek Harness，基于 cordis）的"万物皆插件"。

## 1. 为什么重写

旧 jade 想做"内核 + 插件"，实际做成了"内核 + 一个大宿主 + 调用宿主的插件"：

| 现象 | 例子 |
|---|---|
| 内置插件有第三方拿不到的接口 | `TurnParticipant` 只给内置插件；`jade/prompts` 由宿主单独构造并拿到全部工具；`ask_user` 的界面由宿主私下传入；`jade/task`、`jade/compact` 经 `JadeOptions.provider` 拿模型 |
| 扩展面按单个需求一个个开口 | 为 suggest 先后加了 `ctx.input.hint`、`ctx.complete({ model })`、`ctx.listModels`、自带服务配置 |
| 宿主里有 Agent 行为 | 模式管理、Shift+Tab、会话切换、命令分发都在 `main.ts`（1433 行） |
| 每加一项能力要改三处 | 内核插件、jade 扩展字段、`plugin-stdio` 协议各写一遍 |

根本原因：**宿主和插件之间的边界没有一条原则来定，每次都个案处理。**

## 2. 原则

> **核心稳定、小、不认识任何功能；一切功能都是插件；插件之间只通过声明过的服务协作；插件出错只伤到它自己。**

1. **核心不认识功能。** 核心代码里不出现任何功能的名字（fs、shell、tui、compact、审批……）。唯一的例外是核心自己要消费的少数服务契约（3.4）。核心可以原样校验、传递插件之间约定的不透明字段（工具 meta 的字段名、子会话的模型名），但不按它们的值改变自己的行为；唯一例外是第 7 节的层级信任规则（例如项目层插件声明的 `meta.shell` 不算数）（2026-12-16 补）。
2. **没有特权接口。** 内置插件和第三方插件用同一套 API、同一个加载流程。内置插件只是"默认装上的第三方插件"。发行版可以把一个插件标成"不能被项目层代替"（第 7 节），那是信任规则，不是接口。
3. **一种协作机制：服务。** 插件提供服务、依赖服务。"往命令列表里加一条命令""加一个渲染器"都是调用另一个插件提供的注册服务，核心不设专门的贡献点。
4. **静态可知。** 不执行插件代码就能知道：插件是谁、提供什么、依赖什么、是否启用。依赖图在启动时一次性算好，运行期间不变。
5. **故障隔离由核心统一做。** 插件代码只经过核心的"膜"（5.2）被调用，出错归到具体插件，隔离那个插件，进程不退出。不靠每个调用点自觉 try/catch。
6. **进程内外同构。** 进程内插件和进程外插件走同一个膜、同一套消息形状，加新服务不需要改协议。

## 3. 分层

```
┌────────────────────────────────────────────────────────────────┐
│ 插件（全部可停用、可代替）                                           │
│  前端：tui · print · rpc        行为：fs · shell · web · prompts ·  │
│  注册表：commands · keys ·       compact · mcp · skills · task ·    │
│          renderers · tools       memory · todo · ask · checks ·     │
│  模型：models（provider 适配）    continue · mentions · repeats ·   │
│  审批：approval                  budget · undo · modes …            │
├────────────────────────────────────────────────────────────────┤
│ jade 核心（不可代替，小而稳定；现状见 3.1 末尾）                      │
│  清单与发现 · 依赖解析 · 作用域与生命周期 · 服务注册 · 膜与故障隔离 ·    │
│  会话（uncarved Runtime 的创建、恢复、切换）· 兜底关卡 · 救援 CLI       │
├────────────────────────────────────────────────────────────────┤
│ uncarved 内核：循环、日志、hook、信任（CONSTITUTION）                  │
└────────────────────────────────────────────────────────────────┘
```

### 3.1 核心做什么

| 职责 | 说明 |
|---|---|
| 清单与发现 | 读 `plugin.json`，不执行代码；三层来源：bundled、user（`$JADE_HOME/plugins`）、project（`.jade/plugins`） |
| 启用与筛选 | `plugins.json` 按 id 停用；安全模式；连续崩溃自动停用（5.4） |
| 依赖解析 | 由清单算出激活顺序；缺依赖的插件不激活，原因精确到缺哪个服务 |
| 作用域 | 进程级、会话级、调用级三种（第 4 节），所有注册都挂在作用域上，作用域关闭时逆序撤销 |
| 服务注册 | 一个服务名只有一个提供者；冲突在激活前按规则裁决（3.3） |
| 膜 | 所有跨插件调用经过它：归属、超时、取消、过期检查、错误隔离 |
| 会话 | 创建、恢复、切换 uncarved `Runtime`，作为一个事务（4.2） |
| 兜底关卡 | `approval@1` 的提供者没有在会话里注册 `tool.gate` 时，拒绝非只读工具（第 7 节） |
| 救援 CLI | `jade plugins list|add|remove|enable|disable`、`jade --safe`：都不执行第三方插件代码 |

核心的大小（2026-11-10）：`src/` 约 3900 行。最初的目标是 2000 行以内，没有守住：安装、更新、救援 CLI（`install.ts`、`fetch.ts`、`source.ts`、`update.ts`、`rescue.ts`）约 1100 行，进程外插件的桥（`remote.ts`、`rpc.ts`）约 430 行。这两块都得在不执行插件代码、或者插件还没起来的时候工作，搬不进插件。所以不再用行数当目标，守的是原则 1：核心里不出现功能的名字，新增的代码要么是上表里的职责，要么不进核心。

### 3.2 核心不做什么

界面、按键、斜杠命令、渲染、提示词、工具、模型配置、模式、审批对话框、压缩、MCP……一律是插件。核心没有任何默认界面：前端插件起不来时，核心打印诊断并提示 `jade --safe` 或 `jade plugins disable <id>`，然后退出。

### 3.3 服务

服务是一个有名字、有大版本的接口：`commands@1`、`ui@1`、`provider@1`。

```jsonc
// plugin.json
{
  "id": "jade/commands",
  "version": "1.0.0",
  "api": "^2",                       // jade 插件 API 的版本范围
  "entry": "./index.ts",
  "provides": ["commands@1"],
  "requires": ["ui@1"],
  "optional": ["keys@1"]
}
```

规则：

- **一个服务名同一时间只有一个提供者。** 多个插件提供同一服务时，按下面的顺序裁决，裁决发生在激活之前，结果写进诊断：
  1. 声明了 `"replaces": ["<id>"]` 的插件胜过被它代替的插件；
  2. 否则层级高的胜（project > user > bundled），**但项目层不能代替用户层或 bundled 的提供者**（第 7 节）；
  3. 同层冲突：两个都不激活，报错，要求用户停用其中一个。不按发现顺序悄悄选一个。
- **依赖是静态的。** `requires` 缺任何一项，插件不激活；`optional` 缺了照样激活，`ctx.service(name)` 返回 `undefined`。
- **激活顺序**：提供者先于依赖它的插件。`optional` 的依赖是软的：只由 `requires` 组成的环才算成环（环上的插件都不激活）；经过 `optional` 的环在那里断开，环上的那个插件先激活（只是依赖着环的不提前），它在 `process()` 里取那项可选服务得到 `undefined`，`session()` 里和之后的调用里能拿到。例如 `jade/approval` 可选用 `ui@1`，`jade/tui` 可选用 `modes@1`，`jade/modes` 必需 `approval@1`：approval 先激活。所以可选服务要在用到的时候取，不要在 `process()` 里取了存起来。
- **不做运行期热替换。** 和 cordis 不同，服务出现、消失不会重新激活依赖它的插件。提供者故障被隔离时，它的服务变成"已失效"：调用会抛 `ServiceUnavailable`，调用方自己决定怎么办。依赖它的插件不会被连带停掉。这样一个插件坏掉不会顺着依赖图把一串插件拖进不确定状态。
- **服务的形状由提供它的那一方定义**，类型发布在提供者的包里（或者 jade 的公共类型包里，见 3.5）。核心不检查方法签名，只负责名字、版本、提供者和膜。
- **提供者知道调用方是谁。** `ctx.provide(name, (caller) => impl)` 为每个调用方作用域创建一个实例。`caller` 带调用方的 id、signal 和 `onDispose`。注册表在 `onDispose` 里撤销调用方注册的东西，因此调用方关闭、激活失败或被隔离时，它在别的插件里的注册会自动撤销，调用方自己什么都不用记。撤销由提供者负责，因为调用方不知道注册表返回的东西哪个是撤销函数。所有调用方共用一个实例的服务，直接传对象。

### 3.4 核心消费的服务契约

核心自己要用的服务只有这几个，契约写在 jade 的 API 包里：

| 服务 | 核心用它做什么 | 默认提供者 |
|---|---|---|
| `frontend@1` | 启动后把控制权交给它：`run({ argv, sessions, signal })` | `jade/tui`（`-p` 时 `jade/print`，`--serve` 时 `jade/serve`，`--desktop` 时 `jade/desktop`） |
| `provider@1` | 新建或恢复会话时取一个 uncarved `Provider` | `jade/models` |
| `store@1`（可选） | 会话日志存储（内核的 `LogStore`，可以多一个可选的 `release(sessionId)`：会话离开时核心调用，存储可以丢掉为它缓存的状态，之后再写也必须照常工作）；没有提供者时用核心自带的 jsonl | — |
| `jade@1` | 核心自己提供（不是插件）：每个插件的状态和原因、服务的提供者，前端插件的 `call`/`subscribe`，读任意会话日志的 `history(session, from?)`（项目层插件不能用；`jade/trace` 用它）。`/plugins` 用它；插件可以在 `requires` 里写，但没有插件能提供它 | 核心 |
| `cli@1` | 核心自己提供（不是插件）：插件注册的 `jade <子命令>`。命令行的第一个参数是注册过的名字时，核心启动宿主后把剩下的参数交给它，不进前端 | 核心 |
| `sources@1` | 核心自己提供（不是插件）：核心装插件用的下载器（`parse` 识别来源、`fetch` 下载到 staging、`hash` 算内容哈希）。`jade/skills` 装 skill 用它 | 核心 |
| `update@1` | 核心自己提供（不是插件）：jade 本身的版本和升级（`version`、`install`、`newer`、`autoEnabled`、`upgrade`），和 `jade update` 同一套代码。`jade/update` 用它 | 核心 |
| `trust@1` | 核心自己提供（不是插件）：用户确认过的东西（`has`、`add`），哈希由调用方算，按插件分开存在 `$JADE_HOME/state/confirmed.json`。`jade/checks`（检查命令）、`jade/mcp`（项目里的 MCP 服务）用它 | 核心 |
| `ui@1`（可选） | 前端起来之后把要告诉用户的事交给 `notify`；每个插件加入会话时调用 `session` 取它的状态栏段落、输入框上方的一块和输入框。没有时消息打到 stderr，插件的 `ctx.status`、`ctx.panel`、`ctx.input` 是 `undefined` | 前端插件 |
| `approval@1`（可选） | 不调用它，只看它的提供者是谁：这个插件没有在会话里注册 `tool.gate` 时兜底关卡生效（第 7 节） | `jade/approval` |

由核心提供、给插件用的服务只有 `jade@1`、`cli@1`、`sources@1`、`update@1`、`trust@1` 五个。`jade@1`：核心知道自己加载了哪些插件，第三方插件拿不到这份信息，而"哪个插件坏了、为什么"是用户该看到的；它只读，没有副作用。`cli@1`：命令行由核心解析，插件要加 `jade <子命令>` 只能经核心；核心只查名字、转交参数，不认识子命令做什么（`jade skills`、`jade mcp` 分别来自 `jade/skills`、`jade/mcp`）。核心自己的词（`plugins`、`update`、`help`，以及 `jade plugins` 的子命令名）不能注册：它们在宿主启动之前就被核心处理了。和救援 CLI 不同，插件的子命令要启动宿主，插件坏了时不保证能用。`sources@1`、`update@1`：救援 CLI（`jade plugins add`、`jade update`）必须在不启动插件的情况下工作，所以这两段代码只能在核心里；插件要做同样的事（装 skill、启动时查新版本）时经服务用同一份，而不是 import 核心的模块（3.5），这样第三方插件也拿得到。`trust@1`：要用户确认才执行的东西（检查命令、项目里的 MCP 服务）原来是两个插件各复制一份信任文件的代码；记录按插件分开，一个插件查不到、也伪造不了另一个插件的确认（2026-11-12 加）。0.3.1 及以前 `jade/checks`、`jade/mcp` 记在 `$JADE_HOME/trust.jsonl` 的确认由这两个插件自己读、用到时迁进 `trust@1`，核心不认识它们（2026-11-18 从核心搬出）。

前端的选择：清单里 `"frontend": { "name": "tui", "default": true }` 或 `{ "name": "print", "flag": "-p" }`。核心按命令行选定一个前端，只激活被选中的那个前端插件提供的 `frontend@1`。

`frontend@1` 和 `ui@1` 的形状由 jade 定义（`api.ts` 的 `Frontend`、`UI`），因为每个前端都要提供它们、很多插件都要用 `ui@1`：

- `Frontend.run({ argv, sessions, signal })` 返回退出码。`argv` 是核心去掉自己的参数（`plugins`、`--safe`）之后的命令行，`sessions` 是核心的会话管理器（`SessionManager`：`open`、`close`、`current`，以及 `start`：开一个和当前会话并存、不切换的会话，给一个进程同时跑多个会话的无头前端用；可选成员，前端转交给命令的包装可以没有）。
- `UI`：`interactive`、`notify(message, level)`、`select({ title, detail, options }, signal)`、`input({ title, initial, placeholder, mask }, signal)`。不能提问的前端（`jade/print`）`interactive` 为 false，`select`、`input` 总是返回 `undefined`。`jade/tui` 的界面关掉（退出）时还开着的 `select`、`input` 返回 `undefined`，之后的也是（2026-12-16 补）。
- `UI.copy(text)`、`UI.suspend(fn)`（都可选，2026-11-10 加）：把文字放进系统剪贴板；把终端让出来执行 `fn`（例如启动 `$EDITOR`），结束后重新接管。`jade/tui` 的 `suspend` 卸载界面（退出备用屏幕、关掉 raw mode 和鼠标上报），`fn` 结束后重新画：界面的内容都在界面之外的状态里，输入框里打了一半的字先记下再放回去。期间会话照常运行；期间界面关掉了（例如 `$EDITOR` 开着时 jade 退出），`fn` 结束后不再接管终端（2026-12-16 补）。`jade/editor`（Ctrl+G 用 `$EDITOR` 编辑输入）就是靠它做成插件的。
- `UI.notice(message, level)`（可选，2026-11-25 加）：显示一条之后还会变的提示，返回 `{ update(message, level) }` 原地改写它。前端现在做不到时返回 `undefined`，调用方改用 `notify`；只有 `jade/tui` 的终端界面能改写。`jade/models` 用它把一个请求接连的重试合成一条：倒计时、第几次重试都改在这一条上，请求成功或这一轮结束时停在结果上。
- `UI.job({ session, kind, title, stop })`（可选，2026-11-25 加）：登记一件在后台进行的事，返回 `{ append(text, detail?), status(text, done), dispose() }`；`detail`（2026-11-26 加）是挂在这段最后一行上的完整内容，默认收起。`jade/tui` 在状态栏上按种类数还在运行的（"2 agents · 1 shell"，鼠标停在上面时反色，宽度不变），Ctrl+T 或点它打开列表：enter 或点一项看它的输出（跟着最新的，PgUp/PgDn、滚轮翻看；点带 ▸ 的行展开它的 `detail`，每段最多留 20k 个字符），x 调用它的 `stop`，esc 返回、关掉；列表不是提问，审批之类的对话框来了先显示它们。只列出正在显示的会话的；输出每件只留末尾 100k 个字符，攒 100ms 交给界面一次。`jade/task` 登记每个子 Agent（它说的话、调用的工具和结果的第一行，一行放不下的完整结果作为 `detail`；停掉只停它，task 返回"用户停掉了"和它已经写下的内容，主会话这一轮照常进行），`jade/shell` 登记后台命令（输出；停掉时经 `prompts@1.note` 告诉模型），会话关闭时去掉。Ctrl+T 是前端保留的键。`jade/print` 没有。
- `UI.session({ session, plugin })`（可选）：一个插件在一个会话里的界面——状态栏上它的一段（`status(text)`，一行，undefined 去掉）、输入框上方的一块（`panel(text)`，可选，可以多行，例如 `jade/todo` 的任务清单）和输入框（`draft`：读、插入、整段替换、灰色提示）。核心为每个加入会话的插件调用一次，插件的作用域关闭时调用返回值的 `dispose()` 收掉它的段落。前端没有这些东西时返回 `undefined`，插件的 `ctx.status`、`ctx.input` 也就是 `undefined`。`jade/tui` 提供它；`jade/print` 没有。
- `Session.history()` 返回会话日志里的全部事件：前端恢复会话时用它重新显示对话（日志存储归核心，前端拿不到）。

命令行入口（`src/main.ts`）只做：处理 `jade plugins …`、`--safe`、`--version`；第一个参数是插件经 `cli@1` 注册的子命令时交给它；把以 `-` 开头的参数作为选前端的开关；项目层插件存在且在终端里运行时提供确认方式（记录在 `$JADE_HOME/state/trust.json`）；前端起来之前的消息打到 stderr，之后交给 `ui@1`；连续两次 Ctrl+C 直接退出。

### 3.5 插件 API 包

- 包 `@uncarved/jade-api`（`packages/jade-api`，2026-11-10 从 `apps/jade/src/api.ts` 拆出）：只有类型和 `definePlugin`，没有运行时依赖，版本就是插件 API 的版本。内置插件也只从它 import，不 import 核心的模块（`test/boundaries.test.ts` 守着）。核心的 `src/api.ts` 把它原样转出，另加只有核心用得到值的东西：`API_VERSION`、层级顺序、错误类。错误类不在包里：插件自己装的那份和核心的不是同一个模块，`instanceof` 不成立，插件按 `error.name` 判断。插件 `api` 字段按 `^` 规则匹配，不接受 `>=` 这类开放范围（dsh 的 `engines.dsh: ">=0.2.0"` 永远拒绝不了未来的破坏性版本）。
- 插件运行时用到的一切都从 `ctx` 拿，不从宿主的包里 import 值，避免两份模块副本造成单例错乱（pi #4748、#8620）。
- 内置插件提供的服务的类型（`Commands`、`Prompts`、`Models`、`Approval`……）最初放在 `@uncarved/jade-api/services`，2026-12-18 按 [web.md](./web.md) 第 7 节拆回各内置插件自己的 `plugins/<name>/types.ts` 并经 `@uncarved/jade/plugins/<name>/types` 导出（只有类型，第三方插件 `import type` 用；内置插件之间也只允许 `import type` 对方的 `types.ts`，由 `test/boundaries.test.ts` 守着）。`@uncarved/jade-api/services` 曾为 1.x 兼容保留，2026-12-21 连同 `frontend`、`usage`、`diff` 子路径一起删掉（decoupling.md 4.1：jade-api 只放核心；前端的输入处理成了 `commands@1.input`，`errorText` 进了主入口）。核心不引用任何插件的 `types.ts`，核心里因此仍然不出现功能的名字（原则 1）。`ui@1`、`frontend@1` 的形状由 jade 定义，在 `@uncarved/jade-api` 主入口里。

## 4. 作用域与生命周期

### 4.1 三个作用域

```
进程级   ├─────────────────────────────── jade 进程 ───────────────────────────────┤
         plugin.process(ctx)：提供进程级服务、注册命令/渲染器、启动进程外插件的进程
会话级        ├── 会话 A ──┤├── 会话 B ──┤├── 会话 B（reload）──┤
         plugin.session(ctx)：工具、内核 hook、会话里的状态
调用级          ├┤ ├──┤  ├┤
         一次服务调用、一次 hook、一次命令：signal = 用户取消 ∪ 所属作用域关闭
```

插件模块：

```ts
import { definePlugin } from "@uncarved/jade-api";

export default definePlugin({
  process(ctx) {                       // 可选
    const commands = ctx.require<Commands>("commands@1");
    ctx.provide("notes@1", { list, add });
    commands.register({ name: "notes", run: async (args, c) => { /* ... */ } });   // 自动随作用域撤销
  },
  session(ctx) {                       // 可选
    ctx.kernel.tool({ name: "note_add", /* ... */ });
    ctx.kernel.hook({ kind: "observe", point: "event", fn: (e) => { /* ... */ } });
  },
});
```

规则（吸取 pi 的教训）：

- `process` / `session` 函数**只做注册**。需要后台资源（定时器、子进程、socket）的，用 `ctx.effect(start)`：`start` 返回清理函数，作用域关闭时逆序执行。（2026-12-16 补）`start` 同步返回时清理函数当场登记，`session()`、`process()` 返回时已经在作用域里，顺序和之后的同步注册一致，紧接着的回滚也会执行它（以前实现里先 `await` 了一下，并不当场登记）；`start` 是异步的、等它的期间作用域已经关了时，拿到的清理函数马上执行（出错照常报告），不再抛 `StaleContext`、丢下它。
- 函数是**事务性**的：中途抛错，已经做的注册全部撤销，插件记为失败。不会留下注册了一半的插件（pi 的 commit/discard）。
- 所以注册表遇到重名不抛错：先注册的留下，后来的那一项跳过，用 `ctx.report(message)` 告诉用户（前端起来之后是通知，之前打到 stderr）。抛错会让调用方整个激活失败，连它别的功能、它提供的服务一起没了，依赖这些服务的插件也被跳过。名字不合法、保留的名字照旧抛错：那是插件自己写错了，只伤到它自己。
- 作用域关闭后，旧 `ctx` 和从它拿到的服务句柄都**过期**：再调用会抛 `StaleContext`，错误信息说明是哪个插件、哪个作用域。过期调用也经过膜，所以只会伤到调用者自己。
- 每个插件在一个会话里的内核部分（`ctx.kernel.tool/hook`）被收集成一个 uncarved `Plugin`，id 和版本就是插件清单里的 id 和版本。这样内核的插件清单（4.6 恢复检查）和 jade 的插件一一对应。工具可以在 `session()` 返回之后注册、撤销（返回撤销函数），从下一轮起生效：核心在两轮之间 detach 旧的 `Runtime`、按新的工具表 resume 同一个会话（"重挂"），id 和版本不变，内核不当作插件变化；hook 仍只能在 `session()` 里注册。见 [live-tools-and-child-sessions.md](./live-tools-and-child-sessions.md)。

### 4.2 换会话是一个事务

沿用 `jade-plugin-lifecycle.md` 的设计，挪进核心：

```
preparing ──commit──▶ active ──close──▶ closing ──▶ closed
    └──rollback──▶ closed
```

`sessions.open / resume / switch` 都走同一条路径（`open({ fork })` 先把原会话日志里某条消息之前的事件复制成新会话的日志，再按恢复打开，原会话不动；`/rewind` 用它）：新作用域在 `preparing` 里激活全部插件的 `session`、建好 Runtime，成功才 commit 并关闭旧作用域；任何一步失败就回滚新作用域，旧作用域不受影响。

（2026-12-16 补）子 Agent 的会话（日志里有 `parent`）不能单独打开、恢复或 fork：开它的插件给的工具范围、系统提示词、模型只在那时的内存里，单独打开就成了带着全部工具、没有委派说明的顶层会话。它的日志仍可经 `history` 只读地看（[live-tools-and-child-sessions.md](./live-tools-and-child-sessions.md) 4.4）。`start` 开的会话正在离开（`close` 了、还没 detach 完）时，再 `start` 或 `open({ resume })` 同一个会话要等它离开完，不会有两个 Runtime 同时写一份日志。

发起换会话的那次调用（例如 `/resume` 命令）的 signal 不随旧作用域关闭而中止；换会话之后它不能再用旧 ctx（会抛 `StaleContext`，而不是悄悄运行旧代码）。

### 4.3 轮次结束之后

pi 后来才补上"agent 停下来之后再执行"和延迟 reload。jade 从一开始就在核心的会话 API 里提供：

- `session.afterTurn(fn)`：本轮完全结束（`turn.ended` 已落盘、没有在途工具）后执行一次。续写、溢出重试、建议提示都用它，不再需要旧 jade 只给内置插件的 `TurnParticipant`。
- 插件想发起新一轮：`session.send(input)`。如果当前正在跑，排到本轮之后。想停下正在跑的这一轮（例如用户在聊天机器人里喊停）：`session.abort(reason?)`。两者都只有用户层插件能用；项目层插件不能替用户说话、不能替用户喊停（第 7 节）。
- 看会话：`session.state()` 是会话现在的状态（阶段、消息、还没做完的工具调用、derived），深度冻结、不拷贝历史，之后的事件不会改到已经拿到的这份，要改就自己拷贝（2026-12-26 改：原来每次深拷贝，图片多的长会话一次约 200 ms），`session.subscribe(fn)` 订阅运行时的通知（事件、增量、工具进度、停下来等人工审批的 `awaiting`），和前端拿到的 `Session.state`、`Session.subscribe` 是同一份东西（2026-11-10 加：原来只有前端有）。只要阶段时可以用 `session.phase()`（2026-11-24 加）。要日志里的全部事件（例如给旧会话重算插件自己的数据）用 `session.history()`，从存储读，`session()` 里也能用，不用自己读 `$JADE_HOME/sessions` 下的文件（2026-12-21 加，可选方法）。只读，项目层插件也能用。`session()` 执行期间可以订阅，但还读不到状态（Runtime 在全部插件加入之后才建）。
- 给用户看的文字：`print`、`progress`、命令的结果、`renderers@1` 的显示、`ctx.panel`、审批对话框的 `detail` 都是 jade-api 的 `Text`：普通字符串，或者带语义样式的片段（`{ text, style }`，style 是 dim、bold、ok、warn、error、accent、code、added、removed），可以嵌套成数组。插件只说这段是什么，怎么画由前端决定：jade/tui 画成颜色，`-p` 只取文字并去掉控制序列。插件里不再各自判断 `isTTY`、拼 ANSI 码（2026-11-12 改；字符串里带 ANSI 的旧写法终端里照常显示）。前端换成网页时只要再写一个把 `Text` 画出来的函数。还没拆开的：命令分发、排队和"日志转成对话显示"仍在 jade/tui 里，等真有第二个前端时再看怎么切。
- 认工具：`session.tool(name)`（前端是 `Session.tool`）返回会话里这个工具的声明和注册时给的 `meta`。`meta` 说明工具做什么，值是输入里的字段名：`{ writes: "path" }` 写一个文件，`{ shell: "command" }` 执行一条 shell 命令（jade/fs 的 write_file、edit_file、multi_edit 和 jade/shell 的 bash 都这样声明）。/undo、jade/checks、jade/compact、jade/approval（命令规则、审查）、jade/repeats 按 `meta` 判断，不认工具名，所以换掉 jade/fs、jade/shell 不会让它们悄悄失效（2026-11-12 加）。`meta` 写错（不是对象、字段名不是字符串）时这个插件加入不了会话。只描述现在有人用的两种；按名字认的还剩几处，是本来就针对那个工具的：jade/repeats 对 `edit_file` 来回改同一处、`read_file` 读回刚写的文件的提醒，jade/approval 对 `glob` 的 pattern 越界检查，jade/compact 和 jade/todo 读 `todo_write`，jade/prompts 按工具在不在决定写哪几条提示。
- 会话里的界面：`ctx.status(text)` 在状态栏上占一段（也可以给 `{ text, short?, tone?, keep? }`：`tone` 是语义颜色 ok/warn/error/accent，`keep` 的段落窄的时候也不去掉、放不下换成 `short`；jade/modes 的当前模式就是这样），`ctx.panel(text)` 在输入框上方占一块（可以多行），`ctx.input` 改输入框（读、插入、整段替换、灰色提示）。两者来自前端 `ui@1.session`（3.4），每个插件一份，作用域关闭时自动收掉；前端不提供时都是 `undefined`。

## 5. 膜与故障隔离

### 5.1 dsh 为什么经常因为插件出问题

调研结论（详见附录 A）：

1. 插件的定时器、流回调里没接住的异常会让整个进程退出；
2. 依赖全有或全无，一个可选插件失败会让必需插件一直等着，启动直接失败；
3. 插件在界面起来之前加载，坏插件让用户连卸载它的界面都进不去；
4. 事件监听器出错默认往上抛，只有少数调用点自己加了隔离；
5. 配置补丁整行覆盖，后加载的悄悄冲掉前面的；
6. 两百多个内部包直接暴露给插件，版本漂移严重。

jade 对每一条的回答：5.2–5.4、3.3、3.5、第 6 节。

### 5.2 膜

插件之间、插件和核心之间的每一次调用都经过膜：

```
调用方插件 ──▶ 膜 ──▶ 被调用插件的函数
               │ 1. 检查作用域是否过期
               │ 2. 在 AsyncLocalStorage 里标记"当前执行的是插件 X"
               │ 3. 异常包成 PluginError { plugin: X, service, method }
               ▼
```

- 膜不派生 signal、不设超时（最初的设计里有，没有做）：要取消的调用由调用方把 `AbortSignal` 当参数传进去，被调用方的作用域关闭时它自己的 `ctx.signal` 会中止。内核 hook 的超时由内核保证。
- **函数参数也过膜。** 插件 A 把回调传给插件 B 的注册服务时（例如 `commands.register({ run })`），膜把 `run` 包成"属于 A 的函数"。B 调用它时，出错归 A、A 的作用域关闭后它自动失效。所以注册表服务不需要自己写隔离代码。
- 包装只深入普通对象和数组，不碰 class 实例。
- 进程外插件用同一个膜，函数变成句柄 `{ "$fn": id }`，反向调用（第 6 节）。

### 5.3 进程不因插件退出

- 核心安装 `uncaughtException` / `unhandledRejection` 处理器，按顺序找错误的归属（2026-12-16 加了第 0 条）：
  0. 错误交给了哪个插件。服务方法、经膜的回调抛出或 reject 的错误，膜记下它交给了哪个调用方；调用方没接住（例如 `void svc.fail()`），是调用方没处理，归调用方，不隔离提供者：否则一个插件不 await 就能让大家都在用的提供者（例如模型）被隔离。交给的是核心时记为未归属。
  1. AsyncLocalStorage 里标记的插件。实测 node 下定时器和 Promise 都能拿到；bun 下只有定时器能拿到，Promise rejection 拿不到；两边的 `queueMicrotask` 都拿不到。所以只靠它不够。
  2. 错误栈里第一个落在某个插件目录下的帧。核心知道每个插件的目录，插件自己的代码和它 `node_modules` 里的依赖都算。
  3. 都找不到：记为"未归属"，写进 `faults.json` 并提示用户，**进程不退出**。归不到插件的错误不一定是核心的 bug（例如 Node 内部抛出、没有栈帧的 fs 错误），因此退出会重蹈 dsh 的覆辙。核心的 bug 靠测试发现。
- **能归到插件**的，隔离这个插件，进程继续。
- "隔离"指：关闭这个插件的全部作用域（逆序撤销它的注册），它提供的服务变成已失效，界面上提示一次。它在当前会话里的内核 hook 也随之撤销，但内核的 gate 和日志规则不变：撤销的是"这个插件"，审批的拒绝优先不受影响。
- 内核 hook 的出错规则保持宪法的规定：transform、observe 出错按内核规则处理，gate 出错按拒绝处理。
- **可选服务不拖垮用它的插件**（2026-12-21 加，故障注入测出来的）：插件激活时，它在 `optional` 里声明的服务抛了错（错误归那个服务的提供者，例如 `renderers@1.tool`），核心撤销这次激活，对这个插件隐藏这个服务，再激活一次；插件像没有这个服务一样激活完，核心提示一次"runs without"；隐藏只管这一次激活，激活完以后它再取（以及经它转发的 `plugin/call`）照常拿到服务，一时的错不会让它在整个进程里都没有这个服务。原来管显示的 `jade/renderers` 一出错，`jade/fs`、`jade/shell` 就激活失败，硬依赖 `shell@1` 的 `jade/hooks`、`jade/checks` 也跟着不加载。提供者不隔离（抛错也可能是调用方传错了参数），必需的服务照旧让插件激活失败。

### 5.4 救援

- **启动顺序**：核心先完成清单解析和依赖计算，再激活插件。任何一个第三方插件失败都不阻止其他插件和前端激活。（2026-12-16 补）`replaces`（3.3）只在代替者自己最后能激活时才生效：代替者因为缺依赖、冲突、成环、是没选中的前端而不激活时，被它代替的插件照常参加（依赖计算重算到不再变）。以前没选中的前端也会把默认的那个挤掉。插件 id `jade`、`jade/core` 和 `jade/core/` 下的全部（不分大小写）留给核心，清单用了这些 id 的插件不加载。
- **安全模式** `jade --safe`：只加载 bundled 插件。救援 CLI 不执行任何插件代码，直接读写 `plugins.json`。
- **安装与更新**：`jade plugins add <来源>` 支持本地目录、npm 包（`name@版本`、`@scope/name`、`npm:<spec>`、`.tgz`）和 git 仓库（`https://…`、`git@…`、`github:user/repo`、`user/repo`，可带 `#分支/tag/提交`）。`--project` 装进 `<仓库>/.jade/plugins` 并把内容哈希记入信任存储，`--path <子目录>` 用于一个大仓库里的某个插件，`--link` 把本地目录链接进来（开发插件用），`--force` 替换同 id 的插件。`jade plugins update [id…]` 按插件目录里的 `.installed.json` 重新下载：git 比提交，npm 比版本，本地目录比内容哈希。记录里存着安装时的内容哈希，装好之后手动改过的插件默认不会被覆盖，要加 `--force`。（2026-12-16 补）`--project` 的插件更新后，只有用户确认过原来那份内容时才把新内容记为已确认；没确认过的（例如克隆来的仓库自带的安装记录）不记，下次启动照常请用户确认。下载先落在 `.staging-*`，检查清单、装好依赖之后再原子替换，失败不会留下装了一半的插件。
- **安装不执行插件的代码**：git 只 clone；npm 包和依赖都用 `--ignore-scripts` 安装；本地目录只复制。`jade plugins remove <id>` 删掉插件目录和安装记录。安装会清掉它的停用和连续崩溃记录；更新只清崩溃记录，保留用户显式停用。
- **升级 jade 本身**：`jade update [--check]` 查 npm 上 `@uncarved/jade` 的最新版本，按 jade 的安装方式（npm、bun、pnpm、yarn 全局安装）升级；仓库里的开发版和 `npm link` 不升级，提示用 git。它和 `jade plugins` 一样不启动插件宿主，插件坏了也能升级（`src/update.ts`）。启动时的检查和后台升级在 `jade/update` 插件里，经核心的 `update@1` 用同一份代码。
- **连续崩溃自动停用**：一个插件在连续 3 次启动中都在激活阶段失败、被隔离，或者它的工具在会话关闭时不理会中止信号（等了 `closeTimeoutMs` 还没停下，宪法 I-9），核心自动停用它，下次启动时告诉用户，`jade plugins enable <id>` 恢复。记录在 `$JADE_HOME/state/faults.json`。（2026-12-16 补）`session()` 里注册了两个同名工具、hook 不合法也算一次故障：这个插件不加入这个会话，会话照常打开；和别的插件重名不算（先加入的留下，不一定是它的错）。写 `faults.json` 时读出文件现在的内容再改（只带这个进程新的故障、未归属的错误和要清零的计数），不拿启动时读的那份整个盖回去，运行期间 `jade plugins enable`、别的 jade 进程写的记录不会丢；没有文件锁，只是读和写之间的空隙很小。连续计数的清零以前只在正常 `close()` 时做，连按两次 Ctrl+C、`process.exit` 时清不了，隔着几次启动的故障会凑成"连续 3 次"；现在进程的 `exit` 事件里同步补写，这次启动里跑过、没出故障的插件清零。被 SIGKILL、断电时来不及写，那次启动不清零。
- **诊断**：`jade plugins list` 列出启动计划里每个插件的状态（active / disabled / skipped / conflict 等）、安装来源、服务冲突的裁决结果和缺依赖的原因；它不激活插件，所以激活阶段的失败和运行期状态要看会话里的 `/plugins`（`jade@1`）。缺依赖或成环而没加载的插件，启动时也会提示一行（例如停用 `jade/shell` 之后的 `jade/checks`）；没选中的前端、以及只因为它缺依赖的插件，是意料之中的，不提示。

## 6. 进程外插件

和 pi 不同（pi 不支持进程外扩展），也和 dsh 不同（dsh 的进程边界只在协议端点），jade 把进程外插件作为一等公民：

- 清单里 `"runtime": { "command": "python", "args": ["main.py"] }` 代替 `entry`。其余字段（provides、requires、frontend……）完全一样。插件进程的工作目录是插件目录（所以 `args` 可以写相对路径），jade 的工作目录、`$JADE_HOME`、插件配置在 `scope/open` 里给。
- 实现：核心的桥（`src/remote.ts`）启动插件进程，把它包成一个普通的 `PluginModule`。核心的其余部分不知道插件在进程外：服务裁决、作用域、膜、隔离都一样。
- 协议：JSON-RPC 2.0，一行一条（`src/rpc.ts`，按 LF 切分，不用 Node 的 `readline`：它会在 U+2028/2029 处切开）。stdout 只传协议消息，stderr 的每一行转告用户。
- 方法只有通用的几个，**和具体服务无关**：
  | 方向 | 方法 | 用途 |
  |---|---|---|
  | 宿主 → 插件 | `initialize` | `{ plugin, version, api }` → `{ id?, session? }`：核对 id；`session` 为 false 时不为它打开会话作用域。10 秒内不回复算激活失败 |
  | 宿主 → 插件 | `scope/open`、`scope/close` | `{ scope, kind: "process" \| "session", cwd, home, config, session? }`，对应 `process(ctx)`、`session(ctx)` 和关闭。`scope/open` 回复之前插件发来的注册才算数 |
  | 宿主 → 插件 | 通知 `caller/open`、`caller/close` | 按调用方提供的服务：新调用方出现、调用方关闭（插件在这里撤销它的注册） |
  | 双向 | `call` | `{ scope, target, method?, args, caller? }`。`target` 是服务名、`"$session"`（`send`、`afterTurn`、`abort`、`state`、`subscribe`）或函数句柄。宿主调用插件时，参数里的 `AbortSignal` 换成 `null`，信号中止时发 `$/cancel` |
  | 双向 | `$/cancel` | 取消一次调用（宿主在工具被中止、hook 超时时发） |
  | 插件 → 宿主 | `provide`、`kernel/tool`、`kernel/hook` | 注册：`provide` 列出方法名，`perCaller` 为 true 时按调用方创建实例；工具的 `execute`、hook 的 `fn` 是函数句柄 |
  | 插件 → 宿主 | `secrets/get`、`secrets/set` | 读写这个插件自己的密钥（第 8 节）：`{ scope, key, value? }`，`value` 为 null 时删除；宿主按插件 id 取，参数里没有插件 id |
  | 插件 → 宿主 | `report` | `{ scope, message }`，同 `ctx.report`：告诉用户一个问题（警告） |
- 值里的函数表示成句柄 `{ "$fn": id }`，对方用 `call` 调用。句柄属于一个作用域，作用域关闭后失效。函数参数照样过膜：插件交给注册表的回调归插件，出错归它，插件关闭后失效。
- 加一个新服务不需要改协议：只要它的方法参数和返回值能 JSON 序列化（函数用句柄表示）就能跨进程用。不能序列化的服务（例如要传 React 组件的 TUI 扩展）在清单里标 `"local": true`，进程外插件依赖它时直接报不兼容。（`local` 还没实现，等 `jade/tui` 出现时一起做。）
- 内核 hook 用 uncarved 的 `RemoteHookSpec`：插件声明 `reads`、`writes`、`timeoutMs`，字段裁剪、回复检查、超时都由内核保证。`ctx.kernel.hook` 因此也接受 `RemoteHookSpec`。
- 进程退出：插件记为隔离（它的注册全部撤销，服务变成已失效），核心不自动重启（同崩溃自动停用规则）。宿主关闭插件时先发 `scope/close`，再关 stdin，2 秒后还没退出就结束进程。
- 项目层的进程外插件暂不加载：内核的确认只能检查 JS 的 import，管不住另一种语言的代码从目录外加载什么（第 10 节）。
- Python SDK：`sdk/python/jade_plugin.py`，单文件、只用标准库。jade 启动插件进程时把它的目录加进 `PYTHONPATH`。每个请求在自己的线程里处理，处理函数里可以同步调用宿主的服务。

## 7. 信任与审批

审批是普通插件 `jade/approval`：它注册 `tool.gate`，要问用户时返回 `ask`。关卡不等用户：所有关卡合并的结果是 `ask` 时内核停下来等人工审批（`awaiting`），`jade/approval` 这时才通过 `ui@1` 弹审批对话框，把回答作为 `approval` 输入交给会话（`session.send`）。所以别的关卡拒绝的调用不会先问用户；别的插件的关卡返回 `ask` 时也由它来问（没有"总是允许"这一项）。日志里 `tool.decided` 记 `ask`，随后的 `input.received` 记用户的同意或拒绝，`jade/approval/answered` 记选了什么、谁回答的（`terminal`、审批渠道的插件 id、`rule`、`timeout`）。核心的会话把 `awaiting` 当作这一轮还没完：`send` 不 resolve、`afterTurn` 不执行；这时中止或离开会话，核心用内核的 `endTurn` 结束这一轮；上次停在 `awaiting` 的会话（进程被杀、崩溃；正常退出时这一轮已经结束了）恢复时重新问：内核的 `recover` 再发一次 `awaiting` 通知，`jade/approval` 经 `ctx.session.subscribe` 收到，从 `ctx.session.state()` 里取那些调用的名字和参数来问，核心的会话接着等回答。这时只知道名字和参数（工具的声明只有关卡拿得到），所以只有"允许一次"和"拒绝"，不重新套规则；没有审批插件守着时和平时一样直接结束这一轮。代替 `jade/approval` 的插件也要这样回答恢复时的 `awaiting`，否则这一轮要等用户中断。不需要任何特权，安全性靠三条规则：

1. **拒绝优先**（宪法 I-7）：其他插件的 gate 只能让审批更严，不能推翻拒绝。
2. **兜底关卡**：`approval@1` 的提供者（不能是项目层插件）没有在会话里注册仍然有效的 `tool.gate` 时，核心拒绝所有 `effect` 不是 `read` 的工具调用。审批插件坏掉、被停用、被隔离，结果是"什么都改不了"，而不是"什么都放行"。同样的条件下，别的插件的关卡要求人工审批（`ask`）时没有人会问，核心直接结束这一轮并说明原因，而不是一直等。（uncarved 在所有 gate 弃权时放行，这条由 jade 核心补上。）只认审批服务的提供者，是因为别的插件也会注册 gate（例如 `jade/repeats` 拒绝重复调用），它们平时弃权；若按"有任何 gate"判断，审批插件停用后兜底关卡就失效了。
3. **层级**：
   - 项目层插件加载前要用户确认（沿用内核的信任机制，经 `importProjectModule`）。确认方式由启动核心的入口经 `HostOptions.trust` 传入；没有确认方式时（例如非交互运行）不加载带代码的项目层插件。用户拒绝记为 `untrusted`，不计入连续崩溃；
   - 项目层不能代替用户层或 bundled 的服务提供者（3.3），所以克隆的仓库换不掉你的审批、你的模型配置、你的前端；
   - 项目层插件不能调用 `session.send`、`session.abort`、不能改输入框、不能登记审批渠道，也不能经 `approval@1.setMode` 改审批模式（2026-12-16 补上：以前只有 `allowRead`、`allowWrite`、`addApprover` 查了层级）：克隆仓库不等于授权它替你操作。

中断和退出（Ctrl+C）由前端插件实现，但核心兜底：连续两次 SIGINT 在 2 秒内到达时，核心直接中止所有会话并退出，不经过任何插件。插件出问题时用户一定能停下来。

## 8. 配置与密钥

- 每个插件有自己的配置段。`plugin.json` 的 `config` 列出键：`{ "mode": { "default": "ask", "description": "…", "project": false } }`。配置**按插件、按键合并**：清单里的默认值 < 用户 `$JADE_HOME/config.json` < 项目 `.jade/config.json`，两个文件都是 `{ "<插件 id>": { "<键>": 值 } }`。不整段覆盖。插件从 `ctx.config` 读，进程运行期间不变。
- 项目层的文件只能设置项目层插件的键，和清单里标了 `"project": true` 的键；其余的忽略并告诉用户一次。所以克隆的仓库改不了你的审批模式。
- 暂不做 JSON Schema 校验，插件自己检查值（例如 `jade/approval` 遇到不认识的模式时提示并用 `ask`）。
- 密钥：`ctx.secrets.get/set`（`set(key, undefined)` 删除），全部在 `$JADE_HOME/.credentials.json`，形状是 `{ "<插件 id>": { "<名字>": "<密钥>" } }`，写入加锁（几个 jade 进程同时写不会丢），文件 0600（POSIX 上有效）；插件只能读写自己的。这是 API 层的隔离，进程内插件仍能直接读文件，真正的沙箱不在这层。值不放进配置文件，也不通过环境变量传给进程外插件：进程外插件用 `secrets/get`、`secrets/set` 读写同一份，宿主按插件 id 取，参数里没有插件 id。以前每个插件一个文件（`state/secrets/<id>.json`），仍读得到，下次写时并进来。`jade/models`、`jade/web` 的密钥也在这里：`models.json` 的每个服务有不重复的 `id`（新加时必须填，之后不能改），`key` 记密钥的名字，总是 `<大写的 ID>_API_KEY`（连字符换成下划线），用 `current` 标出当前的模型。密钥是明文，分开放是为了看、分享其他配置时不带出去。旧 jade 的 `$JADE_HOME/.env` 由这两个插件启动时导入，存好了才从文件里删掉（2026-12-24）。

## 9. 现有功能的去向

所有内置功能都是 `apps/jade/plugins/` 下的普通插件，用和第三方完全相同的方式加载。

| 插件 | 提供 | 依赖 | 来自旧 jade |
|---|---|---|---|
| `jade/tui` | `frontend@1`（默认）、`ui@1`（含 `session`：状态栏段落、输入框）；启动参数 `--resume <id>`、`-c/--continue`；输入框里的补全（候选来自 `completions@1`）和命令简写（`Command.prefix`）。不认识具体功能：模式、压缩阈值是 jade/modes、jade/compact 自己的状态栏段落，没配模型的提示由 jade/models 给 | `commands@1`、`keys@1`、`renderers@1`；可选 `models@1`、`completions@1`、`sessions@1`、`withdraw@1` | `ui/*`、`main.ts` 的界面部分（`frontend.ts`）。`tui@1`（local）等第一个要扩展界面的插件出现时再做 |
| `jade/print` | `frontend@1`（`-p`）、`ui@1` | — | `-p` 模式 |
| `jade/serve` | `frontend@1`（`--serve`）、`ui@1`：无头常驻，stdin/stdout 一行一个 JSON，用 `sessions.start` 同时跑多个会话 | — | 新增（2026-11-25） |
| `jade/desktop` | `frontend@1`（`--desktop`）、`ui@1`（按调用方给，问题带着会话）：桌面版外壳的前端，stdin/stdout 上的 JSON-RPC，多会话、能交互，协议见 [desktop.md](./desktop.md) | `commands@1`、`renderers@1`；可选的里有 `jade@1`（`plugin/call`）、`prompts@1`（顶层会话的提示词里加一条：提到的文件写成 Markdown 链接，窗口在右栏预览、跳到那一行） | 新增（2026-12-07） |
| `jade/webui` | `frontend@1`（`--web`）、`ui@1`（只有 `notify`）：在 127.0.0.1 上提供桌面版的界面（URL `#token=` 鉴权，不放 Cookie，只认本机的 Host 和 Origin），列出并托管非项目层激活插件的浏览器一半（`/api/plugins`、`/plugins/<id>/client.js`），每个打开的文件夹经 WebSocket 接一个 `jade --desktop` 子进程；原来在桌面版 Rust 里的文件面板、图片、打开文件搬到这里。设计见 [web.md](./web.md) | 可选 `jade@1` | 新增（2026-12-18） |
| `jade/commands` | `commands@1`：`register`、`get`、`list`、`byPrefix`、`input`。只登记不执行，前端带着 `{ signal, ui, sessions, print }` 调用 `run`（前端共享的输入处理在 `commands@1.input(...)`）。命令可以带一个字符的简写 `prefix`（jade/shell 的 `/sh` 是 `!`）和输入框里的说明 `prefixHint`；简写被占了时命令照常注册、没有简写。`suggest`（2026-12-16 加）：在哪些情况下前端可以向用户提起这条命令、怎么说（`turn-failed` 上一轮失败、`no-session` 没有打开的会话、`session-held` 插件要求会话停下），终端前端（`jade/tui`）按情况问注册表，不认识 `/retry`、`/clear`、`/resume` 这些名字（原则 1）；jade/sessions 给这三条命令填了它 | 可选 `withdraw@1` | 插件命令（`PluginCommand`）。自定义命令（Markdown 文件）由 `jade/custom-commands` 注册进来 |
| `jade/keys` | `keys@1`：`register`、`get`、`list`；`shift+tab` 也可以注册 | — | 快捷键 |
| `jade/completions` | `completions@1`：`register`、`list`。输入框补全的注册表：触发字符、占位提示里的说明、候选菜单下的说明、候选（像路径一样用 / 分层）。前端只管列、排序、插入 | — | 原来写死在 jade/tui 里的 `@` 补全（2026-11-12 拆出） |
| `jade/renderers` | `renderers@1`：`tool`、`event`、`forTool`、`forEvent` | — | `ToolRenderer`、`EventRenderer`。`jade/fs`、`jade/shell` 为自己的工具登记，`jade/approval` 用工具的 `preview` 作审批对话框的内容 |
| `jade/models` | `provider@1`、`models@1`（`current`（可选 `session`：那个会话用的模型，每个会话用自己的，见第 10 节"会话中途换模型"）、`complete`（可选 `session`：用那个会话的模型；可选 `model`：用 `/model` 保存过的某个模型和它的设置，或者当前服务上的另一个模型（用服务的默认设置），不切换当前模型；可选 `onWait`、`onSend`：请求开始等待（限速排队、重试前的等待）、真正发出时调用，调用方的超时可以不算排队的时间，审查就这样用）、`list`、`saved`（`/model` 保存过的模型名）、`subscribe`、`price`（`/model` 里给模型填的单价在某一刻是多少，同名的模型当前服务上的优先））；`/model`：按服务分组（标题是显示名，没起时是 ID，组和组里的模型都按名字排）列出全部模型，回车切换到它；Manage models 里配置任一模型的设置和单价（货币、基础价、按时间的规则：星期、时段、日期、时区，第一条符合的算数）、改服务的显示名（ID 新加时定下，之后不能改）、删掉模型（当前的不能删），不用先切到它；openai-compat 模型的设置里还有它自己的额外请求参数 `OPENAI_COMPAT_EXTRA_BODY`；加一个模型（保存过的服务或新的服务），新的模型一律从默认设置开始，只问输出上限；用过的模型、它们的单价和服务的名字记在 `$JADE_HOME/models.json` | 可选 `ui@1`、`commands@1` | `provider.ts`、`configure.ts` |
| `jade/approval` | `approval@1`（`mode`、`setMode`、`allowRead`：登记不用问就能读的目录；`allowWrite`：登记和工作目录同样对待的目录；`addApprover`：登记审批渠道（例如聊天机器人），要问时问题同时交给终端和渠道，先回答的算数、其余的经 signal 中止，渠道不回答或出错不算拒绝，有渠道时 `-p` 也会问；这三项和 `setMode` 项目层插件都不能用；`readOnly`（可选）：登记只能做不改东西的事的会话，只读的子 Agent 用）、gate；auto 模式下判断不了的调用先由模型审查（`review.ts`） | `ui@1`、`models@1`（都可选：没有 `ui@1` 时，要问的调用一律拒绝；没有 `models@1` 或 `review: false` 时不审查） | `plugins/policy.ts`、`plugins/review.ts` |
| `jade/modes` | `modes@1`（`current`、`set`、`cycle`、`subscribe`），Shift+Tab、`/mode`；计划模式：往系统提示词里加"先给计划"的段落，`propose_plan` 工具（只在计划模式、能问用户时发给模型）问"执行这个计划？"，批准了就换模式，工具结果让模型开始做 | `approval@1`；可选 `keys@1`、`commands@1`、`prompts@1`、`ui@1` | Shift+Tab、`/mode`、计划模式的批准流程（`test/modes.test.ts`） |
| `jade/plugins` | `/plugins [id]`：每个插件的状态和原因、每个服务的提供者（来自核心的 `jade@1`）。`/plugins add、update、remove、enable、disable` 和 `plugins@1`（设置里的"插件"页经 `settings@1.manage` 用）：另起一个 `jade plugins …`，不读写核心的状态文件，和这次启动加载的对照出哪些改动要重启 | `commands@1`、`jade@1` | — |
| `jade/sessions` | 命令 `/clear` `/resume` `/rewind` `/retry` `/rename`；会话索引 `$JADE_HOME/state/sessions.jsonl`（`sessions@1`：`list`、`all`，1.14 加 `rename`、`subscribe`，后来加 `search`：直接读会话日志，在标题、用户的消息、模型的回复里找，侧栏的"搜索会话"页用它；标题是用户起的名字，否则模型起的，否则第一条消息的开头，`SessionSummary.titledBy` 说是哪种） | 可选 `commands@1` | `plugins/sessions.ts`、`session-lifecycle.ts` |
| `jade/titles` | 会话第一轮结束后让模型起一个短标题，经 `sessions@1.rename(id, title, { by: "model" })` 记下；用户起过名字的不起。默认关着（`enabled`），`model` 不设时用会话的模型；桌面版设置页改的记在 `$JADE_HOME/state/titles.json`，盖过 `config.json`。用量记成 `titled` 事件（`usage`、`byModel`），下一轮结束或会话离开时写 | `sessions@1`、`models@1`；可选 `settings@1` | 2026-12-16 加；和 `jade/sessions` 分开，免得 `jade/sessions` 进可选依赖的环、激活顺序变了 |
| `jade/prompts` | `prompts@1`（`add`：其他插件往系统提示词里加段落；在 session() 里取的服务加的段落只进那个会话的提示词（按 `Caller.session`，2026-12-05），process() 里的进所有会话的；项目层插件加的、或标了 `untrusted` 的段落为不可信。`note(会话, 文字)`：给模型留一句说明，下一次请求时以 `[Note from jade]` 附在最后一条用户消息后面并记进日志，不发起新的一轮。`instructions(会话)`：这个会话读到的指令文件，给自己另起模型对话的插件用） | `models@1`（可选，写上当前模型） | `plugins/prompts.ts` |
| `jade/fs`、`jade/shell` | 工具；fs 还提供 `pdf@1`（`read`、`overview`、`maxBytes`：按页读 PDF，和 `read_file` 同一套；模型能直接读 PDF（`models@1` 的 `pdf`，`JADE_PDF`）时拆出要读的页作为 document 块，否则在本地取文字，见 `plugins/fs/pdf.ts`）；shell 还提供 `shell@1`（`executable`、`unavailable`、`run(command, { cwd, timeoutMs, signal })`、`which`）：其他插件执行命令的入口，找 shell、补 Git Bash 的 PATH、连子进程一起杀只有这一份 | `renderers@1`、`prompts@1`（可选）；fs 可选 `models@1`；fs、shell 可选 `tools@1`（fs 把只读工具、shell 把不能在后台跑的 `bash` 另建一套登记给嵌套 Agent） | `tools/*` |
| `jade/office` | `office@1`（`read`、`handles`、`maxBytes`）：把 docx、xlsx、pptx 读成带行号的文字，`read_file` 和 `@` 引用经它读。zip 自己解，XML 用 htmlparser2，不带 Office 库。停用后这些文件又是读不了的二进制文件；`write_file`、`edit_file` 不管有没有它都拒绝写 Office 文件。不依赖别的服务：`jade/fs` 排在它后面 | — | 新功能（`test/office.test.ts`），见 [modes-and-skills.md](./modes-and-skills.md) 第 6 节 |
| `jade/documents` | `render_office` 把页面画成图给模型看，`convert_office` 转成 PDF、把旧格式存成新格式，对话里提到 Office 文件时才列出；右栏预览页面，也能看 PDF（`documents@1`）。用本机的 Microsoft Office、WPS（Windows）或 LibreOffice，都没有时问用户要不要下载 LibreOffice（Windows x64）。写文档：`office-files` skill 教模型写脚本，脚本用插件带的工具库（`lib.ts`：改已有文件直接改 XML，新建用 docx、pptxgenjs、xlsx-populate，构建时打成一个文件，jade 自己不加载）；办公模式也由它登记 | `office@1`；可选 `renderers@1`、`models@1`、`roles@1`、`skills@1`、`ui@1` | 新功能（`test/office.test.ts`、`test/office-write.test.ts`），见 [modes-and-skills.md](./modes-and-skills.md) 第 6 节 |
| `jade/web` | `web_fetch`、`web_search`、`/search`；只读工具另建一套经 `tools@1` 给嵌套 Agent（`web_search` 只在配置了搜索服务时给）；`web_fetch` 下载的 PDF 存进会话的临时目录，结果只有页数和开头的文字（经 `pdf@1`），由 `read_file` 按页读；本机、内网的地址（包括 DNS 解出来的）不取，IPv6 按数值判断（2026-12-16：URL 会把 `[::ffff:127.0.0.1]` 规范成十六进制，以前按写法比对认不出；现在也认映射、NAT64、6to4、Teredo 等嵌着 IPv4 的写法，`localhost.` 这种结尾的点和 zone 先去掉） | 可选 `ui@1`、`prompts@1`、`commands@1`、`renderers@1`、`tools@1`、`pdf@1` | `tools/web.ts` |
| `jade/screenshot` | `screenshot` 工具：用本机的 Chrome / Edge / Chromium 无头模式渲染本地文件或网页，把截图交给模型看（`JADE_BROWSER` 可以指定浏览器；没有浏览器时不注册；模型不能看图片时说明原因） | 可选 `renderers@1`、`prompts@1`、`models@1` | `tools/screenshot.ts`（`test/screenshot.test.ts`） |
| `jade/todo`、`jade/ask` | 工具；`jade/todo` 在一轮正常结束、清单还有没做完的项时让模型更新一次（`finishReminder`，2026-12-05） | `ask` 需要 `ui@1`，不能提问时不注册工具 | `tools/todo.ts`、`tools/ask.ts` |
| `jade/tools` | `tools@1`：给嵌套 Agent 用的工具的注册表。**不推荐再用**（2026-11-19）：子 Agent 改用核心开的子会话（`ctx.session.spawn`），内置插件不再往这里登记；保留一个版本给第三方插件，之后删掉 | — | 2026-11-11 从 `jade/task` 的 `task@1` 拆出来（见 jade-log"架构挡了路"） |
| `jade/task` | `task` 工具：子 Agent 是核心开的子会话（`ctx.session.spawn`），日志存盘、父会话的工具结果带着它的引用。默认只留只读的工具和 bash，不是只读的调用经 `approval@1.readOnly` 交给审批插件判断：`jade/approval` 放行规则认定为只读的命令，规则认不出的在 auto 模式下由模型审查按"只读"的标准判断（所以是审查的判断，不是静态保证），其他模式拒绝；审批插件没实现 `readOnly` 时只放行 `approval@1.allows` 认定为只读的调用，没有审批插件时一律拒绝。配置 `write: true` 时全部保留、写操作经过同一套审批，`/undo` 算作打开它的那一轮。步数上限（默认不限）、历史到 `wrapUpTokens` 或接近上下文窗口时写报告由本插件在子会话里的那份管；`instructions: false` 去掉指令文件；`model` 换模型 | `models@1`；可选 `approval@1`、`prompts@1`、`renderers@1`、`ui@1` | `tools/task.ts`。设计见 [live-tools-and-child-sessions.md](./live-tools-and-child-sessions.md) |
| `jade/compact` | `context.project` 里清理旧输出、总结（沿用 `model.before` 记下的上一次请求的系统提示词和工具，在投影后面追加要求，读主对话的缓存；溢出后、刚恢复时用单独的总结请求；换到窗口更小的模型、历史放不下时，由换之前的那个模型总结，它失败了才用现在的；单独的总结请求按窗口截短，服务说太长时减半重试）；对话里"compacted"那行展开是摘要；`/compact`；上下文溢出后压缩并经 `afterTurn` 重试 | `models@1` | `plugins/compact.ts` |
| `jade/mcp` | MCP 服务的工具、`/mcp`；`/mcp add\|remove` 和 `jade mcp add\|remove` 改配置文件；项目层服务启动前确认（记在 `trust@1`）；工具定义合计超过 `deferTokens` 时延迟加载：工具照常注册，`context.build` 把没加载的定义从请求里拿掉，提示词里只列工具名，`mcp_search` 找到的从下一步起放回（会话的工具表到下一项工作才重挂，所以不能等找到再注册；审批仍按真实的工具名；工具定义在缓存前缀的最前面，每加载一次整段缓存重写，所以要求模型一次找齐；预算按会话自己的模型算） | `trust@1`；可选 `ui@1`、`commands@1`、`prompts@1`、`tools@1`、`cli@1`、`models@1` | `mcp.ts`。插件自带的 MCP 配置（旧的 PluginBundle）没有了 |
| `jade/skills` | `skill` 工具、`/skills`、`/<skill 名>`；`/skills add\|update\|remove` 和 `jade skills …` 从 git、npm 或本地目录安装（下载经核心的 `sources@1`）；每次调用模型前重新查找 skill，会话中途装的马上能用（`skill` 工具因此总是注册、名字不写成 enum，列表变了才改提示词）；工具说明告诉模型用 `jade skills add` 装到 `.jade`；skill 目录经 `approval@1.allowRead` 可直接读；列表超过 `listTokens` 时描述只留第一句、再超只列名字，`skill` 工具的 `query` 按完整描述搜索；`disable-model-invocation: true` 的 skill 不列给模型，`skill` 工具只在用户写的消息里有过 `/<skill 名>` 的请求之后才读入它（从历史里推）；提供 `skills@1`（`add`：插件带自己的 skill，优先级最低，见 [modes-and-skills.md](./modes-and-skills.md) 第 3 节） | 可选 | `skills.ts` |
| `jade/roles` | `roles@1`（`add`、`current`、`state`、`choose`、`subscribe`）、`/role`：界面上叫"模式"，jade 在一个会话里做什么（提示词、工具、skill）；第一条消息之前选，记进日志。自带标准、聊天；创造在 `jade/create`，办公在 `jade/documents` | 可选 `prompts@1`、`skills@1`、`commands@1`、`ui@1` | 新功能（`test/roles.test.ts`），见 [modes-and-skills.md](./modes-and-skills.md) 第 5 节 |
| `jade/create` | 让 jade 给自己写插件：skill `jade-plugin`（流程、接口说明、模板），工具 `try_plugin`（静态检查，再另起一个 `JADE_HOME` 是临时目录、模型是假的 jade 加载它，按步骤调用工具、命令、服务；可以另开 `jade --web` 看界面）和 `install_plugin`（试过之后没改过才能装，除 yolo 外每次问用户）。两个工具在 skill 加载之后才列给模型。源码写在 `$JADE_HOME/workshop`，安装是复制 | `sources@1`；可选 `skills@1`、`approval@1`、`renderers@1`、`ui@1` | 新功能（`test/create.test.ts`；评测 `scripts/bench-create.ts`），见 [modes-and-skills.md](./modes-and-skills.md) 第 4 节 |
| `jade/scratch` | 每个会话一个临时目录（系统临时目录下的 `jade-scratch/<会话 id>`，恢复会话时还是同一个，不主动删除），经 `prompts@1` 告诉模型临时文件放这里，经 `approval@1.allowWrite` 和工作目录同样对待 | 可选 `approval@1`、`prompts@1` | 新功能，参考 Claude Code 的 scratchpad（`test/scratch.test.ts`） |
| `jade/checks` | 改文件后在 `context.project` 里跑项目检查、`/checks`；命令第一次运行前确认（记在 `trust@1`） | `shell@1`（运行检查）、`trust@1`；可选 `ui@1`、`approval@1`、`renderers@1`、`commands@1` | `plugins/checks.ts` |
| `jade/memory`、`jade/undo` | `memory` 工具和 `/memory`；顶层会话每 10 个用户轮次在后台回顾一次（沿用最后一次请求读缓存，只能存、确认、归档；用量记成 `jade/memory/reviewed`），不常用的条目归档出系统提示词；`/undo`（`tool.before`/`tool.after` 记快照）；用户在命令里做的事经 `prompts@1.note` 告诉模型 | 可选 | `memory.ts`、`review.ts`、`tools/checkpoint.ts` |
| `jade/mentions` | 在 `context.project` 里把 `@` 引用的文件附到那条用户消息上；经 `completions@1` 给输入框 `@` 补全的候选（工作目录里的文件，git 仓库里只看版本控制的）；PDF 经 `pdf@1` 读，和 `read_file` 不给 `pages` 时一样 | 可选 `renderers@1`、`completions@1`、`pdf@1` | `mentions.ts`。附上的内容不算 `read_file` 读过 |
| `jade/continue`、`jade/repeats`、`jade/budget` | 截断后续写（`afterTurn`）；重复调用；每轮步数上限（不配置 `maxSteps` 时交互式前端和子 Agent 不限步数，不能提问时默认 200；到了上限能提问时先问要不要再给 `maxSteps` 次，选继续记成 `jade/budget/continued` 事件，否则让模型不用工具做总结） | — | `plugins/turns.ts`、`repeats.ts`、`budget.ts` |
| `jade/suggest` | 一轮正常结束后预测用户的下一条消息，经 `ctx.input.hint` 灰色显示在输入框里，Tab 或 → 接受；下一次请求模型时作废。默认关着（`enabled`），`model` 选 `/model` 保存过的模型或当前服务提供的模型（不用先保存），不设时用会话的模型。`/suggest on|off`、`/suggest model [name]`（不带名字时弹出选择，列出保存过的和服务提供的模型）马上生效，记在 `$JADE_HOME/state/suggest.json`，盖过 `config.json` | `models@1`；可选 `ui@1`、`commands@1` | 旧 jade 的 `examples/plugins/suggest`；提示词、对话的整理和截取（只算用户自己打的字、工具调用只留名字、从最新的往前取 8000 字）、回复的清理（`NONE`、前缀和引号）、第一行完整就停参考 dsh-ghost-prompt（`test/suggest.test.ts`）。服务和密钥不再由插件自己存 |
| `jade/update` | 经核心的 `update@1`：启动时查 npm 上有没有更新的 jade（每天最多一次，缓存在 `$JADE_HOME/update-check.json`），有就在后台升级、下次启动生效；配置 `auto: false` 或 `JADE_AUTO_UPDATE=off` 时只提示，`JADE_UPDATE_CHECK=off` 不查。开发版和不能提问的前端（`-p`）既不提示也不升级 | `update@1`；可选 `ui@1` | `update.ts` 的 `checkForUpdate`（`test/update.test.ts`） |
| `jade/schedule` | 定时任务：五字段 cron（本机时区），存在 `$JADE_HOME/state/schedules.json`，重启后还在。到点时在创建它的目录里正在运行的 jade 上新开一个后台会话来做（`target` 是 `new`，默认），或者接着用建它的那个会话（`session`：关了就在后台恢复，正在跑就排在本轮之后，删掉了就新开一个以后用它）；终端界面总是发给当前会话；没有 jade 开着就等，下次打开时错过的几次只补一次；`jade -p` 不投递。同一台机器开着几个 jade 时，所有读写经一把目录锁，到点的任务只由一个进程认领、只投递一次；上一次还没跑完的不再认领。`/schedule`（list、add、once、pause、resume、rm、run）和模型工具 `schedule_create`、`schedule_list`、`schedule_edit` 共用这份存储；创建和修改的 effect 是 `external`，auto 模式下也要审。提供 `schedule@1`（列出、新建、修改、`preview` 算下几次触发、`message` 取立即运行时发的消息）和浏览器一半 `client.js`（侧栏的定时任务页，经 `plugin/call` 调用 `schedule@1`） | 可选 `commands@1`、`ui@1` | 新功能，参考 dsh 的 `dsh-schedule`（`test/schedule.test.ts`）。（2026-12-29）加了 `target: new` 和预设，见 [modes-and-skills.md](./modes-and-skills.md) 第 2 节 |
| `jade/custom-commands` | `$JADE_HOME/commands/<名字>.md`、`<工作目录>/.jade/commands/<名字>.md` 变成 `/<名字> [参数]`：文件内容作为用户消息发出去，`$ARGUMENTS` 换成参数；启动时登记，内容每次执行时重新读；名字被占用的不登记 | `commands@1`；可选 `ui@1` | 新功能（`test/custom-commands.test.ts`） |
| `jade/hooks` | 配置 `hooks` 里的 shell 命令：`before`（`tool.gate`，退出码非 0 时拒绝，输出作理由）、`after`（`tool.after`，失败时经 `prompts@1.note` 告诉模型）、`turn`（一轮结束后）。配置键没有标 `project`，仓库设不了 | `shell@1`；可选 `ui@1`、`prompts@1` | 新功能（`test/hooks.test.ts`） |
| `jade/steer` | `steer@1`（`push`、`pending`、`take`、`subscribe`），过时。一轮中途的话现在是内核里的用户消息（宪法 4.4，[mid-turn-input.md](./mid-turn-input.md)），前端用 `Session.send` 的 `join`。这个插件只剩：`push` 转给会话的 `send`（`join`），`pending`、`take` 总是空的，`subscribe` 不再触发，留到 jade-api 的下一个主版本；旧日志里以前记下的话（`derived` 的消息下标 → 话，加 `jade/steer/said` 事件）照旧在 `context.project` 里附回原来的位置，`said` 的渲染器声明 `as: "user"`。不再写新的。项目层插件不能用 | 可选 `renderers@1` | 新功能（`test/steer.test.ts`） |
| `jade/withdraw` | `withdraw@1`（`arm`）：用户按 esc 中断一轮时模型还没有回复，这条消息撤回，文字放回输入框，会话 id 不变。`jade/tui` 在中止之前调用 `arm`；插件、退出中止的一轮不撤回。撤回记进 `derived`（消息在内核状态里的下标），另记一条 `jade/withdraw/withdrawn` 事件给前端显示；`context.project`（order -45）把它从投影里去掉。撤回的是末尾模型还没回过的那几条用户消息：开始这一轮的那条，加上这一轮中途说的、中断时从内核收件箱并进来的（宪法 4.4）；模型这一轮已经回复过时只撤回后者（事件的 `turn` 是 false，`/rewind` 据此不从列表里去掉开始这一轮的那条）。只去掉末尾的，前面的下标不变：排在它之前的 `jade/mentions` 的附件随它去掉，排在它之后的 note、`jade/steer`、压缩按去掉之后的下标记，附在它上面的说明落到下一条消息上。最后一条消息撤回了还要请求模型（`/retry`）时这一轮出错。项目层插件不能用 | 可选 `renderers@1` | 新功能（`test/withdraw.test.ts`） |
| `jade/editor` | Ctrl+G（配置 `key` 可换；键被别的插件占了时提示一次，插件照常激活）把输入框里的文字交给编辑器（配置 `editor`，否则 `$VISUAL`、`$EDITOR`），存盘退出后换回输入框；终端编辑器经 `ui@1.suspend` 独占终端 | `keys@1`；可选 `ui@1` | 新功能（`test/tui-frontend.test.ts`） |
| `jade/cost` | 按单价把日志里的用量换算成钱：先用 `models@1.price`（`/model` 里给模型填的），再用配置的（每百万 token，按模型名前缀）；每个回复按它的时间（事件的 `at`）取单价，所以分时段的价格按请求发生的时段算，不同货币分开合计。状态栏一段（`ctx.status`，合计每轮记进 `derived`）、`/cost`；`model.before` 里比较每次请求和上一次的前缀，没沿用时记 `jade/cost/prefix` 事件，`/cost` 据此列出缓存命中率和没命中的原因 | 可选 `commands@1`、`models@1` | 新功能（`test/cost.test.ts`） |

2026-11-10 之后的补充（都在插件里，核心没有改）：

- `jade/fs`：不是合法 UTF-8 的文件（多半是 GBK）只读不改，`read_file` 按 GB18030 解码给模型看，`write_file`、`edit_file` 拒绝，免得把原来的字节写坏。
- `jade/approval`：回答多了"在这个目录里总是允许"（`forever`，记在 `$JADE_HOME/state/approvals.json`，按工作目录；不进日志，2026-12-16 起用到它的判断之前另记一份 `jade/approval/settings`，见下）；终端里多了"拒绝并说明"，说的话作为拒绝的理由交给模型。`allows` 对不是只读的工具只按只读模式判断（yolo 和"总是允许"都不放宽）。
- `jade/task`：`task@1.tool`（2026-11-11 起是 `tools@1.register`，见下）也收不是只读的工具，但只执行 `approval@1.allows` 认定为只读的调用，所以子 Agent 仍然不改任何东西；`jade/shell` 据此给子 Agent 一个不能在后台跑的 `bash`。配置 `model` 让子 Agent 用另一个模型。（2026-11-26 起 auto 模式下规则认不出的命令交给审查判断，见第 9 节 `jade/task` 一行。）
- `jade/undo`：在 git 仓库里，每轮第一次 `bash` 之前把工作区拍进 `$JADE_HOME/shadows/` 里的影子 git 仓库（tree 对象，对象库借用项目的，不做换行转换和 filter），`/undo` 时把之后变了的文件恢复回去；项目自己的 `.git` 不碰。被忽略的文件不在快照里。影子仓库按项目共用、暂存区按会话分（`checkpoints/<会话>/index`，新会话先复制一份项目最近用过的）：原来每个会话一个影子仓库，换行和项目仓库对不上时（Windows 上 autocrlf 检出 LF 仓库）每个新会话的第一张快照都要把整个工作区存一遍，7 万个文件要一分钟多，第一次 `bash` 等着它；现在一个项目只有第一次这样，之后的会话 0.3 秒。共用的仓库只增不减，所以 30 天换一代，旧的一代等用它的会话都被清理后删掉（2026-12-03）。0.5.4 及以前的会话照旧用它自己的影子仓库。
- `jade/shell`：后台命令自己结束时提示用户并告诉模型；`/shells`。（2026-12-28 起，`plugins/shell/wake.ts`）告诉模型用 `session.send`（`join`）：正在跑就并进这一轮，空闲时开始新的一轮，2000 个字符以内的输出直接带上，模型不用轮询。只留 `prompts@1.note`、不开始一轮的情形：用户中断了、出错了、到步数上限停下了，用户没说话时已经连续唤醒 `maxWakes`（默认 10）次，前端不能提问（`-p`、`--serve`），配置 `wake: false`。`jade/budget` 不因这种消息重新计数，`/undo` 把被唤醒的几轮和原来那轮算成一步。前台命令到了时限还在跑时转到后台（`onTimeout`，默认 `background`），已有的输出先给模型，从开始算最多跑 30 分钟；子会话、`-p`、`--serve` 里照旧杀掉（会话马上结束，没有人等它），shell 自己已经退出、只是留下的进程占着输出的也照旧。后台命令在一轮结束之后改的文件不在那一轮的快照里，`/undo` 时提醒（`undo@1.background`）。`/sh <命令>`（`jade/tui` 里 `!<命令>` 是它的简写，2026-11-11）：用户自己执行一条命令，不经过模型和审批，输出显示给用户。会话里已经有对话时，结果作为用户的消息发给模型（命令返回 `{ prompt }`），它接着做；还没有对话、或被 esc 停掉时不开始一轮，只经 `prompts@1.note` 留给模型。运行中边跑边显示输出的末尾几行（`shell@1.run` 的 `onOutput`、`CommandContext.progress`，同日加），esc 停掉；结果收成一行，完整输出折叠起来（`print(text, { details })`，同日加）。时限 10 分钟；命令读不到键盘输入。输入以 `!` 开头时输入框边框变色、上边框右边有一行说明。
- `jade/approval`（2026-11-11）：bash 复合命令的"总是允许"按每条不是只读的命令各记一条规则（原来只认整条原文，换个提交信息又要问）。"总是允许"管到什么（例如 `bash "git commit…"`）只在对话框正文里写一次，选项里只写范围（本会话 / 这个目录）：原来写在选项里，长命令会把两个选项句尾的区别截掉。
- `jade/tools`（2026-11-11）：给嵌套 Agent 的工具原来登记在 `jade/task` 的 `task@1` 里，`fs`、`shell`、`web`、`mcp` 各写一句"向 `task@1` 登记"——提供工具的一方要认识用工具的一方，第三方插件想另起一个 Agent 就得改这四个内置插件。拆成中立的注册表 `tools@1`：提供方只管登记，`jade/task` 和任何第三方插件一样用 `list()` 取。`task@1` 没有了（没有外部插件在用）。登记的内容没变（只读工具，加上由使用方把关的 `bash`）；`bash` 的说明文字仍是按 `jade/task` 的"只放行只读命令"写的。
- `jade/prompts`：`$JADE_HOME` 里没有指令文件时用 `~/.claude/CLAUDE.md`（配置 `claudeInstructions: false` 关掉）。
- `jade/tui`：对话框弹出时用户正在打字，接着打出来的回车和数字不当成回答；审批预览用 PgUp/PgDn 翻看；第一个词里还有 `/` 的输入（路径）当普通消息；`/copy`；Ctrl+J、单独上报的 Shift+Enter 换行。
- `jade/print`：`-c/--continue`（经 `sessions@1`）、`--json`。`jade/compact`：`/compact <要留意的事>`。
- `jade/tui`：用鼠标选中复制时，自动折行出来的续行接回上一行（一行很长的命令复制出来还是一行），列表的缩进、代码块的竖线不带出来。折行时在续行开头放一个看不见的记号（`markdown.ts` 的 `softRow`），显示之前去掉。

几条值得注意的变化：

- `jade/prompts` 不再由宿主"单独构造并拿到全部工具"：它在 `context.build` 里本来就能看到请求里的工具，提示词里提到某个工具的条目只在请求里有这个工具时保留。环境信息里不再写各工具插件的细节（shell 是哪个、有没有 web 工具），那些由工具插件经 `prompts@1` 自己加。
- `jade/fs` 去掉了检查点（撤销以后由 `jade/undo` 提供）。所以恢复的会话里，改已有文件之前要重新读一遍。
- 审批的"总是允许"规则记在日志里（`derived`），恢复会话后仍有效；子会话（`task`、`use_computer`）里选的也加给父会话、一直到主会话，在父会话开子会话的那次调用结束时记进父会话的日志；模式是进程级的，来自配置，`jade/modes` 经 `approval@1` 改；用户选的 ask/auto 记在 `$JADE_HOME/state/mode.json`，下次启动的第一个可交互会话里恢复（比配置优先；plan、yolo 不记，`jade -p` 这类不能问用户的运行不恢复）。auto 模式下，规则判断不了、本来要问用户的调用让模型审一次（`plugins/approval/review.ts`，`test/review.test.ts`）：审查放行或拦下，不问用户；拦下时理由告诉模型，模型用 `ask_user` 问用户，用户同意后重试，审查看到回答就放行。审查认的回答只取 `jade/ask` 记下的 `jade/ask/answered` 事件（来源必须是 `jade/ask` 插件），不解析工具结果的文本：那段文本里的问题是模型写的，可以伪造回答。审查出错、超时、回答看不懂时标为审查失败：能问用户就直接问（说明原因），不能问时拦下，模型可以再试一次；连续拦下 3 次或一个会话累计 20 次时，这一次转回问用户。审查的 60 秒时限从请求真正发出时算起（`models@1.complete` 的 `onWait`、`onSend`），在限速里排队、等重试的时间不算，连等待在内最多 4 分钟；关卡的时限因此是 5 分钟。配置 `reviewModel` 让审查用 `/model` 保存过的另一个模型（它的限速和会话分开）。子 Agent 的审查用主会话的用户请求和回答；带 URL 的只读工具审查放行后，本会话里完全相同的调用不再审查（不按主机记：同一主机上换个路径或查询参数就能把数据带出去）；shell 命令审查放行后，同一条命令在它跑的脚本内容没变时不再审查。审查看得到命令要跑的文件：模型本会话写过的、命令里写出的工作目录（或可写目录）里已有的脚本、npm/pnpm/yarn/bun 跑的 package.json 脚本（连同 pre/post 和脚本里写出的脚本文件）。auto 模式下只读的工具和规则认定为只读的命令读工作目录之外也不问，例外交给审查：凭据和密钥（`.ssh`、`.aws`、`.env*`、`*.pem`、`credentials.json` 这类）、浏览器数据和系统凭据库、`$JADE_HOME`、主目录本身和它的上级、`AppData` 这类整块目录、越界的 glob 和命令里的通配路径。`cd` 到工作目录之外写明的、不敏感的目录（不带变量）也一样（2026-12-17）：之后的只读命令照样放行，改东西的先问。审查的模型调用经 `models@1`，用量经 `reviewed` 事件计入会话。
- 审批（2026-12-16）：模式、`approvals.json` 里这个目录的规则、`allowRead`/`allowWrite` 登记的目录、跑命令的 shell（`shell@1` 的 `executable`）都不在日志里，却决定关卡放不放行；所以关卡每次判断之前，它们和日志里记的上一份不同时，先经 `hook.record` 记一份 `jade/approval/settings`（derived），再判断。auto 模式下写进任何带 `.git` 这一段的路径（给的路径和解开链接后的都看，不分大小写；`.github`、`.gitignore` 不算）都交给审查，不带目录的"总是允许"规则也不覆盖：写 `.git/config`、hooks 等于能让之后的任何 git 命令执行任意程序。"总是允许"的前缀规则：用户批准过的前缀本身照旧不查路径，前缀之后加上的参数里有工作目录之外的路径时不算（按 `cd` 之后的目录算），`rm tmp.txt` 的规则不能顺带删掉 `~/notes`；前缀之后的危险参数也多认了几种：长选项的前缀（`--forc`、`--del`）、连写的短选项里带 `f` 或 `D`（`-fu`）、`git push` 的 `+refspec`（强推）和 `:refspec`（删远端分支）。只读命令里会写文件、执行程序的长选项（git 的 `--output`、`--ext-diff`，`sort --output`、`date --set` 等）按 getopt_long 的规矩连前缀一起认（`--outp=x` 就是 `--output=x`；本身是另一个选项全名的不算，例如 git diff 的 `--text`）。`cd` 之后的相对路径只对 `&&` 之后的命令按新目录算；`||`、`;` 之后两个目录都查（`cd` 可能失败），管道里的 `cd` 不改目录。打开 `.html`、`.htm`、`.xhtml`、`.svg` 给用户看算 `view`：ask、plan、readonly 模式下和只读一样放行，auto 模式下交给审查（页面能跑脚本、往外发数据，可能是模型刚写的）；图片、PDF、md、txt 照旧。跑命令的 shell 不是 bash、sh、zsh、dash、ksh、mksh、ash（例如 pwsh、cmd）时，按 bash 分词看到的参数和它实际收到的对不上（pwsh 里 `a,b` 是两个参数），所以不自动放行任何命令，前缀规则不用，"总是允许"只记整条命令原文。
- 审批（2026-12-16，续）：auto 模式下交给审查、不带目录的"总是允许"规则也不覆盖的写入，除了 `.git`，又加了两类：一是没有 `.git` 这一段的 git 目录：写一个叫 `HEAD` 的文件（不分大小写），或者写进从工作目录往下、有 `HEAD` 文件的目录里（测试用的仓库）。git 把有合法 `HEAD`、`objects`、`refs` 的目录当成裸仓库，`cd` 进去以后跑的 `git diff --no-index`（只读命令，auto 放行）会执行它 `config` 里的 `diff.external`，和写 `.git/config` 一样。二是别的程序自己会执行的文件（按在工作目录里的相对路径看）：`.yarnrc`、`.yarnrc.yml`（`yarn-path`、`yarnPath`、`plugins` 让任何 yarn 命令先执行它指的文件，包括放行的 `yarn list`、`yarn why`、`yarn --version`）；`.vscode/`、`.idea/`（编辑器打开目录就跑的任务、扩展用的解释器路径、文件监视器）；mise 的配置（`mise.toml`、`.mise.toml`、`mise.*.toml`、`.mise/`、`.config/mise/`、`mise/config.toml`：信任按路径记，改了内容不用重新信任，shell 每次提示符都执行它的 `env._.source`、`hooks`）。没加的：`.envrc`（direnv 按内容记 allow，改了就要重新 allow）；`package.json` 的脚本、`Makefile`、`.husky/` 等 git 钩子管理器的配置（只由 `npm run`、`make`、`git commit` 这类本来就要问或审查的命令执行，和模型写的源码、测试一样）；`.gitattributes`、`.gitmodules`（只能引用 git 配置里已有的过滤器、差异程序；`update = !命令` 只认 `.git/config` 里的）；`rust-toolchain.toml`、`.nvmrc`、`go.mod` 的 toolchain（版本检查只会选已装的或官方发布的工具链）。npm、pnpm、yarn 后面只跟 `version` 不再算查版本：那是改包版本的子命令（`yarn version` 会跑 `preversion`、`version` 脚本，提交、打标签）。打开文件给用户看（`start`、`open`、`xdg-open`）时，auto 模式下"读工作目录之外不敏感的路径不问"不再适用：那条规则（2026-11-27）是为了把装好的依赖、别的项目的源码读给模型看，打开是把路径交给系统的默认程序（PDF 阅读器、`//主机/共享` 这样的网络路径），和最初"打开工作目录之外的文件照常先问"的设计一致；读（`cat`）照旧不问。Windows 上的网络路径（UNC：`\\主机\共享`、`//主机/共享`、`\\?\UNC\`、`\\.\UNC\`，以及 `\\?\`、`\\.\` 开头的设备路径；`\\?\D:\` 这种本地盘的写法不算）在工作目录、登记的目录之外时和带 `url` 的读一样算网络请求：读一下就会连那台主机（SMB、DNS），主机名里能带出数据。所以 auto 模式下 `read_file` 这类工具、只读命令的参数和输入重定向读它们都交给审查，"读工作目录之外不问"只管本地路径；判断时也不解析它们的真实路径（`realpath` 本身就会连过去）。映射成盘符的网络驱动器（`Z:`）连的是用户自己映射的固定主机，带不出数据，按本地路径算。
- `ask_user` 的对话框经 `ui@1`，不再由宿主私下传入。
- `jade/task`、`jade/compact` 经 `models@1` 调模型，不再由宿主传 provider。
- 续写、溢出重试经 `session.afterTurn`，不再需要只给内置插件的 `TurnParticipant`。
- 模式管理整个在 `jade/modes`，前端只显示 `modes@1` 给出的状态。计划模式的说明经 `prompts@1` 加段落（`stable: false`），切出计划模式时去掉；"执行这个计划？"由模型调用 `propose_plan` 触发：要执行改动的计划才调用，追问、回答问题、计划本身就是答案（比如健身计划）时不调用，所以不再按"这一轮给出了文字"去猜；用户的选择是工具结果，记在会话日志里。不能问用户时没有这个工具，说明里只让模型给出计划后停下。插件看不到前端排队的输入，所以用户已经在输入框里排了别的消息时也会问——这是第 11 节记的缺口之一。

## 10. uncarved 可能缺的

实现中逐项确认，每项都要过宪法第 1 章第 3 条（三个发行版都需要、内核外做不对）：

| 项 | 现状 | 倾向 |
|---|---|---|
| 会话中途换模型 | `Runtime` 创建时固定 provider | **已解决，不改内核**：`jade/models` 给核心的 `provider@1` 是一个转发的壳。2026-12-15 起每个会话用自己的模型：建会话时取当时的当前模型（子会话取父会话这一轮用的），记成服务 id（类型、地址、密钥的散列，不带密钥）、服务的名字和模型名，`model.before` 里先记进日志（`derived` 的 `jade/models/model`，I-5）再带在请求上，壳按它找 provider；恢复的会话照日志里记的用。在会话里换模型（`/model`、桌面版的选择器）只换这个会话的，同时写进 `.env` 成为新会话的默认，别的会话不变；一轮里第一次请求时定下这一轮的模型，这一轮里换了也不变，下一轮才用新的。会话用的模型删掉了时请求报错、说清楚，不悄悄换成默认的。核心和内核都没改：会话的模型是 `jade/models` 自己的状态。配置建不起 provider 时留着旧的 |
| 无 gate 时默认放行 | 内核规定 | **已解决，不改内核**：jade 核心交给内核一个 `jade/core` 插件，带兜底 gate（第 7 节） |
| 轮次结束后的调度 | 宿主自己在 `send` resolve 后处理 | **已解决，不改内核**：jade 的会话把输入排队，每轮之后执行 `afterTurn` |
| 插件在会话中途被隔离 | 内核插件清单在创建时确定 | **已解决，不改内核**：jade 交给内核的 hook 和工具外面包了一层，插件被隔离后 gate 弃权、transform 不改、observe 不做事，工具返回错误。审批插件被隔离时兜底 gate 生效，所以弃权不会放行写操作 |
| 重名工具、不合法的 hook 让整个会话打不开 | `Runtime` 构造时抛错 | **已解决，不改内核**：jade 在插件加入会话时先检查，只排除这一个插件 |
| 项目层的进程外插件 | 内核的确认（哈希整个目录、检查 import 不出目录）只懂 JS | **暂不支持**：项目层的进程外插件激活失败并说明原因。要支持，得先决定"确认一个 Python 插件"确认的是什么（目录哈希够不够、解释器和它的依赖算不算） |
| 项目层插件的确认 | 内核的 `checkImports`（检查插件不 import 目录外的代码）没有导出；`loadProjectPluginFactory` 要求默认导出内核插件，和 jade 的模块形状不同 | **已解决，内核新增 `importProjectModule`**：确认流程和 `loadProjectPluginFactory` 完全相同（后者改为调用它），但不管模块形状，返回模块和一个可多次使用的 `mark(plugin)`。jade 每个会话用它标记交给内核的插件。安全检查只有内核这一份 |
| 停在等待人工审批的一轮结束不了 | `abort` 只发信号，等待期间没有操作在跑；发新消息被拒绝，逐个拒绝又会再请求一次模型 | **已解决，内核新增 `Runtime.endTurn`**（宪法 4.4，v0.10）：没有在驱动时写入 `turn.ended`（`aborted`）。jade 的会话和 `jade/approval` 已经用上（第 7 节）。子 Agent（`jade/task`）的关卡还是在关卡里面等回答 |
| 一批工具调用里有一个不是 `safe` 的，整批都依次执行 | 内核规定（第六章） | **已解决，修宪**（v0.11）：按模型给出的顺序分段，连续的 `safe` 调用并发，`exclusive` 的单独执行。执行工具只有运行时能做，内核之外改不了 |
| 一轮中途不能再发用户消息 | 内核只在 `idle` 阶段接受消息输入 | **已解决，修宪**（v0.12，2026-12-11）：一轮进行中的用户消息进内核的收件箱，`Session.send` 的 `join`；见 [mid-turn-input.md](./mid-turn-input.md)。当时的做法让模型能不能看到用户的话取决于插件在不在（I-5），"这是用户说的"也由插件声明（I-8）。以下是当时的结论，已作废：**不改内核**：`context.project` 加 `derived` 就能把话附在工具结果后面（`jade/steer`），和 `prompts@1.note` 是同一个办法；内核外能做对，按宪法 1.3 不进内核。代价是日志里这句话是插件记的 `derived` 和 `jade/steer/said`，不是 `input.received` |
| 撤回模型还没回复的消息 | 日志只追加，内核状态里的消息只增不减 | **不改内核**：撤回记进 `derived`，`context.project` 把它从投影里去掉（I-4 允许投影省略），会话 id 不变（`jade/withdraw`）；内核外能做对，按宪法 1.3 不进内核。代价是内核状态（`state.messages`、会话标题）里这条消息还在，只有投影里没有；`/rewind` 的列表按 `jade/withdraw/withdrawn` 事件去掉它，`jade/tui` 不对它提示 `/retry` |

## 11. 实施顺序

每一步都有可验证的结果：

1. **核心：插件系统**。清单、依赖解析、服务裁决、作用域、膜、故障隔离、诊断、救援 CLI。
   验证：单元测试覆盖冲突裁决、缺依赖、事务性激活、过期 ctx、回调归属、定时器异常隔离、连续崩溃自动停用。
2. **核心：会话**。Runtime 的创建、恢复、切换事务，兜底 gate，`afterTurn`。
   验证：用假 provider 的端到端测试；审批插件缺失时写工具被拒绝。
3. **最小可用发行版**：`jade/print`、`jade/models`、`jade/prompts`、`jade/fs`、`jade/shell`、`jade/approval`。
   验证：`jade -p "..."` 能读写文件。已完成：`test/distro.test.ts` 用按脚本回复的用户层模型插件真实运行 `bin/jade.js -p`；也用真实模型在 Node 下跑通了先读后写。
4. **项目层插件的确认**（见第 10 节最后一项）。
   验证：未确认的项目层插件不执行任何代码；确认后内容变化需要重新确认；import 目录外的文件被拒绝。
5. **进程外插件**：协议和桥。
   验证：Python 写的插件提供一个服务，并注册一条命令。已完成：`test/remote.test.ts` 用 Python 插件提供服务、向进程内插件的注册表注册命令（命令执行中再调用宿主的 `ui@1`）、调用进程内插件给的回调、注册工具和 gate；进程退出时插件被隔离、命令被撤销。也在 Node 下用 `jade -p` 跑通了 Python 插件的工具。
6. **TUI 和注册表插件**：`jade/tui`、`jade/commands`、`jade/keys`、`jade/renderers`、`jade/modes`、`jade/sessions`。
   已完成：`test/tui-frontend.test.ts` 用假终端和假模型跑真实的 bundled 插件：输入消息、在审批对话框里批准（预览是 `jade/fs` 的 diff）、看到回复、`/mode`、`/help`、`/exit`、`@` 补全（候选来自 `jade/fs` 的 `listFiles`，发送时由 `jade/mentions` 附上内容）、`--continue`。`test/registries.test.ts` 覆盖注册、撤销、保留键、`/clear`、`/resume`。插件在状态栏显示自己的段落、`ctx.input`（改输入框）已由 `ui@1.session` 提供，见 `test/session-ui.test.ts`。`/model` 已完成（`test/model.test.ts`），`/plugins` 由单独的 `jade/plugins` 提供（`test/plugins.test.ts`）。
7. **其余功能插件**逐个移植。每移植一个，都检查它没有用到第三方拿不到的东西。
   每做一个插件，再问一句：**有没有改到别的内置插件？改的是"给它的服务加方法"，还是"让它认识我"？** 前者是接口在长，记一笔就行。后者说明依赖的方向反了（第三方插件没法让内置插件认识它），记进 [jade-log.md](./jade-log.md) 的"架构挡了路"，把那个接口改成中立的注册表：提供方只管登记，谁要用谁来取（例子：`task@1` → `tools@1`）。
   大部分已完成：web、todo、ask、task、compact、mcp、skills、checks、memory、undo、mentions、continue、repeats、budget，各有测试（`test/<插件>.test.ts`）。期间核心改了两处：会话队列的竞争（上一条 `send` 刚 resolve 就再 `send`，新输入没人处理），兜底关卡只认 `approval@1` 的提供者（见第 7 节）。
   已完成：从 npm、git 和本地目录安装/更新插件（`test/install.test.ts` 覆盖本地目录、git 提交、npm 包、`--link`、`--project`、`--path`、本地改动保护和更新记录）。
   移植中发现的缺口，以后再定：~~子 Agent 的日志不能关联到父会话~~（2026-11-19 解决：子 Agent 是核心开的子会话，见 [live-tools-and-child-sessions.md](./live-tools-and-child-sessions.md)）；~~`session()` 执行期间（包括 `ctx.effect` 里立即执行的部分）调用 `session.send` 会失败，因为 Runtime 在全部插件加入之后才建~~（2026-11-21 解决：排着队等 Runtime 建好再开始，会话没能打开时 reject；`jade/schedule` 改为会话建好就先检查一次）；~~一个进程同时只有一个会话~~（2026-11-25：`SessionManager.start` 开并存的会话，`jade/serve` 用它）；工作目录和项目层插件仍按进程定，所以并存的会话都在同一目录。已经补上的："给模型留一句说明"的接口（`prompts@1.note`，memory、undo 原来各自在 `context.project` 里附说明；`/undo` 的已撤销记录仍存在 `$JADE_HOME/checkpoints`）；`jade/checks` 不再复制 jade/shell 找 shell、杀进程树的代码，改由 `shell@1` 提供。
8. ~~功能对齐后改名为 jade~~：已提前完成（2026-11-05）。旧 jade 归档到 `.archive/jade`（2026-12-11 删除，见提交 `a8e1051`），新实现直接占用 `apps/jade` 和 `jade` 命令；功能对齐前，jade 只是开发中的版本。

## 附录 A：参考调研摘要

**pi**：

- 扩展是 `export default (pi) => {...}`，用 `pi.on` 订阅四十多种事件，`registerTool/Command/Shortcut/Renderer`。
- 处理器组合有明确的表：通知、原地修改、链式变换、关卡（先拒绝者胜）、最后者胜。
- 出错时处理器 try/catch 后继续，`tool_call` 出错按拒绝处理；工厂函数的注册是事务性的。
- 问题：
  - 最大的一类是过期 ctx 和换会话时的竞争（#10599、#8680、#8988、#6101）；
  - `sendUserMessage("/cmd")` 不执行命令、缺"停下来之后再做"的调度；
  - 模块双份导致单例错乱；
  - 工具、压缩、提示词、界面仍是几千行宿主代码（`interactive-mode.ts` 7254 行）；
  - 没有进程外扩展。

**dsh / cordis**：

- 没有内核包，cordis 的 Fiber + `inject` 驱动激活：服务出现就激活、消失就卸载、换掉就重跑 `apply`。
- 所有注册都是 effect，卸载时逆序撤销，这一点值得照搬。
- 问题见 5.1。另外：
  - 配置补丁可以执行 `!!js`；
  - 同名服务第二个提供者直接抛错；
  - 插件拿到完整的 Node 能力，没有资源和时间预算。
