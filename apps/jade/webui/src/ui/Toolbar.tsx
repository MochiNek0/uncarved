// 状态栏上的后台任务（job）。模型选择器、权限模式由 jade/models、jade/modes 的浏览器一半经 composer 插槽提供（decoupling.md 4.2）

import { createSignal, For, Show } from "solid-js";
import type { App } from "../app.ts";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Txt } from "./Txt.tsx";
import type { Text } from "../protocol.ts";
import { messages } from "../i18n.ts";
import { jobsInSession } from "../store.ts";

const m = messages(
  {
    jobsTitle: "Background jobs",
    jobs: (n: number) => `${n} job${n === 1 ? "" : "s"}`,
    hideOutput: "Hide output",
    output: "Output",
    stop: "Stop",
    loadingOutput: "Loading…",
  },
  {
    jobsTitle: "后台任务",
    jobs: (n) => `${n} 个任务`,
    hideOutput: "收起输出",
    output: "输出",
    stop: "停止",
    loadingOutput: "正在加载…",
  },
);

/** 状态栏上的后台任务：当前会话的 job，末尾的输出；可以停、看完整的输出 */
export function Jobs(props: { app: App; session?: string }) {
  const jobs = () => jobsInSession(props.app.state.jobs, props.session);
  const running = () => jobs().filter(([, j]) => !j.done).length;
  const [output, setOutput] = createSignal<{ key: string; text?: Text }>();
  const show = async (key: string) => {
    if (output()?.key === key) return setOutput(undefined);
    setOutput({ key });
    const text = await props.app.jobOutput(key);
    if (output()?.key === key) setOutput({ key, text });
  };
  return (
    <Show when={jobs().length}>
      <Menu
        class="jobs"
        title={m().jobsTitle}
        up
        button={
          <>
            <Show when={running()} fallback={<I.jobs />}>
              <I.busy spin />
            </Show>
            <span>{m().jobs(jobs().length)}</span>
          </>
        }
      >
        {() => (
          <div class="menu-list jobs-list">
            <For each={jobs()}>
              {([key, j]) => (
                <div class="job">
                  <div class="job-head">
                    <Show when={!j.done} fallback={<I.done />}>
                      <I.busy spin />
                    </Show>
                    <span class="job-title">{j.title}</span>
                    <Show when={j.status}>
                      <span class="hint">{j.status}</span>
                    </Show>
                    <button class="link" onClick={() => void show(key)}>
                      {output()?.key === key ? m().hideOutput : m().output}
                    </button>
                    <Show when={j.canStop && !j.done}>
                      <button class="link danger" onClick={() => void props.app.stopJob(key)}>
                        {m().stop}
                      </button>
                    </Show>
                  </div>
                  <Show
                    when={output()?.key === key}
                    fallback={
                      <Show when={j.tail !== undefined}>
                        <pre class="job-tail">
                          <Txt t={j.tail} />
                        </pre>
                      </Show>
                    }
                  >
                    <pre class="job-tail full">
                      <Show when={output()?.text !== undefined} fallback={<span class="t-dim">{m().loadingOutput}</span>}>
                        <Txt t={output()!.text} />
                      </Show>
                    </pre>
                  </Show>
                </div>
              )}
            </For>
          </div>
        )}
      </Menu>
    </Show>
  );
}
