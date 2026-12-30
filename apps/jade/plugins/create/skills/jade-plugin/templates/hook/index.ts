// One hook of each kind: a gate that refuses calls, a transform that adds to a result, an observer.
// Keep the ones you need.
import path from "node:path";
import type { PluginModule, UI } from "@uncarved/jade-api";

export default {
  session(ctx) {
    const names = new Set((Array.isArray(ctx.config.names) ? ctx.config.names : []).map(String));

    /** The file a call writes to. Tools say so in meta.writes, so this also covers other plugins' tools */
    const written = (call: { name: string; input: unknown }): string | undefined => {
      const field = ctx.session.tool(call.name)?.meta?.writes;
      const value = field ? (call.input as Record<string, unknown> | null)?.[field] : undefined;
      return typeof value === "string" ? value : undefined;
    };

    ctx.kernel.hook({
      kind: "gate",
      point: "tool.gate",
      fn: (call) => {
        const file = written(call);
        if (file === undefined || !names.has(path.basename(file))) return { decision: "abstain" };
        return { decision: "deny", reason: `${path.basename(file)} is protected by the user. Do not write to it by other means; tell the user what you would change.` };
      },
    });

    ctx.kernel.hook({
      kind: "transform",
      point: "tool.after",
      optional: true,
      fn: (outcome) => {
        const file = written(outcome.call);
        if (outcome.isError || file === undefined || path.extname(file) !== ".sql") return undefined;
        const note = { kind: "text" as const, text: "Reminder: migrations are reviewed by hand, so list this file in your reply.", origin: { by: "plugin" as const, id: ctx.plugin }, trust: "trusted" as const };
        return { ...outcome, content: [...outcome.content, note] };
      },
    });

    // The user's own turns only, not those of sub-agents
    if (ctx.session.parent) return;
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: (event) => {
        if (event.type !== "turn.ended") return;
        const { reason } = event.data as { reason: string };
        if (reason === "max_tokens") ctx.service<UI>("ui@1")?.notify("The reply was cut off because it was too long.", "warning");
      },
    });
  },
} satisfies PluginModule;
