# 写插件

> 也可以直接让 jade 写：在会话里说想要什么功能，或者用 `/jade-plugin <要做的事>`。它写在 `$JADE_HOME/workshop/<名字>`，试运行通过后问你要不要安装。

[← 回到 README](../README.md) · [插件（使用）](plugins.md)

jade 自带的功能全是插件，第三方插件和它们走同一套加载流程，能做的事一样多。这一页从零写两个能跑的插件：一个 TypeScript 的（一个工具 + 一条斜杠命令 + 一个配置项），一个 Python 的（一个工具）。

## 一个插件长什么样

一个目录，里面一个 `plugin.json`（清单）加代码。清单不执行代码就能读到插件的一切：它是谁、提供和需要哪些服务、有哪些配置项。

```jsonc
// my-clock/plugin.json
{
  "id": "my/clock",              // 唯一 id，习惯写成 "作者/名字"
  "version": "0.1.0",
  "api": "^2",                   // 兼容的插件 API 主版本，只接受 ^ 范围
  "entry": "./index.ts",         // 进程内插件的入口；进程外插件写 runtime，二选一
  "requires": ["commands@1"],    // 必需的服务：缺任何一项插件就不激活
  "config": {
    "timeZone": { "description": "IANA time zone, e.g. Asia/Shanghai; default: the system's" }
  }
}
```

其他字段：`provides`（本插件提供的服务，如 `"notes@1"`）、`exposes`（浏览器一侧经 `plugin/call` 能调用的方法，按服务列出，如 `{ "notes@1": ["list"] }`；服务必须在 `provides` 里，没列出的方法一律拒绝）、`client`（浏览器里的 ES 模块，见下）、`optional`（可选的服务，缺了照样激活）、`replaces`（代替另一个插件，例如换掉自带的 `jade/fs`）。全部字段见 [`Manifest`](https://github.com/MochiNek0/uncarved/blob/main/packages/jade-api/src/index.ts)。

## TypeScript 插件

```ts
// my-clock/index.ts
import { definePlugin } from "@uncarved/jade-api";
import type { Commands } from "@uncarved/jade/plugins/commands/types";

const now = (timeZone?: string) => new Date().toLocaleString("sv-SE", { timeZone });

export default definePlugin({
  // 进程级：jade 启动时调用一次。只提供服务、向别的插件的注册表注册东西
  process(ctx) {
    const tz = ctx.config.timeZone as string | undefined;
    ctx.require<Commands>("commands@1").register({
      name: "time",
      description: "show the current time",
      instant: true, // 不碰会话，模型工作时也立即执行
      run: () => now(tz), // 返回字符串：显示给用户；返回 { prompt }：作为用户消息发给模型
    });
  },
  // 会话级：每个会话调用一次，注册工具和 hook；换会话、退出时它注册的东西自动撤销
  session(ctx) {
    const tz = ctx.config.timeZone as string | undefined;
    ctx.kernel.tool({
      name: "current_time",
      description: "Returns the current local date and time.",
      inputSchema: { type: "object", properties: {} },
      effect: "read",        // read / write / external：审批按它判断要不要问用户
      concurrency: "safe",   // safe 可以和别的工具同时跑；exclusive 独占
      idempotent: false,
      async execute(input, toolCtx) {
        return { content: now(tz) }; // 出错时返回 { content, isError: true }
      },
    });
  },
});
```

```jsonc
// my-clock/package.json
{
  "name": "jade-plugin-clock",
  "version": "0.1.0",
  "type": "module",
  "dependencies": { "@uncarved/jade-api": "^2" }
}
```

- `@uncarved/jade-api` 主要是类型和 `definePlugin`（原样返回传给它的对象，只为了让编辑器知道 `ctx` 的类型），另有几个小工具（主入口的 `plainText`、`errorText`，子路径 `/rpc`、`/web`；旧子路径 `/services`、`/frontend`、`/diff`、`/usage` 已在 2.0 移除），都不依赖 jade 本身。要写进 `dependencies`，不能写进 `devDependencies`：`jade plugins add` 装依赖时不装开发依赖。
- 别的插件提供的服务（`commands@1`、`prompts@1`、`approval@1`……）的类型在 `@uncarved/jade/plugins/<插件名>/types`（例如 `@uncarved/jade/plugins/commands/types`）。`ctx.require` 取 `requires` 里的服务，`ctx.service` 取 `optional` 里的，没有提供者时返回 `undefined`。
- 若插件还提供浏览器界面（`manifest.client`），请把前端入口打成单文件 ESM 并使用 `@uncarved/jade-api/web` 的插槽类型；`ctx.call(service, method, args)` 能调用的服务方法要在 `plugin.json` 的 `exposes` 里列出来。只登记设置页、侧栏页的插件可以声明 `clientPages`，让 `client.js` 等打开那一页再加载；在输入框、状态栏、概览页、会话视图、右栏这些首屏插槽里登记东西的插件不要声明它，否则控件要等打开那一页才出现。
- 不要 import `@uncarved/jade` 的运行时模块（仅限 `import type` 引入 `@uncarved/jade/plugins/*/types`）：加载运行时会引入第二份宿主。运行时要用的东西都从 `ctx` 拿。
- 入口可以直接是 `.ts`，Node 22.18+ 和 Bun 都能加载，不用编译。在 Node 上只能用不需要转换就能去掉类型的语法（不能用 `enum`、`namespace`、参数属性），只导入类型时要写成 `import type`。
- jade 抛给插件的错误（`PluginError`、`StaleContext`、`ServiceUnavailable`）按 `error.name` 判断，不要用 `instanceof`。

### `ctx` 上有什么

两种 `ctx` 都有：`config`（本插件的配置）、`secrets`（本插件自己的密钥，`get` / `set`）、`cwd`、`home`（`$JADE_HOME`）、`signal`（作用域关闭时中止）、`require` / `service`、`effect`（启动后台资源，返回的清理函数在作用域关闭时执行）、`report`（告诉用户一个问题）。

只在 `process` 里有：`provide(service, impl)`，提供 `provides` 里声明的服务。

只在 `session` 里有：

| | |
|---|---|
| `ctx.kernel.tool(tool)` | 注册工具，返回撤销函数；`session()` 返回之后注册的从下一轮起生效 |
| `ctx.kernel.hook(spec)` | 内核 hook（工具调用前后、请求模型前……）；只能在 `session()` 执行期间注册 |
| `ctx.session` | `send`（发起一轮）、`abort`、`afterTurn`、`state`、`subscribe`、`spawn`（开子会话）、`endReply`（提前结束正在写的回复）等 |
| `ctx.status` / `ctx.panel` / `ctx.input` | 状态栏上的一段、输入框上方的一块、输入框草稿；前端没有这个位置时是 `undefined` |

每个字段的说明见 [`packages/jade-api/src/index.ts`](https://github.com/MochiNek0/uncarved/blob/main/packages/jade-api/src/index.ts) 里的注释。不要在工具或 hook 里 `await ctx.session.send(...)`：它要等当前这一轮结束，而当前这一轮在等你。

写进会话日志的数据（工具结果的 `meta`、自己发的事件……）只能是普通数据：对象、数组、字符串、数字、布尔和 `null`。`Buffer`、`Map`、`Date` 这些从 `uncarved` 0.2.3（jade 0.13.0）起直接报错；以前写得进去，但恢复会话后就不是原来的样子了。先转成字符串或普通对象再写。

### 命令和界面

命令能做的事在网页和桌面版里也有界面时，不用在那里的 `/` 列表里再列一遍（终端里照常列，打出来也照样能用）：

- 界面是自己插件的：在 `web.page`、`web.composer`、`web.status` 里写 `commands: ["my-command"]`。
- 设置项登记在 `settings@1`、显示在"插件"页上的：注册命令时写 `page: "plugins"`。

## Python 插件（进程外）

进程外插件跑在独立进程里，经 stdin/stdout 走 JSON-RPC 2.0，可以用任何语言写。jade 自带 Python SDK（[`sdk/python/jade_plugin.py`](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/sdk/python/jade_plugin.py)，单文件、只用标准库），启动插件时把它加进 `PYTHONPATH`，直接 import 就行。

```jsonc
// my-shout/plugin.json
{
  "id": "my/shout",
  "version": "0.1.0",
  "api": "^2",
  "runtime": { "command": "python", "args": ["main.py"] }
}
```

```python
# my-shout/main.py
import sys
from jade_plugin import Plugin

plugin = Plugin("my/shout")


def shout(input, ctx):
    print("shout called", file=sys.stderr)  # 日志写 stderr
    return input["text"].upper()            # 返回文字，或 {"content": ..., "isError": True}


@plugin.session
def session(ctx):
    ctx.tool(
        "shout",
        "Upper-cases the given text.",
        {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
        effect="read",
        execute=shout,
    )


plugin.run()
```

- **stdout 只用来传协议消息。** 往 stdout `print` 任何别的东西，jade 都会结束插件进程。日志写 stderr，jade 会把它作为警告显示给用户。
- `@plugin.process` 里用 `ctx.provide(name, obj)` 提供服务（对象的公开方法都能被其他插件调用），用 `ctx.service(name)` 调别的插件的服务。
- 每个请求在自己的线程里处理，处理函数可能被同时调用。长时间的工具可以用 `jade_plugin.cancelled()` 检查用户是否中止了。
- Windows 上不经过 shell 启动，`npx`、`npm` 这类 `.cmd` 包装命令起不来，`command` 直接写解释器（`python`、`node`）。

## 装上、试、改

```sh
cd my-clock && npm install            # --link 不替你装依赖
jade plugins add ./my-clock --link    # 链接进 $JADE_HOME/plugins，改了代码不用重新装
jade plugins list                     # 看到 my/clock … active
jade -p "现在几点？"                  # 模型会调用 current_time
```

- 改了代码要重启 jade 才生效。
- 斜杠命令只在终端界面（直接运行 `jade`）里能用；`jade -p "/time"` 会把 `/time` 当普通消息发给模型。
- 配置项写在 `$JADE_HOME/config.json` 里插件 id 下面：`{ "my/clock": { "timeZone": "UTC" } }`。清单里给键标上 `"project": true`，仓库里的 `.jade/config.json` 也能设它。
- 激活时抛错只隔离这个插件，jade 照常启动。连续 3 次启动都激活失败的插件会被自动停用，修好后用 `jade plugins enable <id>` 恢复。

## 发布

把插件目录推到 git 仓库或发到 npm，别人就能用 `jade plugins add <来源>` 安装（写法见[管理插件](plugins.md#管理插件)）。安装时 jade 会装 `dependencies`（加 `--ignore-scripts`），不执行插件代码。

用 `--project` 装进仓库 `.jade/plugins` 的插件属于项目层，来自代码仓库，所以受限：第一次加载前要用户确认；不能用 `ctx.session.send`、`abort`、`spawn`；不能代替用户层或自带插件提供的服务。

## 插件之间怎么协作

插件之间只通过声明过的**服务**协作（`commands@1`、`ui@1`、`provider@1`……），核心不设专门的贡献点。一个服务名同一时间只有一个提供者；依赖在启动时静态算好，运行期间不变。每次跨插件调用都经过核心的"膜"：归属、超时、取消、错误隔离。插件代码出错只隔离它自己，不拖累依赖它的插件。

自带插件提供的服务和它们的用法，见设计文档的[第 9 节](https://github.com/MochiNek0/uncarved/blob/main/docs/design/jade.md#9-现有功能的去向)；读一个做类似事情的自带插件（[`apps/jade/plugins/`](https://github.com/MochiNek0/uncarved/tree/main/apps/jade/plugins)）通常是最快的入门方式，例如 [`scratch`](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/plugins/scratch/index.ts) 只有几十行。

自带插件提供的服务的类型从 `@uncarved/jade/plugins/<name>/types` 取（只有类型，`import type`）：

```ts
import type { Commands } from "@uncarved/jade/plugins/commands/types";
```

### 带上 skill

插件可以带教模型怎么做事的 skill：放在插件目录的 `skills/<名字>/SKILL.md`，在 `plugin.json` 的 `optional` 里写上 `skills@1`，然后登记这个目录：

```ts
import { fileURLToPath } from "node:url";
import type { Skills } from "@uncarved/jade/plugins/skills/types";

process(ctx) {
  ctx.service<Skills>("skills@1")?.add(fileURLToPath(new URL("./skills", import.meta.url)));
}
```

它和用户装的 skill 一样列给模型、一样用 `/<名字>` 调用，读它目录里的文件不用问。用户或项目里同名的 skill 覆盖它；插件停用，它的 skill 一起消失。项目层插件只能登记仓库里的目录，它的 skill 标为不可信。

### 代替一个自带插件

用 `replaces` 换掉一个自带插件时，你的插件要提供同样的服务，而且遵守同样的约定。每个服务都有一份约定检查，自带的提供者也用它测：核心定义的约定在 `@uncarved/jade/contracts/<name>`（`ui`、`frontend`、`provider`），插件的约定在 `@uncarved/jade/plugins/<name>/contract`。检查是一个普通的异步函数，参数是服务的句柄，违反约定时抛 `AssertionError`，用什么测试框架都行。例如代替 `jade/commands` 时：

```ts
import checkCommands from "@uncarved/jade/plugins/commands/contract";

await checkCommands(myCommandsService);
```

检查不联网，但会注册、撤销一些东西（以 `contract-check` 开头），有的还会改设置再改回去（例如审批模式）：在一个临时的 `JADE_HOME` 里跑。
