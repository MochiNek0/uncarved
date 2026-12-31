// jade/schedule 的浏览器一半（docs/design/web.md 第 6 节）：
// 经 web.page 登记侧栏的"定时任务"页，经 ctx.call("schedule@1", …) 和服务端通信（无特权接口）。
// 停用 jade/schedule 时这个入口和整页自然不存在。

import type { ScheduledTask } from "./types.ts";
import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import { PRESETS, requestOf } from "./presets.ts";
import { dateField, type Picker, timeField } from "./picker.ts";
import { scheduleError } from "./zh.ts";
import { defaultWhen, type Freq, fromCron, onceAt, toCron, type When } from "./when.ts";

/** 开着这页时多久重新取一次：到点的任务会推进下一次、记下上次 */
const REFRESH_MS = 30_000;
/** 预览改了以后这么久还没算好，把旧的变淡 */
const STALE_MS = 800;
const DAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_ZH = ["日", "一", "二", "三", "四", "五", "六"];
/** 每周的日子按周一在前排 */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const FREQS: Freq[] = ["daily", "weekdays", "weekly", "hourly", "once", "custom"];

const EN = {
  title: "Scheduled tasks",
  hint: "At the times you set, the prompt runs in that folder. If Jade is not running there, it waits, and runs missed times once when it starts.",
  add: "New task",
  addHint: "Describe it in a new session, and Jade creates it",
  request: "Create a scheduled task: ",
  manual: "Fill in a form",
  loading: "Loading",
  retry: "Retry",
  empty: "No scheduled tasks",
  emptyHint: "Send a prompt on a schedule, for example a summary of yesterday's commits every weekday morning.",
  noFolder: "Add a folder first: a task runs in a folder.",
  newTask: "New scheduled task",
  editTask: "Edit scheduled task",
  name: "Name",
  namePlaceholder: "Defaults to the start of the prompt",
  prompt: "Prompt",
  promptPlaceholder: "What to send when it runs. It is read later, in another session, so make it self-contained.",
  folder: "Folder",
  folderFixed: "A task stays in the folder it was created in.",
  when: "When",
  freq: (f: Freq) => ({ daily: "Daily", weekdays: "Weekdays", weekly: "Weekly", hourly: "Hourly", once: "Once", custom: "Custom" })[f],
  time: "Time",
  date: "Date",
  prevMonth: "Previous month",
  nextMonth: "Next month",
  hourLabel: "Hour",
  minuteLabel: "Minute",
  days: "Days",
  minute: "Minute of the hour",
  cron: "Cron (minute hour day month weekday, local time)",
  onlyOnce: "Run only once",
  where: "Runs in",
  newSession: "A new session each time",
  sameSession: "The same session",
  newHint: "Starts fresh each time, for reports and other work that stands on its own. The terminal always uses its current session.",
  createdHint: "Continues its own session, and sees the conversation so far. The terminal always uses its current session.",
  reuseHint: "Starts a session the first time, then keeps using it. The terminal always uses its current session.",
  presets: "Start from a preset",
  openLast: "Open the session it ran in",
  upcoming: "Next runs:",
  checking: "Checking…",
  past: "That time has passed.",
  tooFar: "One-time cron only stores month and day, so pick a date within the next year.",
  bad: (what: string): string => ({ time: "Pick a time.", days: "Pick at least one day.", minute: "The minute must be 0–59.", date: "Pick a date.", cron: "Write a cron expression." } as Record<string, string>)[what] ?? "",
  needPrompt: "Write a prompt.",
  save: "Save",
  create: "Create",
  cancel: "Cancel",
  runNow: "Run now",
  pause: "Pause",
  resume: "Resume",
  edit: "Edit",
  remove: "Delete",
  confirmRemove: "Delete this task?",
  paused: "Paused",
  ended: "Ended",
  next: (when: string) => `Next ${when}`,
  last: (when: string) => `last run ${when}`,
  daily: (t: string) => `Every day at ${t}`,
  weekdays: (t: string) => `Weekdays at ${t}`,
  weekly: (days: string, t: string) => `Every ${days} at ${t}`,
  hourly: (min: number) => `Every hour at :${String(min).padStart(2, "0")}`,
  once: (d: string) => `Once, ${d}`,
  custom: (cron: string, once: boolean) => `cron ${cron}${once ? " · once" : ""}`,
  daySep: ", ",
  now: "now",
  minutes: (n: number) => `${n}m`,
  hours: (n: number) => `${n}h`,
  daysAgo: (n: number) => `${n}d`,
};

const ZH: typeof EN = {
  title: "定时任务",
  hint: "到了设定的时间，在这个文件夹里运行提示。Jade 没在那里运行时等下次打开，错过的几次只补一次。",
  add: "新建任务",
  addHint: "在新会话里说要做什么，由 Jade 创建",
  request: "创建一个定时任务：",
  manual: "手动创建",
  loading: "加载中",
  retry: "重试",
  empty: "还没有定时任务",
  emptyHint: "按时间发一条提示，例如每个工作日早上总结昨天的提交。",
  noFolder: "先加一个文件夹：任务在文件夹里运行。",
  newTask: "新建定时任务",
  editTask: "编辑定时任务",
  name: "名称",
  namePlaceholder: "不填就用提示的开头",
  prompt: "提示",
  promptPlaceholder: "到点时发送的内容。它会在之后、在另一个会话里被读到，写完整。",
  folder: "文件夹",
  folderFixed: "任务留在创建它的文件夹里。",
  when: "时间",
  freq: (f) => ({ daily: "每天", weekdays: "工作日", weekly: "每周", hourly: "每小时", once: "一次", custom: "自定义" })[f],
  time: "时刻",
  date: "日期",
  prevMonth: "上个月",
  nextMonth: "下个月",
  hourLabel: "时",
  minuteLabel: "分",
  days: "星期",
  minute: "每小时的第几分",
  cron: "Cron（分 时 日 月 星期，本机时间）",
  onlyOnce: "只运行一次",
  where: "运行在",
  newSession: "每次新开会话",
  sameSession: "接着同一个会话",
  newHint: "每次从头开始，适合日报这类单独的事。终端里总是发进当前会话。",
  createdHint: "接着它自己的那个会话，看得到之前的对话。终端里总是发进当前会话。",
  reuseHint: "第一次运行时新开一个会话，以后接着用它。终端里总是发进当前会话。",
  presets: "从预设新建",
  openLast: "打开运行它的会话",
  upcoming: "接下来：",
  checking: "正在检查…",
  past: "这个时间已经过了。",
  tooFar: "五字段 cron 不存年份，只一次请选未来一年内的日期。",
  bad: (what) => ({ time: "选一个时刻。", days: "至少选一天。", minute: "分钟要在 0–59 之间。", date: "选一个日期。", cron: "写一个 cron 表达式。" } as Record<string, string>)[what] ?? "",
  needPrompt: "写一条提示。",
  save: "保存",
  create: "创建",
  cancel: "取消",
  runNow: "立即运行",
  pause: "暂停",
  resume: "恢复",
  edit: "编辑",
  remove: "删除",
  confirmRemove: "删除这个任务？",
  paused: "已暂停",
  ended: "已结束",
  next: (when) => `下次 ${when}`,
  last: (when) => `上次 ${when}`,
  daily: (t) => `每天 ${t}`,
  weekdays: (t) => `工作日 ${t}`,
  weekly: (days, t) => `每周${days} ${t}`,
  hourly: (min) => `每小时第 ${min} 分`,
  once: (d) => `${d}（一次）`,
  custom: (cron, once) => `cron ${cron}${once ? " · 一次" : ""}`,
  daySep: "、",
  now: "刚刚",
  minutes: (n) => `${n} 分钟`,
  hours: (n) => `${n} 小时`,
  daysAgo: (n) => `${n} 天`,
};

const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** jade 报的错，按界面语言显示 */
const errText = (locale: string, e: unknown) => scheduleError(locale, errMsg(e));
const baseName = (cwd: string) => cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || cwd;
const folderKey = (cwd: string) => (/^[A-Za-z]:/.test(cwd) ? cwd.toLowerCase() : cwd).replace(/[\\/]+$/, "");

function ago(iso: string | undefined, loc: string, intl: string): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const m = msg(loc);
  const min = Math.floor(ms / 60_000);
  if (min < 1) return m.now;
  if (min < 60) return m.minutes(min);
  const h = Math.floor(min / 60);
  if (h < 24) return m.hours(h);
  const d = Math.floor(h / 24);
  if (d < 30) return m.daysAgo(d);
  return new Date(iso).toLocaleDateString(intl);
}

function fullDate(d: Date, intl: string): string {
  return d.toLocaleString(intl, { month: "short", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
}

function describe(t: ScheduledTask, loc: string, intl: string): string {
  const w = fromCron(t.cron, t.recurring, t.next);
  return describeWhen(w, t.cron, !t.recurring, loc, intl);
}

function describeWhen(w: When, cron: string, once: boolean, loc: string, intl: string): string {
  const m = msg(loc);
  const days = loc === "zh" ? DAYS_ZH : DAYS_EN;
  switch (w.freq) {
    case "daily":
      return m.daily(w.time);
    case "weekdays":
      return m.weekdays(w.time);
    case "weekly":
      return m.weekly(WEEK.filter((d) => w.days.includes(d)).map((d) => days[d]).join(m.daySep), w.time);
    case "hourly":
      return m.hourly(w.minute);
    case "once": {
      const at = onceAt(w);
      // 认成了只一次却算不出时间点（不该发生）：当自定义显示，不让整页崩
      return at ? m.once(fullDate(at, intl)) : m.custom(cron, once);
    }
    case "custom":
      return m.custom(cron, once);
  }
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; title?: string; text?: string; disabled?: boolean; type?: string; role?: string; ariaPressed?: string; ariaChecked?: string; ariaLabel?: string },
  ...children: (Node | string | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs?.className) el.className = attrs.className;
  if (attrs?.title !== undefined) el.title = attrs.title;
  if (attrs?.text !== undefined) el.textContent = attrs.text;
  if (attrs?.disabled && "disabled" in el) (el as HTMLButtonElement).disabled = true;
  if (attrs?.type && "type" in el) (el as HTMLInputElement).type = attrs.type;
  if (attrs?.role) el.setAttribute("role", attrs.role);
  if (attrs?.ariaPressed !== undefined) el.setAttribute("aria-pressed", attrs.ariaPressed);
  if (attrs?.ariaChecked !== undefined) el.setAttribute("aria-checked", attrs.ariaChecked);
  if (attrs?.ariaLabel !== undefined) el.setAttribute("aria-label", attrs.ariaLabel);
  for (const c of children) {
    if (!c) continue;
    el.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

/** 上回取到的任务：再打开这一页先画它，不闪一下"加载中" */
let lastTasks: ScheduledTask[] | undefined;

function renderSchedulesPage(root: HTMLElement, ctx: WebContext): () => void {
  let tasks = lastTasks;
  let failed: string | undefined;
  let editing: string | undefined;
  let confirmingId: string | undefined;
  let workingId: string | undefined;
  let runningId: string | undefined;
  let disposed = false;
  let loadSeq = 0;
  let editorCleanup: (() => void) | undefined;

  const call = <T>(method: string, args: readonly unknown[] = []) => ctx.call<T>("schedule@1", method, args);

  const defaultFolder = () => ctx.cwd || ctx.folders[0];

  const load = () => {
    const mine = ++loadSeq;
    return call<ScheduledTask[]>("list").then(
      (list) => {
        if (disposed || mine !== loadSeq) return;
        failed = undefined;
        tasks = lastTasks = list;
        // 正在编辑时不重建整页，避免打断输入焦点
        if (!editing) draw();
      },
      (e: unknown) => {
        if (disposed || mine !== loadSeq) return;
        failed = errMsg(e);
        if (!editing) draw();
      },
    );
  };

  const saved = (t: ScheduledTask | undefined, id?: string) => {
    ++loadSeq;
    const rest = (tasks ?? []).filter((x) => x.id !== (t?.id ?? id));
    tasks = lastTasks = t ? [...rest, t] : rest;
  };

  const groups = (): { cwd: string; list: ScheduledTask[] }[] => {
    const by = new Map<string, ScheduledTask[]>();
    for (const t of tasks ?? []) {
      const k = folderKey(t.cwd);
      by.set(k, [...(by.get(k) ?? []), t]);
    }
    const order = ctx.folders.map(folderKey);
    return [...by.entries()]
      .sort(([a], [b]) => (order.indexOf(a) + 1 || 1e9) - (order.indexOf(b) + 1 || 1e9) || a.localeCompare(b))
      .map(([, list]) => ({ cwd: list[0]!.cwd, list: [...list].sort((a, b) => (a.next ?? "~").localeCompare(b.next ?? "~")) }));
  };

  const runNow = async (t: ScheduledTask) => {
    if (runningId || workingId) return;
    runningId = t.id;
    draw();
    try {
      const text = await call<string>("message", [t.id]);
      if (disposed) return;
      await ctx.send(text, { cwd: t.cwd, newSession: true });
    } catch (e) {
      if (!disposed) ctx.toast(errText(ctx.locale, e), "error");
    } finally {
      if (!disposed) {
        runningId = undefined;
        draw();
      }
    }
  };

  const act = async (t: ScheduledTask, action: "pause" | "resume" | "delete") => {
    if (workingId || runningId) return;
    workingId = t.id;
    draw();
    try {
      const next = await call<ScheduledTask | undefined>("edit", [t.id, action]);
      if (disposed) return;
      saved(next, t.id);
      failed = undefined;
    } catch (e) {
      if (disposed) return;
      failed = errMsg(e);
    } finally {
      if (!disposed) {
        workingId = undefined;
        confirmingId = undefined;
        draw();
      }
    }
  };

  function buildEditor(folder: string, task?: ScheduledTask): { node: HTMLElement; cleanup: () => void } {
    const loc = ctx.locale;
    const intl = ctx.intlLocale;
    const m = msg(loc);
    const days = loc === "zh" ? DAYS_ZH : DAYS_EN;
    let title = task?.title ?? "";
    let prompt = task?.prompt ?? "";
    let newSession = task ? task.newSession === true : true;
    let selectedFolder = folder;
    let when: When = task ? fromCron(task.cron, task.recurring, task.next) : defaultWhen();
    let saving = false;
    let closed = false;
    let error: string | undefined;
    let previewSeq = 0;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;

    const card = h("div", { className: "provider-card sched-editor" });
    card.append(h("div", { className: "provider-card-head" }, h("span", { className: "provider-name", text: task ? m.editTask : m.newTask })));

    // 提示输入框
    const promptInput = h("textarea");
    promptInput.rows = 4;
    promptInput.value = prompt;
    promptInput.placeholder = m.promptPlaceholder;
    promptInput.addEventListener("input", () => {
      prompt = promptInput.value;
    });
    card.append(h("label", { className: "form-field" }, h("span", { className: "form-label", text: m.prompt }), promptInput));

    // 名称和文件夹
    const nameInput = h("input");
    nameInput.value = title;
    nameInput.placeholder = m.namePlaceholder;
    nameInput.addEventListener("input", () => {
      title = nameInput.value;
    });

    // 和别处一样的菜单，不用系统的下拉框
    // 按钮上只写文件夹名（完整的路径截断后几个看着一样），路径在菜单里和提示里
    const folderName = (f: string) => f.split(/[\\/]/).filter(Boolean).at(-1) ?? f;
    const folderLabel = h("span", { className: "label", text: folderName(selectedFolder) });
    const folderButton = h("button", { className: "menu-button", title: task ? `${selectedFolder}\n${m.folderFixed}` : selectedFolder, disabled: task !== undefined, ariaLabel: `${m.folder}: ${selectedFolder}` }, folderLabel, ctx.icon("menu", { size: 13 }));
    folderButton.setAttribute("aria-haspopup", "menu");
    folderButton.setAttribute("aria-expanded", "false");
    const folderSelect = h("div", { className: "menu select-menu" }, folderButton);
    const folderChoices = ctx.folders.includes(selectedFolder) ? ctx.folders : [selectedFolder, ...ctx.folders];
    let closeFolders: (() => void) | undefined;
    folderButton.addEventListener("click", () => {
      if (closeFolders) return closeFolders();
      closeFolders = ctx.menu(
        folderSelect,
        (el, done) => {
          const list = h("div", { className: "menu-list" });
          for (const f of folderChoices) {
            const on = f === selectedFolder;
            const item = h(
              "button",
              { className: `menu-item ${on ? "on" : ""}` },
              h("span", { className: "check" }, on && ctx.icon("done")),
              h("span", { className: "menu-text" }, h("span", { text: folderName(f) }), h("span", { className: "hint", text: f })),
            );
            item.addEventListener("click", () => {
              selectedFolder = f;
              folderLabel.textContent = folderName(f);
              folderButton.title = f;
              folderButton.setAttribute("aria-label", `${m.folder}: ${f}`);
              done();
              folderButton.focus();
            });
            list.append(item);
          }
          el.append(list);
        },
        {
          onClose: () => {
            closeFolders = undefined;
            folderButton.setAttribute("aria-expanded", "false");
          },
        },
      );
      folderButton.setAttribute("aria-expanded", "true");
    });

    card.append(
      h(
        "div",
        { className: "form-grid sched-grid" },
        h("label", { className: "form-field" }, h("span", { className: "form-label", text: m.name }), nameInput),
        h("div", { className: "form-field" }, h("span", { className: "form-label", text: m.folder }), folderSelect),
      ),
    );

    // 频率切换
    const seg = h("div", { className: "segmented fill" });
    const freqButtons = new Map<Freq, HTMLButtonElement>();
    const whenBox = h("div", { className: "sched-when" });
    const upcomingBox = h("div", { className: "sched-upcoming" });
    const errEl = h("span", { className: "t-error" });
    const saveBtn = h("button", { className: "primary small", text: task ? m.save : m.create });
    const cancelBtn = h("button", { className: "small", text: m.cancel });

    const computeCron = (): { cron: string; recurring: boolean } | { error: string } => {
      try {
        const c = toCron(when);
        const at = onceAt(when);
        if (at) {
          const now = Date.now();
          if (at.getTime() <= now) return { error: m.past };
          // 五字段 cron 不含年份，若今年同一月日还没到却选了明年的日期，会提前一年触发
          const sameDayThisYear = new Date(new Date().getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes());
          if (at.getFullYear() > new Date().getFullYear() && sameDayThisYear.getTime() > now) return { error: m.tooFar };
          if (at.getFullYear() - new Date().getFullYear() > 1) return { error: m.tooFar };
        }
        return c;
      } catch (e) {
        return { error: m.bad(errMsg(e)) || errText(ctx.locale, e) };
      }
    };

    /** 现在画着的预览 */
    let shown: HTMLElement[] | undefined;
    let staleTimer: ReturnType<typeof setTimeout> | undefined;
    const fresh = () => {
      clearTimeout(staleTimer);
      upcomingBox.classList.remove("stale");
    };
    const schedulePreview = () => {
      clearTimeout(previewTimer);
      const mine = ++previewSeq;
      const c = computeCron();
      upcomingBox.textContent = "";
      if ("error" in c) {
        fresh();
        shown = undefined;
        upcomingBox.append(h("span", { className: "t-error", text: c.error }));
        return;
      }
      // 上次算的先留着，算好了直接换：每改一下都先换成"正在检查"会一闪一闪
      if (shown) upcomingBox.append(...shown);
      else upcomingBox.append(h("span", { className: "t-dim", text: m.upcoming }), h("span", { className: "t-dim", text: m.checking }));
      clearTimeout(staleTimer);
      staleTimer = setTimeout(() => upcomingBox.classList.add("stale"), STALE_MS);
      previewTimer = setTimeout(() => {
        call<string[]>("preview", [c.cron, 3]).then(
          (next) => {
            if (disposed || mine !== previewSeq) return;
            const list = c.recurring ? next : next.slice(0, 1);
            fresh();
            shown = [h("span", { className: "t-dim", text: m.upcoming }), h("span", { text: list.map((iso) => fullDate(new Date(iso), intl)).join(" · ") })];
            upcomingBox.replaceChildren(...shown);
          },
          (e: unknown) => {
            if (disposed || mine !== previewSeq) return;
            fresh();
            shown = undefined;
            upcomingBox.replaceChildren(h("span", { className: "t-error", text: errText(ctx.locale, e) }));
          },
        );
      }, 300);
    };

    let pickers: Picker[] = [];
    const closePickers = () => {
      for (const p of pickers) p.close();
      pickers = [];
    };
    const renderWhenControls = () => {
      closePickers();
      for (const [f, btn] of freqButtons) btn.className = when.freq === f ? "on" : "";
      whenBox.textContent = "";
      if (when.freq === "weekly") {
        const dayWrap = h("div", { className: "sched-days" });
        for (const d of WEEK) {
          const on = when.days.includes(d);
          const btn = h("button", { className: on ? "on" : "", text: days[d], ariaPressed: String(on) });
          btn.addEventListener("click", () => {
            const on = !when.days.includes(d);
            when = { ...when, days: on ? [...when.days, d] : when.days.filter((x) => x !== d) };
            // 只改这一个按钮：整排重建的话焦点丢了，旁边打开着的时刻面板也收起来
            btn.className = on ? "on" : "";
            btn.setAttribute("aria-pressed", String(on));
            schedulePreview();
          });
          dayWrap.append(btn);
        }
        whenBox.append(h("div", { className: "form-field" }, h("span", { className: "form-label", text: m.days }), dayWrap));
      }
      if (when.freq === "once") {
        const date = dateField(ctx, when.date, { ...m, label: m.date, days }, (v) => {
          when = { ...when, date: v };
          schedulePreview();
        });
        pickers.push(date);
        whenBox.append(h("div", { className: "form-field" }, h("span", { className: "form-label", text: m.date }), date.node));
      }
      if (["daily", "weekdays", "weekly", "once"].includes(when.freq)) {
        const time = timeField(ctx, when.time, { ...m, label: m.time, days }, (v) => {
          when = { ...when, time: v };
          schedulePreview();
        });
        pickers.push(time);
        whenBox.append(h("div", { className: "form-field" }, h("span", { className: "form-label", text: m.time }), time.node));
      }
      if (when.freq === "hourly") {
        const minIn = h("input", { type: "number" });
        minIn.min = "0";
        minIn.max = "59";
        minIn.value = Number.isInteger(when.minute) ? String(when.minute) : "";
        minIn.addEventListener("input", () => {
          const v = minIn.value.trim();
          when = { ...when, minute: v === "" ? -1 : Number(v) };
          schedulePreview();
        });
        whenBox.append(h("label", { className: "form-field" }, h("span", { className: "form-label", text: m.minute }), minIn));
      }
      if (when.freq === "custom") {
        const cronIn = h("input", { className: "mono" });
        cronIn.value = when.cron;
        cronIn.spellcheck = false;
        cronIn.placeholder = "0 9 * * 1-5";
        cronIn.addEventListener("input", () => {
          when = { ...when, cron: cronIn.value };
          schedulePreview();
        });
        whenBox.append(h("label", { className: "form-field wide" }, h("span", { className: "form-label", text: m.cron }), cronIn));

        const toggle = h(
          "button",
          { className: `switch ${when.once ? "on" : ""}`, role: "switch", ariaChecked: String(when.once), ariaLabel: m.onlyOnce },
          h("span", { className: "switch-knob" }),
        );
        toggle.addEventListener("click", () => {
          when = { ...when, once: !when.once };
          toggle.className = `switch ${when.once ? "on" : ""}`;
          toggle.setAttribute("aria-checked", String(when.once));
          schedulePreview();
        });
        whenBox.append(h("div", { className: "check-row" }, toggle, h("span", { text: m.onlyOnce })));
      }
    };

    for (const f of FREQS) {
      const btn = h("button", { className: when.freq === f ? "on" : "", text: m.freq(f) });
      btn.addEventListener("click", () => {
        if (f === "custom" && when.freq !== "custom") {
          const c = computeCron();
          when = "error" in c ? { ...when, freq: f } : { ...when, freq: f, cron: c.cron, once: !c.recurring };
        } else {
          when = { ...when, freq: f };
        }
        renderWhenControls();
        schedulePreview();
      });
      freqButtons.set(f, btn);
      seg.append(btn);
    }

    card.append(h("div", { className: "form-field" }, h("span", { className: "form-label", text: m.when }), seg));
    card.append(whenBox);
    card.append(upcomingBox);

    const places = h("div", { className: "segmented fill" });
    const placeHint = h("div", { className: "set-row-hint" });
    const placeButtons = [true, false].map((fresh) => {
      const btn = h("button", { text: fresh ? m.newSession : m.sameSession });
      btn.addEventListener("click", () => {
        newSession = fresh;
        showPlace();
      });
      places.append(btn);
      return { fresh, btn };
    });
    const showPlace = () => {
      for (const { fresh, btn } of placeButtons) {
        btn.className = fresh === newSession ? "on" : "";
        btn.setAttribute("aria-pressed", String(fresh === newSession));
      }
      placeHint.textContent = newSession ? m.newHint : task?.session ? m.createdHint : m.reuseHint;
    };
    showPlace();
    card.append(h("div", { className: "form-field" }, h("span", { className: "form-label", text: m.where }), places, placeHint));

    const setErr = (msgText: string | undefined) => {
      error = msgText;
      errEl.textContent = error ?? "";
      errEl.style.display = error ? "" : "none";
    };
    setErr(undefined);

    cancelBtn.addEventListener("click", () => {
      if (saving) return;
      editing = undefined;
      draw();
    });

    saveBtn.addEventListener("click", async () => {
      if (saving) return;
      const c = computeCron();
      if (!prompt.trim()) return setErr(m.needPrompt);
      if ("error" in c) return setErr(c.error);
      saving = true;
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      setErr(undefined);
      try {
        const result = task
          ? await call<ScheduledTask | undefined>("edit", [task.id, "update", { title, prompt, cron: c.cron, recurring: c.recurring, newSession }])
          : await call<ScheduledTask>("create", [{ title, prompt, cwd: selectedFolder, cron: c.cron, recurring: c.recurring, newSession }]);
        if (disposed || closed) return;
        if (result) saved(result);
        editing = undefined;
        draw();
      } catch (e) {
        if (disposed || closed) return;
        setErr(errText(ctx.locale, e));
      } finally {
        if (!disposed && !closed) {
          saving = false;
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
        }
      }
    });

    const foot = h("div", { className: "provider-card-foot" }, errEl, h("span", { className: "spacer" }), cancelBtn, saveBtn);
    card.append(foot);

    renderWhenControls();
    schedulePreview();

    return {
      node: card,
      cleanup: () => {
        closed = true;
        closeFolders?.();
        closePickers();
        clearTimeout(previewTimer);
        clearTimeout(staleTimer);
      },
    };
  }

  function buildRow(t: ScheduledTask): HTMLElement {
    const loc = ctx.locale;
    const intl = ctx.intlLocale;
    const m = msg(loc);
    const rowBusy = workingId !== undefined || runningId !== undefined;
    const confirming = confirmingId === t.id;
    const state = t.status === "active" && t.next ? m.next(fullDate(new Date(t.next), intl)) : t.status === "paused" ? m.paused : m.ended;
    const meta = h("div", { className: "sched-meta", text: `${describe(t, loc, intl)} · ${state}` });
    if (t.lastRun) {
      const last = m.last(ago(t.lastRun, loc, intl));
      const session = t.lastSession;
      if (session) {
        const open = h("button", { className: "link", title: m.openLast, text: last });
        open.addEventListener("click", () => ctx.openSession(session, { cwd: t.cwd }));
        meta.append(" · ", open);
      } else meta.append(` · ${last}`);
    }

    const row = h(
      "div",
      { className: `sched-row ${t.status !== "active" ? "off" : ""}` },
      h("span", { className: `state-dot ${t.status === "active" ? "ok" : "off"}` }),
      h("div", { className: "sched-text" }, h("div", { className: "sched-name", text: t.title }), meta),
    );

    if (confirming) {
      const delBtn = h("button", { className: "small danger", text: m.remove, disabled: rowBusy });
      delBtn.addEventListener("click", () => void act(t, "delete"));
      const cancelBtn = h("button", { className: "small", text: m.cancel, disabled: rowBusy });
      cancelBtn.addEventListener("click", () => {
        confirmingId = undefined;
        draw();
      });
      row.append(h("div", { className: "sched-actions" }, h("span", { className: "t-dim", text: m.confirmRemove }), delBtn, cancelBtn));
    } else {
      const runBtn = h("button", { className: "icon-button", title: m.runNow, disabled: rowBusy }, runningId === t.id ? ctx.icon("busy", { spin: true }) : ctx.icon("run"));
      runBtn.addEventListener("click", () => void runNow(t));

      const toggleBtn =
        t.status === "active"
          ? h("button", { className: "icon-button", title: m.pause, disabled: rowBusy }, ctx.icon("pause"))
          : h("button", { className: "icon-button", title: m.resume, disabled: rowBusy }, ctx.icon("update"));
      toggleBtn.addEventListener("click", () => void act(t, t.status === "active" ? "pause" : "resume"));

      const editBtn = h("button", { className: "icon-button", title: m.edit, disabled: editing !== undefined || rowBusy }, ctx.icon("pencil"));
      editBtn.addEventListener("click", () => {
        confirmingId = undefined;
        editing = t.id;
        draw();
      });

      const removeBtn = h("button", { className: "icon-button", title: m.remove, disabled: rowBusy }, ctx.icon("remove"));
      removeBtn.addEventListener("click", () => {
        confirmingId = t.id;
        draw();
      });

      row.append(h("div", { className: "sched-actions" }, runBtn, toggleBtn, editBtn, removeBtn));
    }
    return row;
  }

  /** 让模型来建：进新会话，输入框里写好请求。旧版界面做不到时用表单 */
  const ask = (text: string) => {
    confirmingId = undefined;
    const cwd = defaultFolder();
    if (ctx.newDraft) return ctx.newDraft(text, cwd ? { cwd } : {});
    editing = "new";
    draw();
  };

  /** 预设：点一下，去新会话里请模型创建 */
  function buildPresets(): HTMLElement {
    const loc = ctx.locale;
    const grid = h("div", { className: "sched-presets" });
    for (const p of PRESETS) {
      const text = loc === "zh" ? p.zh : p.en;
      const when: When = { ...defaultWhen(), ...p.when };
      const c = toCron(when);
      const whenText = describeWhen(when, c.cron, !c.recurring, loc, ctx.intlLocale);
      const card = h(
        "button",
        { className: "sched-preset", type: "button" },
        h("span", { className: "sched-name", text: text.title }),
        h("span", { className: "sched-preset-text", text: text.description }),
        h("span", { className: "sched-meta" }, ctx.icon("schedule", { size: 12 }), whenText),
      );
      card.addEventListener("click", () => ask(requestOf(p, loc, whenText)));
      grid.append(card);
    }
    return h("div", { className: "sched-group" }, h("div", { className: "sched-folder", text: msg(loc).presets }), grid);
  }

  function draw() {
    editorCleanup?.();
    editorCleanup = undefined;
    // 滚动的是下面重新建的 overview：隔一阵自动刷新时不跳回顶上
    const scrolled = root.querySelector(".overview")?.scrollTop ?? 0;
    root.textContent = "";

    const m = msg(ctx.locale);
    const defFolder = defaultFolder();
    if (editing === "new" && !defFolder) editing = undefined;
    const overview = h("div", { className: "overview" });
    const inner = h("div", { className: "overview-inner" });
    const section = h("section", { className: "set-section" });

    const addBtn = h("button", { className: "primary small", title: m.addHint, disabled: editing !== undefined || !defFolder }, ctx.icon("new"), ` ${m.add}`);
    addBtn.addEventListener("click", () => ask(m.request));
    const manualBtn = h("button", { className: "small", text: m.manual, disabled: editing !== undefined || !defFolder });
    manualBtn.addEventListener("click", () => {
      confirmingId = undefined;
      editing = "new";
      draw();
    });

    section.append(
      h(
        "div",
        { className: "set-head" },
        h("div", undefined, h("div", { className: "set-title sched-title" }, ctx.icon("schedule"), ` ${m.title}`), h("div", { className: "set-row-hint", text: m.hint })),
        h("div", { className: "sched-actions" }, manualBtn, addBtn),
      ),
    );

    if (editing === "new" && defFolder) {
      const ed = buildEditor(defFolder);
      editorCleanup = ed.cleanup;
      section.append(ed.node);
    }

    if (tasks === undefined) {
      if (failed) {
        const retryBtn = h("button", { className: "link", text: m.retry });
        retryBtn.addEventListener("click", () => void load());
        section.append(h("p", { className: "t-error" }, `${failed} `, retryBtn));
      } else {
        section.append(h("div", { className: "t-dim set-loading" }, ctx.icon("busy", { spin: true }), ` ${m.loading}`));
      }
    } else {
      if (failed) section.append(h("p", { className: "t-error", text: failed }));
      const gs = groups();
      if (gs.length === 0) {
        if (editing !== "new") {
          section.append(h("div", { className: "set-empty" }, h("div", { text: m.empty }), h("div", { text: defFolder ? m.emptyHint : m.noFolder })));
        }
      } else {
        for (const g of gs) {
          const card = h("div", { className: "list-card" });
          for (const t of g.list) {
            if (editing === t.id) {
              const ed = buildEditor(t.cwd, t);
              editorCleanup = ed.cleanup;
              card.append(ed.node);
            } else {
              card.append(buildRow(t));
            }
          }
          section.append(
            h(
              "div",
              { className: "sched-group" },
              h(
                "div",
                { className: "sched-folder", title: g.cwd },
                ctx.icon("folder"),
                " ",
                h("span", { text: baseName(g.cwd) }),
                " ",
                h("span", { className: "t-dim mono", text: g.cwd }),
              ),
              card,
            ),
          );
        }
      }
      if (!editing && defFolder) section.append(buildPresets());
    }

    inner.append(section);
    overview.append(inner);
    root.append(overview);
    if (scrolled) overview.scrollTop = scrolled;
  }

  draw();
  void load();
  const timer = setInterval(() => void load(), REFRESH_MS);
  const unsub = ctx.subscribe(() => {
    if (!editing) draw();
  });

  return () => {
    disposed = true;
    clearInterval(timer);
    unsub();
    editorCleanup?.();
    editorCleanup = undefined;
  };
}

export default function (web: WebAPI): void {
  web.page({
    id: "schedules",
    where: "sidebar",
    title: (loc) => msg(loc).title,
    icon: "schedule",
    commands: ["schedule"],
    render: renderSchedulesPage,
  });
}
