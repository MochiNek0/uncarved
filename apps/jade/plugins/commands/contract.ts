// commands@1 的约定一致性检查（decoupling.md 第 5 节）：jade/commands 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError；commands 是调用方手里的句柄（可以经过膜）。
// 只用 contract-check- 开头的命令名和不常用的简写字符，检查完撤销自己注册的。

import assert from "node:assert/strict";
import type { SessionManager, UI } from "@uncarved/jade-api";
import type { Commands, InputView } from "./types.ts";

const run = () => "ok";

export default async function checkCommands(commands: Commands): Promise<void> {
  for (const m of ["register", "get", "list", "byPrefix"] as const) assert.equal(typeof commands[m], "function", `commands.${m} is a function`);
  assert.ok(commands.input === undefined || typeof commands.input === "function", "commands.input is a function when present");

  // 名字不合法、没有 run：抛错
  for (const name of ["", "has space", "/slash", "a/b"]) assert.throws(() => commands.register({ name, run }), `register rejects the name ${JSON.stringify(name)}`);
  assert.throws(() => commands.register({ name: "contract-check-norun" } as never), "register rejects a command without run");
  assert.throws(() => commands.register({ name: "contract-check-badprefix", prefix: "ab", run }), "register rejects a prefix longer than one character");
  assert.equal(commands.get("contract-check-norun"), undefined, "a rejected command is not registered");

  const revokes: (() => void)[] = [];
  try {
    const off = commands.register({ name: "Contract-Check-A", description: "first", args: "<x>", prefix: "§", prefixHint: "contract", run });
    assert.equal(typeof off, "function", "register returns a revoke function");
    revokes.push(off);
    const got = commands.get("CONTRACT-CHECK-A");
    assert.ok(got, "get finds a command whatever the case");
    assert.equal(got.command.name, "Contract-Check-A");
    assert.equal(got.command.description, "first");
    assert.equal(typeof got.plugin, "string", "an entry names the plugin that registered it");
    assert.equal(commands.byPrefix("§")?.command.description, "first", "byPrefix finds the command by its prefix");

    // 同一个调用方再注册同名的：先注册的留下，返回的撤销函数什么也不做
    const dup = commands.register({ name: "contract-check-a", description: "second", run });
    assert.equal(typeof dup, "function", "a skipped register still returns a function");
    dup();
    assert.equal(commands.get("contract-check-a")?.command.description, "first", "the first of two same-layer registrations stays");

    revokes.push(commands.register({ name: "contract-check-b", run }));
    const listed = commands.list();
    assert.ok(Array.isArray(listed), "list returns an array");
    const names = listed.map((c) => c.name);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)), "list is sorted by name");
    const a = listed.find((c) => c.name === "Contract-Check-A");
    assert.ok(a, "list includes a registered command");
    assert.equal(a.description, "first");
    assert.equal(a.args, "<x>");
    assert.equal(a.prefix, "§");
    assert.equal(typeof a.plugin, "string");
    assert.ok(names.includes("contract-check-b"));

    // fallback：垫在同层的普通命令下面，不论先后；普通的撤销后它生效
    const under = commands.register({ name: "contract-check-a", description: "fallback", run }, { fallback: true });
    revokes.push(under);
    assert.equal(commands.get("contract-check-a")?.command.description, "first", "a fallback does not take over a command of its layer");
    const fb = commands.register({ name: "contract-check-c", description: "fallback first", prefix: "¤", run }, { fallback: true });
    revokes.push(fb);
    const over = commands.register({ name: "contract-check-c", description: "plain later", prefix: "¤", run });
    revokes.push(over);
    assert.equal(commands.get("contract-check-c")?.command.description, "plain later", "a plain command registered later goes over a fallback");
    assert.equal(commands.byPrefix("¤")?.command.description, "plain later", "a plain command's prefix goes over a fallback's prefix");
    over();
    assert.equal(commands.get("contract-check-c")?.command.description, "fallback first", "the fallback takes over when the plain command is revoked");
    assert.equal(commands.byPrefix("¤")?.command.description, "fallback first", "the fallback's prefix takes over when the plain command is revoked");
    fb();

    // 撤销：get、byPrefix、list 都不再有它
    off();
    assert.equal(commands.get("contract-check-a")?.command.description, "fallback", "a fallback under a revoked command takes over");
    under();
    assert.equal(commands.get("contract-check-a"), undefined, "a revoked command is gone from get");
    assert.equal(commands.byPrefix("§"), undefined, "a revoked command's prefix is free");
    assert.ok(!commands.list().some((c) => c.name === "Contract-Check-A"), "a revoked command is gone from list");
    off();

    if (commands.input) await checkInput(commands);
  } finally {
    for (const off of revokes) off();
  }
}

/** commands.input：返回的输入处理把一行 /命令 交给那条命令，结果交给 view.print */
async function checkInput(commands: Commands): Promise<void> {
  const printed: string[] = [];
  let ran: string | undefined;
  const off = commands.register({
    name: "contract-check-input",
    instant: true,
    run: (args) => {
      ran = args;
      return "done";
    },
  });
  try {
    const view: InputView = {
      busy: () => {},
      queued: () => {},
      echo: () => {},
      log: () => {},
      print: (t) => void printed.push(typeof t === "string" ? t : JSON.stringify(t)),
    };
    const ui: UI = { interactive: false, notify: () => {}, select: async () => undefined, input: async () => undefined };
    const sessions = {
      get current() {
        return undefined;
      },
      open: async () => {
        throw new Error("no sessions in a contract check");
      },
      close: async () => {},
    } as unknown as SessionManager;
    let exited = false;
    const input = commands.input!({ ui, sessions, session: () => undefined, view, exit: () => void (exited = true) });
    for (const m of ["submit", "interrupt", "takeBack", "stop", "occupy", "guard"] as const) assert.equal(typeof input[m], "function", `input.${m} is a function`);
    assert.equal(input.running, false, "a new input is not running");
    assert.equal(input.submit("/contract-check-input some args"), "command", "submit reports a command");
    for (let i = 0; i < 100 && ran === undefined; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(ran, "some args", "submit runs the command with the rest of the line");
    for (let i = 0; i < 100 && printed.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(printed.includes("done"), "what the command returns is printed");
    assert.equal(input.takeBack(), false, "takeBack with nothing queued returns false");
    await input.stop();
    assert.equal(exited, false, "stop does not ask the frontend to exit");
  } finally {
    off();
  }
}
