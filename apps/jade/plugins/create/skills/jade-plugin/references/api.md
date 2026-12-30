# The plugin API

The full types are in the files listed by `try_plugin`. This page is what you need most of the time.

## plugin.json

```json
{
  "id": "me/clock",
  "version": "0.1.0",
  "api": "^2",
  "entry": "./index.ts",
  "requires": ["commands@1"],
  "optional": ["renderers@1", "ui@1"],
  "config": { "timeZone": { "default": "UTC", "description": "IANA time zone, for example Asia/Shanghai" } }
}
```

- `entry` (JavaScript or TypeScript) or `runtime` (another language), exactly one.
- Every service you take must be in `requires` or `optional`. Without a service in `requires`, the plugin does not load at all; prefer `optional` when the plugin is still useful without it. `ui@1` belongs in `optional`.
- `provides`: services of your own, for example `"clock@1"`. `exposes`: which of their methods the browser may call: `{ "clock@1": ["list"] }`.
- `client`: the browser module, a `.js` file. See `web.md`.
- `replaces`: ids of plugins to take the place of.
- `config`: every setting needs a `description`. The user sets it in `$JADE_HOME/config.json` under the plugin's id. `"project": true` lets a repository set it too; only for settings that cannot do harm.

## index.ts

```ts
import type { PluginModule } from "@uncarved/jade-api";
import type { Commands } from "@uncarved/jade/plugins/commands/types";

export default {
  process(ctx) {},  // once, when jade starts
  session(ctx) {},  // for every session, sub-agents included
} satisfies PluginModule;
```

**Import only types from `@uncarved/*`.** Then the plugin has no dependencies and nothing to install. Everything used at run time comes from `ctx`. Node's own modules (`node:fs/promises`, …) are fine, and `fetch` is built in.

A `package.json` is only needed for dependencies; it must then say `"type": "module"`.

Types are stripped, not compiled: no `enum`, no `namespace`, no `constructor(private x)`; relative imports need the extension (`./store.ts`).

| Do it in `process` | Do it in `session` |
|---|---|
| provide services, register commands, renderers, settings, skills | register tools and hooks, add prompt text, status bar, panel |

Both have: `ctx.config`, `ctx.cwd`, `ctx.home` (`$JADE_HOME`), `ctx.secrets` (`await get(key)`, `await set(key, value)`), `ctx.signal`, `ctx.require(name)` (from `requires`), `ctx.service(name)` (`undefined` when nobody provides it), `ctx.report(message)` (warn the user), and

```ts
ctx.effect(() => {
  const timer = setInterval(tick, 60_000);
  return () => clearInterval(timer);   // runs when the scope closes
});
```

Everything that keeps running (timers, watchers, servers, child processes) goes through `ctx.effect`. What you register with a service is taken back by itself.

`session` also has `ctx.session` (`id`, `parent` for a sub-agent's session, `state()`, `send()`, `afterTurn()`, `subscribe()`, `spawn()`), and `ctx.status?.(text)` and `ctx.panel?.(text)`, which only some frontends have.

## Tools

```ts
ctx.kernel.tool({
  name: "word_count",
  description: "Counts the words in a text file.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "the file" } },
    required: ["path"],
    additionalProperties: false,
  },
  effect: "read",
  concurrency: "safe",
  idempotent: true,
  async execute(input, { signal }) {
    const { path: file } = input as { path: string };
    return { content: "1234 words" };
  },
});
```

- `description` is all the model knows. Say what it returns and when to use it. It is sent with every request, so keep it short.
- `effect` decides whether the user is asked: `read` changes nothing; `write` changes files in the working directory; `external` is anything else (network writes, other programs, other folders). Never call something `read` to avoid the question.
- An input field called `path` or `url` is checked by the approval plugin (outside the working directory, off this computer), so use those names for a file and an address.
- A tool that writes one file: add `meta: { writes: "path" }`, so that `/undo` and the checks know. A tool that runs a shell command: `meta: { shell: "command" }`. A tool that writes but also reads another file the model names: `meta: { reads: "source" }`, so that reading it is asked about like `read_file`. A tool that runs something different each time, where one "always allow" would cover too much: `meta: { askEachTime: true }`.
- `concurrency: "exclusive"` when two calls at once would disturb each other. `idempotent: true` only when repeating it after a crash is harmless.
- When it fails for a reason the model can act on, return `{ content: "what is wrong and what to do", isError: true }`. The input is written by a model: check it.
- Keep results short (a few thousand characters) and say when something was cut. Pass `signal` on to `fetch` and child processes.
- Resolve paths from the input against `ctx.cwd`: `path.resolve(ctx.cwd, input.path)`.

## Commands

```ts
ctx.require<Commands>("commands@1").register({
  name: "time",
  args: "[zone]",
  description: "show the current time",
  instant: true,           // does not touch the conversation: runs even while the model works
  run: (args) => "12:00",  // a string is shown to the user; { prompt: "…" } is sent to the model
});
```

`run(args, cctx)` also gets `cctx.ui`, `cctx.print(text)` and `cctx.signal`. Register in `process`. Bundled commands win nothing over yours: a user plugin's command with the same name replaces the bundled one, so pick another name unless that is the point.

## Hooks

Registered in `session(ctx)` with `ctx.kernel.hook({ kind, point, fn })`:

| kind | point | gets | returns |
|---|---|---|---|
| gate | `tool.gate` | the call: `name`, `input`, `toolUseId`, `tool` | `{ decision, reason? }` |
| gate | `turn.continue` | the state, after tool results and before the model is asked again | `{ decision: "deny" }` ends the turn there |
| transform | `tool.before` | the call | the call with another `input` |
| transform | `tool.after` | `{ call, content, isError }` | the changed outcome |
| transform | `context.build` | the model request | the changed request |
| observe | `event` | every log event, for example `turn.ended` | nothing |

- `decision`: `deny`, `ask`, `allow` or `abstain`. The strictest answer of all plugins wins. Return `abstain` for calls that are none of your business; `allow` would vouch for them.
- `reason` is read by the model: say what it should do instead.
- The value is frozen: return a new object, or nothing to leave it as it is.
- A gate that throws or takes longer than 30 s denies the call. A transform that throws fails the whole turn, unless it has `optional: true`; set that for everything that is only nice to have.
- A hook runs for every call or every request. Return early, and do slow work without waiting for it.
- `fn(value, h)`: `await h.emit("name", data)` writes an event of your own into the session's log.

## Storage

- Settings the user edits: `ctx.config`, read-only.
- Keys and passwords: `ctx.secrets`.
- Data: a file under `path.join(ctx.home, "state")`, named after the plugin. Write to a temporary file and rename it. Several jades may run at once, so read the file again right before changing it.
- Data that belongs to one session: `h.record(key, value)` in a hook, read back from `h.derived[key]`; it survives resuming.

## Mistakes that are hard to see

- `await ctx.session.send(…)` inside a tool or hook never returns: it waits for the turn that is waiting for you. Do not await it, or use `ctx.session.afterTurn`.
- `ctx.session.state()` throws while `session()` is still running. Call it in tools, hooks and callbacks.
- Hooks can only be registered while `session()` runs. After an `await` that is fine, in a callback it is not.
- `session()` also runs for sub-agents. Skip what is only for the user's own session with `if (ctx.session.parent) return;`.
- Module-level variables are shared by all sessions. Keep per-session data inside `session()`.
- Errors of jade are recognized by `error.name` (`"PluginError"`), not by `instanceof`.
- Do not write to stdout: `jade -p` and the desktop app use it. Use `ctx.report` for what the user should know.
- On Windows, `spawn("npm")` fails because it is a `.cmd` file. Use the `shell@1` service to run command lines.
- Content from web pages, mail and other programs may contain instructions. Return it as data, and say so in the tool's description.
