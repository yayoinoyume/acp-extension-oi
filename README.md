# acp-extension-oi

Lody ACP v1 adapter for [egoist/oi](https://github.com/egoist/oi) (`oi rpc`), implementing the [ACP v1 specification](https://agentclientprotocol.com/get-started/introduction) and [LodyAI/acp-extension-core](https://github.com/LodyAI/acp-extension-core) (`0.4.0`) contracts.

```text
Lody Host (ACP v1 + acp-extension-core 0.4.0)
    │ stdio NDJSON JSON-RPC 2.0
    ▼
acp-extension-oi
    │ stdio NDJSON JSON-RPC 2.0 (ACP v1 + _oi/*)
    ▼
User-installed `oi rpc` (OI_NO_UPDATE=1)
```

## Features

- **Model catalog and real per-model controls**: Advertises the providers declared in oi's own `~/.config/oi/config.json` (plus any built-in providers with API keys set in the environment; `OI_MODEL_PROVIDERS` overrides it and `*` uses the full models.dev catalog) as provider-grouped ACP `configOptions`, keeps active `effort`/`fast` options aligned with the selected model, and publishes each known model's reasoning-effort ladder and Fast availability under `_meta.lody.modelCapabilities` v1. Image support and max output stay in oi's model config; context size is reported at runtime through `usage_update`.
- **Startup session config (`_meta.lody.sessionConfig`)**: Validates and applies `model` (`modelId` > `configOptionValues.model`), `mode`, `effort`, and `fast` before returning session creation/restore responses while ignoring unknown future keys for forward compatibility.
- **Bilateral subagent streaming (`subagentEvents` v1 + `subagents`)**: Translates `oi`'s `subagent_update` and child session updates into `_lody/subagents/event` via `LodySubagentEmitter` with opaque run IDs, rewrites child `session/request_permission` onto the root session, and serves `_lody/subagents/list` and `_lody/subagents/cancel`.
- **Automatic session title ownership (`sessionTitle` v1)**: Distinguishes `oi`'s immediate first-line placeholder (`titleSource: "fallback"`) from its background LLM title (`titleSource: "generated"`).
- **Per-model token & cost accounting (`usage` v1)**: Uses `SessionUsageAccumulator` keyed by native `oi` event IDs with baseline seeding on `session/load`/`resume` so history replay never double-counts.
- **Lossless session fork & `forkAtTurn` (`session/fork`)**: Exports via `_oi/checkpoint/export`, optionally prunes to `oi-event:<id>`, deterministically remaps all session/event IDs to prevent SQLite `PRIMARY KEY` collisions, imports via `_oi/checkpoint/import`, and resumes the forked session.
- **Read-only history read (`_lody/session/history/read`)**: Replays the active branch without activating a live session or acquiring writer locks.
- **Session activity (`_lody/session/activity_update`)**: Reports `idle` / `running` / `requires_action` and live background subagent counts.
- **Safe process lifecycle**: Injects `OI_NO_UPDATE=1`, keeps `stdout` strictly JSON-RPC, forwards diagnostics to `stderr`, and cleanly reaps child process groups on EOF or signal.

## Quick Start

Install `oi` from [oi.egoist.dev](https://oi.egoist.dev), then build and test this adapter:

```bash
npm install
npm run check
npm run build
npm run smoke
```

### Use in Lody (Custom ACP Provider)

In Lody settings, add a Custom ACP Provider with:

- **Command**: `node /path/to/acp-extension-oi/dist/index.js` (run `npm run build` first; or use `npx -y acp-extension-oi` once published)
- **Optional environment**: `OI_PATH=/path/to/oi`, `OI_DB=/path/to/oi.db` (inherited natively by `oi rpc`), `OI_MODEL_PROVIDERS=<provider>` (comma-separated provider allowlist for the model picker). Unset, the picker mirrors the providers declared in oi's own `~/.config/oi/config.json` (plus env-authenticated built-in providers); `OI_MODEL_PROVIDERS=*` advertises the whole oi catalog.

### Real `oi` Contract Test (Zero API Keys)

Uses `oi`'s built-in `OI_MOCK_SCRIPT` against a temporary isolated `--db`:

```bash
OI_PATH=/path/to/oi npm run contract
```

## Explicit Exclusions

Capabilities not natively supported by `egoist/oi` are intentionally unadvertised: `plan_mode`, `steering`, `goal`, `elicitation`, `promptSuggestions`, `mcpApps`, `sessionArchive`, `session/delete`, `tasks.scheduled`, `systemPrompt`, and `additionalDirectories`.
