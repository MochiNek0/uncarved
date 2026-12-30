---
name: jade-plugin
description: Write, change, test or install a plugin for jade itself (this agent). Use it when the user wants jade to have a new tool, slash command, hook, settings, page or button in its interface, prompt text, scheduled behaviour or model service, or wants a bundled feature changed or replaced.
---

# Writing a jade plugin

A plugin is a folder with `plugin.json` and code. Everything jade does is a plugin, so a plugin of your own can do the same things. Work in this order.

## 1. Settle what it does

Ask only what changes the design and cannot be guessed: when it should act, where the user sees it, which account or service it talks to. One short round of questions is enough; choose sensible defaults for the rest and say what you chose.

Build what was asked and nothing more. Goals, history, statistics and settings nobody mentioned take time and make it harder to use: leave them out, and offer one at the end if it would really help. Something small belongs in a small place: a button in the status bar, not a page.

First check whether something lighter is enough, and say so if it is:

- Instructions for the agent, no code → a skill (`$JADE_HOME/skills/<name>/SKILL.md`).
- A prompt the user keeps typing → a command file.
- One shell command before or after tool calls → the `hooks` setting of `jade/hooks`.
- An existing MCP server → add it with `/mcp`.

If no extension point can do it, tell the user. Never edit jade's own files: an update overwrites them, and a mistake there can stop jade from starting.

## 2. Pick the extension point

| The user wants | Use | Start from |
|---|---|---|
| the agent to be able to do something | a tool | `templates/tool-and-command` |
| to do something themselves by typing `/x` | a command | `templates/tool-and-command` |
| to block, change or react to what the agent does | a hook | `templates/hook` |
| a button, counter or status in the window | a browser client plus a service | `templates/web-status` |
| a whole page in the window | the same | `templates/web-page` |
| it written in Python, or using Python packages | a Python plugin (tools and hooks) | `templates/python` |
| anything else | read `references/extension-points.md` | the closest template |

Read the reference for what you use, before writing:

- `references/api.md`: manifest, `ctx`, tools, commands, hooks, storage, and mistakes that are hard to see. Always read it.
- `references/extension-points.md`: what each service offers, replacing a bundled plugin, and which bundled plugin to read as an example.
- `references/web.md`: everything in the browser.

The description of the `try_plugin` tool lists where the type definitions and the bundled plugins' source code are. Look a signature up there instead of guessing it. The references and the template are enough to start writing: do not read the source of jade's interface (`webui/src`) or several bundled plugins first. If you are unsure how something looks or behaves, write it, try it and look at it; that is faster than reading.

## 3. Write it

Copy the template's folder, then change the id, names and code. Use the user's own prefix for the id (`me/word-count` if there is none). Delete what the plugin does not need: leftover template code is a bug.

Keep it small. A few files and no dependencies is normal; add a package only when writing the thing yourself would be worse.

## 4. Try it

Call `try_plugin` with steps that use everything the plugin does: each tool and command, a wrong or empty input, and for a hook one call it must stop and one it must let through. Fix what fails and run it again. Every run starts with an empty data folder, so nothing is kept from the run before. Read the results: a step that is "ok" only means that nothing threw.

If it has a browser part, pass `web: true` and take a screenshot of the address you get, with `wait: 2000`. Check a narrow window (width 400) too. That page belongs to a second jade with empty data: a counter shows 0 there whatever the steps did. If you cannot see images, ask the user to open the address and say what they see.

If it talks to a real service, the trial cannot prove that it works: say which part was not tried. Never ask the user to paste a key into the chat; the plugin reads it from `ctx.secrets`, and the user types it in the plugin's settings.

## 5. Install it

Call `install_plugin`; it asks the user. Then tell the user, in a few lines: what it does, how to use it (the exact command or what to ask for), that jade has to be restarted, and how to remove it.

To change an installed plugin, edit its source folder, not the copy in `$JADE_HOME/plugins`, then raise `version`, try it, and install it again.
