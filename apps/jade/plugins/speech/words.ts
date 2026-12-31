// 识别时偏向的词。对 jade 说的话里夹着开发用的英文词，模型不熟的常听成别的（Docker → darker）；写在这里的更容易认对，
// 缩写也会连着写（API，不是 A P I）。实测见 docs/design/my-skydive.md 第 4 步。只放容易听错、又不会和平常说的词混的。

export const WORDS: readonly string[] = `
API CI CD CLI CSS CSV DNS GPU CPU HTML HTTP HTTPS JSON JWT LLM MCP NPM ORM PDF PR SDK SQL SSH SSE TCP UI URL UX XML YAML
Android Anthropic Bun Chrome Claude Cloudflare Docker Electron Excel Figma Gemini GitHub GitLab Gradle Jade Kubernetes Linux Markdown
MongoDB MySQL Next.js Node.js Notion OpenAI Postgres PowerShell PowerPoint Python React Redis Rust Slack SQLite Svelte Tailwind Tauri
TypeScript JavaScript Vercel Vite VS Code Vue WebAssembly WebSocket Windows macOS iOS README
async await backend boolean branch breakpoint build cache callback changelog checkbox checkout cherry pick class commit component config
console cookie custom hook dark mode database debug debounce deploy diff documentation dropdown endpoint enum env exception export fetch
field frontend function hotfix icon image import index installation interface issue lint log level login logout loop merge middleware
migration modal module mutation null object padding package parser patch payload pixel placeholder plugin polling promise prompt props
pull request push query queue rebase redirect refactor refresh token regression release render repo request response retry review rollback
router runtime schema scroll session sidebar staging state string subagent tab table template terminal test thread timeout toast token
tooltip try catch type undefined unit test useCallback useEffect useMemo useRef useState variable version viewport webhook workflow
`
  .trim()
  .split("\n")
  .flatMap((line) => phrases(line));

/** 一行里空格隔开的词；几个词的说法不拆 */
function phrases(line: string): string[] {
  const together = ["VS Code", "cherry pick", "custom hook", "dark mode", "log level", "pull request", "refresh token", "try catch", "unit test"];
  return line.match(new RegExp(`${together.join("|")}|\\S+`, "g")) ?? [];
}

/**
 * sentencepiece 的 bpe.model 转成识别程序要的 bpe.vocab（一行一个"词<tab>分数"）。模型的压缩包里只有前一个。
 * 只读得到 protobuf 里要的两个字段：ModelProto 的 pieces（1），里面的 piece（1，字符串）和 score（2，float）
 */
export function bpeVocab(model: Uint8Array): string {
  const buf = Buffer.from(model.buffer, model.byteOffset, model.length);
  const fields = function* (from: number, to: number): Generator<{ field: number; at: number; end: number }> {
    let i = from;
    const varint = () => {
      let n = 0;
      for (let shift = 0; ; shift += 7) {
        if (i >= to) throw new Error("bpe.model is cut short");
        const b = buf[i++]!;
        n += (b & 0x7f) * 2 ** shift;
        if (b < 0x80) return n;
      }
    };
    while (i < to) {
      const tag = varint();
      const wire = tag & 7;
      if (wire === 0) {
        varint();
        continue;
      }
      if (wire !== 1 && wire !== 2 && wire !== 5) throw new Error("bpe.model is not a sentencepiece model");
      const size = wire === 1 ? 8 : wire === 5 ? 4 : varint();
      if (i + size > to) throw new Error("bpe.model is cut short");
      yield { field: tag >> 3, at: i, end: i + size };
      i += size;
    }
  };
  let out = "";
  for (const p of fields(0, buf.length)) {
    if (p.field !== 1) continue;
    let piece = "";
    let score = 0;
    for (const f of fields(p.at, p.end)) {
      if (f.field === 1) piece = buf.toString("utf8", f.at, f.end);
      else if (f.field === 2) score = buf.readFloatLE(f.at);
    }
    out += `${piece}\t${score}\n`;
  }
  return out;
}
