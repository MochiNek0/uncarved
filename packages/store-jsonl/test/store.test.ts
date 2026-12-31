import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { appendFile, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readAll, Runtime, type Block, type LogEvent, type Provider, type Tool } from "uncarved";
import { ConcurrentWrite, CorruptLog, JsonlLogStore, JsonlTrustStore } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "uncarved-jsonl-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ev = (seq: number): LogEvent => ({
  v: 1,
  id: `e${seq}`,
  seq,
  at: "2026-01-01T00:00:00.000Z",
  type: "x/test",
  data: { seq },
  origin: { by: "runtime" },
});

test("按批追加，按 seq 读取；不存在的会话读出空", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("s1", [ev(1), ev(2)]);
  await store.append("s1", [ev(3)]);

  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
  const tail: number[] = [];
  for await (const e of store.read("s1", 2)) tail.push(e.seq);
  expect(tail).toEqual([2, 3]);
  expect(await readAll(store, "missing")).toEqual([]);
});

test("进程重启后，从文件恢复等待审批的会话并继续", async () => {
  const MODEL = { by: "model" as const, provider: "fake", model: "fake-1" };
  const script: Array<{ content: Block[]; stopReason: "tool_use" | "end" }> = [
    { content: [{ kind: "tool_use", id: "t1", name: "echo", input: {}, origin: MODEL, trust: "trusted" }], stopReason: "tool_use" },
    { content: [{ kind: "text", text: "done", origin: MODEL, trust: "trusted" }], stopReason: "end" },
  ];
  const provider: Provider = {
    id: "fake",
    async complete() {
      return { model: "fake-1", ...script.shift()! };
    },
  };
  const echo: Tool = {
    name: "echo",
    description: "echo",
    inputSchema: { type: "object" },
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute() {
      return { content: "ok" };
    },
  };
  const plugins = [
    {
      id: "p",
      version: "1.0.0",
      kernel: "^0.2",
      needs: ["gate:tool.gate"],
      tools: [echo],
      hooks: [{ kind: "gate" as const, point: "tool.gate" as const, fn: () => ({ decision: "ask" as const }) }],
    },
  ];

  const rt1 = await Runtime.create({ store: new JsonlLogStore(dir), provider, plugins });
  await rt1.send({ kind: "message", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] });
  expect(rt1.state.phase).toBe("awaiting");

  // 全新的存储实例 + 全新的 Runtime，只凭磁盘上的文件
  const rt2 = await Runtime.resume({ store: new JsonlLogStore(dir), provider, plugins, sessionId: rt1.state.sessionId });
  expect(rt2.state).toEqual(rt1.state);
  await rt2.send({ kind: "approval", toolUseId: "t1", approved: true });
  expect(rt2.state.phase).toBe("idle");
  expect(rt2.state.messages.at(-1)!.content[0]).toMatchObject({ text: "done" });
});

test("末尾未写完的一行：读取时忽略，下次追加前截掉", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("s1", [ev(1)]);
  const file = path.join(dir, "s1.jsonl");
  await appendFile(file, JSON.stringify(ev(2)).slice(0, 20)); // 模拟写到一半时崩溃

  const restarted = new JsonlLogStore(dir);
  expect((await readAll(restarted, "s1")).map((e) => e.seq)).toEqual([1]);
  await restarted.append("s1", [ev(2)]);
  expect((await readAll(restarted, "s1")).map((e) => e.seq)).toEqual([1, 2]);
  expect((await readFile(file, "utf8")).split("\n")).toHaveLength(3);
});

test("跨读取块的长行和多字节字符完整读出，末尾残行仍被忽略", async () => {
  const store = new JsonlLogStore(dir);
  // 每个事件都比一个读取块（64 KiB）大，多字节字符会落在块边界上
  const big = (seq: number): LogEvent => ({ ...ev(seq), data: { seq, text: "汉字🙂".repeat(20_000) } });
  await store.append("s1", [big(1), big(2), big(3)]);
  await appendFile(path.join(dir, "s1.jsonl"), JSON.stringify(big(4)).slice(0, 100_000));

  const events = await readAll(new JsonlLogStore(dir), "s1");
  expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
  expect(events[2]).toEqual(big(3));
});

test("中间某行损坏时报错，不跳过", async () => {
  await writeFile(path.join(dir, "s1.jsonl"), `${JSON.stringify(ev(1))}\n{broken\n${JSON.stringify(ev(3))}\n`);
  const err = await readAll(new JsonlLogStore(dir), "s1").catch((e) => e);
  expect(err).toBeInstanceOf(CorruptLog);
  expect(err.line).toBe(2);
});

test("信任记录跨实例保留，末尾未写完的一行不算确认", async () => {
  const file = path.join(dir, "trust", "trusted.jsonl");
  const record = { hash: "h1", path: "/p", at: "2026-01-01T00:00:00.000Z" };
  await new JsonlTrustStore(file).add(record);
  await appendFile(file, JSON.stringify({ ...record, hash: "h2" }).slice(0, 15));

  const restarted = new JsonlTrustStore(file);
  expect(await restarted.has("h1")).toBe(true);
  expect(await restarted.has("h2")).toBe(false);
  await restarted.add({ ...record, hash: "h3" });
  expect(await restarted.has("h3")).toBe(true);
  expect(await new JsonlTrustStore(path.join(dir, "missing.jsonl")).has("h1")).toBe(false);
});

test("拒绝会写到目录之外的会话 ID", async () => {
  const store = new JsonlLogStore(dir);
  for (const id of ["../evil", "a/b", "a\\b", "..", ""]) {
    await expect(store.append(id, [ev(1)])).rejects.toThrow("invalid session id");
  }
});

test("同一会话有另一个写入者时拒绝写入，不把日志写坏", async () => {
  const a = new JsonlLogStore(dir);
  const b = new JsonlLogStore(dir);
  await a.append("s1", [ev(1)]);
  // b 读到 seq 1 之后，a 又写了 seq 2：b 按旧状态写 seq 2 会被拒绝
  await a.append("s1", [ev(2)]);
  await expect(b.append("s1", [ev(2)])).rejects.toBeInstanceOf(ConcurrentWrite);
  // b 接着写对了 seq 之后，a 再按自己的状态写也会被拒绝
  await b.append("s1", [ev(3)]);
  await expect(a.append("s1", [ev(3)])).rejects.toBeInstanceOf(ConcurrentWrite);
  expect((await readAll(a, "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
});

test("追加持有锁：别人持锁时等待，持锁进程已退出时接管；写完留着锁，空闲一会儿后放掉", async () => {
  const store = new JsonlLogStore(dir, { leaseIdleMs: 100 });
  const lock = path.join(dir, "s1.jsonl.lock");

  // 活着的进程（父进程）持有锁：等它释放后才写入
  await writeFile(lock, String(process.ppid));
  setTimeout(() => void rm(lock, { force: true }), 200);
  const t0 = Date.now();
  await store.append("s1", [ev(1)]);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
  // 写完锁还留着，接着写不用再拿；空闲 leaseIdleMs 之后放掉
  expect(await readFile(lock, "utf8")).toStartWith(`${process.pid}:`);
  await store.append("s1", [ev(2)]);
  expect(await Bun.file(lock).exists()).toBe(true);
  for (const end = Date.now() + 10_000; (await Bun.file(lock).exists()) && Date.now() < end; ) await Bun.sleep(20);
  expect(await Bun.file(lock).exists()).toBe(false);

  // 已退出的进程留下的锁：直接接管
  const dead = Bun.spawn(["bun", "--version"], { stdout: "ignore" });
  await dead.exited;
  await writeFile(lock, String(dead.pid));
  await store.append("s1", [ev(3)]);
  await store.release("s1");

  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
  expect(await Bun.file(lock).exists()).toBe(false);
});

test("租着的锁：release 之后马上没了；另一个实例等它空闲放掉后接着写，本实例下次写时发现文件变了", async () => {
  const a = new JsonlLogStore(dir, { leaseIdleMs: 200 });
  const b = new JsonlLogStore(dir, { leaseIdleMs: 0 });
  const lock = path.join(dir, "s1.jsonl.lock");
  await a.append("s1", [ev(1)]);
  await readAll(b, "s1");
  // b 等 a 空闲放掉锁才写得进去
  const t0 = Date.now();
  await b.append("s1", [ev(2)]);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
  // a 不知道 b 写过：重新拿锁后比对文件大小，拒绝
  await expect(a.append("s1", [ev(2)])).rejects.toBeInstanceOf(ConcurrentWrite);
  expect(await Bun.file(lock).exists()).toBe(false);
  // 写失败后从文件重新确认结尾，接着写对的 seq
  await a.append("s1", [ev(3)]);
  expect(await Bun.file(lock).exists()).toBe(true);
  await a.release("s1");
  expect(await Bun.file(lock).exists()).toBe(false);
  expect((await readAll(b, "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
});

test("一直在写的会话：租着的锁隔一阵更新时间，不会被别人当成失效的", async () => {
  const store = new JsonlLogStore(dir, { leaseIdleMs: 60_000 });
  const lock = path.join(dir, "s1.jsonl.lock");
  await store.append("s1", [ev(1)]);
  const later = Date.now() + 45_000;
  try {
    setSystemTime(new Date(later));
    await store.append("s1", [ev(2)]);
    expect(Math.abs((await stat(lock)).mtimeMs - later)).toBeLessThan(5_000);
  } finally {
    setSystemTime();
  }
  await store.release("s1");
});

test("同一实例同时追加同一个会话：排队一个个写，seq 检查照常", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("s1", [ev(1)]);
  const results = await Promise.allSettled([store.append("s1", [ev(2)]), store.append("s1", [ev(2)]), store.append("s1", [ev(3)])]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrentWrite);
  await store.release("s1");
  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
});

test("租着锁的会话 prune、delete 都不删；release 之后照常", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("s1", [ev(1)]);
  const old = new Date(Date.now() - 40 * 86_400_000);
  await utimes(path.join(dir, "s1.jsonl"), old, old);
  expect(await store.prune({ before: Date.now() - 30 * 86_400_000 })).toEqual([]);
  expect(await store.delete(["s1"])).toEqual([]);
  await store.release("s1");
  expect(await store.delete(["s1"])).toEqual(["s1"]);
});

test("进程退出时删掉租着的锁", async () => {
  const script = path.join(dir, "exit.ts");
  const src = path.resolve(import.meta.dir, "../src/index.ts").replaceAll("\\", "/");
  await writeFile(
    script,
    `import { JsonlLogStore } from ${JSON.stringify(src)};
const store = new JsonlLogStore(${JSON.stringify(dir.replaceAll("\\", "/"))}, { leaseIdleMs: 60_000 });
await store.append("s1", [{ v: 1, id: "e1", seq: 1, at: "2026-01-01T00:00:00.000Z", type: "x/test", data: {}, origin: { by: "runtime" } }]);
console.log((await Bun.file(${JSON.stringify(path.join(dir, "s1.jsonl.lock").replaceAll("\\", "/"))}).exists()) ? "held" : "missing");
`,
  );
  const child = Bun.spawn(["bun", script], { stdout: "pipe" });
  // 租约的计时器不拖住退出
  expect(await child.exited).toBe(0);
  expect((await new Response(child.stdout).text()).trim()).toBe("held");
  expect(await Bun.file(path.join(dir, "s1.jsonl.lock")).exists()).toBe(false);
  expect((await readAll(new JsonlLogStore(dir), "s1")).map((e) => e.seq)).toEqual([1]);
});

test("两个实例同时追加同一个 seq：只有一个成功，日志保持合法", async () => {
  const a = new JsonlLogStore(dir);
  const b = new JsonlLogStore(dir);
  await a.append("s1", [ev(1)]);
  await readAll(b, "s1");
  const results = await Promise.allSettled([a.append("s1", [ev(2)]), b.append("s1", [ev(2)])]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrentWrite);
  expect((await readAll(a, "s1")).map((e) => e.seq)).toEqual([1, 2]);
});

test("同一实例每次追加都检查 seq 紧接着上一次：重复的 seq 被拒绝，不写坏日志", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("s1", [ev(1)]);
  // 例如上一次写入已经落盘，但 append 因释放锁失败而 reject，调用方用同一个 seq 重写
  await expect(store.append("s1", [ev(1)])).rejects.toBeInstanceOf(ConcurrentWrite);
  await store.append("s1", [ev(2)]);
  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1, 2]);
});

test("release 之后接着写：从文件重新确认位置，seq 检查照常", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("s1", [ev(1), ev(2)]);
  store.release("s1");
  await expect(store.append("s1", [ev(2)])).rejects.toBeInstanceOf(ConcurrentWrite);
  await store.append("s1", [ev(3)]);
  store.release("never-written");
  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
});

test("文件最后一个事件损坏时，追加报 CorruptLog 而不是解析错误", async () => {
  await writeFile(path.join(dir, "s1.jsonl"), JSON.stringify(ev(1)) + "\n{not json\n");
  const err = await new JsonlLogStore(dir).append("s1", [ev(3)]).catch((e) => e);
  expect(err).toBeInstanceOf(CorruptLog);
  expect(err.line).toBe(2);
});

test("最后一个事件和残行都跨多个读取块：截掉残行后从最后一个事件接着写", async () => {
  const big = (seq: number): LogEvent => ({ ...ev(seq), data: { seq, text: "汉字🙂".repeat(50_000) } });
  const file = path.join(dir, "s1.jsonl");
  // 只有一个事件、前面没有换行
  await new JsonlLogStore(dir).append("s1", [big(1)]);
  await appendFile(file, JSON.stringify(big(2)).slice(0, 300_000));
  await new JsonlLogStore(dir).append("s1", [big(2)]);
  await appendFile(file, JSON.stringify(big(3)).slice(0, 300_000));
  await new JsonlLogStore(dir).append("s1", [big(3)]);
  expect((await readAll(new JsonlLogStore(dir), "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
  await expect(new JsonlLogStore(dir).append("s1", [ev(3)])).rejects.toBeInstanceOf(ConcurrentWrite);
});

test("文件只有残行、没有换行：截成空文件，从 seq 1 写起", async () => {
  await writeFile(path.join(dir, "s1.jsonl"), JSON.stringify(ev(1)).slice(0, 20));
  await new JsonlLogStore(dir).append("s1", [ev(1)]);
  expect((await readAll(new JsonlLogStore(dir), "s1")).map((e) => e.seq)).toEqual([1]);
});

test("锁里的 pid 和本进程相同、但不是本进程持有的（例如容器重启后 pid 复用）：视为失效，直接接管", async () => {
  await writeFile(path.join(dir, "s1.jsonl.lock"), String(process.pid));
  const t0 = Date.now();
  await new JsonlLogStore(dir).append("s1", [ev(1)]);
  expect(Date.now() - t0).toBeLessThan(1_000);
});

test("锁里的进程还活着、但锁已经很久没动（pid 被别的进程复用、锁来自别的机器）：视为失效，直接接管", async () => {
  const lock = path.join(dir, "s1.jsonl.lock");
  await writeFile(lock, String(process.ppid));
  const old = new Date(Date.now() - 10 * 60_000);
  await utimes(lock, old, old);
  const t0 = Date.now();
  await new JsonlLogStore(dir).append("s1", [ev(1)]);
  expect(Date.now() - t0).toBeLessThan(1_000);
});

test("会话 ID 不区分大小写，各平台一致；Windows 设备名被拒绝", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("Abc", [ev(1)]);
  await store.append("aBC", [ev(2)]);
  expect((await readAll(store, "ABC")).map((e) => e.seq)).toEqual([1, 2]);
  for (const id of ["con", "NUL", "com1", "lpt9.x", "aux"]) {
    await expect(store.append(id, [ev(1)])).rejects.toThrow("invalid session id");
  }
});

test("信任记录损坏时报出文件和行号", async () => {
  const file = path.join(dir, "trusted.jsonl");
  await writeFile(file, `{broken\n`);
  await expect(new JsonlTrustStore(file).has("h1")).rejects.toThrow(`trust store ${file}: corrupt record at line 1`);
});

test("一批里的 seq 不连续时整批拒绝，什么都不写", async () => {
  const store = new JsonlLogStore(dir);
  await expect(store.append("s1", [ev(1), ev(3)])).rejects.toThrow("consecutive");
  expect(await readAll(store, "s1")).toEqual([]);
  await store.append("s1", [ev(1), ev(2)]);
  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1, 2]);
});

/** 一个带图片块的事件：data 是规范的 base64 */
const withImage = (seq: number, bytes: Buffer, media = "image/jpeg"): LogEvent => ({
  ...ev(seq),
  data: { content: [{ kind: "text", text: "shot" }, { kind: "image", source: { type: "base64", media_type: media, data: bytes.toString("base64") }, trust: "untrusted" }] },
});

test("大块的 base64 存成单独的文件，行里只留文件名；读出的事件和写入的逐字节一样", async () => {
  const store = new JsonlLogStore(dir, { blobMinChars: 100 });
  const big = Buffer.alloc(3000, 7);
  const small = Buffer.from("tiny");
  const events = [withImage(1, big), withImage(2, small), withImage(3, big, "image/png")];
  await store.append("s1", events);

  const text = await readFile(path.join(dir, "s1.jsonl"), "utf8");
  expect(text).not.toContain(big.toString("base64"));
  expect(text).toContain(small.toString("base64"));
  // 键的位置不变：data 原来在 media_type 之后
  expect(text).toMatch(/"media_type":"image\/jpeg","\$blob":"[0-9a-f]{64}\.jpg"/);
  const files = await readdir(path.join(dir, "blobs"));
  // 内容一样的只按扩展名分开（jpg、png 各一份），不写临时文件
  expect(files.sort()).toEqual(expect.arrayContaining([expect.stringMatching(/\.jpg$/), expect.stringMatching(/\.png$/)]));
  expect(files).toHaveLength(2);
  expect(await readFile(path.join(dir, "blobs", files.find((f) => f.endsWith(".jpg"))!))).toEqual(big);

  const back = await readAll(new JsonlLogStore(dir, { blobMinChars: 100 }), "s1");
  expect(back.map((e) => JSON.stringify(e))).toEqual(events.map((e) => JSON.stringify(e)));
  // 不开这个选项的实例也读得出（读总是认引用）
  expect((await readAll(new JsonlLogStore(dir), "s1")).map((e) => JSON.stringify(e))).toEqual(events.map((e) => JSON.stringify(e)));
  // 从中间读
  const tail: LogEvent[] = [];
  for await (const e of store.read("s1", 3)) tail.push(e);
  expect(tail.map((e) => JSON.stringify(e))).toEqual([JSON.stringify(events[2])]);
});

test("read 的 media: false 不读单独存放的内容，data 是空字符串；内容丢了也读得出别的", async () => {
  const store = new JsonlLogStore(dir, { blobMinChars: 100 });
  const image = (bytes: Buffer) => ({ kind: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") }, origin: { by: "user" }, trust: "trusted" });
  const small = Buffer.alloc(9, 1);
  const e = { v: 1, id: "e1", seq: 1, sessionId: "s1", at: new Date(0).toISOString(), type: "input.received", origin: { by: "user" }, data: { kind: "message", content: [image(Buffer.alloc(300, 7)), image(small)] } } as unknown as LogEvent;
  await store.append("s1", [e]);
  await store.release("s1");
  const read = async () => {
    const out: LogEvent[] = [];
    for await (const x of store.read("s1", 1, { media: false })) out.push(x);
    return out;
  };
  const [light] = await read();
  expect((light!.data as { content: { source: unknown }[] }).content.map((b) => b.source)).toEqual([
    { type: "base64", media_type: "image/png", data: "" },
    { type: "base64", media_type: "image/png", data: small.toString("base64") },
  ]);
  expect(await readAll(store, "s1")).toEqual([e]);
  await rm(path.join(dir, "blobs"), { recursive: true });
  expect(await read()).toEqual([light!]);
});

test("不规范的 base64 照原样写在行里；不给 blobMinChars 时全部写在行里", async () => {
  const odd = { ...ev(1), data: { source: { type: "base64", media_type: "image/png", data: `${"QUJD".repeat(50)}\n` } } };
  await new JsonlLogStore(dir, { blobMinChars: 10 }).append("s1", [odd]);
  await new JsonlLogStore(dir).append("s2", [withImage(1, Buffer.alloc(3000, 1))]);
  expect(await readFile(path.join(dir, "s1.jsonl"), "utf8")).toContain("QUJD");
  expect(await readFile(path.join(dir, "s2.jsonl"), "utf8")).not.toContain("$blob");
  expect(await readAll(new JsonlLogStore(dir), "s1")).toEqual([odd]);
});

test("引用的文件不见了算日志损坏，报出行号", async () => {
  const store = new JsonlLogStore(dir, { blobMinChars: 100 });
  await store.append("s1", [ev(1), withImage(2, Buffer.alloc(3000, 3))]);
  await rm(path.join(dir, "blobs"), { recursive: true });
  const err = await readAll(store, "s1").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CorruptLog);
  expect((err as CorruptLog).line).toBe(2);
  expect(String((err as Error).cause)).toContain("is missing");
});

const DAY = 86_400_000;
/** 准备日志的 store：写完就放掉锁，不然 prune、delete 会把它们当成正在写的 */
const NO_LEASE = { leaseIdleMs: 0 };
/** 一行事件，type 和 data 自己定 */
const line = (seq: number, type: string, data: unknown = {}): LogEvent => ({ ...ev(seq), type, data });
/** 把会话日志的修改时间改到 daysAgo 天前 */
const age = (id: string, daysAgo: number) => utimes(path.join(dir, `${id}.jsonl`), new Date(Date.now() - daysAgo * DAY), new Date(Date.now() - daysAgo * DAY));
const left = async () => (await readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort();

test("prune 删掉过期的日志和离开了的空会话，留下新的、没离开的空会话", async () => {
  const store = new JsonlLogStore(dir, NO_LEASE);
  await store.append("old", [line(1, "session.started"), line(2, "input.received")]);
  await store.append("new", [line(1, "session.started"), line(2, "input.received")]);
  await store.append("empty", [line(1, "session.started"), line(2, "session.detached")]);
  await store.append("open", [line(1, "session.started")]);
  await store.append("justleft", [line(1, "session.started"), line(2, "session.detached")]);
  await age("old", 31);
  await age("new", 29);
  await age("empty", 1);
  await age("open", 1);

  const removed = await store.prune({ before: Date.now() - 30 * DAY });
  expect(removed.sort()).toEqual(["empty", "old"]);
  expect(await left()).toEqual(["justleft.jsonl", "new.jsonl", "open.jsonl"]);
});

test("prune 只整组删除互相引用的会话；有锁的那组不删", async () => {
  const store = new JsonlLogStore(dir, NO_LEASE);
  const input = line(2, "input.received");
  // p 引用 c（child），c 引用 p（parent）；q 是旧的父会话，但它的子会话 d 还新
  await store.append("p", [line(1, "session.started"), input, line(3, "tool.completed", { child: { sessionId: "c", seq: 1 } })]);
  await store.append("c", [line(1, "session.started", { parent: { sessionId: "p", eventId: "e2" } }), input]);
  await store.append("q", [line(1, "session.started"), input]);
  await store.append("d", [line(1, "session.started", { parent: { sessionId: "q", eventId: "e2" } }), input]);
  await store.append("l", [line(1, "session.started"), input]);
  for (const id of ["p", "c", "q", "l"]) await age(id, 40);
  await writeFile(path.join(dir, "l.jsonl.lock"), "1:x");

  expect((await store.prune({ before: Date.now() - 30 * DAY })).sort()).toEqual(["c", "p"]);
  expect(await left()).toEqual(["d.jsonl", "l.jsonl", "q.jsonl"]);
});

test("delete 删掉要删的会话和它那一组（子会话），不管新旧；有锁、keep 的那组不删；别的空会话不碰", async () => {
  const store = new JsonlLogStore(dir, NO_LEASE);
  const input = line(2, "input.received");
  await store.append("p", [line(1, "session.started"), input, line(3, "tool.completed", { child: { sessionId: "c", seq: 1 } })]);
  await store.append("c", [line(1, "session.started", { parent: { sessionId: "p", eventId: "e2" } }), input]);
  await store.append("other", [line(1, "session.started"), input]);
  await store.append("empty", [line(1, "session.started"), line(2, "session.detached")]);
  await store.append("l", [line(1, "session.started"), input]);
  await store.append("k", [line(1, "session.started"), input]);
  await age("empty", 1);
  await writeFile(path.join(dir, "l.jsonl.lock"), "1:x");

  expect((await store.delete(["P", "l", "k", "nope"], { keep: (id) => id === "k" })).sort()).toEqual(["c", "p"]);
  expect(await left()).toEqual(["empty.jsonl", "k.jsonl", "l.jsonl", "other.jsonl"]);
});

test("delete 只顺着 parent 往下删：删分叉不碰原会话，被留下的日志引用的子会话留着", async () => {
  const store = new JsonlLogStore(dir, NO_LEASE);
  const input = line(2, "input.received");
  const child = line(3, "tool.completed", { child: { sessionId: "c", seq: 1 } });
  // a 跑过子会话 c，g 是 c 的子会话；b 是从 a 复制出的分叉，带着 a 的 child 引用
  await store.append("a", [line(1, "session.started"), input, child]);
  await store.append("c", [line(1, "session.started", { parent: { sessionId: "a", eventId: "e2" } }), input, line(3, "tool.completed", { child: { sessionId: "g", seq: 1 } })]);
  await store.append("g", [line(1, "session.started", { parent: { sessionId: "c", eventId: "e2" } }), input]);
  await store.append("b", [line(1, "session.started"), input, child, line(4, "input.received")]);

  expect(await store.delete(["b"])).toEqual(["b"]);
  expect(await left()).toEqual(["a.jsonl", "c.jsonl", "g.jsonl"]);

  // 再分叉一次，删原会话：c 还被分叉引用，c 和它的子会话 g 都留着
  await store.append("b2", [line(1, "session.started"), input, child]);
  expect(await store.delete(["a"])).toEqual(["a"]);
  expect(await left()).toEqual(["b2.jsonl", "c.jsonl", "g.jsonl"]);

  // c 的 parent 是 a，不是分叉：删分叉时 c 不跟着走
  expect(await store.delete(["b2"])).toEqual(["b2"]);
  expect(await left()).toEqual(["c.jsonl", "g.jsonl"]);
  // 直接删 c：连同 g
  expect((await store.delete(["C"])).sort()).toEqual(["c", "g"]);
  expect(await left()).toEqual([]);
});

test("prune 删掉不再被引用、放了一段时间的内容文件", async () => {
  const store = new JsonlLogStore(dir, { ...NO_LEASE, blobMinChars: 100 });
  const img = (b: Buffer): LogEvent => line(2, "input.received", { source: { type: "base64", media_type: "image/png", data: b.toString("base64") } });
  await store.append("old", [line(1, "session.started"), img(Buffer.alloc(200, 1))]);
  await store.append("new", [line(1, "session.started"), img(Buffer.alloc(200, 2))]);
  await age("old", 40);
  const blobs = path.join(dir, "blobs");
  for (const n of await readdir(blobs)) await utimes(path.join(blobs, n), new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));

  expect(await store.prune({ before: Date.now() - 30 * DAY })).toEqual(["old"]);
  expect(await readdir(blobs)).toHaveLength(1);
  expect((await readAll(store, "new")).length).toBe(2);
});

test("事件里本来就像引用的对象（模型、工具写的 $blob）照原样读回，不会当成缺了文件的引用", async () => {
  const name = `${"a".repeat(64)}.png`;
  const fake = { type: "base64", media_type: "image/png", $blob: name };
  // 各种看起来像转义过的键也要原样回来；还有一个真的大图块，它的旁边另有一个 $blob 键
  const odd = { type: "base64", $$blob: name, $$$blob: "x" };
  const both = { type: "base64", media_type: "image/png", $blob: name, data: Buffer.alloc(3000, 9).toString("base64") };
  const e = { ...ev(1), data: { input: fake, out: [odd, both], plain: { $blob: name } } };
  const store = new JsonlLogStore(dir, { blobMinChars: 100 });
  await store.append("s1", [e]);
  const back = await readAll(new JsonlLogStore(dir), "s1");
  expect(back.map((x) => JSON.stringify(x))).toEqual([JSON.stringify(e)]);
  // 不给 blobMinChars 的实例写的也一样
  await new JsonlLogStore(dir).append("s2", [e]);
  expect((await readAll(store, "s2")).map((x) => JSON.stringify(x))).toEqual([JSON.stringify(e)]);
  // 行里的 "$blob" 只剩 store 写的引用，和不是 { type: "base64" } 的对象里的（读的时候本来就不碰）
  const text = await readFile(path.join(dir, "s1.jsonl"), "utf8");
  expect(text.match(/"\$blob":/g)).toHaveLength(2);
  expect(text).toContain('"$$blob"');
});

test("旧日志里 store 写的引用照样读得出（8.3）", async () => {
  const big = Buffer.alloc(3000, 4);
  const store = new JsonlLogStore(dir, { blobMinChars: 100 });
  await store.append("s1", [withImage(1, big)]);
  // 模拟旧版本写的行：引用的写法没变
  const text = await readFile(path.join(dir, "s1.jsonl"), "utf8");
  expect(text).toMatch(/"media_type":"image\/jpeg","\$blob":"[0-9a-f]{64}\.jpg"/);
  expect((await readAll(store, "s1")).map((x) => JSON.stringify(x))).toEqual([JSON.stringify(withImage(1, big))]);
});

test("已有的内容文件再被引用时更新它的时间，prune 不会删掉刚被引用的文件", async () => {
  const store = new JsonlLogStore(dir, { ...NO_LEASE, blobMinChars: 100 });
  const bytes = Buffer.alloc(300, 5);
  await store.append("a", [withImage(1, bytes)]);
  const blobs = path.join(dir, "blobs");
  const [name] = await readdir(blobs);
  const old = new Date(Date.now() - 2 * DAY);
  await utimes(path.join(blobs, name!), old, old);
  await store.append("b", [withImage(1, bytes)]);
  expect((await stat(path.join(blobs, name!))).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
});

test("prune、delete 删日志前拿锁：扫描之后才开始写的会话不删", async () => {
  const store = new JsonlLogStore(dir, NO_LEASE);
  const input = line(2, "input.received");
  await store.append("old", [line(1, "session.started"), input]);
  await age("old", 40);
  // keep 在扫描之后、删除之前被调用：这时另一个进程建锁开始写
  const lockFile = path.join(dir, "old.jsonl.lock");
  const removed = await store.prune({
    before: Date.now() - 30 * DAY,
    keep: () => {
      writeFileSync(lockFile, `${process.ppid}:other`);
      return false;
    },
  });
  expect(removed).toEqual([]);
  expect(await left()).toEqual(["old.jsonl"]);
  await rm(lockFile);
  // 扫描之后日志又被写过（锁已经放掉）也不删
  const removed2 = await store.prune({
    before: Date.now() - 30 * DAY,
    keep: () => {
      appendFileSync(path.join(dir, "old.jsonl"), JSON.stringify(line(3, "input.received")) + "\n");
      return false;
    },
  });
  expect(removed2).toEqual([]);
  expect(await left()).toEqual(["old.jsonl"]);
  // delete 也一样
  const removed3 = await store.delete(["old"], {
    keep: () => {
      writeFileSync(lockFile, `${process.ppid}:other`);
      return false;
    },
  });
  expect(removed3).toEqual([]);
  await rm(lockFile);
  // 没人碰时照常删，锁也不留下
  await age("old", 40);
  expect(await store.prune({ before: Date.now() - 30 * DAY })).toEqual(["old"]);
  expect(await readdir(dir)).toEqual([]);
});

test("会话 ID 不分大小写；删掉以后同一个 ID 可以从头再建", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("S1", [ev(1)]);
  await store.append("s1", [ev(2)]);
  // 用另一种写法接着写：不能因为记着的末尾是旧的而报 ConcurrentWrite
  await store.append("S1", [ev(3)]);
  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1, 2, 3]);
  await store.release("s1");
  expect(await store.delete(["s1"])).toEqual(["s1"]);
  await store.append("S1", [ev(1)]);
  expect((await readAll(store, "s1")).map((e) => e.seq)).toEqual([1]);
});

test("锁被别人接管以后：不删、不更新别人的锁，再写时重新拿锁", async () => {
  const lock = path.join(dir, "s1.jsonl.lock");
  const other = `${process.ppid}:other`;
  // 释放时
  const store = new JsonlLogStore(dir, { leaseIdleMs: 60_000 });
  await store.append("s1", [ev(1)]);
  await writeFile(lock, other);
  await store.release("s1");
  expect(await readFile(lock, "utf8")).toBe(other);
  await rm(lock);

  // 隔了很久再写时：别人拿着就等，写过就拒绝
  for (const later of [30_000, 120_000]) {
    // 上一次写是很久以前
    try {
      setSystemTime(new Date(Date.now() - later));
      await store.append("s1", [ev((await readAll(store, "s1")).length + 1)]);
    } finally {
      setSystemTime();
    }
    const next = (await readAll(store, "s1")).length + 1;
    await writeFile(lock, other);
    setTimeout(() => {
      appendFileSync(path.join(dir, "s1.jsonl"), `${JSON.stringify(ev(next))}\n`);
      void rm(lock);
    }, 100);
    expect(await store.append("s1", [ev(next)]).catch((e) => e)).toBeInstanceOf(ConcurrentWrite);
    expect(await Bun.file(lock).exists()).toBe(false);
  }
});

test("进程退出时不删被别人接管了的锁", async () => {
  const lock = path.join(dir, "s1.jsonl.lock");
  const src = path.resolve(import.meta.dir, "../src/index.ts").replaceAll("\\", "/");
  const script = path.join(dir, "exit.ts");
  await writeFile(
    script,
    `import { writeFileSync } from "node:fs";
import { JsonlLogStore } from ${JSON.stringify(src)};
const store = new JsonlLogStore(${JSON.stringify(dir)}, { leaseIdleMs: 60_000 });
await store.append("s1", [${JSON.stringify(ev(1))}]);
writeFileSync(${JSON.stringify(lock)}, "1:other");
`,
  );
  expect(await Bun.spawn(["bun", script]).exited).toBe(0);
  expect(await readFile(lock, "utf8")).toBe("1:other");
});

test("delete 先扫过一遍以后，日志又变了、新来了的照样认得", async () => {
  const store = new JsonlLogStore(dir, { ...NO_LEASE, blobMinChars: 100 });
  await store.append("a", [line(1, "session.started"), withImage(2, Buffer.alloc(300, 1))]);
  await store.append("b", [line(1, "session.started")]);
  // 空的列表：只是先读好
  expect(await store.delete([])).toEqual([]);
  expect(await left()).toEqual(["a.jsonl", "b.jsonl"]);
  const blobs = path.join(dir, "blobs");
  const [name] = await readdir(blobs);
  // b 后来也用了同一张图：删 a 时图留着
  await store.append("b", [withImage(2, Buffer.alloc(300, 1))]);
  const old = new Date(Date.now() - 2 * DAY);
  await utimes(path.join(blobs, name!), old, old);
  expect(await store.delete(["a"])).toEqual(["a"]);
  expect(await readdir(blobs)).toEqual([name!]);
  // 最后一个用它的也删了：图跟着删
  expect(await store.delete(["b"])).toEqual(["b"]);
  expect(await readdir(blobs)).toEqual([]);
});

test("read 的 types 只给这些类型的事件，别的行不解析；和 fromSeq 一起用", async () => {
  const store = new JsonlLogStore(dir, NO_LEASE);
  await store.append("t1", [line(1, "session.started"), line(2, "input.received"), line(3, "model.responded"), line(4, "input.received")]);
  // 开头写着别的类型的行跳过，后面坏了也不管
  await appendFile(path.join(dir, "t1.jsonl"), '{"v":1,"id":"x","seq":5,"at":"2026-01-01T00:00:00Z","type":"tool.completed","data":{broken\n');
  const read = async (from: number, types: string[]) => {
    const out: number[] = [];
    for await (const e of store.read("t1", from, { types })) out.push(e.seq);
    return out;
  };
  expect(await read(1, ["input.received"])).toEqual([2, 4]);
  expect(await read(3, ["input.received", "model.responded"])).toEqual([3, 4]);
  await expect(read(1, ["tool.completed"])).rejects.toThrow("corrupt");
});

test("types 和 fromSeq 认得非 ASCII 的事件类型", async () => {
  const store = new JsonlLogStore(dir);
  await store.append("s1", [{ ...ev(1), type: "插件/事件" }, ev(2), { ...ev(3), type: "插件/事件" }]);
  const seqs = async (from: number) => {
    const out: number[] = [];
    for await (const e of store.read("s1", from, { types: ["插件/事件"] })) out.push(e.seq);
    return out;
  };
  expect(await seqs(1)).toEqual([1, 3]);
  expect(await seqs(2)).toEqual([3]);
});

test("失效的锁挪不开时（例如被杀毒软件占着）照样超时报错，不会一直空转", async () => {
  await writeFile(path.join(dir, "s1.jsonl.lock"), "0:dead");
  // 换掉的模块和时钟不能影响别的测试：另起一个进程。时钟每看一次走一秒，不用真等 10 秒
  const code = `
    import { mock } from "bun:test";
    const fs = await import("node:fs/promises");
    mock.module("node:fs/promises", () => ({ ...fs, rename: () => Promise.reject(Object.assign(new Error("busy"), { code: "EPERM" })) }));
    const { JsonlLogStore } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/index.ts"))});
    let t = Date.now();
    Date.now = () => (t += 1000);
    const e = await new JsonlLogStore(${JSON.stringify(dir)}).append("s1", [${JSON.stringify(ev(1))}]).catch((e) => e);
    console.log(e?.name);
    process.exit(0);`;
  const file = path.join(dir, "stuck.test-child.ts");
  await writeFile(file, code);
  const p = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  expect((await new Response(p.stdout).text()).trim()).toBe("ConcurrentWrite");
});

test("内容文件写不成时不留下临时文件；崩溃留下的由 prune 清理", async () => {
  const store = new JsonlLogStore(dir, { blobMinChars: 1 });
  const data = Buffer.from("picture").toString("base64");
  const withBlob = { ...ev(1), data: { type: "base64", media_type: "image/png", data } };
  const name = `${new Bun.CryptoHasher("sha256").update("picture").digest("hex")}.png`;
  // 目标是一个非空目录：改名一定失败
  const blobs = path.join(dir, "blobs");
  await Bun.write(path.join(blobs, name, "x"), "x");
  await expect(store.append("s1", [withBlob])).rejects.toThrow();
  expect(await readdir(blobs)).toEqual([name]);

  const left = path.join(blobs, `${"0".repeat(64)}.png.123.${crypto.randomUUID()}.tmp`);
  await writeFile(left, "half");
  await store.prune({ before: 0 });
  expect(await readdir(blobs)).toHaveLength(2);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(left, old, old);
  await store.prune({ before: 0 });
  expect(await readdir(blobs)).toEqual([name]);
});
