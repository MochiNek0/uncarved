# The browser part

`"client": "./client.js"` in `plugin.json`. It is one plain JavaScript module that the browser loads as it is: no TypeScript, no bare imports, no build step. Use the DOM directly.

```js
/** @param {import("@uncarved/jade-api/web").WebAPI} web */
export default function (web) {
  web.page({
    id: "me-clock",
    title: (locale) => (locale.startsWith("zh") ? "时钟" : "Clock"),
    icon: "schedule",
    render(el, ctx) {
      el.textContent = "…";
      return () => {};   // cleanup: stop timers, unsubscribe
    },
  });
}
```

## Slots

| Call | Where |
|---|---|
| `web.page` | a page from the sidebar, or with `where: "settings"` in the settings window |
| `web.panel` | a tab in the right side bar |
| `web.composer` | a button or control at the bottom of the input box (`align: "above"` for a row above the buttons, `"top"` for outside the box, over it) |
| `web.status` | the status bar |
| `web.overview` | a card on the start page |
| `web.view` | another view of a session, next to "Conversation" |
| `web.toolbar` | a button (`run`) or control (`render`) in the session's title bar |
| `web.messageAction` | a button on messages |
| `web.sidebar` | a section in the sidebar |
| `web.block` | how a kind of card content is drawn |
| `web.theme`, `web.strings` | colours (CSS variables only), translations |

Most take `render(el, ctx)` like `web.page`. The small ones:

```js
// Status bar, under the input box. data-status-part lets jade move it into the "…" menu when space runs out.
web.status({ id: "me-x", align: "right", render(el, ctx) { /* <button data-status-part="me-x"> */ } });
// Bottom row of the input box. An icon button needs no render:
web.composer({ id: "me-x", title: "Do it", icon: "run", align: "left", when: (ctx) => ctx.cwd !== undefined, run: (ctx) => ctx.toast("done") });
// Card on the start page, where no folder is open: pass { cwd: ctx.folders[0], start: false } to ctx.call.
web.overview({ id: "me-x", title: "…", render(el, ctx) {} });
```

`templates/web-status` is a complete one, with live updates. The status bar and the input box are on the first screen that `try_plugin` with `web: true` opens.

The exact fields are in the browser slot types. Nothing else on the page may be touched: do not query or change elements outside `el`.

If the plugin only has pages, also list them as `clientPages` in `plugin.json`, so the code loads when the page is opened. With any other slot do not, or the slot stays empty until then:

```json
"clientPages": [{ "id": "me-clock", "title": { "en": "Clock", "zh": "时钟" }, "icon": "schedule" }]
```

## Talking to the plugin

The browser has no access to files or keys. Put the work into a service in `index.ts`, list its methods in `exposes`, and call it:

```js
const items = await ctx.call("clock@1", "list", []);
```

- Arguments and results must be JSON. A method that throws rejects with its message: show it in the page.
- `ctx.call` runs in the jade of the folder that is open; `ctx.cwd` is `undefined` on the start page.
- Live updates: a method `subscribe(fn)` on the service, also in `exposes`, and `ctx.on("clock@1", (data) => …)` in the browser.
- Check the arguments in the service. Never expose a method that returns a key.

`ctx` also has `send`, `newDraft`, `toast`, `openPage`, `openPanel`, `renderBlock`, `icon(name)`, `locale`, `subscribe`.

## Looks

Make it look like the rest of jade, in light and dark:

- Plain `<button>` is styled already; classes `primary`, `danger` and `link` exist.
- Colours only from variables: `--fg`, `--fg-dim`, `--bg`, `--bg-card`, `--bg-hover`, `--border`, `--accent`, `--on-accent`, `--ok`, `--warn`, `--error`, `--link`.
- Sizes: `--text-xs`, `--text-sm`, `--text-md`, `--text-lg`; `--radius-sm`, `--radius-md`; `--mono`. Spacing in steps of 4 px.
- Icons with `ctx.icon("name")`, no emoji. Names include: file, folder, search, settings, schedule, info, warning, error, done, run, pause, stop, new, remove, pencil, copy, download, more, open, changes, chat, tool, plugin, terminal, compass, role, model, price.
- Put a `<style>` element inside `el`, with class names that start with the plugin's name.
- Set text with `textContent`, never `innerHTML` with data in it.
- Show loading, empty and error states. It has to work at a width of 400 px.
- Write every text in English, and in Chinese when `ctx.locale` starts with `zh`.
