# 插件

[← 回到 README](../README.md)

jade 自带的功能全是 `apps/jade/plugins/` 下的普通插件，和第三方插件走同一套加载流程。

## 自带插件

| 插件 | 提供的能力 |
|---|---|
| `jade/tui`、`jade/print`、`jade/serve` | 终端界面、`-p` 非交互模式、`--serve` 无头多会话模式 |
| `jade/fs`、`jade/shell` | 文件读写、运行命令（`shell@1` 供其他插件调用） |
| `jade/web` | `web_fetch`、`web_search`、`/search` |
| `jade/models` | 模型路由、`/model`（按服务分组列出模型，回车切换；新加的模型加好后直接进它的设置菜单；设置、单价、服务名在 Manage models 里）、`provider@1` |
| `jade/approval` | 权限审批、模式、审查 |
| `jade/modes` | 模式切换、计划模式 |
| `jade/compact` | 上下文压缩（总结沿用主对话的提示缓存）、溢出后自动重试 |
| `jade/task` | 子 Agent（核心开的子会话） |
| `jade/mcp` | MCP 服务工具 |
| `jade/skills` | 技能目录 |
| `jade/memory` | 长期记忆（用户层、项目层两份）；顶层会话每 10 条消息在后台回顾一次：记下值得记的、确认还在用的、把不再出现的归档（不进系统提示词，仍能搜到，`/memory` 里可以恢复） |
| `jade/schedule` | 定时任务（cron，重启后仍生效） |
| `jade/screenshot` | 无头浏览器截图交给模型看 |
| `jade/custom-commands` | 把 Markdown 文件变成斜杠命令 |
| `jade/hooks` | 在配置里写 shell 命令，工具调用前后、一轮结束时运行 |
| `jade/cost` | 按单价把 token 用量换算成钱（`/model` 里给模型填的，可以分时段、美元或人民币；或者配置里的），`/cost`；`/cost` 还列出提示缓存的命中率、Jade 改变请求前缀的次数（压缩、系统提示词……）和前缀没变却没命中的次数 |
| `jade/steer` | agent 工作时说的话在下一次请求模型时就交给它 |
| `jade/withdraw` | 按 esc 时模型还没回复的消息撤回、放回输入框，会话不换 |
| `jade/editor` | Ctrl+G 用 `$EDITOR` 编辑输入 |
| `jade/computer`（Beta） | 模型看屏幕、用键鼠操作电脑：主会话通过 `use_computer` 把屏幕上的事交给只带 `computer` 工具的子会话。默认关闭，`/computer on` 打开（下一个会话生效）；每个动作照常审批。Windows 上它不往 jade 所在的窗口（终端、编辑器）打字、按键或点击。主要在 Windows 上测过，macOS、Linux 的驱动只在 CI 上跑过 |

完整清单见 [docs/design/jade.md](../../../docs/design/jade.md) 第 9 节。

## 管理插件

```sh
jade plugins list                                   # 查看每个插件的状态、来源、服务冲突
jade plugins add <来源> [--project] [--link] [--path <子目录>] [--force]
jade plugins update [id…]
jade plugins remove <id>
jade plugins enable <id>    # 恢复被自动停用的插件
jade plugins disable <id>
```

`<来源>` 支持：本地目录、npm 包（`name@版本`、`@scope/name`、`npm:<spec>`、`.tgz`）、git 仓库（`https://…`、`git@…`、`github:user/repo`、`user/repo`，可带 `#分支/tag/提交`）。`--project` 装进仓库的 `.jade/plugins`（随代码分发，首次加载需确认）；`--link` 把本地目录链接进来，开发插件用。

安装不执行插件代码（npm 依赖用 `--ignore-scripts`），失败不会留下装了一半的插件。连续 3 次启动都在激活阶段失败的插件会被自动停用。

## 安装 skill 和 MCP 服务

```sh
jade skills add <来源> [--path <子目录>] [--project] [--force]   # 来源的写法同上
jade skills update [名字…] [--project] [--force]
jade skills remove <名字> [--project]
jade skills                                                      # 列出找到的 skill

jade mcp add <名字> [--env KEY=VALUE]… [--project] [--force] [--] <命令> [参数…]
jade mcp add <名字> --url <地址> [--header "Name: value"]… [--project] [--force]
jade mcp remove <名字> [--project]
```

不加 `--project` 装到 `$JADE_HOME`（`$JADE_HOME/skills/<名字>`、`$JADE_HOME/mcp.json`），加了装到当前工作目录（`.jade/skills/<名字>`、`.jade/mcp.json`）。一个仓库里有多个 skill 时（例如 `anthropics/skills`），不加 `--path` 会列出它们，用 `--path skills/pdf` 选一个。`jade skills update` 不覆盖装好后手动改过的 skill，除非加 `--force`。新装的 skill 马上生效，运行中的 jade 从下一步起就能用，不用 `/clear` 或重启；会话里同样可以用 `/skills add …`、`/mcp add …`；`/mcp add` 加的服务马上生效，`jade mcp add` 加的重启 jade 后生效，项目层的服务第一次启动前仍然要你确认。

这两条命令由 `jade/skills`、`jade/mcp` 插件经核心的 `cli@1` 注册，核心并不认识 skill 和 MCP。

## 写一个插件

进程内插件是一个声明 `provides` / `requires` 的模块：

```jsonc
// plugin.json
{
  "id": "my/notes",
  "version": "0.1.0",
  "api": "^1",
  "entry": "./index.ts",
  "provides": ["notes@1"],
  "requires": ["ui@1"]
}
```

```ts
import { definePlugin } from "@uncarved/jade-api";

export default definePlugin({
  process(ctx) {
    const ui = ctx.require("ui@1");
    ctx.provide("notes@1", { list, add });          // 提供服务
  },
  session(ctx) {
    ctx.kernel.tool({ name: "note_add", /* … */ }); // 注册工具、hook
  },
});
```

进程外插件用同一个 API，清单里把 `entry` 换成 `"runtime": { "command": "python", "args": ["main.py"] }`，走 JSON-RPC 2.0。Python SDK 在 [sdk/python/jade_plugin.py](../sdk/python/jade_plugin.py)，单文件、只用标准库：

```python
from jade_plugin import Plugin

plugin = Plugin("my/greeter")

@plugin.process
def process(ctx):
    ctx.provide("greeter@1", Greeter())

@plugin.session
def session(ctx):
    ctx.tool("shout", "Upper-cases text", {"type": "object"},
             effect="read", execute=shout)

plugin.run()
```

插件之间只通过声明过的**服务**协作（`commands@1`、`ui@1`、`provider@1`……），核心不设专门的贡献点。一个服务名同一时间只有一个提供者；依赖在启动时静态算好，运行期间不变。每次跨插件调用都经过核心的"膜"：归属、超时、取消、错误隔离——插件代码出错只隔离它自己，不拖累依赖它的插件。
