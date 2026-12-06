// JSON-RPC 在 @uncarved/jade-api/rpc：桌面版的前端插件也要用，插件不能 import 核心的模块（test/boundaries.test.ts）
export { RemoteError, Rpc, RpcFailure, type RpcError, type RpcHandler, type RpcOptions } from "@uncarved/jade-api/rpc";
