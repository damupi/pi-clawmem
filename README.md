# pi-clawmem

A lightweight [Pi](https://pi.dev) extension that maps Pi lifecycle events to
ClawMem's existing hook runner.

It complements Pi's ClawMem MCP connection:

- **This extension** handles automatic context surfacing, capture, compaction
  safety and session-end embedding.
- **The ClawMem MCP server** provides explicit search, retrieval, lifecycle and
  diary tools to the model.

The extension deliberately does not register duplicate memory tools, keeping
Pi's tool schema and system prompt smaller.

## Lifecycle mapping

| Pi event | ClawMem behavior |
|---|---|
| `session_start` | Health check; mark bootstrap pending for new sessions |
| `before_agent_start` | Prompt-aware `context-surfacing`; run `session-bootstrap` and `curator-nudge` once when startup memory is not already present |
| `session_before_compact` | `precompact-extract` |
| `session_compact` | `postcompact-inject` |
| `agent_settled` | `decision-extractor`, `handoff-generator`, `feedback-loop` |
| `session_shutdown` | Await pending extraction; on quit, run `clawmem update --embed` |

Pi's session JSONL format uses `{type: "message", message: {role, content}}`,
which ClawMem's transcript parser already accepts.

## Requirements

- Pi with the `@earendil-works/pi-coding-agent` extension API
- The `clawmem` CLI installed and available on `PATH`
- An initialized ClawMem vault

Check the backend with:

```bash
clawmem doctor
```

## Isolated test

From a checkout of this repository:

```bash
pi --no-extensions -e ./src/index.ts
```

Or pass the package directory:

```bash
pi --no-extensions -e /absolute/path/to/pi-clawmem
```

`--no-extensions` disables normal extension discovery, while the explicit `-e`
path still loads this extension.

Inside the test session:

1. Confirm the footer shows `memory: ok`.
2. Run `/clawmem-doctor`.
3. Ask about a known prior decision to test context surfacing.
4. State a durable preference, finish the turn, then verify it with
   `clawmem diary read` or a later session.
5. Optionally run `/compact` to test pre/post-compaction hooks.

## Install after testing

```bash
pi install git:github.com/damupi/pi-clawmem
```

Then reload Pi or start a new session.

## Commands

- `/clawmem-doctor` – run the ClawMem health check
- `/clawmem-recall <query>` – run a manual hybrid ClawMem query without adding
  another model-callable tool

## Design notes

- Hook calls fail open: memory failures do not block Pi.
- Injected context is capped at 24 KB / 400 lines.
- Bootstrap hooks are deferred until the first prompt and are not run when the
  harness already includes a `ClawMem startup context` or `<vault-session>`
  block. This avoids duplicate context and false-positive feedback logs.
- Reloading an extension does not rerun session bootstrap or session-end
  embedding.
- Extraction is queued at `agent_settled`, after retries, automatic compaction
  and queued continuations have completed. It is eventually consistent and does
  not delay the next prompt.
- Session replacement stays fast; embedding runs on final quit. Fresh facts are
  still available through FTS before embedding.
