// jade/voice 浏览器一半用的纯函数（client.ts 打包时并进去），单独放着好测。

/** 几个声道混成一个，转成 16 位小端的 PCM */
export function pcm16(channels: readonly Float32Array[]): Uint8Array {
  const n = channels[0]?.length ?? 0;
  const out = new DataView(new ArrayBuffer(n * 2));
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const c of channels) v += c[i]!;
    out.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, v / channels.length)) * 32767), true);
  }
  return new Uint8Array(out.buffer);
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  // 一次展开太多参数会爆栈
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 一条回复里念得出来的部分：代码、表格、网址不念，markdown 的记号去掉；一段一条 */
export function speakable(markdown: string): string[] {
  return markdown
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|$(?![\s\S]))/gm, "\n")
    .split("\n")
    .filter((l) => !/^\s*\|/.test(l) && !/^\s*([-*_]\s*){3,}$/.test(l))
    .map((l) =>
      l
        .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?)+/, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/https?:\/\/[^\s)\]，。；]+/g, "")
        .replace(/\*\*|__|~~|`/g, "")
        .trim(),
    )
    .filter((l) => /[\p{L}\p{N}]/u.test(l));
}

/** 这段话用哪种语言的声音念 */
export function langOf(text: string): "zh" | "ja" | "ko" | "en" {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Hangul}/u.test(text)) return "ko";
  return /\p{Script=Han}/u.test(text) ? "zh" : "en";
}

/** 只用本机的声音：联网的（localService 是 false）会把回复发给别人的服务器。没有合适的时是 undefined */
export function pickVoice<V extends { lang: string; localService: boolean; default: boolean }>(voices: readonly V[], lang: string): V | undefined {
  const fit = voices.filter((v) => v.localService && v.lang.toLowerCase().replace("_", "-").split("-")[0] === lang);
  // 中文优先普通话
  return fit.find((v) => v.default) ?? fit.find((v) => /^zh[-_](cn|hans)/i.test(v.lang)) ?? fit[0];
}
