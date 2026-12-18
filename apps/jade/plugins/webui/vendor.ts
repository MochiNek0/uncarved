// ws 只经这里导入：构建时 scripts/build-plugins.ts 把 vendor.js 连同依赖打成一个文件。只用到类型的从 "ws" 直接 import type

export { WebSocketServer } from "ws";
