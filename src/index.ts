import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
// NOTE: some pi docs/forks use "@mariozechner/pi-coding-agent" instead —
// check your installed package's actual scope and fix this import if needed.
import { Type } from "typebox";
import {
  clawmemAdd,
  clawmemBootstrapContext,
  clawmemDoctor,
  clawmemMineSession,
  clawmemSearch,
  toReadableText,
} from "./clawmem.js";

export default function (pi: ExtensionAPI) {
  let bootstrapped = false;

  // Render clawmem-recall entries nicely in the TUI. appendEntry() entries
  // don't participate in LLM context, so this is safe for potentially large
  // multi-line search output (confirmed pattern from pi's own state-
  // persistence example in extensions.md).
  pi.registerEntryRenderer("clawmem-recall-result", (entry) => {
    const data = entry.data as { query: string; text: string };
    return {
      lines: [`ClawMem recall: "${data.query}"`, "", ...data.text.split("\n")],
    };
  });

  // --- Tier 1: hooks (automatic context flow) -----------------------------

  pi.on("session_start", async (_event, ctx) => {
    bootstrapped = false;

    const health = await clawmemDoctor(pi);
    if (!health.ok) {
      ctx.ui.notify(
        "ClawMem doctor check failed — memory features may be degraded. Run `clawmem doctor` in a terminal.",
        "warning",
      );
    } else {
      ctx.ui.setStatus("clawmem", "memory: ok");
    }
  });

  // Fired after the user submits a prompt, before the agent loop starts.
  // Bootstrap context on turn 1 of a session, then per-turn recall after
  // that. Confirmed return shape: { message: { customType, content, display } }
  // — a single object, not an array, and not a mutation of event.messages.
  pi.on("before_agent_start", async (event, _ctx) => {
    if (!bootstrapped) {
      bootstrapped = true;
      const boot = await clawmemBootstrapContext(pi);
      const text = toReadableText(boot);
      if (boot.ok && text) {
        return {
          message: {
            customType: "clawmem-bootstrap",
            content: `<clawmem-bootstrap>\n${text}\n</clawmem-bootstrap>`,
            display: true,
          },
        };
      }
      return;
    }

    const hits = await clawmemSearch(pi, event.prompt);
    const text = toReadableText(hits);
    if (hits.ok && text) {
      return {
        message: {
          customType: "clawmem-recall",
          content: `<clawmem-context>\n${text}\n</clawmem-context>`,
          display: true,
        },
      };
    }
  });

  // Fired after each turn completes. Mine the transcript for
  // decisions/preferences/milestones, mirroring ClawMem's own observer.
  // NOTE: ctx.sessionManager.getSessionFile() is referenced in pi's docs in
  // a *command* context; its availability inside a plain event handler like
  // agent_end isn't something I could confirm — wrapped defensively.
  pi.on("agent_end", async (_event, ctx) => {
    let sessionFile: string | undefined;
    try {
      sessionFile = (ctx.sessionManager as { getSessionFile?: () => string })
        .getSessionFile?.();
    } catch {
      // fall through with sessionFile undefined; clawmemMineSession handles that
    }
    await clawmemMineSession(pi, sessionFile);
  });

  // --- Tier 2: explicit tools (mirrors ClawMem's MCP tools) ---------------

  pi.registerTool({
    name: "clawmem_search",
    label: "ClawMem Search",
    description:
      "Hybrid BM25 + vector + graph search over the ClawMem vault (notes, decisions, past sessions).",
    promptSnippet: "Search ClawMem's memory vault for relevant notes or past decisions",
    promptGuidelines: [
      "Use clawmem_search when the user references something they may have decided or noted before, and it isn't already in context.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Natural-language search query" }),
    }),
    async execute(_toolCallId, params, signal) {
      const result = await clawmemSearch(pi, params.query, signal);
      if (!result.ok) {
        throw new Error(`clawmem search failed: ${result.stderr || "unknown error"}`);
      }
      return {
        content: [{ type: "text", text: toReadableText(result) || "No matches found." }],
        details: { query: params.query },
      };
    },
  });

  pi.registerTool({
    name: "clawmem_store",
    label: "ClawMem Store",
    description:
      "Persist a decision, preference, or milestone to the ClawMem vault so future sessions (in pi or other agents) can recall it.",
    promptSnippet: "Store a durable fact/decision/preference in ClawMem",
    promptGuidelines: [
      "Use clawmem_store when the user makes an explicit decision or states a durable preference worth remembering across sessions.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "The fact, decision, or preference to store" }),
    }),
    async execute(_toolCallId, params, signal) {
      const result = await clawmemAdd(pi, params.text, signal);
      if (!result.ok) {
        throw new Error(`clawmem add failed: ${result.stderr || "unknown error"}`);
      }
      return {
        content: [{ type: "text", text: "Stored in ClawMem." }],
        details: { text: params.text },
      };
    },
  });

  // --- Manual controls -----------------------------------------------------

  pi.registerCommand("clawmem-doctor", {
    description: "Run ClawMem's health check and show the result",
    handler: async (_args, ctx) => {
      const health = await clawmemDoctor(pi);
      ctx.ui.notify(
        health.ok ? "ClawMem: healthy" : `ClawMem: ${health.stderr || "check failed"}`,
        health.ok ? "info" : "error",
      );
    },
  });

  pi.registerCommand("clawmem-recall", {
    description: "Manually search the ClawMem vault: /clawmem-recall <query>",
    handler: async (args, ctx) => {
      const query = args.trim();
      if (!query) {
        ctx.ui.notify("Usage: /clawmem-recall <query>", "warning");
        return;
      }
      const result = await clawmemSearch(pi, query);
      if (!result.ok) {
        ctx.ui.notify(`ClawMem search failed: ${result.stderr || "unknown error"}`, "error");
        return;
      }
      const text = toReadableText(result) || "No matches found.";
      // appendEntry keeps potentially long multi-line results out of both
      // the LLM context and the transient notify popup.
      pi.appendEntry("clawmem-recall-result", { query, text });
    },
  });
}
