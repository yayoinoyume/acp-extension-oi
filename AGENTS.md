# acp-extension-oi

Standalone public ACP adapter for `egoist/oi`. Lody launches `dist/index.js`;
this repository never imports Lody workspace packages and never reimplements oi.

## Build and test

- Node 22.5+ (the usage reader uses `node:sqlite`). Run `npm ci`, then
  `npm run check` (typecheck + build + vitest).
- `npm run smoke` exercises the adapter against the fake `oi rpc` fixture.
- `OI_PATH=/path/to/oi npm run contract` exercises the real binary with zero
  API keys. The opt-in E2E suite needs real models:
  `LODY_E2E_MODEL=... LODY_E2E_MODEL_2=... OI_PATH=... npx vitest run test/lody-contract.e2e.test.ts`.
- `dist/` is generated and untracked. Rebuild before pointing a Custom ACP
  Provider at `dist/index.js`; `prepack` builds it for npm releases.

## Ownership

- `src/index.ts` parses CLI flags, resolves/downloads the oi executable and
  wires the proxy. The adapter cwd is passed into the proxy so a project-level
  `<cwd>/.oi/config.json` is loaded.
- `src/oi-download.ts` owns the pinned oi release table, checksum verification,
  cache path, system-curl download (proxy-aware) and the PATH fallback. Bump
  `OI_VERSION` and the SHA-256 table together; never trust an unverified binary.
- `src/setup.ts` runs `oi`'s interactive TUI for `--setup` (terminal auth).
  Lody's Machine RPC auth cannot run terminal auth, so this is user-invoked.
- `src/proxy.ts` is the ACP v1 front end: initialize, session
  new/load/resume/fork/close, prompt streaming, config and mode changes,
  `session/request_permission` bridging, notifications, turn metadata and
  upstream failure handling.
- `src/oi-process.ts` owns the `oi rpc` child, the incremental multi-line JSON
  frame scanner, request correlation and bounded close (stdin EOF, SIGTERM,
  SIGKILL, process group).
- `src/models-config.ts` reads oi's catalog caches, global/project config and
  environment-authenticated providers, merges fields, and publishes
  `_meta.lody.modelCapabilities`. Unknown models stay unknown.
- `src/capabilities.ts` is the only source of advertised Core capabilities.
  Never advertise an unimplemented one (`sessionActivity`, plan mode, steering
  and the other exclusions stay off). The terminal `oi-setup` auth method is
  advertised only when the client enables `auth.terminal` (or legacy `_meta["terminal-auth"]`).
- `src/subagents.ts` translates oi child sessions into Core subagent
  events/list/cancel. `_meta.lody.subagentRunId` is emitted only after the
  client negotiates `subagentEvents`.
- `src/usage.ts` reads `oi.db` read-only with a WAL-safe timeout and falls back
  to `_oi/checkpoint/export`.
- `src/fork.ts` and `src/history.ts` remap checkpoint ids and replay the active
  branch; live sync and replay share one turn-end granularity.
- `src/titles.ts` distinguishes oi's placeholder title from the generated one.

## Boundaries

- stdout is protocol only; diagnostics go to stderr. Upstream `_oi/*` methods
  stay adapter-internal and unknown downstream methods return `-32601`.
- Validate ACP params, keep session ownership and clean up upstream sessions and
  subagent state when startup configuration fails.
- `_meta.lody.sessionConfig` applies known keys and ignores unknown future keys.
- Model capabilities come from oi's own metadata. Do not invent effort ladders
  or Fast support; user config overrides only the fields it sets.
- Effort clamping follows oi (highest allowed level `<= want`, otherwise the
  lowest). Fast follows oi's codex/vercel/anthropic/google rules.
- `session/fork` requires an absolute cwd; unknown sessions map to `-32002`.
  Never emit a turnId twice for the same turn.
- Tests must be deterministic: no real sleeps or live network except the
  opt-in contract and E2E suites gated by `OI_PATH` / `LODY_E2E_MODEL`.
  Download tests inject a fake fetch; the production downloader uses curl so
  proxy variables and mirrors work.
