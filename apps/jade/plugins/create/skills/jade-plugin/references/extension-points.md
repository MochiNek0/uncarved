# Extension points beyond tools, commands and hooks

A service is taken with `ctx.service<T>("name@1")` and typed by `import type { T } from "@uncarved/jade/plugins/<plugin>/types"`. The comments in `<bundled plugins>/<plugin>/types.ts` are the documentation: read that file before using a service.

| To | Use | Types from | Bundled example |
|---|---|---|---|
| add text to the system prompt | `prompts@1` `add({ text })` in `session` | `prompts` | `scratch` |
| tell the model something once | `prompts@1` `note(sessionId, text)` | `prompts` | `undo` |
| show a tool's calls and results nicely | `renderers@1` `tool({ tool, summary, result })` in `process` | `renderers` | `todo` |
| show a line in the conversation | emit an event in a hook, plus `renderers@1` `event(...)` | `renderers` | `schedule` |
| notify or ask the user | `ui@1`: `notify`, `select`, `input` | `@uncarved/jade-api` (`UI`) | `ask` |
| settings with switches and key fields | `settings@1` `register(panel)` in `process`; give a command that does the same `page: "plugins"`, and the window does not list it | `settings` | `voice`, `web` |
| run shell commands | `shell@1` `run(command, opts)` | `shell` | `checks` |
| ask a model yourself | `models@1` `complete(request, opts)` | `models` | `titles` |
| start a sub-agent from a tool | `ctx.session.spawn(...)` | `@uncarved/jade-api` | `task` |
| read past sessions | `sessions@1`; `jade@1` `history` | `sessions` | `trace` |
| complete `@` in the input box | `completions@1` | `completions` | `mentions` |
| do something at a set time | `schedule@1` | `schedule` | `schedule` |
| start a session in the background | `ui@1` `startSession?.(...)` | `@uncarved/jade-api` | `schedule` |
| approve from a phone or chat | `approval@1` `addApprover` | `approval` | |
| add `jade <word>` in the terminal | `cli@1` `register` in `process` | `@uncarved/jade-api` (`Cli`) | `skills` |
| bring a skill along | `skills@1` `add(dir)` in `process`, with `skills/<name>/SKILL.md` | `skills` | `create` |
| add a mode (what jade is in a session: prompt, tools, skills) | `roles@1` `add(role)` in `process` | `roles` | `create` (`role.ts`) |
| let other plugins use yours | `provides`, and `ctx.provide("x@1", impl)` in `process` | your own | `keys` |

`ui@1` cannot ask in every frontend: check `ui.interactive`, and treat `undefined` from `select` and `input` as "no".

## Registries

If other plugins register things with your service, provide a function, so that each caller gets its own handle and its registrations go away with it:

```ts
ctx.provide("notes@1", (caller) => ({
  add(note) {
    notes.add(note);
    const remove = () => void notes.delete(note);
    caller.onDispose(remove);
    return remove;
  },
}));
```

`caller.layer === "project"` means that the caller came with a repository: do not trust it.

## Replacing a bundled plugin

Put its id in `replaces` and provide the same services in the same shape, because other plugins depend on them. Start from a copy of its folder. A folder usually imports the types of other plugins as `../commands/types.ts`: change those to `@uncarved/jade/plugins/commands/types`. Prefer adding a small plugin next to the bundled one when that is enough: a replacement no longer gets jade's updates.

In `try_plugin`, "Not loaded because of it" must list exactly the plugin you meant to replace.

A plugin that provides `provider@1` or `models@1` runs in `try_plugin` without the stand-in model, so steps that need a model use yours for real.

A frontend (`frontend@1`) cannot be tried with steps: it is not the one selected there.

## What plugins cannot do

- Change jade while it runs: every change needs a restart.
- Change the approval dialogs, the core's own commands, or parts of the window that have no slot (see `web.md`).
- In a repository's `.jade/plugins`: start turns, abort, spawn, replace bundled services, or load browser code. `install_plugin` installs for the user, where these limits do not apply.
