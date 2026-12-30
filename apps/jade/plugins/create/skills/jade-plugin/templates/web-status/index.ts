// A small thing in the window that the user clicks. The button is in client.js; it calls the methods listed in "exposes".
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginModule } from "@uncarved/jade-api";

interface Focus {
  /** When the running round ends (ms since 1970); not there when none runs */
  until?: number;
}

const ROUND_MS = 25 * 60_000;

export default {
  process(ctx) {
    const file = path.join(ctx.home, "state", "me-focus.json");
    const listeners = new Set<(s: Focus) => void>();
    const load = async (): Promise<Focus> => {
      try {
        const s = JSON.parse(await readFile(file, "utf8")) as Focus;
        return s.until !== undefined && s.until > Date.now() ? s : {};
      } catch (e) {
        // Only a missing file means "nothing saved": a damaged one must not be overwritten
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw e;
      }
    };
    // One change after the other, each on the newest content of the file
    let last: Promise<unknown> = Promise.resolve();

    ctx.provide("focus@1", {
      state: () => load(),
      toggle() {
        const next = last.then(async () => {
          const s: Focus = (await load()).until === undefined ? { until: Date.now() + ROUND_MS } : {};
          await mkdir(path.dirname(file), { recursive: true });
          const tmp = `${file}.${process.pid}.tmp`;
          await writeFile(tmp, JSON.stringify(s));
          await rename(tmp, file);
          for (const fn of listeners) fn(s);
          return s;
        });
        last = next.catch(() => {});
        return next;
      },
      /** Tells every open window about a change */
      subscribe(fn: (s: Focus) => void) {
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
    });
  },
} satisfies PluginModule;
