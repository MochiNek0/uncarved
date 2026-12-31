// 念话的子进程（natural.ts 起的），参数是放下载文件的文件夹。
// 引擎的 wasm 要配它自己的脚本（几十条读英文、数字的规则也在里面），那段脚本是演示页里的一个字符串，本来在浏览器的 worker 里跑：
// 这里取出来，给它一个像 worker 的全局环境。文件下载时核对过 sha256，所以取的位置不会变。

import { readFile } from "node:fs/promises";
import path from "node:path";
import { runInNewContext } from "node:vm";

export interface ToVoice {
  id: number;
  text: string;
}
export type FromVoice = { id: number; pcm: Uint8Array } | { id: number; error: string };

type Reply = { pcm: Int16Array } | { ready: true } | { samples: number } | { error: string };
interface WorkerScope {
  self: unknown;
  location: unknown;
  postMessage(m: Reply): void;
  onmessage(e: { data: unknown }): Promise<void>;
}
const scope = globalThis as unknown as WorkerScope;

/** 演示页里的 worker 脚本 */
function script(page: string): string {
  const from = page.indexOf("Se='") + 3;
  let to = from + 1;
  while (to < page.length && page[to] !== "'") to += page[to] === "\\" ? 2 : 1;
  if (from < 3 || to >= page.length) throw new Error("the engine's script was not found");
  return String(runInNewContext(page.slice(from, to + 1)));
}

let engine: Blob;
let weights: Blob;
async function load(): Promise<void> {
  const file = (name: string) => readFile(path.join(process.argv[2]!, name));
  const [wasm, voice, page] = await Promise.all([file("engine.wasm"), file("E06.int8.safetensors"), file("page.html")]);
  engine = new Blob([wasm]);
  weights = new Blob([voice]);
  Object.defineProperty(globalThis, "self", { value: globalThis, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: { href: "file:///voice/" }, configurable: true, writable: true });
  await import(`data:text/javascript;base64,${Buffer.from(script(page.toString("utf8"))).toString("base64")}`);
}

async function speak(text: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let error: string | undefined;
  scope.postMessage = (m) => {
    if ("pcm" in m) parts.push(new Uint8Array(m.pcm.buffer, m.pcm.byteOffset, m.pcm.byteLength));
    else if ("error" in m) error = m.error;
  };
  // 语速、语调起伏是百分数，音高是加减多少：都用原样
  await scope.onmessage({ data: { text, voice: "E06", mode: "int8", tempo: 100, pitch: 0, intonation: 100, engine, weights } });
  if (error) throw new Error(error);
  return Buffer.concat(parts);
}

if (process.send) {
  // 一句一句来
  let turn = load();
  turn.catch(() => {});
  process.on("message", (m) => {
    const { id, text } = m as ToVoice;
    const reply = (r: FromVoice) => void process.send!(r);
    const done = turn.then(() => speak(text)).then(
      (pcm) => reply({ id, pcm }),
      (e: unknown) => reply({ id, error: e instanceof Error ? e.message : String(e) }),
    );
    // 加载失败了：后面的也都这样回
    turn = turn.then(() => done);
    turn.catch(() => {});
  });
  // jade 没了
  process.on("disconnect", () => process.exit(0));
}
