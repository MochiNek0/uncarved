// bun test 的预加载（bunfig.toml）：每个测试默认最多 30 秒，bun 默认 5 秒。
// macOS 的 CI 机器有时整体慢几十倍（2026-12-17：同一台机器第一遍 undo.test 370 秒、重跑 5.5 秒），
// 5 秒的上限让近百个测试一起超时、整套重跑；放宽后慢机器上只是慢。单个测试自己写的上限照旧
import { setDefaultTimeout } from "bun:test";

setDefaultTimeout(30_000);
