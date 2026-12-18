// jade --web 的令牌（docs/design/web.md 4.2）：打开 jade --web 打印的网址（?token=…）时取出来存进 localStorage，
// 再把它从地址栏去掉。localStorage 按 origin（含端口）隔离，本机别的端口上的服务拿不到；Cookie 做不到这一点。
// /api 带 Authorization: Bearer，/ws 用子协议（浏览器的 WebSocket 设不了请求头）。
// 每次启动 jade --web 换一个令牌：旧的留在 localStorage 里也没用，请求会是 401，页面让用户重新打开网址。

const KEY = "jade.token";

function take(): string | undefined {
  const url = new URL(location.href);
  const given = url.searchParams.get("token");
  if (given) {
    try {
      localStorage.setItem(KEY, given);
    } catch {
      // 存不了（隐私模式等）：这一页照样用
    }
    url.searchParams.delete("token");
    history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
    return given;
  }
  try {
    return localStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

const token = take();

/** 这一页用的令牌；没有时是空字符串（请求会是 401） */
export const webToken = (): string => token ?? "";

/** /api 的请求头 */
export const authHeaders = (): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});

/** /ws 的子协议：服务回 "jade"，令牌那一项只用来鉴权 */
export const wsProtocols = (): string[] => ["jade", ...(token ? [`bearer.${token}`] : [])];
