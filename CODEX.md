# GC-Helper — OpenAI Codex CLI Project Guidelines

> **Universal Doctrine**: Inherits cross-agent protocols, 6-model registry, Playwright standards, and skills hierarchy from [C:/Apps/AGENTS.md](file:///C:/Apps/AGENTS.md).

## Project Overview

Zero-dependency Node.js ESM CLI that auto-configures AI coding harnesses for GhostCLI endpoints. Dual binary: `gc-helper` and `gc`.

## Directory Architecture

```
bin/gc-helper.mjs       # Primary entry point (dual-named via package.json bin)
src/                    # Core modules: detection, config writers, model sync, validation
test/                   # Zero-dependency Node.js unit & integration tests
package.json            # Zero runtime dependencies
```

## Navigation Protocol

- Run `git ls-files "src/*.mjs"` to discover all source modules; files are nested 2-3 levels deep.
- Never declare a symbol missing from a failed relative read. Use `git grep -n "<symbol>"` first.
- Slice reads to relevant ranges; the CLI is ~1500 lines total across modules.

## Editing Protocol

- Use structured diff tools over shell string substitution.
- Verify changes via `npm test` and `node bin/gc-helper.mjs --dry-run`.
- Never add runtime dependencies. The zero-dep invariant is load-bearing.

## Key Invariants

- Non-destructive `.bak` backups before every config write.
- Pre-flight `/v1/models` validation before persisting credentials.
- 100% local execution; zero telemetry or outbound analytics.