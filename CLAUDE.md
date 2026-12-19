# GC-Helper — Claude Code Project Guidelines

> **Universal Doctrine**: Inherits cross-agent protocols, 6-model registry, Playwright standards, and skills hierarchy from [C:/Apps/AGENTS.md](file:///C:/Apps/AGENTS.md).

## Project Overview

Zero-dependency Node.js ESM CLI that auto-configures AI coding harnesses (Claude Code, Codex CLI, Hermes, OpenClaw, OpenCode, Oh My Pi, VS Code, Claude Desktop, Open Design) for GhostCLI endpoints. Dual binary: `gc-helper` and `gc`.

## Commands

```bash
node bin/gc-helper.mjs          # Interactive setup wizard / management hub
gc status                       # Quick connection verification
gc sync                         # Re-sync credentials to all detected harnesses
gc sync-models                  # Discover, health-check, and sync live models
gc audit                        # Deep connection health, latency, model catalog inspection
```

Headless/automation flags: `--url`, `--key`, `--mode`, `--tools`, `--yes`, `--dry-run`. Run `gc help` for full reference.

## Invariants

- **Zero dependencies**: No `node_modules`. Pure modern Node.js ESM. Never add a runtime dependency.
- **Non-destructive backups**: Every config file write creates a `.bak` safety backup first. Never overwrite without backup.
- **Pre-flight network validation**: Test API key against `/v1/models` before any config mutation. Never write credentials that fail validation.
- **Dual persistence**: Default mode updates both tool-specific config files AND system environment variables (`HKCU\Environment` on Windows, `~/.zshrc`/`~/.bashrc` on POSIX). Respect the user's chosen `--mode`.
- **100% local execution**: Zero telemetry. Network traffic only connects to the user-specified GhostCLI endpoint. Never phone home.
- **Live model sync**: Model catalogs are discovered from `/v1/models`, health-checked via `/v1/messages` ping, and synced to each harness's native format. Never hardcode model lists.

## Supported Harness Config Paths

| Harness | Config Location |
|---|---|
| Claude Code CLI | `~/.claude/settings.json` |
| OpenAI Codex CLI | `~/.codex/config.toml` |
| Hermes Agent | `%LOCALAPPDATA%\hermes\config.yaml` or `~/.hermes/config.yaml` |
| OpenClaw | `~/.openclaw/openclaw.json` |
| OpenCode | `~/.config/opencode/config.json` |
| Oh My Pi | `~/.omp/config.json` |
| VS Code | `Code/User/settings.json` |
| Claude Desktop | `Claude/claude_desktop_config.json` & `Claude-3p/` |
| Open Design | `%APPDATA%\Open Design\namespaces\*\data\app-config.json` |

## Testing

```bash
npm test                        # Zero-dependency Node.js test suite (node test/test.mjs)
```

No dev server. This is a CLI tool; verify via `node bin/gc-helper.mjs --dry-run` and unit tests.