# 配置

[← 回到 README](../README.md)

## 环境变量

都可以设在 shell 里，shell 里的优先。"存在哪"一栏是不设 shell 变量时用哪里的值："models.json" 的用 `/model` 设，每个模型各一份；"config.json" 的是插件配置；"只在 shell" 的没有别的地方可设。

以前的 `$JADE_HOME/.env` 不再是存配置的地方，但仍可以用它配置：jade 启动时把里面的模型和密钥导入到 `models.json` 和 `.credentials.json`，其他设置导入到 `config.json`，存好之后从 `.env` 里去掉这些行。认不出的行、注释、写得不全的服务（例如密钥设在 shell 里）留在原处。新格式旧版 jade 读不了：升级前先退出所有正在运行的 jade。

每个模型服务有一个 ID（小写字母、数字和连字符），新加时必须填，之后不能改；显示名随时可以改，不填时就是 ID。

密钥都在 `.credentials.json` 里，`models.json` 只记它的名字：大写的 ID 加上 `_API_KEY`，连字符换成下划线，例如 `my-relay` 的是 `MY_RELAY_API_KEY`。以前没有 ID 的服务在启动时按显示名或地址取一个，密钥跟着改名。它是明文、不加密，不要分享这个文件；在 POSIX 系统上只有你自己能读。

| 变量 | 存在哪 | 说明 |
|---|---|---|
| `JADE_HOME` | 只在 shell | 配置与状态目录，默认 `~/.jade` |
| `JADE_PROVIDER` | models.json | `anthropic` / `openai` / `openai-compat`，不设时自动选 |
| `JADE_MAX_TOKENS` | models.json | 每次回复的输出上限，可写 `32000` / `64K` / `1M` |
| `JADE_EFFORT` | models.json | 思考力度（Claude：`low`–`max`；OpenAI：`minimal`–`high`） |
| `JADE_CONTEXT_WINDOW` | models.json | 模型上下文窗口，不设时按模型名推断 |
| `JADE_RPM` | models.json | 每分钟最多发几个模型请求（正整数）；被限流时先降下来，再随着请求慢慢回升到它。不设时不主动限速，被限流后自己推一个上限 |
| `JADE_FALLBACKS` | models.json | Claude 因安全策略拒绝时由服务端换模型重试；不设时只对官方地址开启，其他 Anthropic 格式的服务默认关闭。可在 `/model` 的模型设置里按模型改 |
| `JADE_THINKING` | models.json | Anthropic 格式的请求里带不带 `thinking`（adaptive）和默认的 effort；设成 `off` 给见到这个字段就拒绝请求的服务用（例如基元律动的 egg-alpha-004），模型自己决定思不思考。可在 `/model` 的模型设置里按模型改 |
| `JADE_TOOL_IMAGES` | models.json | Anthropic 格式的请求里，工具返回的图片（截图、读到的图片）放在哪：默认 `result`，放在工具结果里；`message` 另起一条 user 消息、紧跟在工具结果后面。模型能看图、却说看不到截图时设成 `message`：有的中转站会丢掉和工具结果在同一条消息里的图片，还不报错（例如基元律动的 deepseek）。可在 `/model` 的模型设置（Images from tools）里按模型改 |
| `JADE_PDF` | models.json | 模型能不能直接读 PDF（只对 Claude 有效）。不设时只有 Anthropic 官方地址算能读：中转站多半不认 PDF，整个请求被拒绝。不能读时 `read_file`、`@` 引用在本地把 PDF 转成文字，历史里已有的 PDF 换成一行说明。可在 `/model` 的模型设置里按模型改 |
| `JADE_VIDEO` | models.json | 模型能不能直接看视频（只对 OpenAI 兼容服务有效，按 `video_url` 发；默认不能）。不能看时 `read_file` 用本机的 ffmpeg 抽帧，发带时间的图片；历史里已有的视频换成一行说明。可在 `/model` 的模型设置（Can watch videos）或桌面版的模型页里按模型改 |
| `JADE_VISION` | models.json | 模型能不能看图片（工具读到的图片、截图）。不设时 Claude 和 OpenAI 算能看，OpenAI 兼容服务算不能看（不支持图片的模型收到图片会拒绝整个请求）。可在 `/model` 的模型设置里按模型改。不能看图片时 computer use 只做网页（靠文字、控件和视频里说的话） |
| `JADE_IDLE_TIMEOUT` | config.json：`"jade/models": {"idleTimeout": 300}` | 多少秒没收到模型服务的任何数据就中断并重试，`0` 表示不限；默认 300（5 分钟） |
| `OPENAI_COMPAT_EXTRA_BODY` | models.json | OpenAI 兼容服务每次请求合并进请求体的 JSON，例如 `{"enable_thinking":true}`；这类服务没有统一的思考力度字段，`JADE_EFFORT` 对它无效，在这里设 |
| `JADE_REPLAY_REASONING` | config.json：`"jade/models": {"replayReasoning": false}` | 把模型这一轮里的思考发回给它，默认发（有签名、有加密内容的总是发；Anthropic 官方地址不发没签名的）；不发时有的模型会反复重做同样的分析。服务因此拒绝请求时自动去掉重发、之后停发；设成 `off` 关掉 |
| `JADE_SEARCH` | config.json：`"jade/web": {"search": "tavily,exa"}` | 搜索服务顺序，逗号分隔 |
| `JADE_SEARCH_RESULTS` | config.json：`"jade/web": {"results": 10}` | 每次搜索返回条数，默认 10 |
| `JADE_SHELL` | 只在 shell | shell 工具用的 shell，默认 bash（Windows 上是 Git Bash） |
| `JADE_BROWSER` | 只在 shell | screenshot 工具用的浏览器（Chrome / Edge / Chromium） |
| `JADE_AUTO_UPDATE` | 只在 shell | 设为 `off` 关闭后台自动升级 |
| `JADE_UPDATE_CHECK` | 只在 shell | 设为 `off` 不检查更新。桌面版“更新”页的手动检查不受它限制 |
| `JADE_CHECKS` | 只在 shell | 设为 `off` 关闭改文件后的项目检查（`jade/checks`） |
| `JADE_NOTIFY` | 只在 shell | 设为 `off` 关闭终端的桌面通知（iTerm2、WezTerm、Ghostty） |
| `JADE_TITLE` | 只在 shell | 设为 `off` 不让终端标签页标题跟着 jade 的状态变 |
| `JADE_COMPUTER` | 只在 shell | 设为 `1` 打开 computer use（Beta），不管配置里怎么写；平时用 `/computer on` 就行 |
| `HTTPS_PROXY` / `HTTP_PROXY` | 只在 shell | 模型和 web 请求走代理（Node.js 版本太旧、不支持时启动时会提示；Bun 都支持） |

网络搜索可选配置多家服务的 key（`TAVILY_API_KEY`、`JINA_API_KEY`、`EXA_API_KEY` 等），用 `/search` 设置，或者设在 shell 里；配了 key 的服务按顺序试；一个 key 都不设时只有 `web_fetch`，没有 `web_search`。完整列表见 [.env.example](https://github.com/MochiNek0/uncarved/blob/main/.env.example)。

## 插件配置

权限模式和压缩阈值是插件配置，写在 `$JADE_HOME/config.json`，例如 `{"jade/approval": {"mode": "auto"}, "jade/compact": {"thresholdTokens": "120k"}}`；阈值也可以写成当前模型上下文窗口的比例，如 `"70%"`，换模型时跟着变。会话里用 Shift+Tab 或 `/mode` 选的模式记在 `state/mode.json`，比配置优先。

历史超过 100k token 时（远在压缩阈值之前）会先清理较早的大段工具输出，只留最近的一段；清理会让提示缓存失效，所以只在大约 10 次请求内能回本时清理：缓存价按 `jade/cost` 的单价（`/model` 里填的或配置里的）算，没有时按原价的 1/20。100k 这个起点可用 `{"jade/compact": {"trimTokens": "200k"}}` 调整，`false` 关掉。

等审批回答的时限默认 24 小时，过了按拒绝处理，可用 `{"jade/approval": {"askTimeoutMinutes": 30}}` 改短（最长一周）。auto 模式的审查默认用当前的模型，可用 `{"jade/approval": {"reviewModel": "<模型名>"}}` 换成 `/model` 保存过的另一个模型（更快更便宜的更好，它的限速也和会话分开）；审查的 60 秒时限从请求发出时算起，排队等限流的时间不算，连等待在内最多 4 分钟。

其他插件配置（都写在 `$JADE_HOME/config.json`）：

```jsonc
{
  // 子 Agent 用另一个（更便宜、更快的）模型：/model 保存过的名字，或当前服务上的模型名
  // 子 Agent 历史到了多少 token 就写报告（默认 150000，窗口的 70% 更小时按窗口算）
  "jade/task": { "model": "claude-haiku-5-5", "wrapUpTokens": 150000 },
  // 单价，每百万 token（这里的数字只是示例，按你用的服务填）；键是模型名或它的前缀，currency 不写时是 USD。
  // 配了之后状态栏显示会话花了多少钱，不同货币分开合计。更方便的是在 /model 里给模型填（Manage models → 模型 → Settings → Price），
  // 那里还能加按时间的价格（峰谷价、周末价、限时折扣），并且优先于这里的
  "jade/cost": { "prices": { "claude-opus": { "input": 15, "output": 75, "cacheRead": 1.5, "cacheWrite": 18.75, "currency": "USD" } } },
  // hook：before 的命令退出码不是 0 时拒绝这次调用；after 失败时告诉 agent；turn 在一轮结束时运行。
  // 命令里可以用 $JADE_TOOL、$JADE_TOOL_INPUT（参数的 JSON 文件）、$JADE_TOOL_PATH
  "jade/hooks": { "hooks": [
    { "on": "after", "tool": "edit_file", "command": "bunx prettier --write \"$JADE_TOOL_PATH\"" },
    { "on": "turn", "command": "echo done" }
  ] },
  // 不读 ~/.claude/CLAUDE.md（默认在 $JADE_HOME 里没有 AGENTS.md / CLAUDE.md 时用它作用户指令）
  "jade/prompts": { "claudeInstructions": false },
  // computer use（Beta）：/computer on|off 改的就是 enabled；model 是子会话用的模型（要能看图片），不写时用会话的模型。
  // browserProfile（Windows）是网页任务用哪个浏览器个人资料（"Chrome/Profile 3"），/computer profile 改它，不写时用你最近在用的那个
  "jade/computer": { "enabled": true, "model": "claude-sonnet-5-5" },
  // 自动更新：enabled 控制启动和每 6 小时的检查，auto 控制是否后台安装，channel 是 stable（npm latest）或 prerelease（npm latest 和 next 里更新的那个）
  "jade/update": { "enabled": true, "auto": true, "channel": "stable" },
  // 后台命令自己结束时，空闲的 jade 自动接着做（默认开）；maxWakes 是你没说话时最多连续几次（默认 10）。关掉后只在你下次发消息时告诉它
  // onTimeout：命令到了时限还没跑完，默认转到后台接着跑（从开始算最多 30 分钟）；"kill" 是直接停掉。子 Agent、-p、--serve 总是停掉
  "jade/shell": { "wake": true, "maxWakes": 10, "onTimeout": "background" },
  // 不在 shell 命令之前给工作区拍快照（/undo 就撤销不了命令的改动）
  "jade/undo": { "shell": false },
  // 每多少条你的消息在后台回顾一次记忆（这期间模型自己用过 memory 工具就不回顾），0 关掉
  "jade/memory": { "reviewEvery": 10 },
  // 系统提示词里 skill 列表的预算：超过时描述只留第一句，还超就只列名字，模型用 skill 工具搜索（见 plugins.md）
  "jade/skills": { "listTokens": 2000 },
  // MCP 工具定义合计超过它时延迟加载，模型用 mcp_search 按需加载：token 数、"10%"（会话所用模型上下文窗口的比例，默认）、true 或 0 总是、false 从不；每加载一次工具整段提示缓存重写一次
  "jade/mcp": { "deferTokens": "10%" },
  // 会话日志保留多少天（默认 30，0 不清理）：启动后在后台删掉这么久没用过的会话和没发过消息的空会话，一天最多一次；
  // 有父子关系的会话（子 Agent）整组都过期才删，正开着的不删。概览页的方块图不受影响（数字另外存着）。只读用户层的 config.json
  "jade/core": { "keepSessionDays": 30 }
}
```

## 目录布局

```
~/.jade/                       # $JADE_HOME：用户层
  .credentials.json            # 所有密钥（/model、/search 和插件的），明文，不要分享
  models.json                  # /model 保存的模型、各模型的设置，和当前用的是哪个
  config.json                  # 用户层插件配置
  plugins.json                 # 用户停用的插件
  mcp.json                     # 用户层 MCP 服务
  checks.json                  # 用户层的项目检查命令
  history.jsonl                # 输入框的历史（按工作目录）
  MEMORY.md                    # 用户层记忆（MEMORY.archive.md 是归档）
  projects/<key>/MEMORY.md     # 各项目的记忆
  plugins/                     # 用户层插件
  commands/                    # 自定义斜杠命令（<名字>.md）
  skills/<名字>/SKILL.md        # 用户层技能
  checkpoints/                 # /undo 的文件快照和工作区快照记录（按会话；会话日志清理掉之后一起删）
  shadows/                     # 工作区快照的影子 git 仓库（按项目共用，30 天换一代；没有会话再用时删掉，定期打包）
  sessions/<id>.jsonl          # 会话日志（过期的自动清理，见上面的 keepSessionDays）
  sessions/blobs/              # 日志里的截图、PDF、视频（按内容命名，没有日志引用时一起清理）
  state/
    approvals.json             # "在这个目录里总是允许"的规则（按工作目录）
    sessions.jsonl             # 会话索引
    sessions-pruned            # 上次清理会话日志的时间（修改时间）
    checkpoints-pruned         # 上次整理 checkpoints/ 的时间（修改时间）
    activity-archive.jsonl     # 方块图里已删会话的每日数字（没有对话内容）；不是缓存，删了找不回来
    trust.json                 # 项目层插件的确认记录（按内容哈希）
    mode.json                  # 上次用 Shift+Tab 或 /mode 选的权限模式
    faults.json                # 连续崩溃记录
    schedules.json             # 定时任务
    suggest.json               # /suggest 的开关和模型（盖过 config.json）
  speech/                      # 语音识别的程序和模型（用到时才下载，约 150 MB）
  voice/                       # 更自然的朗读声音（你同意后才下载，约 11 MB）
  cache/
    activity.json              # jade/activity 方块图的缓存（旧版叫 desktop-activity.json，可以删）
./.jade/                       # 项目层（随代码仓库分发）
  config.json                  # 项目层插件配置（只能设标了 project 的键）
  plugins/                     # 项目层插件（首次加载需确认）
  mcp.json、checks.json         # 项目层 MCP 服务、检查命令（仓库根目录的 .mcp.json 也认）
  skills/<名字>/SKILL.md        # 项目层技能
  commands/                    # 项目层自定义斜杠命令
```
