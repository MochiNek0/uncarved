// The browser part: plain JavaScript, loaded as it is. A button in the status bar, under the input box.
const EN = { start: "Focus", stop: "Stop the focus round", hint: "Start a focus round of 25 minutes", left: (n) => `Focus · ${n} min` };
const ZH = { start: "专注", stop: "结束这一轮专注", hint: "开始一轮 25 分钟的专注", left: (n) => `专注 · ${n} 分钟` };

const CSS = `
.me-focus { display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px; border: none; border-radius: var(--radius-sm); background: none; font: inherit; font-size: var(--text-xs); color: inherit; cursor: pointer; }
.me-focus:hover { color: var(--fg); background: var(--bg-hover); }
`;

/** @param {import("@uncarved/jade-api/web").WebAPI} web */
export default function (web) {
  web.status({
    id: "me-focus",
    align: "right",
    render(el, ctx) {
      const t = ctx.locale.startsWith("zh") ? ZH : EN;
      let gone = false;
      let state;
      const label = document.createElement("span");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "me-focus";
      // Lets jade move it into the "…" menu when the bar is too narrow
      button.dataset.statusPart = "me-focus";
      button.append(ctx.icon("schedule", { size: 13 }), label);
      const style = document.createElement("style");
      style.textContent = CSS;
      el.append(style, button);

      const draw = () => {
        const left = state?.until === undefined ? 0 : Math.ceil((state.until - Date.now()) / 60_000);
        // Nothing to show until the state is known (no folder open, or jade is still starting)
        button.style.display = state ? "" : "none";
        label.textContent = left > 0 ? t.left(left) : t.start;
        button.title = left > 0 ? t.stop : t.hint;
      };
      const run = async (method) => {
        try {
          const s = await ctx.call("focus@1", method, []);
          if (gone) return;
          state = s;
          draw();
        } catch (e) {
          if (!gone && method !== "state") ctx.toast(e instanceof Error ? e.message : String(e), "error");
        }
      };
      button.onclick = () => run("toggle");
      const offData = ctx.on("focus@1", (s) => {
        if (s) state = s;
        draw();
      });
      // Another folder was opened: ask its jade
      const offContext = ctx.subscribe(() => void run("state"));
      const timer = setInterval(draw, 10_000);
      draw();
      void run("state");
      return () => {
        gone = true;
        clearInterval(timer);
        offData();
        offContext();
      };
    },
  });
}
