// jade/plugins：/plugins 命令和 plugins@1。
// 不带子命令时列出这次启动里每个插件的状态和原因（failed、skipped、conflicted……），以及每个服务由谁提供：
// 数据来自核心自己的 jade@1 服务，和救援 CLI `jade plugins list` 是同一份状态。
// add、update、remove、enable、disable 和命令行里的 `jade plugins …` 一样（manage.ts）；设置里的"插件"页经 plugins@1 用同一套。

import { definePlugin, type Jade } from "@uncarved/jade-api";
import type { CommandContext, Commands } from "../commands/types.ts";
import { manager, runCli } from "./manage.ts";
import type { InstalledPlugin } from "./types.ts";

const MANAGE = new Set(["add", "install", "update", "upgrade", "remove", "rm", "uninstall", "enable", "disable"]);
const REMOVE = new Set(["remove", "rm", "uninstall"]);
const RESTART = "Restart jade for this to take effect.";

/** 按空白切开，引号里的空白留着（Windows 路径里的 \ 照原样） */
const words = (text: string) => [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);

const about = (p: InstalledPlugin) =>
  [`${p.id}${p.version ? `@${p.version}` : ""}`, p.layer, p.source ? `from ${p.kind === "link" ? "link " : ""}${p.source}` : "put there by hand", ...(p.change ? [`${p.change}, after a restart`] : p.enabled ? [] : ["disabled"])].join("  ");

export default definePlugin({
  process(ctx) {
    const commands = ctx.require<Commands>("commands@1");
    const jade = ctx.require<Jade>("jade@1");
    const plugins = manager({ jade, home: ctx.home, cwd: ctx.cwd, signal: ctx.signal });
    ctx.provide("plugins@1", plugins);

    const manage = async (args: string[], c: CommandContext): Promise<string> => {
      const [sub, ...rest] = args;
      const id = rest.find((a) => !a.startsWith("-"));
      if (REMOVE.has(sub!) && id && c.ui.interactive) {
        const answer = await c.ui.select(
          {
            title: `Remove the plugin ${id}?`,
            options: [
              { label: "Remove", value: "yes" },
              { label: "Cancel", value: "no" },
            ],
          },
          c.signal,
        );
        if (answer !== "yes") return "Nothing was removed.";
      }
      try {
        const text = await runCli(args, { home: ctx.home, cwd: ctx.cwd, signal: AbortSignal.any([ctx.signal, c.signal]), log: (line) => c.progress?.(line) });
        // update 自己说要不要重启
        return sub === "update" || sub === "upgrade" || rest.some((a) => a === "-h" || a === "--help") ? text : `${text}\n${RESTART}`;
      } finally {
        c.progress?.(undefined);
      }
    };

    commands.register({
      name: "plugins",
      page: "plugins",
      args: "[id] | add <source> | update [id…] | remove <id> | enable <id> | disable <id>",
      description: "every plugin's state and who provides each service; install, update, remove or disable plugins",
      // 不碰会话：装好、删掉的重启后才生效
      instant: true,
      async run(args, c) {
        const all = jade.plugins();
        const query = args.trim();
        const parts = words(query);
        if (MANAGE.has(parts[0] ?? "")) return manage(parts, c);
        // 读不出（例如安装记录坏了）时状态照样列
        let unread: string | undefined;
        const installed = await plugins.installed().catch((e: unknown): InstalledPlugin[] => {
          unread = `Could not read what is installed: ${e instanceof Error ? e.message : String(e)}`;
          return [];
        });
        if (query && query !== "list") {
          const found = all.filter((p) => p.id === query || p.id?.endsWith(`/${query}`) || p.dir === query);
          if (found.length === 0) return `No plugin matches ${query}. /plugins lists them all.`;
          const lines = found.map((p) => `${p.id ?? p.dir}@${p.version ?? "?"}  ${p.layer}  ${p.state}${p.reason ? `  ${p.reason}` : ""}\n  ${p.dir}`);
          for (const p of installed.filter((i) => found.some((f) => f.dir === i.dir))) lines.push(`  ${about(p)}`);
          for (const s of jade.services().filter((s) => found.some((p) => p.id === s.provider))) lines.push(`  provides ${s.service}`);
          return lines.join("\n");
        }

        const lines = all.map((p) => `${p.id ?? p.dir}@${p.version ?? "?"}  ${p.layer}  ${p.state}${p.reason ? `  ${p.reason}` : ""}`);
        const broken = all.filter((p) => p.state !== "active");
        if (broken.length > 0) lines.push("", `${broken.length} of ${all.length} plugins are not active; /plugins <id> shows where one lives.`);
        const services = jade.services();
        if (services.length > 0) lines.push("", "services:", ...services.map((s) => `  ${s.service}  ${s.provider}`));
        // 放在最后：终端里不用往上翻
        lines.push("", ...(unread ? [unread] : installed.length > 0 ? ["installed by you:", ...installed.map((p) => `  ${about(p)}`)] : ["You have not installed any plugins."]));
        lines.push("/plugins add <source>, update [id…], remove <id>, enable <id> or disable <id> changes them.");
        return lines.join("\n");
      },
    });
  },
});
