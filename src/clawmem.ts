import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Thin wrapper around the `clawmem` CLI.
 *
 * Confirmed subcommands (from ClawMem's own README/CLAUDE.md):
 *   clawmem doctor            -> full health check
 *   clawmem status            -> quick index status
 *   clawmem search <query>    -> hybrid BM25+vector+graph search
 *   clawmem mine --synthesize -> extract structured facts from a transcript
 *
 * NOT independently confirmed here — verify against `clawmem --help` /
 * ClawMem's hook scripts before relying on them:
 *   the exact flag ClawMem's own "context-surfacing" and "bootstrap" hooks
 *   use to print a context block to stdout. Below we assume `--json` support
 *   on `status`/`search` (both are documented as supporting `--json` in at
 *   least one ClawMem fork) and a `context` subcommand for bootstrap. Adjust
 *   the argv arrays here if your installed ClawMem version differs.
 */

export interface ClawmemResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Parsed JSON if stdout was valid JSON, otherwise undefined. */
  json?: unknown;
}

async function run(
  pi: ExtensionAPI,
  args: string[],
  signal?: AbortSignal,
): Promise<ClawmemResult> {
  try {
    const result = await pi.exec("clawmem", args, { signal, timeout: 15_000 });
    let json: unknown;
    try {
      json = JSON.parse(result.stdout.trim());
    } catch {
      // not JSON — fine, callers fall back to raw stdout
    }
    return { ok: result.code === 0, stdout: result.stdout, stderr: result.stderr, json };
  } catch (err) {
    return {
      ok: false,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Best-effort readable rendering of a ClawMem result for injecting into an
 * LLM prompt: pretty-prints parsed JSON, otherwise passes plain text through.
 * We don't actually know ClawMem's real output shape for every subcommand —
 * verify against a live `clawmem search --json` before trusting this blindly.
 */
export function toReadableText(result: ClawmemResult): string {
  if (result.json !== undefined) {
    return JSON.stringify(result.json, null, 2);
  }
  return result.stdout.trim();
}

export function clawmemDoctor(pi: ExtensionAPI, signal?: AbortSignal) {
  return run(pi, ["doctor", "--json"], signal);
}

export function clawmemStatus(pi: ExtensionAPI, signal?: AbortSignal) {
  return run(pi, ["status", "--json"], signal);
}

/** Bootstrap context: profile, latest handoff, recent decisions, stale notes. */
export function clawmemBootstrapContext(pi: ExtensionAPI, signal?: AbortSignal) {
  return run(pi, ["context", "--bootstrap", "--json"], signal);
}

export function clawmemSearch(pi: ExtensionAPI, query: string, signal?: AbortSignal) {
  return run(pi, ["search", query, "--json"], signal);
}

export function clawmemAdd(pi: ExtensionAPI, text: string, signal?: AbortSignal) {
  return run(pi, ["add", text], signal);
}

/** Post-session capture: mine the transcript for decisions/preferences/milestones. */
export function clawmemMineSession(
  pi: ExtensionAPI,
  sessionFile: string | undefined,
  signal?: AbortSignal,
) {
  const args = ["mine", "--synthesize"];
  if (sessionFile) args.push("--session", sessionFile);
  return run(pi, args, signal);
}
