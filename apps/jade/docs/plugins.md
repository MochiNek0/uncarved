# 插件

[← 回到 README](../README.md)

jade 自带的功能全是 `apps/jade/plugins/` 下的普通插件，和第三方插件走同一套加载流程。

## 自带插件

下面是主要的几个：

| 插件 | 提供的能力 |
|---|---|
| `jade/tui`、`jade/print`、`jade/serve`、`jade/desktop`、`jade/webui` | 终端界面、`-p` 非交互模式、`--serve` 无头多会话模式、`--desktop` 桌面版外壳的前端（开发中，协议见 docs/design/desktop.md）、`--web` 在浏览器里打开桌面版的界面（开发中，见 docs/design/web.md） |
| `jade/fs`、`jade/shell` | 文件读写、运行命令（`shell@1` 供其他插件调用）；`read_file` 按页读 PDF（`pdf@1` 供其他插件调用），读视频（要装 ffmpeg：时长、字幕和带时间的帧，`from`、`to`、`frames` 放大一段；模型能看视频时发视频本身） |
| `jade/web` | `web_fetch`、`web_search`、`/search`；下载的 PDF 存进会话的临时目录，用 `read_file` 按页读 |
| `jade/models` | 模型路由、`/model`（按服务分组列出模型，回车切换；新加的模型加好后直接进它的设置菜单；设置、单价、服务名在 Manage models 里）、`provider@1` |
| `jade/approval` | 权限审批、模式、审查 |
| `jade/modes` | 权限模式切换、计划模式 |
| `jade/roles` | 会话的模式：标准、聊天、创造、办公，发第一条消息之前选（输入框上方的菜单、`/role`） |
| `jade/office`、`jade/documents` | 读 Word、Excel、PowerPoint 文件；在右栏预览 PDF；新建、修改、预览和转换 Office 文件（预览和转换要有 Microsoft Office、WPS 或 LibreOffice） |
| `jade/sessions` | 会话索引、恢复、改名和搜索，`/resume`、`/rename`、`/rewind`、`/retry` |
| `jade/plugins`、`jade/settings` | `/plugins`、设置里的"插件"页：看状态，管理装着的插件，改插件的设置 |
| `jade/compact` | 上下文压缩（总结沿用主对话的提示缓存）、溢出后自动重试 |
| `jade/task` | 子 Agent（核心开的子会话） |
| `jade/mcp` | MCP 服务工具 |
| `jade/skills` | 技能目录 |
| `jade/create` | 让 jade 给自己写插件：说你想要什么，它按自带的 `jade-plugin` skill 写好，在另一个临时的 jade 里试运行，安装前问你，重启后生效 |
| `jade/memory` | 长期记忆（用户层、项目层两份）；顶层会话每 10 条消息在后台回顾一次：记下值得记的、确认还在用的、把不再出现的归档（不进系统提示词，仍能搜到，`/memory` 里可以恢复） |
| `jade/schedule` | 定时任务（cron，重启后仍生效）；到点时在新会话里运行，网页和桌面版里有预设 |
| `jade/screenshot` | 无头浏览器截图交给模型看 |
| `jade/custom-commands` | 把 Markdown 文件变成斜杠命令 |
| `jade/hooks` | 在配置里写 shell 命令，工具调用前后、一轮结束时运行 |
| `jade/trace` | 会话的轨迹：每次请求、工具调用、插件事件的时间、用时和 token，桌面版标题栏里"轨迹"那一栏（`trace@1`，会话视图插槽） |
| `jade/activity` | 概览页（没选文件夹时）的活跃度方块图：每天的人工消息、完成的轮次、Token 和费用，从全部会话的日志数，会话清理或删掉之后数字还在（`activity@1`） |
| `jade/cost` | 按单价把 token 用量换算成钱（`/model` 里给模型填的，可以分时段、美元或人民币；或者配置里的），`/cost`；`/cost` 还列出提示缓存的命中率、Jade 改变请求前缀的次数（压缩、系统提示词……）和前缀没变却没命中的次数 |
| `jade/steer` | 过时：一轮中途的话现在由内核并进这一轮。只为恢复旧会话（把当时说的话放回原处）和旧的 `steer@1` 接口留着 |
| `jade/withdraw` | 按 esc 时模型还没回复的消息撤回、放回输入框，会话不换 |
| `jade/speech` | 在本机把语音转成文字，不联网（`speech@1`，Windows、macOS、Linux）；中英文；程序和模型约 150 MB，第一次用时下载到 `$JADE_HOME/speech`。看视频要认日、韩、粤语时 `/computer speech languages` 另下约 163 MB |
| `jade/voice` | 网页和桌面版输入框下面的麦克风按钮：说着的时候显示音量和听到的字，停下后放进输入框，不自动发送；桌面版（Windows）在任何窗口里按住右 Ctrl 说话，松开就发送（配置 `hold: false` 关）；会话标题栏上的电话按钮：和打开着的会话通话，说完停 1 秒就发送（配置 `pause`，秒），回复一边写一边一句句念，jade 说着时直接开口就能插话（要用自然的声音，浏览器也要有回声消除，不然按 Esc；配置 `interrupt: false` 关）；旁边的喇叭按钮：朗读回复，默认关。朗读和通话用系统里本机的声音，第一次用时会问要不要下载更自然的（SPX TTS Mini，中英文，约 11 MB，放在 `$JADE_HOME/voice`，**只能用于非商业用途**），以后在按钮上点右键也能换（`voice@1`） |
| `jade/halt` | jade 做事时发一条只有"停"（"别动"、"stop"……）的消息，马上中止这一轮；`words` 可以加词 |
| `jade/editor` | Ctrl+G 用 `$EDITOR` 编辑输入 |
| `jade/computer`（Beta） | 模型看屏幕、用键鼠操作电脑：主会话通过 `use_computer` 把屏幕上的事交给只带 `computer` 工具的子会话。默认关闭，`/computer on` 打开（下一个会话生效）；每个动作照常审批。Windows 上它不往 jade 所在的窗口（终端、编辑器）打字、按键或点击。主要在 Windows 上测过，macOS、Linux 的驱动只在 CI 上跑过 |

完整清单见设计文档的[第 9 节](https://github.com/MochiNek0/uncarved/blob/main/docs/design/jade.md#9-现有功能的去向)。

## 管理插件

```sh
jade plugins list [--json]                          # 查看每个插件的状态、来源、服务冲突
jade plugins add <来源> [--project] [--link] [--path <子目录>] [--force]
jade plugins update [id…] [--project] [--force] [--json]   # --force 覆盖手动改过的
jade plugins remove <id>
jade plugins enable <id>    # 恢复被自动停用的插件
jade plugins disable <id>
```

不用命令行也行，改动都在重启 jade 后生效：

- 网页和桌面版：设置 → 插件 → "已安装的插件"，可以安装、更新（单个或全部）、停用、删除，页上有重启按钮。装好后手动改过的插件不会被更新覆盖，除非你点"覆盖我的改动"。
- 终端：`/plugins add|update|remove|enable|disable …`，参数和命令行一样；`/plugins` 的最后列出你装的插件和它们的来源。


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

插件也可以带 skill（`skills@1`，写法见 [plugin-dev.md](./plugin-dev.md)）：`/skills` 里写着来自哪个插件，不能用 `remove` 删。想改它，在 `$JADE_HOME/skills` 放一个同名的；停用插件，它的 skill 也就没了。

### 装得多了：上下文占用

skill 的正文用到时才读入，每次请求都带着的只有系统提示词里的 skill 列表（名字和描述）。列表超过 `listTokens`（默认 2000 token）时，每个描述只留第一句；还放不下就只列名字。这时模型用 `skill` 工具的 `query` 按完整描述搜索，再按名字读入。SKILL.md 的 front matter 写了 `disable-model-invocation: true` 的 skill 不列给模型、也搜不到，模型自己也读不了，要你在这个会话里用 `/<名字>` 要求过才行，适合发版、部署这类只该由你发起的流程。

MCP 工具的定义（说明和参数 schema）默认每次请求都带着。所有 MCP 工具的定义合计超过 `deferTokens`（默认当前模型上下文窗口的 10%）时改为延迟加载：请求里不放这些定义，系统提示词里只按服务列出工具名；模型先用 `mcp_search` 按关键词或完整工具名找，找到的工具从下一步起可以直接调用，之后一直留在这个会话里。工具的执行和审批不变（规则仍按 `mcp__<服务>__<工具>` 匹配）。服务的使用说明不延迟。代价是缓存：工具定义排在请求的最前面，每加载一次工具，那次请求整段（连同全部对话历史）重新写提示缓存，所以模型被要求一次把要用的工具找齐；工具不多时把 `deferTokens` 调大或设成 `false` 更划算。

```jsonc
{
  "jade/skills": { "listTokens": "4k" },
  // 数字或 "20k"、上下文窗口的比例 "10%"；true 或 0 总是延迟，false 从不延迟
  "jade/mcp": { "deferTokens": "10%" }
}
```

`/skills`、`/mcp` 显示现在占多少 token、列表是否被压缩、工具是否延迟了。

## 写一个插件

见 [写插件](plugin-dev.md)：从零写一个 TypeScript 插件和一个 Python 插件，装上、试、发布。
