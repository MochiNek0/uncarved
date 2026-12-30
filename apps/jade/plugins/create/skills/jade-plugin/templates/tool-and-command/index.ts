// A tool for the agent and a command for the user that share the same code.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { PluginModule } from "@uncarved/jade-api";
import type { Commands } from "@uncarved/jade/plugins/commands/types";
import type { Renderers } from "@uncarved/jade/plugins/renderers/types";

async function count(file: string, maxBytes: number): Promise<string> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`${file} is not a file`);
  if (info.size > maxBytes) throw new Error(`${file} is larger than ${maxBytes} bytes`);
  const words = (await readFile(file, "utf8")).split(/\s+/).filter(Boolean).length;
  return `${words} words in ${file}`;
}

export default {
  process(ctx) {
    ctx.require<Commands>("commands@1").register({
      name: "words",
      args: "<file>",
      description: "count the words in a file",
      instant: true,
      run: async (args) => {
        if (!args.trim()) return "usage: /words <file>";
        return count(path.resolve(ctx.cwd, args.trim()), Number(ctx.config.maxBytes));
      },
    });
    // What the user sees in the brackets after the tool's name
    ctx.service<Renderers>("renderers@1")?.tool({
      tool: "word_count",
      summary: (input) => String((input as { path?: unknown } | null)?.path ?? ""),
    });
  },

  session(ctx) {
    ctx.kernel.tool({
      name: "word_count",
      description: "Counts the words in a text file. Use it instead of reading the file when only the length matters.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "the file, relative to the working directory" } },
        required: ["path"],
        additionalProperties: false,
      },
      effect: "read",
      concurrency: "safe",
      idempotent: true,
      async execute(input) {
        const file = (input as { path?: unknown }).path;
        if (typeof file !== "string" || !file.trim()) return { content: "path must be a file name", isError: true };
        try {
          return { content: await count(path.resolve(ctx.cwd, file), Number(ctx.config.maxBytes)) };
        } catch (e) {
          return { content: e instanceof Error ? e.message : String(e), isError: true };
        }
      },
    });
  },
} satisfies PluginModule;
