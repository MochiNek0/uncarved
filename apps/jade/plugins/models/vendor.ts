// 内置服务的 provider 只经这里导入（provider.ts 用到时才 import）。构建时 scripts/build-plugins.ts 把编译出的 vendor.js
// 连同依赖打成一个文件：Anthropic 的 SDK 由两百七十多个小模块组成，开机后第一次启动时逐个读磁盘、被杀毒软件逐个扫描，
// 第一条消息要等它们读完。uncarved 不打进来（ProviderError 要和内核是同一个类）。
// jpeg-js、pngjs 给 images.ts 在发出前缩小图片，都是纯 JavaScript。

export { anthropicProvider } from "@uncarved/provider-anthropic";
export { openaiCompatProvider } from "@uncarved/provider-openai-compat";
export { openaiResponsesProvider } from "@uncarved/provider-openai-responses";
export { default as jpeg } from "jpeg-js";
export { PNG } from "pngjs";
