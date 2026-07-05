# pi-clawmem

A [pi](https://pi.dev) extension that wires [ClawMem](https://github.com/yoloshii/ClawMem)'s
on-device memory layer into pi's coding agent, since pi has no native MCP
client and ClawMem's primary interface elsewhere is an MCP server + hooks.

It mirrors ClawMem's two-tier design natively in pi:

- **Hooks tier** (`session_start`, `before_agent_start`, `agent_end`):
  - Runs `clawmem doctor` at session start and warns if the memory backend
    is unhealthy.
  - On the *first* turn of a session, injects ClawMem's bootstrap context
    (profile, latest handoff, recent decisions, stale notes).
  - On every subsequent turn, runs `clawmem search <prompt>` and injects
    relevant hits before the agent responds (context-surfacing).
  - After each prompt finishes, runs `clawmem mine --synthesize` against the
    session file so decisions/preferences/milestones get captured, mirroring
    ClawMem's local-observer capture behavior.
- **Tools tier** (`pi.registerTool`): `clawmem_search` and `clawmem_store`,
  callable directly by the model, mirroring ClawMem's MCP tools.
- **Manual commands**: `/clawmem-doctor`, `/clawmem-recall <query>`.

## Prerequisites

- `clawmem` CLI installed and on `PATH` (`bun add -g clawmem` or
  `npm install -g clawmem`), with a vault already bootstrapped:
  `clawmem bootstrap ~/notes --name notes`.
- ClawMem's background services (watcher, embed timer, llama-server) running
  per its own docs — this extension only shells out to the CLI, it does not
  manage ClawMem's daemons.

## ⚠️ Verify before relying on this

**ClawMem side** — two CLI calls in `src/clawmem.ts` are best-guess, not
confirmed against ClawMem's current `--help` output:

- `clawmem context --bootstrap --json` (used for session bootstrap)
- `--json` flag support on `status`/`search` across all ClawMem versions

Run `clawmem --help` and `clawmem search --help` against your installed
version and adjust the argv arrays in `src/clawmem.ts` if they differ.
`doctor`, `status`, `search`, and `mine --synthesize` (without `--json`) are
confirmed from ClawMem's own README/CLAUDE.md. The wrapper now tries
`JSON.parse` on stdout and only pretty-prints if it succeeds, so raw
markdown/plain-text output from `clawmem search` won't get mangled if the
`--json` flag turns out not to apply cleanly.

**pi side** — checked against pi's actual `extensions.md`, with two
remaining unknowns:

- The import scope: docs show both `@earendil-works/pi-coding-agent` and
  `@mariozechner/pi-coding-agent` depending on the doc mirror/version.
  Check your installed package.
- `ctx.sessionManager.getSessionFile()` appears in pi's docs in a *command*
  handler example; whether it's available inside the `agent_end` event
  handler (rather than a registered command) isn't something I could
  confirm, so the call is wrapped in a try/catch and falls back to running
  `clawmem mine` without `--session`.

Confirmed and used as documented: `session_start`, `before_agent_start`
(single `{ message: { customType, content, display } }` return, not an
array), `agent_end`, `pi.registerTool`, `pi.registerCommand`,
`pi.appendEntry` + `pi.registerEntryRenderer`, and `ctx.ui.notify` /
`ctx.ui.setStatus`. There is **no** `ctx.ui.write` or `ctx.logger.info` in
pi's docs — an earlier draft of this extension used those, and they don't
exist; multi-line recall output goes through `appendEntry` instead.

## Install

Local testing:

```bash
cp -r pi-clawmem ~/.pi/agent/extensions/pi-clawmem
cd ~/.pi/agent/extensions/pi-clawmem && npm install
pi   # auto-discovered; use /reload after edits
```

Quick one-off test without copying:

```bash
pi -e ./src/index.ts
```

Share as a pi package once verified:

```bash
pi install git:github.com/you/pi-clawmem
```

## Notes / things to harden before real use

- `before_agent_start` truncation: `clawmem search` output isn't truncated
  before injection — pipe it through pi's `truncateHead`/`truncateTail`
  utilities if vault hits can be large (see pi's extension docs, "Output
  Truncation").
- Currently every turn after the first calls `clawmem search`, which adds
  latency to every prompt. Consider debouncing, caching, or only searching
  when the prompt looks like a question/reference rather than an
  instruction.
- `agent_end` mining runs synchronously in the event handler; for long
  transcripts you may want to fire-and-forget it instead of blocking the
  next turn.
