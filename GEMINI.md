# GC-Helper — Antigravity (Gemini) Project Guidelines

> **Universal Doctrine**: Inherits cross-agent protocols, 6-model registry, Playwright standards, and skills hierarchy from [C:/Apps/AGENTS.md](file:///C:/Apps/AGENTS.md).

## Project Overview

Zero-dependency Node.js ESM CLI that auto-configures AI coding harnesses for GhostCLI endpoints. Dual binary: `gc-helper` and `gc`.

## Antigravity Execution Guidelines

- **Large Context Utilization**: Batch-read all 9 harness config schemas in parallel when auditing cross-harness drift or verifying model sync consistency.
- **Subagent Restraint**: Single execution loop for setup wizard and sync operations. Reserve subagents only for parallel harness detection sweeps across Windows/macOS/Linux paths.
- **Strict Zero Dev-Server Policy**: This is a CLI tool. Never start background servers. Verify via `node bin/gc-helper.mjs --dry-run` and `npm test`.
- **Config Mutation Safety**: Always verify `.bak` backup creation before any write. Validate API key against `/v1/models` before persisting credentials.