# `feat/remote` 分支代码 Review 报告

> **Review 范围**：分支 `feat/remote`（HEAD `dfec0d1`）相对 `main`（`583ccf8`）的全部修改  
> **包含内容**：10 个 commit、11 个未提交修改文件、3 个未跟踪文件（`drafts.ts`、`drafts.test.ts`、`socket.test.ts`）  
> **日期**：2026-12-25

---

## 一、总览

### 构建与测试现状

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| `bun run typecheck` | ✅ 通过 | `tsconfig.json`、`apps/jade/webui/tsconfig.json`、`apps/desktop/tsconfig.json` 均 0 errors |
| 分支相关测试套件（27 个文件 / 262 用例） | ⚠️ 260 pass / 1 skip / 1 fail | `webui-remote.test.ts` 中 `the local network` 在 Windows 下**必现 5000ms 超时** |

**失败用例根因**：实测 Windows 对未监听的 `127.0.0.2` / `127.9.9.9` 端口发起 TCP 连接需要约 `2054 ms` 才返回 `ECONNREFUSED`。该用例连续发起了 4 次此类请求（总耗时 > 8.2s），超过 Bun 默认 5000ms 超时。

### 问题统计

| 严重程度 | 数量 | 说明 |
| --- | --- | --- |
| **Critical** | 1 | 未认证本地 TCP 连接可打崩宿主进程 |
| **High** | 12 | 安全绕过、断线退化、崩溃、竞态、核心 UI/状态缺陷 |
| **Medium** | 20 | 并发竞态、连接/资源泄漏、移动端适配与生命周期问题 |
| **Low / Nit** | 18 | 边界条件、缓存清理、防御性校验、小瑕疵 |
| **测试问题** | 4 类 | 必败用例、假通过断言、状态污染/脆弱定时、覆盖缺口 |

---

## 二、Critical 问题

### 1. `browser.ts` 中 `sameProof()` 按 UTF-16 字符数校验长度，可被未认证本地连接打崩进程
- **位置**：[browser.ts](../apps/jade/plugins/computer/browser.ts#L80-L83)（调用点：`L413`、`L443`、`L578`）
- **问题**：`sameProof(a, b)` 用 `a.length !== b.length` 校验后直接调用 `timingSafeEqual(Buffer.from(a), Buffer.from(b))`。`b` 为 64 字节 ASCII hex，若传入 64 个多字节 UTF-8 字符（如 `"中".repeat(64)`），`a.length === 64` 通过，但 `Buffer.from(a).length === 192`，触发未捕获异常 `RangeError [ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH]`。
- **触发场景**：三处调用均同步运行在 TCP `data` 回调内且无 `try/catch`。任何本地未认证进程连接 `127.0.0.1:47615` 并发送 `GET /peer HTTP/1.1\r\nUpgrade: jade\r\n\r\n` + `{"proof":"<64 non-ASCII chars>","nonce":"00000000000000000000000000000000"}\n`，即可令宿主 jade 进程崩溃。
- **修复建议**：
  ```ts
  function sameProof(a: unknown, b: string): boolean {
    if (typeof a !== "string") return false;
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    return ab.length === bb.length && timingSafeEqual(ab, bb);
  }
  ```
- **同类隐患**：[devices.ts](../apps/jade/plugins/webui/devices.ts#L44) 的 `same(a, b)` 同样先比较 UTF-16 `length` 再调用 `timingSafeEqual`，且 `#load()` 未校验 `TOKEN.test(d.hash)`（手工改坏 `devices.json` 时每次 `check()` 都会抛 `RangeError`），建议一并改为比较 `Buffer` 字节长度并校验 hex 格式。

---

## 三、High 问题

### 2. `socket.ts`（未提交改动）死连接检测在真实浏览器中退化为 25s 而非 5s
- **位置**：[socket.ts](../apps/jade/webui/src/socket.ts#L58-L71)
- **问题**：
  ```ts
  ws.send('{"$ping":true}');
  wait(ws.bufferedAmount, big ? BIG_TRIES : 1);
  ```
  按 WHATWG WebSocket 规范，`ws.send('{"$ping":true}')` 会**同步**将 14 字节计入 `ws.bufferedAmount`，因此 `left` 永远 `>= 14`。即使 TCP 已半开/断网，本地内核发送缓冲区仍会立即接管这 14 字节，使 `ws.bufferedAmount` 很快归零。
- **触发场景**：5s 后 `wait()` 回调看到 `now (0) < left (14)` 为真，无论 `big` 是否为真都会执行 `wait(now, BIG_TRIES)`（`BIG_TRIES = 4`），将断线判定从 5s 拉长至 **25s**（单测因 mock 的 `bufferedAmount` 恒为 0 未能暴露）。
- **修复建议**：在 `ws.send('{"$ping":true}')` **之前**读取 `const before = ws.bufferedAmount`；在 `wait()` 中仅当 `now > 0 && now < left` 时续 `BIG_TRIES`，发完归零（`now === 0 && left > 0`）最多再等 1 次 `PONG_MS`（`wait(0, 1)`）。

### 3. 一次性配对码未绑定传输通道（`lan`），可导致明文 LAN 配对码升级为 HTTPS 远程令牌
- **位置**：[devices.ts](../apps/jade/plugins/webui/devices.ts#L151-L178)、[server.ts](../apps/jade/plugins/webui/server.ts#L699-L705)
- **问题**：`remoteCode({ lan: true })` 调用 `devices().newCode()` 时未记录 `lan`（`#code` 仅存 `{ hash, expiresAt, wrong }`），`claim(code, name, lan)` 也不校验配对码是否属于当前通道。
- **触发场景**：当 LAN 明文 HTTP 与 HTTPS `remoteOrigin` 同时开启时，局域网内截获或扫到 LAN 配对码的攻击者可直接向 HTTPS `remoteOrigin` POST `/api/pair/claim`，换取一枚 **`lan: false` 的 HTTPS 远程设备令牌**，离开局域网或关闭 LAN 后依然有效，破坏 [remote.md](../docs/design/remote.md#L142) 的隔离保证。
- **修复建议**：将 `newCode(lan = false)` 改为在 `#code` 上记录 `lan`（`server.ts:702` 传入 `p.lan === true`），并在 `claim()` 中拒绝 `c.lan !== lan` 的兑换。

### 4. 未认证 `/api/pair/request` 队列可被耗尽，拒绝后仍占满配额锁死 5 分钟
- **位置**：[devices.ts](../apps/jade/plugins/webui/devices.ts#L185-L196)、[devices.ts](../apps/jade/plugins/webui/devices.ts#L216-L225)
- **问题**：`decide(id, false)` 仅将条目标记为 `r.denied = true` 并留在 `#pending` 中直到 5 分钟过期，而 `request()` 检查的是 `this.#pending.size >= MAX_REQUESTS`（32）。
- **触发场景**：未认证客户端发送 32 次随机 token 的 `POST /api/pair/request` 即可填满队列。即使用户在 UI 上全部点击"拒绝"（列表显示为空），接下来 5 分钟内所有合法设备的配对申请仍全部返回 `null`。
- **修复建议**：`MAX_REQUESTS` 仅统计 `!r.denied` 的活跃条目；对已拒绝条目单独设上限和更短 TTL（如 FIFO 淘汰），并对 `/api/pair/*` 增加基础限流。

### 5. `Hub` 直接向 `jade --desktop` 的 NDJSON stdin 写入未清洗原始 `text`，存在帧撕裂与 RPC 注入风险
- **位置**：[hub.ts](../apps/jade/plugins/webui/hub.ts#L227-L245)、[hub.ts](../apps/jade/plugins/webui/hub.ts#L467-L475)
- **问题**：`#fromClient` 在非法 JSON（`L230`）、非对象 JSON（`L233`）、通知（`L244`）及 `#answer`（`L473`）四处直接调用 `this.#write(text)`，未剥离 `\n` 或重新 `JSON.stringify(msg)`。
- **触发场景**：
  1. 带换行的合法 JSON 会被拆成多行破坏 NDJSON 解析。
  2. 单个 WS 文本帧内夹带 `\n` + 伪造 JSON-RPC 请求可绕过 `#fromClient` 路由与 ID 重映射，与 `Hub.#nextId` / `#calls` 冲突，污染同 Hub 下其他客户端的 RPC 响应。
- **修复建议**：丢弃非法 JSON 和非对象消息，不再透传给 stdin；转发有效通知和 `#answer` 时统一写 `JSON.stringify(msg)`。

### 6. 刷新页面恢复未固定工作区（unpinned workspace）的会话时崩溃并清空保存位置
- **位置**：[web.tsx](../apps/jade/webui/src/web.tsx#L562-L567)、[web.tsx](../apps/jade/webui/src/web.tsx#L604-L617)、[app.ts](../apps/jade/webui/src/app.ts#L427-L428)、[app.ts](../apps/jade/webui/src/app.ts#L493)
- **问题**：`start()` 调用 `void refreshList()` 而不等待完成。`booting.finally` 误以为索引已加载，直接调用 `app.openSession(place.ws, place.session)`，既未等待 `!app.state.listing` 也未检查 `app.state.workspaces[place.ws]` 是否存在。
- **触发场景**：移动端浏览器后台回收并重载页面时，若上次打开的是未固定工作区（或该目录已在另一台设备删除），`start(ws)` 对 `state.workspaces[ws]!` 读取 `.cwd` 抛出 `TypeError`，弹出原始 JS 错误 toast，紧接着 `createEffect` 执行 `savePlace(undefined)` 永久丢掉恢复点。
- **修复建议**：将恢复逻辑移至 `!app.state.listing` 的 effect 中，检查 `if (app.state.workspaces[place.ws])`，并将 `savePlace` 持久化 effect 延迟到恢复尝试之后启动；同时在 `app.ts:start()` 中对 `state.workspaces[ws]` 做空值保护。

### 7. Markdown 预览 `sanitize()` 允许 MathML `href` 劫持主窗口导航，且遗漏 C0 控制字符 URL 绕过
- **位置**：[markdown.ts](../apps/jade/webui/src/markdown.ts#L382-L432)、[Shell.tsx](../apps/jade/webui/src/ui/Shell.tsx#L329-L336)
- **问题**：
  1. `ATTRS` 允许所有 `KEEP` 标签携带 `href`（包括 MathML 的 `mrow`、`mi` 等），而 `sanitize()` 仅对 `tag === "a"` 追加 `target="_blank" rel="noreferrer"`，`Shell.tsx:331` 也仅拦截 `a[href]`。预览含 `<math><mrow href="https://evil.com"><mtext>Open</mtext></mrow></math>` 的仓库 README 并点击时，会直接**把整个 Jade 窗口/WebView 导航到外部页面**。
  2. `keepAttr()` 仅剔除 `[\t\n\r]`，未剔除其他 C0 控制符（`\u0000-\u001f`）。WHATWG URL 解析器会忽略前导 C0，导致 `&#x01;javascript:alert(1)` 或 `&#x01;//evil.com/x` 绕过 scheme/`//` 检查（虽有 CSP 兜底，但破坏纵深防御）。
  3. `DROP` 遗漏 `xmp`、`noembed`、`noframes`、`plaintext`。
- **修复建议**：按标签限制属性（`href` 仅限 `<a>`，`src` 仅限 `<img>`）；`keepAttr()` 剔除/拒绝 `[\u0000-\u001f\u007f]`；补齐 `DROP`。

### 8. `extension/background.js` 中 `cdp.leave` / `leave()` 与新 jade 的 `cdp.open` 竞态，会卸载新 jade 的 debugger
- **位置**：[background.js](../apps/jade/plugins/computer/extension/background.js#L134-L143)、[background.js](../apps/jade/plugins/computer/extension/background.js#L177)、[background.js](../apps/jade/plugins/computer/extension/background.js#L256-L266)、[browser.ts](../apps/jade/plugins/computer/browser.ts#L461-L470)
- **问题**：peer jade 崩溃断开时，host 发送 `cdp.leave` 触发 `leave(true)`。`leave(true)` 会 `await mark(false)` 以及最长 1000ms 的 `Runtime.evaluate` 清 overlay，然后无条件执行 `chrome.debugger.detach`。由于 `sock.onmessage` 是非串行 `async`，在另一个 jade 完成 `cdp.open` 挂载 debugger 后，旧 `leave(true)` 恢复执行会清掉新 jade 的 overlay 并直接卸载其 debugger。host failover 快速重连（300ms）也会和旧 `leave()` 里的 `mark(false)` / 清 overlay 竞态。
- **修复建议**：在 `background.js` 中维护单调递增的 `tabEpoch`（`openJadeTab`/`followTab` 时自增），`leave()` 在每个 `await` 后检查 `epoch === tabEpoch`；更好的做法是将 `cdp.open`/`cdp.follow`/`cdp.close`/`cdp.leave` 串行化进同一条 Promise 链。

### 9. `Remote.tsx` 每 2s 轮询重建 `<For>` DOM，且存在未卸载泄漏、重复提交、QR 溢出崩溃等问题
- **位置**：[Remote.tsx](../apps/jade/webui/src/ui/Remote.tsx#L120-L215)、[L268](../apps/jade/webui/src/ui/Remote.tsx#L268)、[L307](../apps/jade/webui/src/ui/Remote.tsx#L307)、[L369](../apps/jade/webui/src/ui/Remote.tsx#L369)、[qr.ts](../apps/jade/webui/src/qr.ts#L61-L63)
- **问题**：
  1. **DOM 周期性销毁重建**：`refresh()` 每 2s 用全新 JSON 对象调用 `setSt(next)`，Solid `<For>` 按引用 diff，导致网卡 `<select>` 下拉项、待审批请求行、已配对设备行每 2s 全量卸载重建——打开下拉框会闪烁/关闭，焦点与选中文本重置，跨 2s 边界的点击被吞。
  2. **卸载泄漏与双点乱序**：`add()` 在 `await props.host.newCode(lan)` 后无 `gone` 判断，请求期间关闭设置页不会触发 `cancelCode()`，留下 5 分钟有效的配对码；按钮无禁用状态，连点可能乱序覆盖成已作废的旧码。
  3. **QR 自动收起判断有缺陷**：`next.devices.length > c.devices`（`L150`）在扫码前刚移除旧设备时数量不变（已用 QR 挂着不消失），或同时批准另一条"申请配对"时误关当前未用的 QR 且不调 `cancelCode()`。
  4. **长 URL 同步崩溃**：`qr(props.text)` 在 UTF-8 > 213 字节时抛错（`qr.ts:63`），`Qr` 的 `createMemo` 未 `try/catch`，会导致整个 Remote 设置页崩溃，连"复制链接"都无法渲染。
  5. **其他**：首次加载失败静默空白（`L145`）；`setLan()` 可被旧轮询覆盖（无请求序号守卫）；Approve/Decline/Remove 无 pending 防重入。
- **修复建议**：使用 `createStore` + `reconcile(next, { key: "id" })`；增加请求序号、`gone` 判断与按钮 pending 状态；`qr()` 外层加 `try/catch` 降级保留复制链接；后端 `status()` 返回当前码是否仍有效（或比较设备 ID 集合）。

### 10. `Panel.tsx` 给 `<Terminal>` 漏传 `props.shown &&`，隐藏终端持续重绘且重开后不 `refit`/`focus`
- **位置**：[Panel.tsx](../apps/jade/webui/src/ui/Panel.tsx#L345)（对比 `<FileTree>` `L328`、`<FilePreview>` `L335`）
- **问题**：`<Terminal>` 传了 `shown={t.ws === ws() && active() === t.id}`，漏掉了 `props.shown &&`。
- **触发场景**：收起右栏时 `cursorBlink` 仍以 530ms 持续触发重绘；收起期间调整窗口大小/旋转屏幕/弹起键盘后再打开右栏，`shown` 未发生 `false -> true` 跳变，跳过 `refit()` 和 `term.focus()`；收起状态切换工作区还会向 `<aside inert>` 内聚焦。
- **修复建议**：改为 `shown={props.shown && t.ws === ws() && active() === t.id}`。

### 11. `Slots.tsx` / `Settings.tsx` 仍用 `mousedown` 处理点外关闭，iOS Safari 无法关闭菜单与设置遮罩
- **位置**：[Slots.tsx](../apps/jade/webui/src/ui/Slots.tsx#L81)、[Slots.tsx](../apps/jade/webui/src/ui/Slots.tsx#L102)、[Settings.tsx](../apps/jade/webui/src/ui/Settings.tsx#L332)、[Shell.tsx](../apps/jade/webui/src/ui/Shell.tsx#L289-L292)
- **问题**：[Menu.tsx](../apps/jade/webui/src/ui/Menu.tsx#L77) 已特意从 `mousedown` 改为 `pointerdown` 以兼容 iOS Safari（点击非交互元素不触发 `mousedown`），但 `Slots.tsx:openMenu`（模型选择器、权限模式菜单等）和 `Settings.tsx` 遮罩仍绑定 `mousedown`。另外 `Shell.tsx:290` 靠全局 `window` `click` 监听调用 `keepInView`，会被 `stopPropagation()` 绕过且每次点击全页强制回流。
- **修复建议**：统一改为 `pointerdown` / `onPointerDown`；在 `openMenu` 内直接调用 `keepInView(pop)` 并在 `close()` 清理其 `ResizeObserver`。

### 12. `back.ts` + `Shell.tsx` 返回键管理在刷新恢复时可能永久死锁 `leaving = true` 或跳离页面
- **位置**：[back.ts](../apps/jade/webui/src/back.ts#L5-L27)、[Shell.tsx](../apps/jade/webui/src/ui/Shell.tsx#L295-L309)
- **问题**：
  1. `Shell.tsx:308` 的 `createEffect` 挂载即执行（无 `{ defer: true }`）。若页面重载时 `history.state` 残留 `{ layer: true }`（例如刷新前开着设置或抽屉），`sync()` 会设 `leaving = true` 并调用 `history.back()`：有前驱页时会直接跳离 Jade；若 `history.length === 1` 则 `popstate` 永不触发，`leaving` 永久卡死为 `true`。
  2. `changed` 调度的 `setTimeout(sync, 0)` 在 `dispose()` 中未取消；多层浮层快速连续返回会在宏任务前直接退出应用；且 `covered` 遗漏了全屏图片预览 `Viewer`、`Folders`、`Dialogs`。
- **修复建议**：用实例唯一 token 标记 `{ layer: token }`，初始化若检测到非本实例残留 marker 用 `history.replaceState(null, "")` 清理而非 `history.back()`；`dispose()` 取消 timer；将 `Viewer`/`Folders`/`Dialogs` 纳入返回栈。

### 13. `Composer.tsx` & `Shell.tsx` 附件上传/草稿在删除文件夹或切换会话时泄漏与串会话
- **位置**：[Composer.tsx](../apps/jade/webui/src/ui/Composer.tsx#L81-L85)、[Composer.tsx](../apps/jade/webui/src/ui/Composer.tsx#L148)、[Composer.tsx](../apps/jade/webui/src/ui/Composer.tsx#L298-L331)、[Shell.tsx](../apps/jade/webui/src/ui/Shell.tsx#L985-L994)
- **问题**：
  1. `dropDraft(key)` 释放了图片 `ObjectURL`，但**没有调用 `f.cancel()` 取消进行中的文件上传**，删除会话后上传仍继续向服务端写入孤儿文件。
  2. `deleteFolder`（`Shell.tsx:985-994`）完全未调用 `dropDraft`，该目录下所有会话及 `ws:${ws}` 的草稿、`blob:` URL、上传任务、`sessionStorage` 记录全部泄漏；`Composer.tsx:148` 迁移 `was` 会话草稿时也只删了内存 Map 没清 `saveDraft(was, "")`，长期累积可能撑爆 `sessionStorage` 5MB 配额。
  3. `readPaths()` / `onPaste()` 在 `await sendableImage(...)` / `attachmentOf(...)` 前未捕获 `currentKey` 与卸载标记：异步处理大图期间切换会话，附件会**串到新会话**；`onPaste` 多图 `Promise.all` 若某一张失败，其余已创建的 `ObjectURL` 不会被释放。
- **修复建议**：`dropDraft` 中遍历调用 `f.cancel()`；`deleteFolder` 清理所有关联会话及 `ws:` 草稿；`was` 迁移时调用 `saveDraft(was, "")`；`readPaths`/`onPaste` 捕获 `targetKey` 与 `disposed`（切换会话则走 `giveBack(targetKey, ...)`，多图改用 `Promise.allSettled`）。

---

## 四、Medium 问题

### WebUI 后端（`apps/jade/plugins/webui/`）

| # | 问题 | 位置 | 说明与建议 |
| --- | --- | --- | --- |
| 14 | 未认证 Slow-POST 耗尽 LAN 连接槽 | [server.ts](../apps/jade/plugins/webui/server.ts#L40)、[L217-L227](../apps/jade/plugins/webui/server.ts#L217-L227)、[L650](../apps/jade/plugins/webui/server.ts#L650) | 全局 `requestTimeout` 设为 1 小时但 `readBody()` 无超时。未认证 LAN 客户端开 200 个连接慢发 `/api/pair/claim` 可占满 `LAN_CONNECTIONS = 200` 长达 1 小时。建议给 `readBody()` 设 15–30s 超时，仅已认证 `/api/upload` 放宽。 |
| 15 | 撤权后终端存活 10 分钟、上传不中断 | [server.ts](../apps/jade/plugins/webui/server.ts#L449-L469)、[L707-L716](../apps/jade/plugins/webui/server.ts#L707-L716)、[L865-L875](../apps/jade/plugins/webui/server.ts#L865-L875) | `remoteRevoke` 只关闭 WS：`/ws/term` 断连进入 `detach()` 保留 PTY 10 分钟；`/api/upload` 流未按设备追踪。建议撤权时立即 `destroy()` 该设备的终端并 `req.destroy()` 其在途上传流。 |
| 16 | `session/delete` 异步释放窗口竞态（未提交） | [hub.ts](../apps/jade/plugins/webui/hub.ts#L307-L311) | `await Promise.all([this.release(ids), this.#o.onDelete?.(ids)])` 最长等 5.5s。期间 `$/cancel` 失效、最后客户端断开后 `#alive()` 误判为空闲、Hub 退出后 `.then()` 仍调 `#forward`，且缺 `.catch()` 会导致未处理拒绝及 RPC 挂起。 |
| 17 | `remoteLan` 并发开关竞态 | [server.ts](../apps/jade/plugins/webui/server.ts#L633-L666)、[L682-L697](../apps/jade/plugins/webui/server.ts#L682-L697) | `remoteLan` 未串行化：`on: true` 等待 `choices()` 期间后发的 `on: false` 会先关 LAN，随后旧 `on: true` 写回 `web.json` 并重开监听；`syncLan()` 在 `await choices()` 后未复查 `lanSetting.on`，`L660` 发现 `closing` 时也未销毁 `open` socket。 |
| 18 | `webState` 遇瞬时读错仍静默清空 `web.json` | [index.ts](../apps/jade/plugins/webui/index.ts#L62-L84) | 未提交改动已修复 `devices.ts` 在 Windows 文件锁下清空 `devices.json` 的问题，但 `webState.load()` 仍吞掉所有非 `ENOENT` 错误返回 `{}`，可能覆写清空 `folders`/`lan`/`prefs`。 |
| 19 | `Hub.#alive()` 遗漏全局 Ask；`#replaced()` 误删会话 | [hub.ts](../apps/jade/plugins/webui/hub.ts#L621-L637)、[L735-L767](../apps/jade/plugins/webui/hub.ts#L735-L767) | `#alive()`/`#settle()` 仅检查打开会话内的 ask，全局 ask（`a.session === undefined`）会在最后页面断开 `idleMs` 后被提前关闭；`#replaced()` 未判 `prev !== st`，且 `st.viewers = prev.viewers` 覆盖已有 viewers 而非合并。 |

### WebUI 前端（`apps/jade/webui/src/`）

| # | 问题 | 位置 | 说明与建议 |
| --- | --- | --- | --- |
| 20 | 启动/重连中移除工作区崩溃；重连中删除卡死 | [app.ts](../apps/jade/webui/src/app.ts#L480-L496)、[L847-L848](../apps/jade/webui/src/app.ts#L847-L848)、[L985-L989](../apps/jade/webui/src/app.ts#L985-L989) | `start()` 等 `initialize` 期间工作区被删会抛 `TypeError` 并可能泄漏连接；`remover()`/`renameSession()` 直接 `connect(ws)`，断线重连中点击删除会令侧边栏永久卡在 `Deleting…`。 |
| 21 | `refreshPage()` 未清理 `s.details` 缓存 | [store.ts](../apps/jade/webui/src/store.ts#L291-L306)、[app.ts](../apps/jade/webui/src/app.ts#L1537) | 断线期间已展开的工具若从 `running` 变为 `done`，`refreshPage()` 替换 item 却未删 `s.details[id]`，`app.details()` 命中旧缓存永久陈旧；被淘汰旧条目的 `details` 也会泄漏内存。 |
| 22 | `startWebTerm` 缺连接超时与唤醒探测 | [web.tsx](../apps/jade/webui/src/web.tsx#L133-L190) | 移动端切网时 WS 卡在 `CONNECTING` 可达 60–120s，切回前台时 `ask()` 见 `readyState !== OPEN` 直接跳过，终端长期卡死在重连提示。建议对齐 `socket.ts` 的 `CONNECT_MS`/`STALE_MS`。 |
| 23 | 取消上传 Promise 永不 settle；0 字节显示 `NaN%` | [web.tsx](../apps/jade/webui/src/web.tsx#L77-L97)、[Composer.tsx](../apps/jade/webui/src/ui/Composer.tsx#L444) | `x.abort()` 触发 `abort` 而非 `error`/`load`，缺少 `x.onabort` 导致 Promise 永久泄漏；0 字节文件 `e.loaded / e.total` 为 `0/0 = NaN`。 |
| 24 | 移动端布局、卸载竞态、IME 与防连点 | [styles.css](../apps/jade/webui/src/styles.css#L1473)、[L2240](../apps/jade/webui/src/styles.css#L2240)、[L2308](../apps/jade/webui/src/styles.css#L2308)、[L5902-L5907](../apps/jade/webui/src/styles.css#L5902-L5907)；[Pair.tsx](../apps/jade/webui/src/ui/Pair.tsx#L62-L99)；[Folders.tsx](../apps/jade/webui/src/ui/Folders.tsx#L52-L86)、[L102](../apps/jade/webui/src/ui/Folders.tsx#L102)；[Terminal.tsx](../apps/jade/webui/src/ui/Terminal.tsx#L113-L128)、[L176-L197](../apps/jade/webui/src/ui/Terminal.tsx#L176-L197)；[Composer.tsx](../apps/jade/webui/src/ui/Composer.tsx#L374)；[Shell.tsx](../apps/jade/webui/src/ui/Shell.tsx#L896-L901)、[L985-L994](../apps/jade/webui/src/ui/Shell.tsx#L985-L994)；[Dialogs.tsx](../apps/jade/webui/src/ui/Dialogs.tsx#L162) | ① `.dialog`/`.input-box` 用 `vh` 且 `.pair` 不可滚动，软键盘弹出后会被 `#root` 裁剪（改用 `%`/`dvh` 和可滚动容器）；② `Pair.tsx` 缺 `gone` 标志导致卸载后仍轮询；③ `Folders.tsx` 过期请求回退导航 + 首次失败隐藏 Go 按钮；④ `Terminal.tsx` 卸载未递增 `run` + `clientHeight === 0` 除零抛 `RangeError`；⑤ Safari IME 缺 `keyCode === 229` 及 `Escape` 的 `isComposing` 守卫；⑥ 删除文件夹按钮等待期间可双击弹双确认框。 |

### Computer / Desktop 插件（`apps/jade/plugins/computer/` & `desktop/`）

| # | 问题 | 位置 | 说明与建议 |
| --- | --- | --- | --- |
| 25 | `joinBridge` failover 休眠期暴露瞬态 `error()` | [browser.ts](../apps/jade/plugins/computer/browser.ts#L621-L658)、[index.ts](../apps/jade/plugins/computer/index.ts#L113-L120) | `sleep(TAKE_OVER_MS)` 200ms 期间 `now`/`failed` 仍保留失败值，导致 `bridge.error()` 为真，若遇 `startBrowser()` 会直接杀掉正在 failover 的桥接器。 |
| 26 | `connectPeer` 将干净 EOF 当作不可重试错误 | [browser.ts](../apps/jade/plugins/computer/browser.ts#L593-L604) | host 在 `accept()` 后立刻 `close()` 时，peer 可能收到 0 字节 EOF 而非 `ECONNRESET`，`refused` 为 `false`，报错长达 30s。应将 `head.length === 0` 关闭也视为 `refused = true`。 |
| 27 | `openUserChrome` 加入已运行 host 时多开 Chrome | [index.ts](../apps/jade/plugins/computer/index.ts#L212-L233) | 配置 `browserProfile` 且 host 启动 >32s 时，`await bridge?.ready()` 后未调 `await tab.refresh()`，`until(...)` 0 次循环直接退出并多拉起一个 Chrome 窗口。 |
| 28 | Host 本地 `ChromeTab` 收到 peer 的 CDP 事件 | [browser.ts](../apps/jade/plugins/computer/browser.ts#L422-L426) | 对 peer 做了 `conn.user === sock` 过滤，但对本地 `listeners` 无条件广播，可能污染 host 侧状态（如 `this.dialog`）。应补 `conn.user === LOCAL`。 |
| 29 | `desktop/uploads.ts` 遇 `ENOENT` / `EBUSY` 中止整批清理 | [uploads.ts](../apps/jade/plugins/desktop/uploads.ts#L71)、[L86-L91](../apps/jade/plugins/desktop/uploads.ts#L86-L91) | 多 jade 共享 `$JADE_HOME/uploads`，`stat`（应为 `lstat` 并容错 `ENOENT`）与 `rm` 均无单条目 `try/catch`，单个目录被占用或已被另一进程删掉就会中断剩余清理并跳过时间戳更新。 |
| 30 | `desktop/thumb.ts` `watchWorker()` 被持续任务无限延期 | [thumb.ts](../apps/jade/plugins/desktop/thumb.ts#L164-L179)、[L217-L223](../apps/jade/plugins/desktop/thumb.ts#L217-L223) | 每次 `thumbnailLater()` 都无条件重置 30s 卡死检测定时器。若队首图片卡死 worker，只要 30s 内不断有新请求进入，恢复逻辑永远不会触发。应仅在 `jobs.size === 1` 时启动。 |

### 桌面端 Tauri（`apps/desktop/`）

| # | 问题 | 位置 | 说明与建议 |
| --- | --- | --- | --- |
| 31 | `lib.rs` 退出监控线程把健康新进程踢回 `?exited=` | [lib.rs](../apps/desktop/src-tauri/src/lib.rs#L552-L572)、[L759-L778](../apps/desktop/src-tauri/src/lib.rs#L759-L778) | `web_start` 先写 `launcher` 再查 `running`；退出线程清空 `running` 后睡 300ms，醒来只查 `stopping` 不查 `running.is_some()` 就调 `back_to_launcher`。若旧进程刚好在中间退出、新进程已起，300ms 后会被踢回报错页。 |
| 32 | `hold.rs` 恢复丢失的 `Key::Up` 后未复位 `QUIET` | [hold.rs](../apps/desktop/src-tauri/src/hold.rs#L133-L143)、[L191-L198](../apps/desktop/src-tauri/src/hold.rs#L191-L198) | Windows UIPI 丢掉 `Key::Up` 后超时逻辑恢复了 `Phase::Idle`，但 `QUIET` 永久停在 `false`，导致此后全系统每次按键都发 `Key::Other` 唤醒 worker 线程。 |
| 33 | `apps/desktop/src/main.tsx` 安装与重启并发竞态 | [main.tsx](../apps/desktop/src/main.tsx#L102-L123)、[L136-L162](../apps/desktop/src/main.tsx#L136-L162) | `install()` 在 `await tauriSetup.status(false)` 期间未设 `busy(true)`，点"重新启动"会并发运行 `npm install -g @uncarved/jade` 和 `jade --web`；另 `start(false)` 在 `found` 为 `undefined` 时仍多余重试一次 `web_start`。 |

---

## 五、Low / Nit 问题

### WebUI 后端
- [uploads.ts](../apps/jade/plugins/webui/uploads.ts#L22-L32)：`path.extname(name).slice(0, 20)` 在去末尾空格之后执行，可能切出以空格结尾的文件名（Windows 静默去尾空格导致路径不一致）或切裂 UTF-16 代理对。
- [lan.ts](../apps/jade/plugins/webui/lan.ts#L39-L53)：`routedAddress()` 中超时关闭 socket 后若队列里的 `connect` 回调执行，`s.address()` 会同步抛 `ERR_SOCKET_DGRAM_NOT_RUNNING`；且 `timer` 未 `unref()`。
- [server.ts](../apps/jade/plugins/webui/server.ts#L603)、[L662](../apps/jade/plugins/webui/server.ts#L662)：`--port 80` 时 `lan.host` 拼了 `:80`，浏览器 `Host`/`Origin` 不带 `:80` 会被 403 拒绝。
- [devices.ts](../apps/jade/plugins/webui/devices.ts#L106-L107)、[L132-L139](../apps/jade/plugins/webui/devices.ts#L132-L139)、[L206](../apps/jade/plugins/webui/devices.ts#L206)：`check()` 先改内存 `lastSeen` 再 `#save()`（保存失败后下次不重试）；`renameSync` 失败遗留 `.tmp`；`outcome()` 未按 `lan` 隔离 pending 状态。
- [hub.ts](../apps/jade/plugins/webui/hub.ts#L292-L306)：`#submits` 未按 `session` 隔离 `requestId` 且接受空串 `""`。
- [files.ts](../apps/jade/plugins/webui/files.ts#L298)：Windows `browse("")` 留下 26 个未取消的 1s `sleep` timer。

### WebUI 前端
- [markdown.ts](../apps/jade/webui/src/markdown.ts#L476-L478) + [Conversation.tsx](../apps/jade/webui/src/ui/Conversation.tsx#L336-L346)：流式长代码块每段末尾保留 `\n` 又包在 `display: block` 的 `<span>` 里，每 1500 字符边界多渲染一个空行。
- [web.tsx](../apps/jade/webui/src/web.tsx#L316-L340)：未配对首次打开页面仍先发 4 个必 401 的 `/api/*` 请求；旧设备扫码配对时若 `/api/info` 超时，已从 hash 拿走的 `#pair=` 会丢失。
- [images.ts](../apps/jade/webui/src/images.ts#L10-L25)、[L55-L66](../apps/jade/webui/src/images.ts#L55-L66)：旧 iOS Safari / 部分 WebView 不发 `<input>` `cancel` 事件会泄漏隐藏 DOM 和 Promise；`shrinkImage` 未在 `finally` 清零 `canvas.width/height` 释放显存。
- [app.ts](../apps/jade/webui/src/app.ts#L560-L574)：工作区目录被删除后 `/ws` 持续 404，但 `refused()` 只检查 `/api/info` 401，重连会永久每 30s 空转。
- [styles.css](../apps/jade/webui/src/styles.css#L4425-L4432)：`.panel-term-keys button` 缺 `display: inline-flex; align-items: center` 与平板端 `min-height: 36px`。
- [Files.tsx](../apps/jade/webui/src/ui/Files.tsx#L349-L359)：`FilePreview` 的 `imageUrl()` 缺 `gone`/序号保护，快速切换或关闭可能泄漏或误释放 `blob:` URL。
- [Terminal.tsx](../apps/jade/webui/src/ui/Terminal.tsx#L68-L71)：触控栏点亮 `Ctrl` 后再按 `Esc`/`Tab`/方向键不会自动熄灭 `ctrl()`。
- [prefs.ts](../apps/jade/webui/src/prefs.ts#L83)、[clipboard.ts](../apps/jade/webui/src/clipboard.ts#L13-L18)、[resume.ts](../apps/jade/webui/src/resume.ts#L50)：防御性 `try/catch` / `try/finally` / plain-object 校验缺口。
- [Menu.tsx](../apps/jade/webui/src/ui/Menu.tsx#L25-L28)：`keepInView` 的 `ResizeObserver` 仅在回调中检测到断开时才 `disconnect()`，关闭菜单时应显式清理。

### 插件 & 桌面端
- [scratch/index.ts](../apps/jade/plugins/scratch/index.ts#L27)：在 `session(ctx)` 而非 `process(ctx)` 调用 `approval.allowRead($JADE_HOME/uploads)`，每次开 tab/子代理都向全局 `readRoots` 重复 push 相同路径并写入冗余 settings 事件（同时顺带给了所有工作区跨工作区免审批读取 `uploads/` 的权限）。
- [uploads.ts](../apps/jade/plugins/desktop/uploads.ts#L44-L54)：`uploadsOf()` 在 `$JADE_HOME/uploads` 不存在时仍全量流式扫描被删会话的大 `.jsonl` 文件。
- [sessions/index.ts](../apps/jade/plugins/sessions/index.ts#L90)：`titleOf` 用 `" "` 而非 `"\n"` 拼接多段用户文本，可能破坏行首锚定的 `ATTACHED` 正则。
- [browser.ts](../apps/jade/plugins/computer/browser.ts#L519-L521)：`connectPeer` 握手定时器缺少 `timer.unref?.()`。
- [lib.rs](../apps/desktop/src-tauri/src/lib.rs#L121-L136)、[L588-L623](../apps/desktop/src-tauri/src/lib.rs#L588-L623)、[hold.rs](../apps/desktop/src-tauri/src/hold.rs#L290-L299)、[update.rs](../apps/desktop/src-tauri/src/update.rs#L76-L81)：Windows 注册表 PATH 单条含 `"` 时 `join_paths` 会丢掉整条刷新 PATH；退出时 `prestart` 在 `spawn` 前未查 `stopping`；重复 `show_note(None)` 会不断推迟 120s 空闲销毁；`update_download` 在 `total` 缺失/不匹配时可能漏发最后一次进度事件。

---

## 六、测试质量与覆盖缺口

### 1. 必败用例
- [webui-remote.test.ts](../apps/jade/test/webui-remote.test.ts#L254-L318)：Windows 下 `127.0.0.2` / `127.9.9.9` 返回 `ECONNREFUSED` 耗时 ~2054ms，4 次调用超 5000ms。建议给 `request` 加短超时或调高该用例超时。

### 2. 假通过 / 名不副实的断言
- [webui-remote.test.ts](../apps/jade/test/webui-remote.test.ts#L369-L384)：用例名声称验证"带 token 的响应不压缩（BREACH 防护）"，实际并未请求任何 `/api/pair/*` 路由。
- [reconnect.test.ts](../apps/jade/webui/test/reconnect.test.ts#L211)：`if (now.id !== id) expect(now.was).toBe(id)` 在未替换时会静默跳过断言。

### 3. 跨用例状态污染、脆弱定时与资源泄漏
- [drafts.test.ts](../apps/jade/webui/test/drafts.test.ts#L7-L11)：`afterEach` 调用 `saveDraft(k, "")` 后未调用 `flushDrafts()`，留下 300ms 延迟定时器污染后续测试。
- [resume.test.ts](../apps/jade/webui/test/resume.test.ts#L37)：泄漏内存缓存 key `"s"`。
- [socket.test.ts](../apps/jade/webui/test/socket.test.ts#L11)（`pongMs: 40`）、[webui-hub.test.ts](../apps/jade/test/webui-hub.test.ts#L129-L140)、[webui-files.test.ts](../apps/jade/test/webui-files.test.ts#L252)、[desktop-items.test.ts](../apps/jade/test/desktop-items.test.ts#L219)（`< 5ms` 墙钟断言）、[back.test.ts](../apps/jade/webui/test/back.test.ts#L71)：存在较紧的固定 `sleep` 或定时器竞态。
- [computer-browser.test.ts](../apps/jade/test/computer-browser.test.ts#L182-L234) 与 [tui-ui.test.ts](../apps/jade/test/tui-ui.test.ts#L218-L225)：失败路径存在资源/临时目录泄漏。
- [uploads-sweep.test.ts](../apps/jade/test/uploads-sweep.test.ts#L9-L10)：若 `mkdtemp` 前失败，`afterEach` 会执行 `rm("")`。

### 4. 主要测试覆盖缺口
- **Hub**：背压（`#pressure()`）、`session/watch` 断连清理、`$/cancel` ID 映射、并发同 `requestId` 提交的 `waiters` 分支、`#ping()` 死客户端踢除与上传免踢逻辑。
- **远程配对与撤权**：`remoteCancelCode`、LAN 上的 `pair/request` + `remoteDecide` + `pair/outcome`、撤权时中断 `/ws/term` 与 `/api/upload`、损坏 `devices.json` 恢复。
- **前端**：`socket.ts` 在真实 `bufferedAmount` 增长场景下的断线探测；`drafts.ts` 带附件与纯空白 `giveBack`；`resume.ts` 节流与 `pagehide` flush。
- **Computer / Desktop**：peer 崩溃后 `cdp.leave` 与新 peer `cdp.open` 竞态；`hold.rs` 的 `QUIET` 恢复与 `NOTING` 空闲销毁。

---

## 七、已核验无问题的部分

- **配置隔离**：`remoteOrigin` 与 `remoteTerminal` 无法被项目 `.jade/config.json` 覆盖（`apps/jade/src/config.ts:40` 拒绝非 `project: true` 的配置键）。
- **认证与响应头**：不使用 cookie；`Host`/`Origin`/`Content-Type` 与 WS 子协议校验完备；`bearer.<token>` 不会回显在 `Sec-WebSocket-Protocol`；不信任 `Tailscale-User-*` / `X-Forwarded-*`；设置了 `Referrer-Policy: no-referrer` 与 `Cross-Origin-Resource-Policy: same-origin`；配对响应跳过 gzip。
- **路径遍历与命令注入**：`files.ts`、`serveStatic`、`servePluginClient` 正确拦截了穿越、符号链接逃逸、FIFO 阻塞、UNC/SMB 路径与 NTFS ADS；`lan.ts` 仅用 `node:os` + `node:dgram`，无命令执行。
- **TUI 宽度与 ANSI 处理**：`width.ts`、`markdown.ts`、`tui.ts` 与 `wrap-ansi@10.0.2` 行为一致；`widths` 缓存为定长 `Uint8Array(0x10000)` 无泄漏。
- **Cargo 依赖**：`apps/desktop/src-tauri/Cargo.toml` 仅给已锁定版本的 `windows-sys` 增加 `Win32_System_Registry` feature，无需更新 `Cargo.lock`。

---

## 八、建议优先修复清单

- [ ] **P0 — 安全 / 崩溃 / 必现 bug**
  - [ ] #1 `browser.ts` `sameProof()` 与 `devices.ts` `same()` 改为字节长度校验
  - [ ] #2 `socket.ts` 修正 `bufferedAmount` 读取时机，避免 25s 断线退化
  - [ ] #3 `devices.ts` / `server.ts` 将 `lan` 绑定到一次性配对码
  - [ ] #4 `devices.ts` 配对请求队列仅统计活跃 `!r.denied` 条目
  - [ ] #5 `hub.ts` 禁止向 stdin 透传原始 `text`，统一 `JSON.stringify`
  - [ ] #7 `markdown.ts` 限制 MathML `href` 并过滤 C0 控制字符与遗漏的 `DROP` 标签
  - [ ] 测试：`webui-remote.test.ts` 修复 Windows 下 `127.0.0.2` 超时
- [ ] **P1 — 核心交互与稳定性**
  - [ ] #6 `web.tsx` / `app.ts` 未固定工作区会话恢复崩溃
  - [ ] #8 `background.js` 用 `tabEpoch` / 串行化修复 `cdp.leave` 与 `cdp.open` 竞态
  - [ ] #9 `Remote.tsx` 用 `createStore` + `reconcile` 避免 2s 重建 DOM，修复 `qr()` 溢出崩溃与卸载泄漏
  - [ ] #10 `Panel.tsx` 给 `<Terminal>` 补齐 `props.shown &&`
  - [ ] #11 `Slots.tsx` / `Settings.tsx` 改用 `pointerdown`
  - [ ] #12 `back.ts` / `Shell.tsx` 修复重载残留 `history.state` 死锁
  - [ ] #13 `Composer.tsx` / `Shell.tsx` 补全取消上传与删除文件夹时的草稿清理，修复异步附着串会话
  - [ ] #16 `hub.ts` 完善未提交 `session/delete` 异步窗口的取消、存活计数与错误处理
  - [ ] #31 `lib.rs` 退出监控线程睡醒后复查 `web.running.is_some()`
