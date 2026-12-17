// 侧栏"新会话"下面的"定时任务"打开的页：全部文件夹的定时任务（jade/schedule，和 /schedule、模型的 schedule_* 工具是同一份），
// 按文件夹分组。可以新建、编辑、暂停、恢复、删除、立即运行；时间用常用的几种选，或者直接写 cron。
// 到点时任务发给那个文件夹里开着的会话，没开着时等下次打开（错过的只补一次）

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import { ago } from "../format.ts";
import { intlLocale, messages } from "../i18n.ts";
import type { ScheduledTask } from "../protocol.ts";
import { defaultWhen, type Freq, fromCron, onceAt, toCron, type When } from "../schedule.ts";
import { shownWorkspaces } from "../store.ts";
import { I } from "./icons.tsx";
import { Toggle } from "./Settings.tsx";

/** 开着这页时多久重新取一次：到点的任务会推进下一次、记下上次 */
const REFRESH_MS = 30_000;
const DAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_ZH = ["日", "一", "二", "三", "四", "五", "六"];
/** 每周的日子按周一在前排 */
const WEEK = [1, 2, 3, 4, 5, 6, 0];

const m = messages(
  {
    title: "Scheduled tasks",
    hint: "At the times you set, the prompt is sent to a session open in that folder. If Jade is not open there, it waits, and runs missed times once when it opens.",
    add: "New task",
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
    promptPlaceholder: "What to send when it runs. It is read later, maybe in another session, so make it self-contained.",
    folder: "Folder",
    folderFixed: "A task stays in the folder it was created in.",
    when: "When",
    freq: (f: Freq) => ({ daily: "Daily", weekdays: "Weekdays", weekly: "Weekly", hourly: "Hourly", once: "Once", custom: "Custom" })[f],
    time: "Time",
    date: "Date",
    days: "Days",
    minute: "Minute of the hour",
    cron: "Cron (minute hour day month weekday, local time)",
    onlyOnce: "Run only once",
    upcoming: "Next runs:",
    checking: "Checking…",
    past: "That time has passed.",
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
  },
  {
    title: "定时任务",
    hint: "到了设定的时间，把提示发给这个文件夹里开着的会话。Jade 没在那里开着时等下次打开，错过的几次只补一次。",
    add: "新建任务",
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
    promptPlaceholder: "到点时发送的内容。它会在之后、可能在另一个会话里被读到，写完整。",
    folder: "文件夹",
    folderFixed: "任务留在创建它的文件夹里。",
    when: "时间",
    freq: (f) => ({ daily: "每天", weekdays: "工作日", weekly: "每周", hourly: "每小时", once: "一次", custom: "自定义" })[f],
    time: "时刻",
    date: "日期",
    days: "星期",
    minute: "每小时的第几分",
    cron: "Cron（分 时 日 月 星期，本机时间）",
    onlyOnce: "只运行一次",
    upcoming: "接下来：",
    checking: "正在检查…",
    past: "这个时间已经过了。",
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
  },
);

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const dayNames = () => (intlLocale() === "zh-CN" ? DAYS_ZH : DAYS_EN);
const fullDate = (d: Date) => d.toLocaleString(intlLocale(), { month: "short", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
const baseName = (cwd: string) => cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || cwd;

/** 列表里一行的"什么时候" */
function describe(t: ScheduledTask): string {
  const w = fromCron(t.cron, t.recurring, t.next);
  switch (w.freq) {
    case "daily":
      return m().daily(w.time);
    case "weekdays":
      return m().weekdays(w.time);
    case "weekly":
      return m().weekly(WEEK.filter((d) => w.days.includes(d)).map((d) => dayNames()[d]).join(m().daySep), w.time);
    case "hourly":
      return m().hourly(w.minute);
    case "once":
      return m().once(fullDate(onceAt(w)!));
    case "custom":
      return m().custom(t.cron, !t.recurring);
  }
}

export function Schedules(props: { app: App }) {
  const st = props.app.state;
  const [tasks, setTasks] = createSignal<ScheduledTask[]>();
  const [failed, setFailed] = createSignal<string>();
  /** 在编辑的：任务 id，新建是 "new" */
  const [editing, setEditing] = createSignal<string>();
  const load = () =>
    props.app.scheduleList().then(
      (t) => {
        setFailed(undefined);
        setTasks(t);
      },
      (e: unknown) => setFailed(message(e)),
    );
  onMount(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    onCleanup(() => clearInterval(timer));
  });

  const folders = createMemo(() => shownWorkspaces(st).map((k) => st.workspaces[k]!.cwd));
  /** 按文件夹分组：侧栏里有的按侧栏的顺序在前，别的按路径 */
  const groups = createMemo(() => {
    const by = new Map<string, ScheduledTask[]>();
    const key = (cwd: string) => (/^[A-Za-z]:/.test(cwd) ? cwd.toLowerCase() : cwd).replace(/[\\/]+$/, "");
    for (const t of tasks() ?? []) {
      const k = key(t.cwd);
      by.set(k, [...(by.get(k) ?? []), t]);
    }
    const order = folders().map(key);
    return [...by.entries()]
      .sort(([a], [b]) => (order.indexOf(a) + 1 || 1e9) - (order.indexOf(b) + 1 || 1e9) || a.localeCompare(b))
      .map(([, list]) => ({ cwd: list[0]!.cwd, list: list.sort((a, b) => (a.next ?? "~").localeCompare(b.next ?? "~")) }));
  });
  const defaultFolder = () => {
    const ws = props.app.currentWs();
    return (ws && st.workspaces[ws]?.cwd) || folders()[0];
  };

  const saved = (t: ScheduledTask | undefined, id?: string) => {
    setTasks((list) => {
      const rest = (list ?? []).filter((x) => x.id !== (t?.id ?? id));
      return t ? [...rest, t] : rest;
    });
  };

  return (
    <div class="overview">
      <div class="overview-inner">
        <section class="set-section">
          <div class="set-head">
            <div>
              <div class="set-title sched-title">
                <I.schedule /> {m().title}
              </div>
              <div class="set-row-hint">{m().hint}</div>
            </div>
            <button class="primary small" disabled={editing() !== undefined || !defaultFolder()} onClick={() => setEditing("new")}>
              <I.new /> {m().add}
            </button>
          </div>
          <Show when={editing() === "new"}>
            <Editor app={props.app} folders={folders()} folder={defaultFolder()!} onDone={(t) => (t && saved(t), setEditing(undefined))} />
          </Show>
          <Show
            when={tasks()}
            fallback={
              <Show
                when={failed()}
                fallback={
                  <div class="t-dim set-loading">
                    <I.busy spin /> {m().loading}
                  </div>
                }
              >
                <p class="t-error">
                  {failed()}{" "}
                  <button class="link" onClick={() => void load()}>
                    {m().retry}
                  </button>
                </p>
              </Show>
            }
          >
            <Show when={failed()}>
              <p class="t-error">{failed()}</p>
            </Show>
            <Show
              when={groups().length}
              fallback={
                <Show when={editing() !== "new"}>
                  <div class="set-empty">
                    <div>{m().empty}</div>
                    <div>{defaultFolder() ? m().emptyHint : m().noFolder}</div>
                  </div>
                </Show>
              }
            >
              <For each={groups()}>
                {(g) => (
                  <div class="sched-group">
                    <div class="sched-folder" title={g.cwd}>
                      <I.folder /> <span>{baseName(g.cwd)}</span> <span class="t-dim mono">{g.cwd}</span>
                    </div>
                    <div class="list-card">
                      <For each={g.list}>
                        {(t) => (
                          <Show
                            when={editing() === t.id}
                            fallback={<Row app={props.app} task={t} busy={editing() !== undefined} onEdit={() => setEditing(t.id)} onChanged={(n) => saved(n, t.id)} onError={setFailed} />}
                          >
                            <Editor app={props.app} folders={folders()} folder={t.cwd} task={t} onDone={(n) => (n && saved(n), setEditing(undefined))} />
                          </Show>
                        )}
                      </For>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </Show>
        </section>
      </div>
    </div>
  );
}

/** 列表里的一个任务 */
function Row(props: { app: App; task: ScheduledTask; busy: boolean; onEdit: () => void; onChanged: (t: ScheduledTask | undefined) => void; onError: (e: string) => void }) {
  const [confirming, setConfirming] = createSignal(false);
  const [working, setWorking] = createSignal(false);
  const t = () => props.task;
  const act = async (action: "pause" | "resume" | "delete") => {
    setWorking(true);
    try {
      props.onChanged(await props.app.editSchedule(t().id, action));
    } catch (e) {
      props.onError(message(e));
    } finally {
      setWorking(false);
      setConfirming(false);
    }
  };
  const state = () => (t().status === "active" && t().next ? m().next(fullDate(new Date(t().next!))) : t().status === "paused" ? m().paused : m().ended);
  return (
    <div class={`sched-row ${t().status !== "active" ? "off" : ""}`}>
      <span class={`state-dot ${t().status === "active" ? "ok" : "off"}`} />
      <div class="sched-text">
        <div class="sched-name">{t().title}</div>
        <div class="sched-meta">
          {describe(t())} · {state()}
          <Show when={t().lastRun}> · {m().last(ago(t().lastRun))}</Show>
        </div>
      </div>
      <Show
        when={!confirming()}
        fallback={
          <div class="sched-actions">
            <span class="t-dim">{m().confirmRemove}</span>
            <button class="small danger" disabled={working()} onClick={() => void act("delete")}>
              {m().remove}
            </button>
            <button class="small" onClick={() => setConfirming(false)}>
              {m().cancel}
            </button>
          </div>
        }
      >
        <div class="sched-actions">
          <button class="icon-button" title={m().runNow} onClick={() => void props.app.runSchedule(t())}>
            <I.run />
          </button>
          <Show
            when={t().status === "active"}
            fallback={
              <button class="icon-button" title={m().resume} disabled={working()} onClick={() => void act("resume")}>
                <I.update />
              </button>
            }
          >
            <button class="icon-button" title={m().pause} disabled={working()} onClick={() => void act("pause")}>
              <I.pause />
            </button>
          </Show>
          <button class="icon-button" title={m().edit} disabled={props.busy} onClick={props.onEdit}>
            <I.pencil />
          </button>
          <button class="icon-button" title={m().remove} onClick={() => setConfirming(true)}>
            <I.remove />
          </button>
        </div>
      </Show>
    </div>
  );
}

/** 新建或编辑一个任务：名称、提示、文件夹（新建时）、时间；下面是接下来几次的时间（jade 算的） */
function Editor(props: { app: App; folders: string[]; folder: string; task?: ScheduledTask; onDone: (t?: ScheduledTask) => void }) {
  const t = props.task;
  const [title, setTitle] = createSignal(t?.title ?? "");
  const [prompt, setPrompt] = createSignal(t?.prompt ?? "");
  const [folder, setFolder] = createSignal(props.folder);
  const [when, setWhen] = createSignal<When>(t ? fromCron(t.cron, t.recurring, t.next) : defaultWhen());
  const [upcoming, setUpcoming] = createSignal<{ next?: string[]; error?: string }>({});
  const [error, setError] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const patch = (p: Partial<When>) => setWhen((w) => ({ ...w, ...p }));

  /** 换算好的 cron，填得不对时是原因 */
  const cron = createMemo((): { cron: string; recurring: boolean } | { error: string } => {
    try {
      const c = toCron(when());
      const at = onceAt(when());
      if (at && at.getTime() <= Date.now()) return { error: m().past };
      return c;
    } catch (e) {
      return { error: m().bad(message(e)) || message(e) };
    }
  });
  // 改了时间就问 jade 接下来几次（停手 300 ms 后），cron 写错时显示它给的原因
  let seq = 0;
  createEffect(
    on(cron, (c) => {
      const mine = ++seq;
      if ("error" in c) return setUpcoming({ error: c.error });
      setUpcoming({});
      const timer = setTimeout(() => {
        props.app.previewSchedule(c.cron).then(
          (next) => mine === seq && setUpcoming({ next: c.recurring ? next : next.slice(0, 1) }),
          (e: unknown) => mine === seq && setUpcoming({ error: message(e) }),
        );
      }, 300);
      onCleanup(() => clearTimeout(timer));
    }),
  );

  const save = async () => {
    const c = cron();
    if (!prompt().trim()) return setError(m().needPrompt);
    if ("error" in c) return setError(c.error);
    setSaving(true);
    setError(undefined);
    try {
      const task = t
        ? await props.app.editSchedule(t.id, "update", { title: title(), prompt: prompt(), cron: c.cron, recurring: c.recurring })
        : await props.app.createSchedule({ title: title(), prompt: prompt(), cwd: folder(), cron: c.cron, recurring: c.recurring });
      props.onDone(task);
    } catch (e) {
      setError(message(e));
    } finally {
      setSaving(false);
    }
  };

  const freqs: Freq[] = ["daily", "weekdays", "weekly", "hourly", "once", "custom"];
  const needsTime = () => ["daily", "weekdays", "weekly", "once"].includes(when().freq);
  return (
    <div class="provider-card sched-editor">
      <div class="provider-card-head">
        <span class="provider-name">{t ? m().editTask : m().newTask}</span>
      </div>
      <label class="form-field">
        <span class="form-label">{m().prompt}</span>
        <textarea rows={4} value={prompt()} placeholder={m().promptPlaceholder} onInput={(e) => setPrompt(e.currentTarget.value)} />
      </label>
      <div class="form-grid sched-grid">
        <label class="form-field">
          <span class="form-label">{m().name}</span>
          <input value={title()} placeholder={m().namePlaceholder} onInput={(e) => setTitle(e.currentTarget.value)} />
        </label>
        <label class="form-field">
          <span class="form-label">{m().folder}</span>
          <select value={folder()} disabled={t !== undefined} title={t ? m().folderFixed : folder()} onChange={(e) => setFolder(e.currentTarget.value)}>
            <For each={props.folders.includes(folder()) ? props.folders : [folder(), ...props.folders]}>{(f) => <option value={f}>{f}</option>}</For>
          </select>
        </label>
      </div>
      <div class="form-field">
        <span class="form-label">{m().when}</span>
        <div class="segmented fill">
          <For each={freqs}>
            {(f) => (
              <button class={when().freq === f ? "on" : ""} onClick={() => patch(f === "custom" && when().freq !== "custom" && !("error" in cron()) ? { freq: f, cron: (cron() as { cron: string }).cron } : { freq: f })}>
                {m().freq(f)}
              </button>
            )}
          </For>
        </div>
      </div>
      <div class="sched-when">
        <Show when={when().freq === "weekly"}>
          <div class="form-field">
            <span class="form-label">{m().days}</span>
            <div class="sched-days">
              <For each={WEEK}>
                {(d) => (
                  <button
                    class={when().days.includes(d) ? "on" : ""}
                    aria-pressed={when().days.includes(d)}
                    onClick={() => patch({ days: when().days.includes(d) ? when().days.filter((x) => x !== d) : [...when().days, d] })}
                  >
                    {dayNames()[d]}
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={when().freq === "once"}>
          <label class="form-field">
            <span class="form-label">{m().date}</span>
            <input type="date" value={when().date} onInput={(e) => patch({ date: e.currentTarget.value })} />
          </label>
        </Show>
        <Show when={needsTime()}>
          <label class="form-field">
            <span class="form-label">{m().time}</span>
            <input type="time" value={when().time} onInput={(e) => patch({ time: e.currentTarget.value })} />
          </label>
        </Show>
        <Show when={when().freq === "hourly"}>
          <label class="form-field">
            <span class="form-label">{m().minute}</span>
            <input type="number" min={0} max={59} value={when().minute} onInput={(e) => patch({ minute: e.currentTarget.valueAsNumber })} />
          </label>
        </Show>
        <Show when={when().freq === "custom"}>
          <label class="form-field wide">
            <span class="form-label">{m().cron}</span>
            <input class="mono" value={when().cron} spellcheck={false} placeholder="0 9 * * 1-5" onInput={(e) => patch({ cron: e.currentTarget.value })} />
          </label>
          <div class="check-row">
            <Toggle checked={when().once} label={m().onlyOnce} onChange={(v) => patch({ once: v })} />
            <span>{m().onlyOnce}</span>
          </div>
        </Show>
      </div>
      <div class="sched-upcoming">
        <Show
          when={!upcoming().error}
          fallback={<span class="t-error">{upcoming().error}</span>}
        >
          <span class="t-dim">{m().upcoming}</span>
          <Show when={upcoming().next} fallback={<span class="t-dim">{m().checking}</span>}>
            {(next) => <span>{next().map((iso) => fullDate(new Date(iso))).join(" · ")}</span>}
          </Show>
        </Show>
      </div>
      <div class="provider-card-foot">
        <Show when={error()}>
          <span class="t-error">{error()}</span>
        </Show>
        <span class="spacer" />
        <button class="small" onClick={() => props.onDone()}>
          {m().cancel}
        </button>
        <button class="primary small" disabled={saving()} onClick={() => void save()}>
          {t ? m().save : m().create}
        </button>
      </div>
    </div>
  );
}
