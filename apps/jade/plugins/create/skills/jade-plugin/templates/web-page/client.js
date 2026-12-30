// The browser part: plain JavaScript, loaded as it is.
const EN = { title: "Notes", placeholder: "Write a note", add: "Add", remove: "Delete", empty: "No notes yet", loading: "Loading…" };
const ZH = { title: "便签", placeholder: "写一条便签", add: "添加", remove: "删除", empty: "还没有便签", loading: "正在加载…" };

const CSS = `
.me-notes { padding: 24px; max-width: 720px; width: 100%; box-sizing: border-box; margin: 0 auto; overflow: auto; }
.me-notes h2 { margin: 0 0 16px; font-size: var(--text-lg); }
.me-notes form { display: flex; gap: 8px; margin-bottom: 16px; }
.me-notes input { flex: 1; min-width: 0; font: inherit; color: inherit; background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 6px 12px; }
.me-notes li { display: flex; gap: 8px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--border); }
.me-notes ul { list-style: none; margin: 0; padding: 0; }
.me-notes li span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.me-notes .dim { color: var(--fg-dim); }
.me-notes .error { color: var(--error); }
`;

const h = (tag, props = {}, ...children) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
};

/** @param {import("@uncarved/jade-api/web").WebAPI} web */
export default function (web) {
  web.page({
    id: "me-notes",
    title: (locale) => (locale.startsWith("zh") ? ZH : EN).title,
    icon: "file",
    render(el, ctx) {
      const t = ctx.locale.startsWith("zh") ? ZH : EN;
      let gone = false;
      const list = h("ul", {}, h("li", { className: "dim", textContent: t.loading }));
      const error = h("p", { className: "error" });
      const input = h("input", { placeholder: t.placeholder });
      input.setAttribute("aria-label", t.placeholder);

      const show = (notes) => {
        list.replaceChildren(
          ...(notes.length
            ? notes.map((n) => h("li", {}, h("span", { textContent: n.text }), h("button", { className: "link danger", textContent: t.remove, onclick: () => run("remove", n.id) })))
            : [h("li", { className: "dim", textContent: t.empty })]),
        );
      };
      /** Every method returns the notes as they are now */
      const run = async (method, ...args) => {
        try {
          const notes = await ctx.call("notes@1", method, args);
          if (gone) return false;
          error.textContent = "";
          show(notes);
          return true;
        } catch (e) {
          if (!gone) error.textContent = e instanceof Error ? e.message : String(e);
          return false;
        }
      };
      const form = h("form", {}, input, h("button", { className: "primary", textContent: t.add }));
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (await run("add", input.value)) input.value = "";
      };

      el.append(h("style", { textContent: CSS }), h("div", { className: "me-notes" }, h("h2", { textContent: t.title }), form, error, list));
      void run("list");
      return () => {
        gone = true;
      };
    },
  });
}
