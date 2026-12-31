<h1 align="center"><img src="https://cdn.jsdelivr.net/npm/@uncarved/jade/assets/logo.svg" alt="" width="36" align="absmiddle"> jade</h1>

<p align="center">一个跑在终端里的编程 Agent：核心小而稳定，<b>一切功能都是插件</b>。</p>

---

jade 能读写文件、运行命令、搜索网页、管理会话，并且可以中断、恢复、重放。它基于 [uncarved](https://github.com/MochiNek0/uncarved) 内核，和别的 coding agent 的根本区别在于：shell、文件、审批、提示词、界面、模型路由，没有一个住在宿主里，全是普通插件。坏一个插件只伤到它自己，进程不退出；想换掉任何一项能力，装个插件就行。

- **插件化**：自带的功能和第三方插件走同一套加载流程
- **会话可恢复**：每个会话是一条只追加的事件日志，退出后接着跑
- **默认安全**：改动前先问你；审批插件坏了是"什么都改不了"，不是"什么都放行"
- **无头多会话**：`jade --serve` 一个进程跑多个会话，每多一个会话约 2 MB（[测量](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/docs/benchmarks.md)）

## 安装

需要 Node.js ≥ 22.18 或 Bun ≥ 1.4.4。

```sh
npm install -g @uncarved/jade
# 或
bun add -g @uncarved/jade
```

## 配置模型

在 jade 里用 `/model` 配置，或者把 [.env.example](https://github.com/MochiNek0/uncarved/blob/main/.env.example) 复制到 `~/.jade/.env` 后填写（jade 启动时导入到 `models.json` 和 `.credentials.json`，然后从 `.env` 里去掉）。三家任选其一：

| 服务 | 环境变量 |
|---|---|
| Claude | `ANTHROPIC_API_KEY`<br>`ANTHROPIC_MODEL`（默认 `claude-opus-5-5`） |
| OpenAI Responses | `OPENAI_API_KEY`<br>`OPENAI_BASE_URL`<br>`OPENAI_MODEL` |
| 兼容 `/chat/completions` | `OPENAI_COMPAT_BASE_URL`<br>`OPENAI_COMPAT_API_KEY`<br>`OPENAI_COMPAT_MODEL` |

用 `JADE_PROVIDER` 指定走哪一家（`anthropic` / `openai` / `openai-compat`），不设时按上面顺序自动选。

## 用法

```sh
# 交互
jade                          # 启动终端界面
jade -c                       # 继续最近一次会话
jade --resume <id>            # 恢复指定会话

# 非交互
jade -p "把 README 翻成英文"
cat err.log | jade -p - "解释这个错误"
jade -p -c "接着做"
jade -p --json "..."

# 其他
jade --serve                  # 无头常驻，JSON 行协议
jade --web                    # 在浏览器里打开桌面版的界面（开发中）
jade --safe                   # 只加载自带插件
jade -v                       # 打印版本
```

- `-p`：把消息发给模型，打印结果后退出。
- `-p -`：把 stdin 接在消息后面；不写 `-` 时，有消息就不读 stdin。
- `-p -c`：接着这个目录里最近一次会话。
- `--json`：结束时在 stdout 输出一个 JSON，含 `session`、`result`（最后的回复）、`reason`、`usage`。
- `--serve`：stdin/stdout 一行一个 JSON，一个进程同时跑多个会话、多轮对话，协议见 `jade --serve --help`。
- `--web`：在 127.0.0.1 上提供桌面版的界面并用浏览器打开，地址带一次性令牌；每个打开的文件夹起一个 `jade --desktop`。右栏里有文件、终端和 HTML 预览（HTML 预览只在这台电脑上能用）。要在手机或另一台电脑上用，见“设置 → 远程”：同一个局域网里直接连，或者经 Tailscale，设备都要先配对。

### 斜杠命令

`/clear` `/resume` `/rename` `/rewind` `/retry` `/mode` `/role` `/model` `/plugins` `/mcp` `/skills` `/memory` `/undo` `/search` `/compact` `/schedule` `/suggest` `/checks` `/copy` `/sh` `/shells` `/computer` `/cost` `/tasks` `/help` `/exit`

终端里全部列出；网页和桌面版里，已经有按钮或设置页的命令（例如 `/model`、`/role`、`/plugins`）不在 `/` 列表里，打出来照样能用。

- `/plugins`：插件的状态；`/plugins add|update|remove|enable|disable …` 安装和管理插件，重启后生效。
- `/copy`：把最后一条回复的原文放进剪贴板，没有折行和排版符号；`/copy code` 只要其中最后一个代码块。
- `/undo`：撤销上一轮改过的文件；在 git 仓库里，这一轮 shell 命令改动、新建、删除的文件也一起恢复（被 `.gitignore` 忽略的除外）。
- `/rewind`：回到你某条消息之前，在会话的副本里接着来；文件不跟着变，要恢复文件先在原会话里 `/undo`。
- `/sh <命令>`（简写 `!<命令>`）：自己跑一条 shell 命令，agent 接着拿它的输出干活。
- `/compact 要留意的事`：压缩历史时让总结特别留意后面写的内容。
- `/shells`：列出 agent 启动的后台命令，`/shells kill <编号>` 停掉一个；后台命令自己结束时会提示。
- 自定义命令：把提示词写进 `$JADE_HOME/commands/<名字>.md`（或仓库里的 `.jade/commands/`），之后用 `/<名字> [参数]` 发送；正文里的 `$ARGUMENTS` 换成参数。

### 按键

| 按键 | 作用 |
|---|---|
| Enter | 发送 |
| Ctrl+J、Alt+Enter、行尾 `\` 再回车 | 换行（Windows Terminal 里 Ctrl+Enter 也行；终端单独上报 Shift+Enter 时它也换行） |
| Ctrl+G | 用编辑器写这条消息，存盘退出后回到输入框 |
| Shift+Tab | 切换权限模式 |
| Ctrl+T（或 `/tasks`、点状态栏） | 列出子 Agent 和后台命令 |
| ↑ 或连按两次 Esc | 取回还没送到的话 |
| 2 秒内连按两次 Ctrl+C | 直接退出，不经过任何插件 |

Ctrl+G 用的编辑器依次取 `$VISUAL`、`$EDITOR`，或配置 `{"jade/editor": {"editor": "code --wait"}}`。

agent 工作的时候可以接着打字（也能带图片）：发出去的话并进这一轮，跟在下一批工具结果后面交给模型，不用等这一轮结束；模型正在写最后一条回复时说的，它写完会接着回你，还算同一轮。这一轮被中断或出错时，话留在会话里，不会自动开始下一轮。

## 模式

一个新会话可以选 jade 在里面做什么：输入框上方的菜单（网页和桌面版），或者 `/role`。发出第一条消息之后不能换。

- **标准：** 在文件夹里做事，写代码、改文件、跑命令
- **聊天：** 聊天、查资料，不碰文件和命令
- **创造：** 给 jade 自己加功能，它写成插件、试过再问你装不装
- **办公：** 写和改 Word、Excel、PowerPoint 文件

操作这台电脑上的程序和网页不用换模式：`/computer on` 之后，标准模式里直接说。

## 权限

jade 默认在改动前问你。用 Shift+Tab 或 `/mode` 切换模式，`ask` / `auto` 会记到 `$JADE_HOME/mode.json`：

| 模式 | 行为 |
|---|---|
| `ask`（默认） | 改动前询问 |
| `auto` | 不询问，规则判断不了的让模型审 |
| `plan` | 不改任何东西，只给出计划 |
| `yolo` | 从不询问 |

`auto` 模式下：

- 工作目录内的改动和无害命令直接放行，读工作目录之外的文件也直接放行（凭据、密钥、浏览器数据、`$JADE_HOME` 和整个主目录除外）。
- 规则判断不了的让模型审，有风险的拦下并告诉 agent；agent 用 ask_user 问你，你同意后它重试就能通过。
- 连续拦下 3 次（或一个会话累计 20 次）、或者审查超时出错时，那一次直接问你。
- 审查放行过的命令，在它跑的脚本没改之前不再审查。

审批对话框里除了"允许一次"和"本会话里总是允许"，还可以选"在这个目录里总是允许"：规则记在 `$JADE_HOME/state/approvals.json`（按工作目录），删掉对应条目就恢复询问。也可以选"拒绝并说明"，写一句话告诉 agent 该怎么做。预览放不下时用 PgUp/PgDn 翻看。

安全性靠三条：

- **拒绝优先**：任何一个插件的拒绝都不能被推翻。
- **兜底关卡**：审批插件不在场时，核心拒绝所有写操作，而不是放行。
- **层级**：项目层插件换不掉你的审批、模型配置和前端。

### 无头模式下的审批

`jade --serve` 和 `jade -p` 没人能回答审批，要问的调用一律拒绝。默认的 `ask` 模式下连工作目录里的 `write_file` 也会被拒绝，只能读。要让它改文件，在 `$JADE_HOME/config.json` 里设模式，例如：

```json
{ "jade/approval": { "mode": "auto" } }
```

## 会话与恢复

每个会话是一条只追加的事件日志，内核状态完全由日志重建。进程退出后会话仍在，`jade -c` 或 `jade --resume <id>` 接着跑。网页和桌面版的侧栏里可以搜索以前会话的内容。崩溃恢复时，未完成的幂等工具会重跑，其余中断的工具交给你或插件决定，内核不自动重试。

## 插件

几个代表：

| 插件 | 能力 |
|---|---|
| `jade/tui`、`jade/print`、`jade/serve`、`jade/desktop`、`jade/webui` | 终端界面、`-p`、`--serve`、桌面版的前端（`--desktop`）、浏览器里的界面（`--web`），后两个开发中 |
| `jade/fs`、`jade/shell`、`jade/web` | 文件、命令、网页搜索 |
| `jade/office` | 让 `read_file` 和 `@` 引用能读 Word、Excel、PowerPoint 文件（docx、xlsx、pptx） |
| `jade/documents` | 新建、修改 Word、Excel、PowerPoint 文件（`office-files` skill、办公模式）；看页面的样子（模型用 `render_office`，你在右栏里看，PDF 也能看），转成 PDF、把旧格式存成新格式（`convert_office`）。看页面和转换要有 Microsoft Office、WPS（Windows）或 LibreOffice，都没有时在 Windows 上可以让 jade 下载 LibreOffice |
| `jade/models` | 模型路由、`/model` |
| `jade/approval` | 权限审批与审查 |
| `jade/task` | 子 Agent |
| `jade/mcp`、`jade/skills` | MCP 服务、技能 |
| `jade/memory` | 长期记忆，后台回顾与归档 |
| `jade/computer`（Beta） | 看屏幕、用键鼠操作电脑 |

```sh
jade plugins list                 # 状态、来源、服务冲突
jade plugins add <来源>            # 本地目录、npm 包或 git 仓库
jade plugins update               # 更新装过的插件
jade plugins remove <id>
jade skills add <来源>
jade mcp add <名字> -- <命令> [参数…]
```

插件也可以在网页和桌面版的“设置 → 插件”里安装、更新、停用和删除。

完整的插件清单和安装选项见 [docs/plugins.md](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/docs/plugins.md)，怎么写插件见 [docs/plugin-dev.md](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/docs/plugin-dev.md)。

## 文档

- [插件](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/docs/plugins.md)：自带插件、管理插件、安装 skill 和 MCP
- [写插件](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/docs/plugin-dev.md)：从零写一个 TypeScript 或 Python 插件，装上、试、发布
- [配置](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/docs/configuration.md)：环境变量、插件配置、目录布局
- [内存占用与启动时间](https://github.com/MochiNek0/uncarved/blob/main/apps/jade/docs/benchmarks.md)：和其他 coding agent 的对比
- [设计](https://github.com/MochiNek0/uncarved/blob/main/docs/design/jade.md)：设计原则与分层
- [内核宪法](https://github.com/MochiNek0/uncarved/blob/main/CONSTITUTION.md)：内核的约束

## 开发

jade 是 uncarved 仓库的一部分，在 monorepo 里开发：

```sh
git clone https://github.com/MochiNek0/uncarved.git
cd uncarved
bun install
bun test              # 全部测试；只测 jade：bun test apps/jade
bun run typecheck
bun run build
```

在仓库里直接运行源码：`bun apps/jade/src/main.ts`。

## 许可证

[MIT](https://github.com/MochiNek0/uncarved/blob/main/LICENSE)
