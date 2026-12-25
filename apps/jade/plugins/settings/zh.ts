// "插件"页上内置插件的设置项的中文。jade 送来的字只有英文，按英文原文查译文，查不到（第三方插件）照原样显示。
// 原文改了要连这里一起改：webui/test/translate.test.ts 核对每条原文还在插件的源码里
import type { SettingField } from "./types.ts";

export const SETTINGS_ZH: Readonly<Record<string, string>> = {
  // jade/computer
  "Computer use (beta)": "操作电脑（测试版）",
  "The model hands screen work to a sub-agent that sees screenshots and uses the mouse and keyboard; each action goes through approval like other tools.":
    "模型把屏幕上的活交给一个子 Agent，它看截图、用鼠标和键盘；每个动作和别的工具一样要经过审批。",
  "Computer use is not available on {0}.": "{0} 上不能操作电脑。",
  "Let the model use this computer": "让模型操作这台电脑",
  "From the next session.": "从下一个会话起生效。",
  "JADE_COMPUTER=1 in the environment keeps it on.": "环境变量 JADE_COMPUTER=1 让它一直开着。",
  "The {0} driver has only run in CI so far.": "{0} 的驱动目前只在 CI 里跑过。",
  "Browser profile for web tasks": "网页任务用的浏览器用户配置",
  "Which browser profile, with its sign-ins, jade opens its tab in. A task stays in the profile it started in.":
    "jade 在哪个用户配置（带着它的登录状态）里打开标签页。一个任务从头到尾都在开始时的那个里。",
  "Auto (the one you used last)": "自动（你上次用的那个）",
  "{0}, connected": "{0}，已连接",
  "Speech recognition": "语音识别",
  "Installed in {0}: watch turns what is said into text on this computer.": "装在 {0}：watch 会在这台电脑上把说的话转成文字。",
  "Lets watch hear the sound playing and turn speech into text, on this computer (downloads about {0} MB).":
    "让 watch 听到正在播放的声音，在这台电脑上把说话转成文字（要下载约 {0} MB）。",
  Installed: "已安装",
  Install: "安装",
  "Already installed.": "已经装好了。",
  "Web tasks use the browser profile you used last.": "网页任务用你上次用的浏览器用户配置。",
  "Web tasks use {0} from the next request.": "从下一次请求起，网页任务用 {0}。",
  "Computer use is on from the next session.": "从下一个会话起，可以操作电脑。",
  "Computer use is off from the next session.": "从下一个会话起，不再操作电脑。",
  "Speech recognition is already installed.": "语音识别已经装好了。",
  "Speech recognition is installed: watch now also turns what is said into text.": "语音识别装好了：watch 现在也会把说的话转成文字。",
  // jade/suggest
  "Prompt suggestions": "输入建议",
  "After each turn, predict your next message and show it in gray in the message box: Tab or → accepts it, typing ignores it.":
    "每一轮结束后预测你的下一条消息，用灰字显示在输入框里：按 Tab 或 → 接受，直接打字就是不用它。",
  "Suggest my next message": "预测我的下一条消息",
  "Each prediction is one more model request.": "每次预测多一次模型请求。",
  "Model that predicts": "用来预测的模型",
  "A small, fast model is enough.": "又小又快的模型就够了。",
  "The session's model": "会话用的模型",
  "offered by the current service": "当前的服务提供",
  "suggestions are on, predicted by the session's model.": "输入建议已打开，用会话的模型预测。",
  "suggestions are off, predicted by the session's model.": "输入建议已关闭，打开后用会话的模型预测。",
  "suggestions are on, predicted by the model {0}.": "输入建议已打开，用 {0} 预测。",
  "suggestions are off, predicted by the model {0}.": "输入建议已关闭，打开后用 {0} 预测。",
  "{0} is not a saved model or one the current service offers": "{0} 不是保存过的模型，当前的服务也不提供它",
  // jade/titles
  "Session titles": "会话标题",
  "Sessions are listed under the start of their first message. A model can write a short title instead, after the first turn. A name you give a session yourself always stays.":
    "会话列表里显示的是第一条消息的开头。也可以在第一轮之后让模型起一个短标题。你自己起的名字一直不变。",
  "Let a model name new sessions": "让模型给新会话起标题",
  "One more short model request per session.": "每个会话多一次很短的模型请求。",
  "Model that names them": "用来起标题的模型",
  "New sessions are named by the session's model.": "新会话用会话自己的模型起标题。",
  "New sessions are named by the model {0}.": "新会话用 {0} 起标题。",
  "Sessions are listed under the start of their first message.": "会话列表显示第一条消息的开头。",
  // jade/web
  "Web search": "网页搜索",
  "Search services web_search uses, tried in order (the next takes over when one fails); web_fetch falls back to them when a page cannot be fetched directly.":
    "web_search 用的搜索服务，按顺序试（一个失败了换下一个）；web_fetch 直接取不到网页时也用它们。",
  "Web search is off: add an API key for one of the services below.": "网页搜索没有打开：给下面任意一个服务填上 API 密钥。",
  "Web search is on with {0}.": "网页搜索已打开，用 {0}。",
  "type a new key to replace it": "输入新密钥替换",
  "API key": "API 密钥",
  "{0} is set in your shell environment, which takes precedence over a key saved here.": "shell 环境里设了 {0}，它优先于这里保存的密钥。",
  "{0} is set in your shell environment, which takes precedence over a key saved here; change or unset it there":
    "shell 环境里设了 {0}，它优先于这里保存的密钥；请在那里改掉或取消",
  "the API key can only have printable ASCII characters, without spaces": "API 密钥只能有可见的 ASCII 字符，不能有空格",
  "{0} removed.": "已删除 {0}。",
  // jade/update
  "Jade updates": "Jade 更新",
  "Checks every 6 hours while jade is running. Changes apply to every folder.": "jade 运行时每 6 小时检查一次。改动对所有文件夹生效。",
  "Check automatically": "自动检查",
  "Install automatically": "自动安装",
  "Release channel": "更新通道",
  Stable: "稳定版",
  "Prerelease (npm next)": "预发布版（npm next）",
};

/** text 的译文：先整句查，再查带 {0} 的（会变的部分原样放回译文）；表里没有时是 text 本身 */
function translate(table: Readonly<Record<string, string>>, text: string): string {
  if (Object.hasOwn(table, text)) return table[text]!;
  for (const [key, to] of Object.entries(table)) {
    if (!key.includes("{0}")) continue;
    const parts = key.split(/\{\d\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const m = new RegExp(`^${parts.join("([\\s\\S]*?)")}$`).exec(text);
    // 原文里的空按 {0}、{1}…… 的顺序写
    if (m) return to.replace(/\{(\d)\}/g, (_, n: string) => m[Number(n) + 1] ?? "");
  }
  return text;
}

const zh = (text: string) => translate(SETTINGS_ZH, text);

/** 按界面语言显示的一句话 */
export const settingText = (locale: string, text: string): string => (locale === "zh" ? zh(text) : text);

/** 按界面语言显示的一个设置项：只换给人看的字，key、value 不动 */
export function settingField(locale: string, f: SettingField): SettingField {
  if (locale !== "zh") return f;
  if (f.kind === "note") return { ...f, text: zh(f.text) };
  const common = { label: zh(f.label), ...(f.hint ? { hint: zh(f.hint) } : {}), ...(f.disabled ? { disabled: zh(f.disabled) } : {}) };
  if (f.kind === "choice") return { ...f, ...common, options: f.options.map((o) => ({ ...o, label: zh(o.label), ...(o.hint ? { hint: zh(o.hint) } : {}) })) };
  if (f.kind === "text") return { ...f, ...common, ...(f.placeholder ? { placeholder: zh(f.placeholder) } : {}) };
  if (f.kind === "action") return { ...f, ...common, button: zh(f.button) };
  return { ...f, ...common };
}
