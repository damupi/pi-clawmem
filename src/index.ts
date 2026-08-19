import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { hookContext, runClawMem, runHook } from "./clawmem.js";

const MAX_CONTEXT_BYTES = 24_000;
const MAX_CONTEXT_LINES = 400;

type SessionDetails = {
  sessionId: string;
  transcriptPath?: string;
};

function sessionDetails(ctx: ExtensionContext): SessionDetails {
  return {
    sessionId: ctx.sessionManager.getSessionId(),
    transcriptPath: ctx.sessionManager.getSessionFile(),
  };
}

function hookInput(ctx: ExtensionContext, extra: Record<string, string | undefined> = {}) {
  const session = sessionDetails(ctx);
  return {
    session_id: session.sessionId,
    transcript_path: session.transcriptPath,
    ...extra,
  };
}

function compactContext(parts: string[]): string {
  const combined = parts.map((part) => part.trim()).filter(Boolean).join("\n\n");
  if (!combined) return "";

  const result = truncateHead(combined, {
    maxBytes: MAX_CONTEXT_BYTES,
    maxLines: MAX_CONTEXT_LINES,
  });
  return result.truncated
    ? `${result.content}\n\n[ClawMem context truncated by pi-clawmem]`
    : result.content;
}

async function runExtractors(ctx: ExtensionContext): Promise<void> {
  const input = hookInput(ctx, { hook_event_name: "Stop" });
  await Promise.allSettled([
    runHook("decision-extractor", input, { timeoutMs: 45_000 }),
    runHook("handoff-generator", input, { timeoutMs: 45_000 }),
    runHook("feedback-loop", input, { timeoutMs: 45_000 }),
  ]);
}

export default function (pi: ExtensionAPI) {
  let bootstrapPending = false;
  let curatorPending = false;
  let extractionInFlight: Promise<void> | undefined;

  pi.registerEntryRenderer("clawmem-recall-result", (entry, _options, theme) => {
    const data = entry.data as { query: string; text: string };
    const heading = theme.fg("accent", `ClawMem recall: "${data.query}"`);
    return new Text(`${heading}\n\n${data.text}`, 0, 0);
  });

  pi.on("session_start", async (event, ctx) => {
    // Defer bootstrap until the first prompt, when the system prompt is available.
    // This avoids running and logging hooks whose output would be discarded when
    // another harness integration has already supplied startup memory.
    bootstrapPending = event.reason !== "reload";
    curatorPending = bootstrapPending;

    const health = await runClawMem(["status"], { timeoutMs: 8_000 });
    ctx.ui.setStatus("clawmem", health.ok ? "memory: ok" : "memory: degraded");
    if (!health.ok) {
      ctx.ui.notify("ClawMem status check failed. Run /clawmem-doctor for details.", "warning");
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const bootstrapAlreadyPresent =
      event.systemPrompt.includes("ClawMem startup context") ||
      event.systemPrompt.includes("<vault-session>");
    if (bootstrapAlreadyPresent) {
      bootstrapPending = false;
      curatorPending = false;
    }
    const shouldBootstrap = bootstrapPending;
    const shouldRunCurator = curatorPending;

    const promptInput = hookInput(ctx, {
      hook_event_name: "UserPromptSubmit",
      prompt: event.prompt,
    });
    const sessionInput = hookInput(ctx, { hook_event_name: "SessionStart" });

    const [surfaced, bootstrap, curator] = await Promise.all([
      runHook("context-surfacing", promptInput, {
        signal: ctx.signal,
        timeoutMs: 12_000,
      }),
      shouldBootstrap
        ? runHook("session-bootstrap", sessionInput, {
            signal: ctx.signal,
            timeoutMs: 12_000,
          })
        : undefined,
      shouldRunCurator
        ? runHook("curator-nudge", sessionInput, {
            signal: ctx.signal,
            timeoutMs: 8_000,
          })
        : undefined,
    ]);

    // Successful hooks are one-shot. Failed or cancelled hooks remain pending
    // so a cancelled first turn does not permanently suppress bootstrap.
    if (bootstrap?.ok) bootstrapPending = false;
    if (curator?.ok) curatorPending = false;

    const context = compactContext([
      bootstrap ? hookContext(bootstrap) : "",
      curator ? hookContext(curator) : "",
      hookContext(surfaced),
    ]);

    if (!context) return;
    return {
      message: {
        customType: "clawmem-context",
        content: context,
        display: false,
      },
    };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    await runHook(
      "precompact-extract",
      hookInput(ctx, { hook_event_name: "PreCompact" }),
      { signal: event.signal, timeoutMs: 30_000 },
    );
  });

  pi.on("session_compact", async (_event, ctx) => {
    const result = await runHook(
      "postcompact-inject",
      hookInput(ctx, { hook_event_name: "SessionStart" }),
      { timeoutMs: 12_000 },
    );
    const context = compactContext([hookContext(result)]);
    if (!context) return;

    const message = {
      customType: "clawmem-postcompact",
      content: context,
      display: false,
    };

    if (ctx.isIdle()) {
      pi.sendMessage(message);
    } else {
      pi.sendMessage(message, { deliverAs: "steer" });
    }
  });

  // agent_settled maps more closely to Claude Code's Stop hook than agent_end:
  // retries, compaction retries and queued continuations have finished.
  pi.on("agent_settled", (_event, ctx) => {
    const previous = extractionInFlight ?? Promise.resolve();
    const current = previous.then(() => runExtractors(ctx));
    extractionInFlight = current;
    void current.finally(() => {
      if (extractionInFlight === current) extractionInFlight = undefined;
    });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    ctx.ui.setStatus("clawmem", undefined);
    if (extractionInFlight) await extractionInFlight;

    // Session replacement and reload should remain fast. The next session can
    // retrieve freshly extracted facts through FTS before they are embedded.
    if (event.reason === "quit") {
      await runClawMem(["update", "--embed"], { timeoutMs: 60_000 });
    }
  });

  pi.registerCommand("clawmem-doctor", {
    description: "Run ClawMem's health check",
    handler: async (_args, ctx) => {
      const result = await runClawMem(["doctor"], { timeoutMs: 30_000 });
      ctx.ui.notify(
        result.ok ? "ClawMem: healthy" : `ClawMem: ${result.stderr || "doctor failed"}`,
        result.ok ? "info" : "error",
      );
    },
  });

  pi.registerCommand("clawmem-recall", {
    description: "Search ClawMem: /clawmem-recall <query>",
    handler: async (args, ctx) => {
      const query = args.trim();
      if (!query) {
        ctx.ui.notify("Usage: /clawmem-recall <query>", "warning");
        return;
      }

      const result = await runClawMem(["query", query, "-n", "8"], { timeoutMs: 45_000 });
      if (!result.ok) {
        ctx.ui.notify(`ClawMem query failed: ${result.stderr || "unknown error"}`, "error");
        return;
      }
      pi.appendEntry("clawmem-recall-result", {
        query,
        text: result.stdout.trim() || "No matches found.",
      });
    },
  });
}
