# 设计：jade/webui —— 界面由 jade 自己提供，桌面版只是壳

> 状态：第 1–8 步（第 9 节）已全部完成（2026-12-18）：`jade --web` 在浏览器里可用（`apps/jade/plugins/webui`、`apps/jade/webui/src/web.tsx`）；桌面版壳改为加载它（`src-tauri/src/lib.rs` 的 `web_start`、`apps/desktop/src/main.tsx` 的启动页）；界面源码和测试全部迁入 `apps/jade/webui/`；`services.ts` 已拆成 20 个内置插件目录的 `types.ts`（`@uncarved/jade/plugins/*/types`）；定时任务页、模型页、插件设置页、权限模式页全部迁成对应插件的浏览器一半（`client.ts`），`schedule/*`、`model/*`、`mode/*`、`plugins/*`、`update/*` 等按功能开的协议方法全部从 `jade/desktop` 删掉，统一走 `plugin/call`；终端（node-pty，4.6）和 HTML 预览（另一个端口的只读服务，4.7）也搬进了 `jade --web`，壳里的 `panel.rs`、`preview.rs` 已删掉。
>
> 相关：[desktop.md](./desktop.md)（现在的桌面协议，本设计沿用它）、[jade.md](./jade.md) 3.3–3.5（服务、前端、API 包）、[jade-log.md](./jade-log.md)"架构挡了路"。
>
> 参照：dsh 的 `dsh web`（界面由 dsh 自己起的 HTTP 服务提供，插件分服务端和浏览器两半）和 dsh-desktop（Tauri 只启动 `dsh web` 并把它嵌进窗口，桌面端的增强也是一个普通的 dsh 插件）。

## 1. 为什么

jade 的原则是"一切功能都是插件"（jade.md 第 2 节），CLI 这一侧基本做到了，桌面版没有：

| 现象 | 例子 |
|---|---|
| 界面写死在外壳里 | `apps/desktop` 的模型页、定时任务页、插件页、设置页、侧栏、工具栏、右栏都是 SolidJS 组件。第三方插件加不了页面、按钮、右栏 tab，也加不了新的卡片块 |
| 协议按功能开口 | `schedule/*`、`model/*`、`mode/*`、`update/*`；`jade/desktop` 可选依赖 `schedule@1`、`models@1`、`cost@1`、`modes@1`……这是 jade-log 里说的"让它认识我"：第三方功能想进桌面版，得改外壳和 `jade/desktop` |
| 一个功能拆成跨包的改动 | 2026-11-10 以来 246 个提交里 47 个改了 `packages/jade-api/src`（`services.ts` 30 次、`index.ts` 26 次）；改了外壳的 28 个提交里 16 个同时改了 `jade/desktop`，12 个同时改了 jade-api |

根本原因有三个：

1. 外壳和 jade 是分开发布的两个东西，它们之间的协议只能放在公共包里、要管版本；
2. 内置插件的服务类型集中在 `@uncarved/jade-api/services`，任何一个服务加方法都要改 jade-api（jade.md 3.5）；
3. 界面不是插件，所以界面上的扩展点只能由外壳一个个开。

## 2. 目标和约束

| # | 要求 |
|---|---|
| W1 | 界面是一个普通的前端插件 `jade/webui`：`replaces: ["jade/webui"]` 能整个换掉，和换 `jade/tui` 一样 |
| W2 | 插件能往界面里加东西（页、侧栏的一节、工具栏按钮、右栏 tab、卡片块的画法、主题、文案），用的是同一套插槽，内置插件也一样（没有特权接口） |
| W3 | 桌面版的外壳只做浏览器做不到的事：窗口、托盘、系统通知、系统的选文件夹、壳自己的更新、深链接、装 jade |
| W4 | 浏览器直接打开也能用（`jade --web` 打印网址），手机访问以后在这之上做 |
| W5 | 加一个功能不改 jade-api，除非改的是核心契约（`ctx`、`UI`、`Frontend`、`Text`、`Rpc`、浏览器插槽） |
| W6 | 内核、jade 核心不改：`jade/webui` 只是又一个前端插件 |
| W7 | 安全不比现在差：页面只对本机、拿得到令牌的人开放；项目层（克隆的仓库）不能往界面里放代码 |

## 3. 结构

```
┌──────────── Tauri 壳（apps/desktop/src-tauri）────────────┐
│ 找 jade / 装 jade 的页（本地页面）                           │
│ 起 jade --web（先试 4747）→ 读到网址 → webview 打开它        │
│ 窄桥：选文件夹、系统通知、托盘、壳的更新、不出现在截图里        │
└────────────────────────────┬──────────────────────────────┘
                             │ http://127.0.0.1:<端口>（令牌）
┌────────────── jade --web（前端插件 jade/webui）──────────────┐
│ 静态文件：界面（SolidJS，现在的 apps/desktop/src）            │
│ /api/*：宿主能力（文件、图片、打开文件、外壳记的文件夹……）       │
│ /ws：每条连接对应一个工作区的 jade --desktop 子进程，逐行转发    │
│ 插件的浏览器一半：/plugins/<id>/client.js（第 6 节）           │
└──────┬─────────────────────────────┬──────────────────────┘
       │ stdio，desktop.md 的协议      │
 jade --desktop（工作区 A）      jade --desktop（工作区 B）
```

要点：

- **每个工作区一个 `jade --desktop` 进程，协议不变**（desktop.md 2.2）。原来由外壳（Rust 的 `jade_start`）起子进程，现在由 `jade/webui` 起，界面经 WebSocket 拿到同一条逐行的管道。`app.ts` 的 `Spawn` 接口本来就把"管道从哪来"隔开了（`tauri.ts` 一份、测试一份），这里再加一份。
- **界面跟着 jade 发布**：界面的构建产物在 jade 的 npm 包里。界面和 `jade/desktop` 一起改、一起发，它们之间的协议成了一个包内部的事，不再需要 jade-api 管版本（W5）。
- **桌面版的安装包很少需要再发**：界面的更新随 `jade update` 到达。
- **开着的页面不受界面更新影响**（2026-12-28）：右栏、设置、终端用到时才加载，而后台升级、重新构建会把磁盘上带哈希的旧文件删掉。`jade --web` 把给出去的最近 4 版页面的 `assets/` 留在内存里（一版约 1 MB），磁盘上没有了就给留着的（`server.ts` 的 `keepAssets`）；`jade --web` 自己重启过、旧文件真没有了时，那一块显示原因和"重新加载"。窗口每 10 分钟、回到前面时重新取一次首页，入口文件换了（桌面版还看 `jade --web` 的版本和装着的版本）就在更新提示的位置显示"Jade 已更新"，点一下：桌面版重启 jade（有事在跑时先问），浏览器里重新加载（`webui/src/fresh.ts`）。

会话在没看着的时候跑完了一轮（用户自己中断的不算），侧栏里标题加粗、右边一个点，收起的文件夹上也有；点进去就没了。只管这个窗口里开着的会话，记在 `sessionStorage`，刷新后还在（`store.ts` 的 `finishedUnseen`）。

输入框空着时按 ↑ 找回这个会话里发过的消息，再按往前翻，↓ 往回；翻出来的改了以后 ↑ ↓ 又是移动光标（`webui/src/recall.ts`）。

## 4. jade/webui

### 4.1 启动

- 清单：`"frontend": { "name": "webui", "flag": "--web" }`（插件叫 `jade/webui`：`jade/web` 已经是 `web_fetch`、`web_search` 的插件），提供 `frontend@1`、`ui@1`（只有 `notify`，打到 stderr；这个进程自己不开会话）。
- `jade --web [--port <n>] [--no-open] [文件夹]`：在 127.0.0.1 上监听（默认端口是配置 `port`，4747；被占用时换一个随机端口：同一个端口能留住浏览器里按 origin 存的东西）。stdout 是终端时打印网址并用默认浏览器打开；不是终端时（壳）打印一行 JSON `{ "url": "http://127.0.0.1:<端口>/?token=<令牌>", "previewPort": <预览端口> }`（壳的 `nav_guard` 只放行这两个端口）、不开浏览器。Ctrl+C，或者 stdin 不是终端时 stdin 关闭，关掉全部子进程后退出。文件夹不给时不选，停在首页（概览）；`jade --web .` 选中工作目录（2026-12-21 改，原来默认选中工作目录）。第 2 步给壳加 `--host-bridge`。
- `jade --safe --web`：核心把“本进程是安全模式”经 `Frontend.run` 的 `safe` 告诉前端；`jade/webui` 起每个工作区的 `jade --desktop` 时把 `--safe` 传下去（`childJadeArgs`），子进程同样只有自带插件。安全模式下页面只看得到 bundled 插件，用户层、项目层插件和它们的 `client` 都不会加载。
- 子进程：`process.execPath` 加上本进程的 `execArgv` 和入口脚本，参数 `--desktop`，工作目录是工作区。不找 PATH 里的 `jade`：子进程和界面必须是同一个版本。

### 4.2 鉴权

（2026-12-25 加：配了 `remoteOrigin` 时另外认那一个 https 来源，用设备令牌，见 [remote.md](./remote.md) 第 4 节；下面是本机来源的规则，没有变。）

照 preview.rs 的做法：

- 只听 127.0.0.1；只认 `Host` 是 `127.0.0.1:<端口>` 或 `localhost:<端口>` 的请求（防 DNS rebinding）。
- 令牌 128 位，每次启动换一个。**不放 Cookie**：Cookie 只按主机隔离、不按端口，会被浏览器发给本机任何端口上的服务（例如克隆来的仓库起的 dev server）。页面打开 `?token=` 的网址时把令牌取出来存进 `localStorage`（按 origin 隔离，含端口），再从地址栏去掉；带错的令牌打开 `/` 直接 403。之后 `/api/*` 带 `Authorization: Bearer <令牌>`，`/ws` 用子协议 `jade` 加 `bearer.<令牌>`（浏览器的 WebSocket 设不了请求头，服务只回 `jade`）。
- 静态文件（界面、插件的 `client.js`）不要令牌，里面没有用户的数据；`Cross-Origin-Resource-Policy: same-origin` 不让别的网站把它们当脚本、图片加载。
- `/ws` 升级时还要检查 `Origin` 是本服务自己的；`/api/*` 还要检查 `Origin`（有的话）只认 POST + JSON（跨站的表单发不了 `application/json`），所以不用另做 CSRF 令牌。
- 响应带 CSP：脚本只许本服务；`connect-src` 只许本服务和它的 `ws:`；`img-src` 在浏览器模式下是 `'self' data: blob: https: http:`，桌面壳模式（`--shell`）收紧成 `'self' data: blob:`。对话里的 Markdown 远程图片两种模式都改成外链（`<a>`），不直接发请求；本地预览渲染的 Markdown 仍可显示工作区里的图片。
- 没有令牌或令牌过期（`jade --web` 重启过）时 `/api` 是 401，页面不再往下起界面，直接说明要打开 `jade --web` 打印的带 `?token=` 的网址。

### 4.3 /ws

（2026-12-25 改：同一个工作区的几条连接共用一个 `jade --desktop`，断了也不马上结束，见 [remote.md](./remote.md) 第 3 节；下面是只有一条连接时的样子。）`/ws?cwd=<工作区>` 起一个 `jade --desktop`，子进程 stdout 的每一行作为一条文本消息发给页面，页面发来的每条消息写进 stdin；子进程退出时发 `{"$exit": code, "stderr": 最后几行}` 后关闭连接。和 `tauri.ts` 的 `tauriSpawn` 一一对应。

### 4.4 /api：宿主能力

原来由 Rust 提供、界面经 `Host` / `PanelHost` 用的能力，搬到 jade 这一侧（这样浏览器、手机也能用）：

| 方法 | 对应原来的 | 说明 |
|---|---|---|
| `info` | `homeDir`、`initial_folder`、`getVersion` | 主目录、启动时给的文件夹、jade 的版本 |
| `folders`、`setFolders` | 外壳的 `localStorage` | 用户加的文件夹记在 `$JADE_HOME/state/web.json`：端口会变，`localStorage` 按 origin 分，会丢；浏览器和桌面版看到同一份 |
| `prefs`、`setPrefs` | 外壳的 `localStorage`（`jade.prefs`） | 窗口的设置也记在 `state/web.json` 的 `prefs` 里，以它为准，`localStorage` 只是这个 origin 的缓存（第一帧用）。`setPrefs` 只交改了的几项，jade 并进去；从来没记过时（`prefs` 给 `null`）界面把自己的整份交上来。`jade --web` 给页面时把记着的主题写在 `<html data-saved-theme>` 上，`theme.js` 和 `prefs.ts` 先照它，换了端口、别的窗口改过时启动画面的底色也不会先错再变 |
| `listDir`、`readText` | `panel.rs` | 规则照搬：相对路径不能出工作区（解开链接后也是），绝对路径只读；目录最多 2000 项、`.git` 不列、按需问 `git check-ignore`；文本最大 1 MB，有 NUL 或不是 UTF-8 的算二进制 |
| `image` | `read_image` | 只给 png、jpeg、gif、webp，限大小，原样返回字节 |
| `remoteImage` | `fetch_image`（`remote_image.rs`） | Markdown 预览里网上的图片（PNG/JPEG/GIF/WebP/SVG，看魔数/内容，限 5 MB，15 s 超时），缓存在 `$JADE_HOME/cache/remote-images`（TTL 7 天，启动时后台清理过期），原样返回字节和 `Content-Type` |
| `openFile` | `open_file` | 用系统默认程序打开。只在本机有意义，以后接了手机时只给壳的窗口 |
| `shells` | `term_shells` | 能起的 shell（`{ id, label }`，第一个是默认的）：Windows 上是 PowerShell、PowerShell 7、Command Prompt、Git Bash 里找得到的，别处是登录 shell；node-pty 装不上时是空列表，界面就不显示"新建终端" |
| `previewUrl` | `preview_root` | 一个工作区里一个文件的 HTML 预览网址（另一个端口上的只读服务，见 4.7）：`{ cwd, path }` 返回带令牌和工作区 id 的完整网址 |

### 4.5 界面的入口

（第 4 步之后：源码在 `apps/jade/webui/`，入口是 `webui/web.html` / `webui/src/web.tsx`，由 `apps/jade` 的 `build:web` 构建；`apps/desktop` 只剩壳和启动页。下面是第 1 步时的写法。）`apps/desktop` 多一个入口 `web.html` / `src/web.tsx`：和 `main.tsx` 一样调用 `createApp` 和 `Shell`，但 `Spawn`、`Host`、`Storage` 用 `/ws`、`/api` 实现；`setup` 不给（jade 显然在）；浏览器拿不到文件夹的路径，"添加文件夹"经 `/api/browse` 一层一层选（桌面版用系统的对话框）；窗口自己的标题栏按钮不画（`Host.windowControls: false`）；`updates`、`conceal` 由壳的窄桥给，浏览器里没有。构建产物放进 `apps/jade/plugins/webui/ui/`（jade 的 `build` 先构建它），开发时 `jade/webui` 也可以用 `JADE_WEB_UI` 指到 vite 的输出目录。

界面的源码以后搬进 jade（第 9 节第 4 步）；第 1 步先不搬，减少一次改动的面。

### 4.6 终端

照 dsh 的做法，伪终端在 `jade --web` 的进程里（`apps/jade/plugins/webui/terminal.ts`）：

- node-pty（1.2.0-beta）放在 `apps/jade` 的 `optionalDependencies` 里，按需用 `createRequire` 加载；装不上或原生模块起不来时 `shells` 返回空，界面不显示"新建终端"，别的照常。Windows 上 node-pty 给的是 Buffer，按 utf8 流式解码；Unix 上是字符串。
- `/api/shells` 列 shell；启动一个终端是 `/ws/term?cwd=<工作区>&shell=<id>&cols=<列>&rows=<行>`，鉴权、Host、Origin 和 `/ws` 一样（子协议 `jade` + `bearer.<令牌>`）。一条 WebSocket 就是一个终端：服务端先说 `{"type":"ready"}` 或 `{"type":"error","message":…}`，之后 `{"type":"data","data":…}` / `{"type":"exit","code":…}` 下行，`{"type":"data","data":…}` / `{"type":"resize","cols":…,"rows":…}` 上行；发送缓冲超过高水位时暂停 node-pty。网址带 `bin=1` 时输出改用二进制帧（整帧就是 UTF-8），`ready` 里多一个 `at`：接下来的第一个字符是这个 shell 输出的第几个。输出攒 10 ms 或 32 K 个字符发一次，停了一会儿之后的第一块马上发。服务端每 30 s ping 一次，两次没有回应就当断了。
- 连接断了（刷新页面、网络抖动）时服务端保留 PTY 与最近 256 KB 输出环形缓冲（默认宽限 60 s），页面通过 `sessionStorage` 记着终端 `id` 重连 `/ws/term?id=…` 后收到 `reattached: true` 与 `replay` 恢复屏幕；只是断线、屏幕还在时再带上 `after=<收到了第几个字符>`，还都记着的话只补错过的输出，不重放；用户主动关掉终端 tab 时先发 `{"type":"close"}` 立即结束对应 shell，再调 `/api/closeTerm`（`{id}`）——连接正断着时前一句发不出去，页面记着这个 id，连得上了再调；`jade --web` 退出时结束全部终端。最多同时 32 个。
- 界面的 `PanelHost.shells` / `startTerm` 在浏览器和桌面版里都走这里（`web.tsx` 的 `/api/shells` 和 `/ws/term`），不再经过 Tauri；壳里的 `term_*` 命令、`panel.rs` 的 portable-pty 已删掉。

### 4.7 HTML 预览

右边文件预览里的 HTML 在 iframe 里看，文件由 `jade --web` 进程里的另一个只读静态服务给（`apps/jade/plugins/webui/preview.ts`，原来桌面壳的 `preview.rs` 的 Node 版），浏览器和桌面版都能用：

- 第一次需要时起，只听 127.0.0.1、端口随机；网址是 `http://127.0.0.1:<端口>/<令牌>/<工作区 id>/<工作区里的相对路径>`（`/api/previewUrl` 按 `{ cwd, path }` 给出）。令牌 128 位、每次启动换一个；工作区 id 也是随机的，运行脚本的页面猜不到别的工作区的网址；只认 Host 是 `127.0.0.1:<端口>` 的请求（DNS rebinding）；只给调用过 `previewUrl` 登记的工作区里的文件（解开链接后也要在里面，`files.ts` 的 `inside`，`.git` 下的不给）；只读，只认 GET、HEAD；单个文件最大 50 MB。
- 和原来一样两种模式看 `?mode=run`：static（默认）CSP 只许这个服务上的样式、图片、字体，脚本不跑；run 时页面带 `sandbox="allow-scripts"` 的 iframe（没有 `allow-same-origin`），网上的资源照常加载，页面能 fetch 同一个工作区里的文件。两种都不许连 Tauri 的 ipc、不许嵌窗口自己、不许提交表单。
- `jade --web` 关掉预览服务也关掉；`jade/webui` 主页面 CSP 的 `frame-src` 只放行这个预览端口（`previewPort`）。
- 壳里的 `preview.rs`、`preview_root` 命令和 `panel.rs` 都已删掉；`web.tsx` 的 `PanelHost.previewUrl` 在两边都走 `/api/previewUrl`。

## 5. 桌面壳

- **启动页**是本地的 index.html（`src/main.tsx`）：找 jade（`jade_status`），找不到时是装 jade 的页（`Setup.tsx`，`npm install -g`），这一步必须在 jade 之外。找到后调 `web_start`：Rust 在家目录起 `jade --web --no-open [命令行给的文件夹]`（`JADE_DESKTOP_JADE` 照旧可以指向仓库里的 jade），读它 stdout 的第一行 `{"url": …}`，启动页 `location.replace` 过去。
- **旧的 jade**（没有 `--web`）不认这个旗子，起的是终端界面：第一行不是那个 JSON（或者 60 s 没有）就当失败，结束它，启动页说"可能太旧"，带 stderr 的最后几行，可以"重新启动"或"更新 jade"（同一个 npm install）。
- **权限**：127.0.0.1 的页面对 Tauri 是远程网址，默认调不了命令。`web_start` 读到端口后在运行时加一份 capability（`CapabilityBuilder`，只对 `http://127.0.0.1:<这个端口>/*` 和主窗口），放行的是浏览器做不到的那几个（`lib.rs` 的 `WEB_PERMISSIONS`）：窗口的标题栏按钮、`set_content_protected`、选文件夹和图片的对话框、拖放事件、`open_url`、`open_link`、`update_*`、应用的版本。`jade_status`、`jade_install`、`web_start` 只给本地的启动页（`capabilities/default.json`）。HTML 预览的服务在另一个随机端口上（由 jade 起，4.7），这份权限管不到它的页面。自定义命令要能被 capability 点名，`build.rs` 列了命令清单（`AppManifest`）；有了清单，本地页面要用的也得在 default.json 里写上。
- **没有另起一座桥**：页面里照常用 Tauri 自己的 `invoke`（有 `__TAURI_INTERNALS__` 就是在窗口里），`web.tsx` 在窗口里时补上 `pickFolder`（系统对话框）、附件的选图和拖放、`updates`、`conceal`、窗口按钮；浏览器里用浏览器的办法或不提供。工作区的文件、附件和远程预览图片的字节、"用默认程序打开"、终端、HTML 预览在两边都走 jade 的 `/api` / `/ws`。jade/webui 的 CSP 为此放行了 `ipc:`、`http://ipc.localhost`（Windows 上 Tauri 的 IPC）、`https://api.github.com`（桌面版的更新检查）和 `frame-src http://127.0.0.1:<预览端口>`（见 4.7）。
- **令牌**放在网页自己的 `localStorage`（按 origin 含端口隔离）：启动页（`tauri.localhost` 或开发时的 `localhost:1420`）打开带令牌的网址时页面把 `?token=` 收起来并从地址栏去掉，之后的 `/api` 和 `/ws` 都带它；不设 Cookie，别的本地端口拿不到。`jade --web` 重启后令牌变了，旧页面会收到 401，提示用户重新打开壳或命令行给的网址。
- **窗口里存的东西**（`jade.prefs`、更新检查的时间、加过的文件夹）原来在启动页那个 origin 的 localStorage 里。启动页打开网址时带在 `#carry=` 后面，网页（`src/carry.ts`，在 `prefs.ts` 读之前）只收自己还没有的键；文件夹并进 jade 记的 `state/web.json`（只并一次），设置在 jade 那边还没记过时交上去一次。之后设置由网页改：网页在桌面版里把整份交给壳（`remember_prefs`，壳的配置目录里的 `window-prefs.json`），启动页打开时先取来（`src/prefs.ts`，`remembered_prefs`）收进自己的 `localStorage`，主题和语言照它，不闪成别的颜色。
- **重启 Jade**：设置 → 关于里装好 jade 的新版本后，桌面版给"重启 Jade"（壳的 `web_restart`）：停掉 `jade --web` 和它起的工作区，回启动页，启动页照常再起，窗口和各个工作区都用上新版本。浏览器里 `jade --web` 没法从页面重启，提示用户自己重启它。
- **退出**：`jade --web` 自己退出时窗口回到启动页（`?exited=` 带退出码和 stderr 的最后几行）；关窗口、装更新时（`stop_jades`）关它的 stdin 等 5 s，还在就结束它（它关掉自己起的 `jade --desktop`）。重启后端口可能变，每次加一份新的 capability。
- Rust 这一侧删掉了 `jade_start`、`jade_send`、`jade_stop`、`initial_folder`、`open_file`、`read_image`、`fetch_image`、`list_dir`、`read_text`、`term_*`、`preview_root`（都在 jade 那边了，`panel.rs`、`preview.rs`、`remote_image.rs` 及 `reqwest`/`rustls` 依赖也已删掉）；桌面版的更新留在壳里，终端、HTML 预览和远程图片缓存两边共用同一份。

## 6. 插件的浏览器一半

### 6.1 清单和加载

```jsonc
{ "id": "acme/charts", "entry": "./index.ts", "client": "./client.js", "provides": ["charts@1"], "exposes": { "charts@1": ["list"] }, "requires": [] }
```

- `client` 是一个浏览器里跑的 ES 模块（已经打好包，不经过构建），`export default function (web) { ... }`。
- `exposes` 列出浏览器一侧（插件自己的 `client`、宿主界面）能经 `plugin/call` 调用的方法，按服务分组；没列出的方法一律拒绝（6.3）。
- `jade/webui` 从 `jade@1` 拿到激活的插件和它们的目录，把有 `client` 的列给页面；页面在 `Shell` 起来之前逐个 `import("/plugins/<id>/client.js")`。一个插件的 `client` 抛错只跳过它，界面照常（同膜的原则）。
- **项目层的插件不加载 `client`**（W7）：它在页面里能调用全部会话的 RPC（包括回答审批），等于在用户的界面里替用户操作。用户层、bundled 的照常加载，信任级别和进程内插件一样。
- `jade --safe` 时只有 bundled 插件，自然也只有它们的 `client`。

### 6.2 插槽（`web@1`，浏览器一侧的契约）

插槽的形状写在 jade-api 的一个新子路径 `@uncarved/jade-api/web`（只有类型），这是界面上唯一要管版本的契约。第一版的插槽：

| 插槽 | 登记什么 |
|---|---|
| `page` | 设置里或侧栏里的一整页：`{ id, title, icon, render(el, ctx) }` |
| `sidebar` | 侧栏里的一节 |
| `toolbar` | 会话标题栏右边的按钮或自定义控件：`{ id, title, icon, when, run / render }` |
| `panel` | 右栏的 tab 种类；给了 `files`（扩展名）时在文件预览里画这些文件 |
| `block` | 卡片块的画法：`{ type, render(el, block, ctx) }`，优先于内置块画法匹配（既可扩展新类型，也可覆盖内置的 `code`/`diff`/`markdown` 等）；无插件接管且不认识时退回按 `text` 画 |
| `composer` | 输入框底部操作栏（`.input-actions`）里的按钮或自定义控件，`commands` 是它替代的斜杠命令（"/" 列表里不列，同 `page`；命令也可以自己用 `Command.page` 说哪一页能做同一件事，例如设置项登记在 `settings@1` 的写 `"plugins"`），`align: "above"` 时在它上面自己占一行，`"top"` 时在输入框外面的上方：`{ id, title, icon, align, when, run / render }` |
| `status` | 底部状态栏里的交互式自定义组件：`{ id, align, order, render(el, ctx) }`（纯文字状态段仍用服务端 `ctx.status`，可用 `role` 声明语义角色；靠右、`order` 小于 0 的排在这些文字段前面） |
| `overview` | 概览页（未选中工作区时的首页）上的自定义卡片：`{ id, title, order, render(el, ctx) }` |
| `view` | 会话标题栏上的视图标签（如轨迹）：`{ id, title, description?, order?, render(el, ctx) }` |
| `messageAction` | 对话中每条用户/助手消息上的快捷操作按钮：`{ id, title, icon, role, when, run(message, ctx) }` |
| `theme` | 一套 CSS 变量的值（`styles.css` 已经全部用变量）；只收变量值，不收任意 CSS，免得盖住或冒充审批对话框 |
| `strings` | 界面文案和翻译 |

- `render` 收到的是一个 DOM 元素，插件用什么框架都行；返回一个清理函数。
- 内置插件经协议送来的英文（命令的说明、审批的标题和选项、设置项、常见的错误）在中文界面里按英文原文查译文（`webui/src/host-text.ts`、`jade/settings`、`jade/models`、`jade/schedule` 的 `zh.ts`），查不到照原样显示：协议和插件接口不带语言。改了这些英文要连译文一起改，`webui/test/translate.test.ts` 会查出对不上的。
- 审批、`ask` 的问题、插件清单变化这些对话框由界面自己画，不开插槽：插件不能遮挡或冒充它们。
- 插槽的 `single` / 优先级规则照 dsh：同一个 `id` 的页、tab、按钮、卡片或 `block.type` 只有一个，优先级高的（用户层 > bundled，同层按 `replaces`）胜，撤销胜者时低层备选自动恢复；服务端注册表（`commands@1`、`renderers@1`、`keys@1`、`cli@1`）也统一采用同样的 `user > bundled` 覆盖与回退语义（项目层永远不得覆盖 bundled/user）。

### 6.3 浏览器一半和自己的服务端一半说话

协议提供通用原语 `plugin/call { plugin, service, method, args }` 与事件推送 `plugin/subscribe` / `plugin/unsubscribe` / `plugin/event`：`jade/desktop` 经 `jade@1.call` / `jade@1.subscribe` 在宿主里检查：
- 只有**前端插件**（声明了 `frontend`、非项目层）能调用；`jade@1.call` / `jade@1.subscribe` 也只对前端插件开放；
- **只许调用这个插件自己提供的服务**（`provides` 里有的），且非核心、非项目层；`shell@1`、`approval@1`、`frontend@1`、`ui@1`、`provider@1` 不放行；
- 方法必须在该插件 `plugin.json` 的 `exposes[service]` 里（显式白名单），并且是服务对象自身的函数属性（拒绝原型链方法、getter，以及 `__proto__`/`Object.prototype` 上的名字）；
- 调用照常过膜（作用域、隔离、错误归属）；服务的方法参数和返回值要能 JSON 序列化（和进程外插件的要求一样，jade.md 第 6 节）。

这样定时任务页可以由 `jade/schedule` 的浏览器一半直接调 `schedule@1`，`schedule/*` 这些按功能开的方法就能删掉。

## 7. 拆开 services.ts

- 每个内置插件提供的服务的类型挪到它自己的目录（`plugins/<名字>/types.ts`），jade 的包导出 `@uncarved/jade/plugins/<名字>/types`（只有类型）。第三方插件 `import type` 用；`test/boundaries.test.ts` 改成"插件之间只能 import 别的插件的 `types.ts`"。
- `@uncarved/jade-api/services` 留一个主版本，保持一份 1.x 冻结副本（避免 `jade-api` 反过来依赖 `@uncarved/jade`），标为不推荐，下一个主版本删掉。（2026-12-21 删了，随这次的大版本一起发。）
- `frontend.ts`（输入框的补全、提交逻辑）、`usage.ts`、`diff.ts`、`mentions.ts` 这些运行时代码：只有前端用的跟着界面走，几个插件共用的变成服务（例如 `usage` 由 `jade/cost` 提供）。
- 之后 jade-api 只剩核心契约，改它就是改核心契约，加功能不碰它（W5）。

## 8. 代价和风险

- **多一个进程**：`jade --web` 清单声明 `"sessions": false`，宿主只激活它自身与所需依赖（跳过全部 40+ 会话/工具插件），启动耗时显著降低，且 `jade@1.plugins()` 仍基于计划清单列出带 `client`/`clientPages` 的插件。
- **启动多一跳**：壳要等 `jade --web` 起来才显示界面；启动页一直在，失败时显示 jade 的 stderr。
- **界面和壳的版本**：壳很少更新，界面随 jade 更新，壳放行的命令只增不改；界面要用新命令时先看 `getVersion()`（应用的版本）。
- **浏览器一半的权限**：和进程内插件一样大（进程内插件本来就能做任何事），靠层级规则（6.1）挡住克隆来的仓库。

## 9. 实施顺序

1. **`jade --web` 在浏览器里能用。** `jade/webui`（4.1–4.4）、`web.tsx` 入口（4.5）。验证：`jade --web` 在浏览器里开工作区、开会话、对话、审批、看文件；没有令牌的请求被拒绝；`Host` 不对的请求被拒绝。
2. **壳改为加载网址**（第 5 节）：运行时的 capability，HTML 预览服务、终端、更新留在壳里。验证：桌面版功能和现在一样；`jade_status`、`web_start` 这些命令对网页不可用。（已做，2026-12-18：开发模式实测窗口打开 jade 的页面、标题栏按钮、终端列表、预览、版本可用，`jade_status`、`web_start`、没放行的窗口命令被拒；结束 jade --web 后窗口回到启动页说原因，重新启动后命令照样可用；关窗口后不留 jade 进程。）
3. **浏览器一半和插槽**（第 6 节）、`plugin/call`。验证：把定时任务页改写成 `jade/schedule` 的 `client`，删掉协议里的 `schedule/*` 和 `jade/desktop` 对 `schedule@1` 的依赖。（已做，2026-12-18：`Manifest.client`、`jade@1.plugins()` 返回 `client`/`replaces`、`jade@1.call` 经膜调用非项目层插件自己的服务；`jade/webui` 提供 `/api/plugins` 和 `/plugins/<id>/client.js`（拒绝项目层与越界路径）；`@uncarved/jade-api/web` 导出 7 类插槽契约，`apps/desktop/src/slots.ts` 实现优先级裁决、主题变量过滤与事务回滚，接入 `Shell`/`Settings`/`Panel`/`Blocks`/`prefs`/`i18n`；`jade/schedule` 的 `client.ts` + `when.ts` 由 `build-plugins.ts` 打成浏览器 ESM `client.js`，`jade/desktop` 去掉 `schedule/*` 与 `schedule@1` 依赖。）
4. **界面的源码搬进 jade**（`apps/jade/webui/`），`apps/desktop` 只剩壳。（已做，2026-12-18：`apps/desktop` 的主界面源码、`web.html`、`public/theme.js` 和全部 UI 测试迁至 `apps/jade/webui/`，`apps/jade` 的 `build:web` 自己用 `webui/vite.config.ts` 构建到 `plugins/webui/ui/`，不再跨包调用 `apps/desktop`；`apps/desktop` 只保留 Tauri 壳 `src-tauri/` 与极简启动页 `index.html` + `src/{main,Setup,Window,icons,i18n,styles}`，构建产物缩至 ~46 kB JS。）
5. **拆 services.ts**（第 7 节）。（已做，2026-12-18：20 个内置插件的服务类型全部拆到 `apps/jade/plugins/<name>/types.ts`，`apps/jade/package.json` 导出 `@uncarved/jade/plugins/*/types` 并由 `build-plugins.ts` 产出 `plugins-dist/*/types.{d.ts,js}`；全部内置插件、`webui` 与测试迁离 `@uncarved/jade-api/services`；`usage` 迁入 `jade/cost`（`cost@1` 新增 `usageIn`/`usagesIn`/`costOf`/`currencyOf`/`money`），`diff` 迁入 `jade/undo`（`undo@1.patch`）和 `jade/fs`，`mentions` 迁入 `webui/src/mentions.ts` 和 `plugins/tui/mentions.ts`；`@uncarved/jade-api/{services,usage,diff}` 及 `mentions` 标 `@deprecated` 保持 1.x 冻结兼容；`test/boundaries.test.ts` 改为校验跨插件只能 type-only import `types.ts`、所有 `types.ts` 纯类型且无已弃用子路径引用。）
6. 模型页、设置页、插件页逐个迁成对应插件的 `client`，删掉剩下按功能开的协议方法。（已做，2026-12-18：模型页迁至 `jade/models`（`client.ts` + `price-draft.ts`、`models@1.options`），插件设置页迁至 `jade/settings`（`client.ts`、`settings@1.{plugins,set,run,progress}`），权限模式页迁至 `jade/modes`（`client.ts`、`modes@1.state`），Jade 更新迁至 `jade/update`（`updates@1.{check,install,status,log}`）；`jade/desktop` 删掉 `model/*`、`mode/*`、`plugins/*`、`update/*` 共 16 个按功能开的协议方法以及 `update@1`/`settings@1` 依赖，`initialize` 返回 `providers` 供宿主在内置插件被 `replaces` 时仍经 `plugin/call` 调用活跃提供者；`apps/jade/webui` 删掉 `Models.tsx`、`Price.tsx`、`Plugins.tsx`，`Settings.tsx` 只留宿主的通用页与关于页，其余由插件经 `web.page({ where: "settings" })` 挂载。）
7. **终端搬进 jade**。（已做，2026-12-18：node-pty 放进 `apps/jade` 的 `optionalDependencies`、按需加载，`apps/jade/plugins/webui/terminal.ts` 列 shell、起伪终端；`/api/shells` 和 `/ws/term` 接到界面现有的终端接口（`shells`、`startTerm`，`web.tsx` 里实现），浏览器、桌面版走同一份；壳里的 `portable-pty`、`term_*`、`panel.rs` 已删掉；屏幕恢复第二版再做。）
8. **HTML 预览搬进 jade**。（已做，2026-12-18：`apps/jade/plugins/webui/preview.ts` 用 Node 重写 `preview.rs`，在另一个随机端口上起只读静态服务（只听 127.0.0.1、令牌、工作区 id、不出工作区、.git 不给、限 50 MB）；`/api/previewUrl` 给网址，`PanelHost.previewUrl` 在浏览器和桌面版都走它；保留了 static（`sandbox=""`，不跑脚本、只许本服务的样式/图片/字体）和 `?mode=run`（`sandbox="allow-scripts"`）两种模式；壳里的 `preview.rs`、`preview_root` 和 `panel.rs` 已删掉，主页面 CSP 的 `frame-src` 只放行预览端口。）

## 10. 待定

- 手机访问：设计见 [remote.md](./remote.md)（第 1 到 3 步已做，2026-12-25）。
- 第 6.2 节的插槽第一版稳定性（2026-12-21 更新）：`page`、`composer`、`status`、`overview`、`view`、`panel` 六类插槽均已有内置插件真实使用并去掉 `@experimental`；其余 `sidebar`、`toolbar`、`block`、`messageAction`、`theme`、`strings` 仍标为 `@experimental`，待出现真实插件用法后再冻结。
- `jade/desktop` 可选依赖审计（2026-12-21 更新）：`modes@1`、`cost@1`、`activity`、`turn/diff`、`session/trace` 与 `model`/`mode`/`usage`/`trace` 通知已全部从 `jade/desktop` 迁入各自插件，仅保留会话期核心协作所需的可选依赖（`models@1` 仅作附图 `vision` 检查，`undo@1` 仅作 `turn` 卡片的改动文件摘要）。
