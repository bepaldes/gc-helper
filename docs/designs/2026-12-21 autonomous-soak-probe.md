# Design: Autonomous Multi-Mode Soak Probe (`gc-helper soak`)

## Objective
Add a zero-dependency `gc-helper soak` subcommand that runs autonomously for a configurable window (default `12h`, every `30m`) to measure GhostCLI reliability, uncached latency, reasoning/thinking behavior, and headless permission-mode health (`acceptEdits` vs `auto` in Claude Code; `workspace-write` vs `--approve-for-me` in Codex).

## CLI Interface
```text
gc-helper soak [options]
  --duration <dur>     Total run window, e.g. 12h, 24h, 60m (default: 12h)
  --interval <dur>     Cadence between cycles, e.g. 15m, 30m, 1h (default: 30m)
  --timeout <dur>      Timeout per individual test, e.g. 120s (default: 120s)
  --models <csv>       Comma-separated model IDs (default: auto-discover healthy models)
  --out <dir>          Log directory override (default: ~/.gc-helper/soak/<run-id>/)
  --once               Run a single cycle and exit (smoke test)
  --skip-api           Skip direct /v1/messages probe
  --skip-claude        Skip headless Claude Code probes
  --skip-codex         Skip headless Codex probes
```

## Architecture & Cycle Flow

```mermaid
flowchart TD
    Start["gc-helper soak"] --> Parse["Parse flags & detect endpoint/key"]
    Parse --> Init["Create log dir (results.jsonl + summary.md)"]
    Init --> Cycle["Start Cycle N"]
    Cycle --> API["1. Direct Uncached API Probe (all catalog models)"]
    API --> Filter["Healthy models (or --models override)"]
    Filter --> Claude["2. Claude Code (-p): acceptEdits vs auto"]
    Claude --> Codex["3. Codex (exec): workspace-write vs --approve-for-me"]
    Codex --> Log["Append results.jsonl & regenerate summary.md"]
    Log --> Check{"Elapsed < duration?"}
    Check -->|"Yes"| Sleep["Wait remaining interval (no overlap)"]
    Sleep --> Cycle
    Check -->|"No / SIGINT"| Done["Flush summary.md & exit 0"]
```

## Per-Cycle Test Matrix

### 1. Direct Uncached API Probe (`POST /v1/messages`)
Reuses `detectExistingKey()`, `detectConfiguredEndpoint()`, `normalizeUrls()`, and `ipFetch()`.
- **Short uncached**: Random multiplication + `[ref:<hex>]` nonce. Checks HTTP status, exact numeric match, latency (s).
- **Deep reasoning + thinking**: Logic puzzle with unique `[ref:<hex>]` nonce and `thinking: { type: "enabled", budget_tokens: 1024 }` (falls back and records error if rejected). Checks:
  - HTTP status and latency (s)
  - Whether response includes a `thinking` content block
  - Whether final text satisfies all clues

### 2. Claude Code Headless Probes (`claude -p`)
Runs inside a fresh temp directory (`os.tmpdir()/gc-soak-<id>`), cleaned up after each test.
- **`acceptEdits` mode**: `claude -p --model <id> --permission-mode acceptEdits --output-format json "<task>"`
  - Task: solve a nonce-tagged mini arithmetic check and write the answer to `result.txt`.
- **`auto` mode**: `claude -p --model <id> --permission-mode auto --output-format json "<task>"`
  - Task: same file write plus a harmless read/verify shell command (`type result.txt` / `cat result.txt`) to exercise auto-mode review without risky actions.

### 3. Codex Headless Probes (`codex exec`)
Runs inside an isolated temp directory with `--skip-git-repo-check --json`.
- **`workspace-write` mode**: `codex exec -m <id> -C <dir> -s workspace-write --skip-git-repo-check --json "<task>"`
- **`approve-for-me` mode**: `codex exec -m <id> -C <dir> --approve-for-me --skip-git-repo-check --json "<task>"`

Note: No test ever invokes `--dangerously-skip-permissions` or `--dangerously-bypass-approvals-and-sandbox`.

## Files to Add / Modify
- Add `src/soak.mjs`: duration parser, uncached API probe, isolated Claude/Codex subprocess runners with hard kill-on-timeout, overlap-free scheduler, JSONL writer, Markdown summary renderer, signal handler.
- Update `src/cli.mjs`: route `soak` subcommand and flags (`--duration`, `--interval`, `--timeout`, `--models`, `--out`, `--once`, `--skip-api`, `--skip-claude`, `--skip-codex`).
- Update `package.json`: add `"soak": "node bin/gc-helper.mjs soak"`.
- Update `.gitignore`: add `logs/soak/` for repo-local `--out` runs.
- Update `test/test.mjs`: unit tests for duration parsing, JSONL/summary rendering, nonce prompt validation, and CLI flag parsing (no live network calls).

## Logging Schema & Summary Report
Default directory: `~/.gc-helper/soak/<YYYYMMDD-HHMMSS>/` (or `--out <dir>`).
- `results.jsonl`: one record per test execution:
  `{ ts, cycle, layer, mode, model, status, elapsedSec, ok, thinkingPresent, answerValid, error }`
- `summary.md`: regenerated after every cycle with:
  - Run metadata (start time, endpoint, cadence, completed cycles)
  - Per-model table: API Short avg/p95 (s), API Deep avg/p95 (s), Thinking %, Reasoning %
  - Permission-mode comparison table: `claude:acceptEdits` vs `claude:auto` vs `codex:workspace-write` vs `codex:approve-for-me` (pass/total, timeout count, avg s)
  - Recent error log (last 10 failures, redacted of any keys)

## Verification Plan
1. Unit tests in `test/test.mjs` pass via `npm test`.
2. Smoke test `node bin/gc-helper.mjs soak --once --models gpt-6-astra --timeout 60s` writes valid `results.jsonl` and `summary.md` and cleans up its temp directory.
3. Verify `SIGINT` stops cleanly and flushes `summary.md`.
