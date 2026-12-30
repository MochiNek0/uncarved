// The part with access to files. The page (client.js) calls the methods listed in "exposes".
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginModule } from "@uncarved/jade-api";

interface Note {
  id: string;
  text: string;
}

const MAX_CHARS = 2000;

export default {
  process(ctx) {
    const file = path.join(ctx.home, "state", "me-notes.json");
    const load = async (): Promise<Note[]> => {
      try {
        return JSON.parse(await readFile(file, "utf8")) as Note[];
      } catch (e) {
        // Only a missing file means "no notes": a damaged one must not be overwritten
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
    };
    // One change after the other, each on the newest content of the file
    let last: Promise<unknown> = Promise.resolve();
    const change = (fn: (notes: Note[]) => Note[]): Promise<Note[]> => {
      const next = last.then(async () => {
        const notes = fn(await load());
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(notes, null, 2));
        await rename(tmp, file);
        return notes;
      });
      last = next.catch(() => {});
      return next;
    };

    ctx.provide("notes@1", {
      list: () => load(),
      add(text: unknown) {
        if (typeof text !== "string" || !text.trim()) throw new Error("Write something first.");
        if (text.length > MAX_CHARS) throw new Error(`A note can have ${MAX_CHARS} characters.`);
        return change((notes) => [...notes, { id: randomUUID(), text: text.trim() }]);
      },
      remove: (id: unknown) => change((notes) => notes.filter((n) => n.id !== id)),
    });
  },
} satisfies PluginModule;
