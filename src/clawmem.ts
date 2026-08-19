import { spawn } from "node:child_process";

export type ClawMemHookName =
  | "context-surfacing"
  | "session-bootstrap"
  | "decision-extractor"
  | "handoff-generator"
  | "feedback-loop"
  | "precompact-extract"
  | "postcompact-inject"
  | "curator-nudge";

export interface ClawMemResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface ClawMemHookInput {
  session_id?: string;
  prompt?: string;
  transcript_path?: string;
  hook_event_name?: string;
}

interface RunOptions {
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const MAX_CAPTURE_CHARS = 1_000_000;

/** Run the ClawMem CLI with optional stdin. */
export function runClawMem(args: string[], options: RunOptions = {}): Promise<ClawMemResult> {
  const { input, signal, timeoutMs = 15_000 } = options;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, stdout: "", stderr: "Cancelled", code: null });
      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceResolveTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn("clawmem", args, {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finish = (result: ClawMemResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceResolveTimer) clearTimeout(forceResolveTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const terminate = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
      forceResolveTimer = setTimeout(() => {
        finish({
          ok: false,
          stdout,
          stderr: `${stderr}\nProcess did not exit after termination`.trim(),
          code: null,
        });
      }, 2_000);
    };

    const onAbort = () => terminate();
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_CHARS) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_CHARS) stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      finish({ ok: false, stdout, stderr: error.message, code: null });
    });

    child.on("close", (code) => {
      if (timedOut) stderr = `${stderr}\nTimed out after ${timeoutMs}ms`.trim();
      if (signal?.aborted) stderr = `${stderr}\nCancelled`.trim();
      finish({ ok: code === 0 && !timedOut && !signal?.aborted, stdout, stderr, code });
    });

    child.stdin.on("error", () => {
      // The process may exit before consuming stdin. Its close event is authoritative.
    });
    child.stdin.end(input ?? "");
  });
}

export function runHook(
  name: ClawMemHookName,
  input: ClawMemHookInput,
  options: Omit<RunOptions, "input"> = {},
): Promise<ClawMemResult> {
  return runClawMem(["hook", name], {
    ...options,
    input: JSON.stringify(input),
  });
}

/** Extract additionalContext from ClawMem's Claude-compatible hook response. */
export function hookContext(result: ClawMemResult): string {
  if (!result.ok || !result.stdout.trim()) return "";
  try {
    const parsed = JSON.parse(result.stdout) as {
      systemMessage?: string;
      hookSpecificOutput?: { additionalContext?: string };
    };
    return (
      parsed.hookSpecificOutput?.additionalContext ??
      parsed.systemMessage ??
      ""
    ).trim();
  } catch {
    return "";
  }
}
