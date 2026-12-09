// 输入框里的补全：函数在 @uncarved/jade-api/frontend（桌面版也用），这里给终端界面一个自己的排序函数（它记着上一次的结果）

import { createPathRanker } from "@uncarved/jade-api/frontend";

export { mentionAt, mentionDir, mentionText } from "@uncarved/jade-api/frontend";

export const rankPaths = createPathRanker();
