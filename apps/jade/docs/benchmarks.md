# 内存占用与启动时间

[← 回到 README](../README.md)

一个 `jade --serve` 进程里开 1、5、10、20 个会话，每个会话同时跑 5 轮带工具调用的真实模型对话，每轮结束等 1 秒后对整棵进程树采样，口径和提示词与 jcode 的 [bench_headless_memory.py](https://github.com/1jehuang/jcode/blob/master/scripts/bench_headless_memory.py) 相同。复现（在 `apps/jade` 下）：`bun scripts/bench-serve-memory.ts --sessions 1,5,10,20 --runtime node`（`--scripted` 换成不联网的假模型）。

| 工具 | 第一个会话 | 每多一个会话 | 和 jcode 比（每多一个） |
|---|---:|---:|---|
| **jade**（Node） | **75.6 MB** | **~2.2 MB** | 0.67× |
| jade（Bun，假模型） | 217.3 MB | ~4.8 MB | 1.45× |
| jcode | 71.3 MB | ~3.3 MB | 基准 |
| OpenCode | 637.1 MB | ~5.9 MB | 1.8× |
| pi | 84.0 MB | ~79.6 MB | 24.1× |
| Claude Code | 272.9 MB | ~169.3 MB | 51.3× |
| Codex CLI | 398.6 MB | ~194.1 MB | 58.8× |

| 工具 | 启动到能接收输入 | 和 jcode 比 |
|---|---:|---|
| jade（Node） | 289 ms | ~15× |
| jade（Bun） | 313 ms | ~16× |
| jcode | 19.1 ms | 基准 |
| pi | 596.4 ms | 31.2× |
| Codex CLI | 905.8 ms | 47.4× |
| OpenCode | 1047.9 ms | 54.9× |
| Claude Code | 3512.8 ms | 183.9× |

jade 的数字测于 2026-11-25（i5-1340P、32 GB、Windows 11，Node 22.22 / Bun 1.3.9，模型 egg-alpha-004）；其余各行抄自 [jcode 的 README](https://github.com/1jehuang/jcode)，它没写硬件和平台。两边口径不完全相同，只能粗看：

- jcode 量的是 Linux 上的 PSS（共享的内存按进程分摊）；Windows 上量的是工作集，共享的内存整份计入，数字偏大。同一次测量的私有字节：1 个会话 70 MB，20 个会话 118.5 MB。
- "每多一个会话" = （20 个会话 − 1 个会话）÷ 19，都取第 5 轮之后的值。jcode 没写它怎么算。
- 启动时间：jcode 量的是在交互界面里打的字出现在屏幕上（10 次启动）；jade 量的是从启动 `jade --serve` 到回复 `opened`（10 次，中位数），不是同一个指标。
- npm 装的 `jade` 用 Node 运行。Bun 一开始就多占约 150 MB。
