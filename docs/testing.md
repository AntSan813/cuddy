# Testing & Local Development

`cuddy` ships with a fast, fully isolated test suite built on `bun:test`. Every test runs against disposable temporary directories and deterministic stand-in executables — running the suite never touches your real `~/.cuddy/cuddy.db`, `~/.gitconfig`, Caddy daemon, GitHub account, or live coding agents.

## Running Checks

```bash
bun run typecheck:ext   # TypeScript strict check of the Chrome extension (extension/src/ and its e2e)
bun run ext:build       # Bundle Chrome MV3 extension + licenses into extension/dist/
bun run test            # Full isolated test suite (bun test --timeout 20000)
bun test tests/launch.test.ts   # Run a single test file
bun test --watch        # Watch mode
```

`bun run test:e2e` drives the built extension in real headless Chromium (`extension/e2e/smoke.e2e.ts`). It needs Playwright's Chromium in `~/.cache/ms-playwright` and skips without it, except under `CI`, where it fails. `CUDDY_E2E_SCREENSHOTS=<dir>` saves PNGs of the Side Panel there.

`bun run test` passes `--timeout 20000` (alongside `bunfig.toml`'s `timeout = 20000`) so multi-subprocess git worktree and CLI (Command Line Interface) integration tests do not flake under CI (Continuous Integration) load.

## Writing Tests

| Tier | What it exercises | Setup |
| --- | --- | --- |
| **Unit** | Pure functions, no I/O | None |
| **Integration** | Filesystem, SQLite, real processes | `tmpDir()`, cleaned up in `afterEach` |
| **Git integration** | Worktrees, hooks, syncing | Temporary repositories, cleaned up in `afterAll` |

- Test files live in `tests/` and are named after what they cover: `config.test.ts` tests `src/core/config.ts`.
- Each test makes its own fixtures; none depends on another having run.
- Commands in `src/commands/` are thin wrappers, covered through the core modules they call. If one grows logic of its own, move that into `src/core/` and test it there.
- Call `resetConfigCache()` in `beforeEach` when a test loads a project's `cuddy.yaml`: the module caches it.
- `tests/fixtures.ts` `buildV1Database()` builds a populated database at an old schema, for migration tests. `tests/deck-fixtures.ts` builds the facts the Deck's pure modules read.
- Transcripts under `tests/transcripts/` are written by hand. Only their record shapes follow the real tools; never commit a real one.

## Test Isolation Architecture

Before any test file imports application code, `bunfig.toml` preloads three guard modules:

1. **`tests/home.ts`** — Redirects `HOME`, `CUDDY_HOME`, and git global config to a fresh `/tmp/cuddy-test-home-*` directory so no module can read or mutate your personal environment.
2. **`tests/setup.ts`** — Registers clean teardown hooks and wires stand-in paths.
3. **`tests/stall-guard.ts`** — Fails loudly if a subprocess test hangs unexpectedly.

Database tests additionally use `setDbPath()` / `resetDbPath()` and `setUserConfigPath()` / `resetUserConfigPath()` seams to guarantee per-test isolation.

## Deterministic Stand-Ins (`tests/standins/`)

Instead of mocking internal functions with brittle spies, integration tests run real CLI code against lightweight stand-in binaries placed first on `PATH`:

- `tests/standins/hc.ts` — Stateful fake Herdr Core (`hc`) server supporting terminals, labels, screens, machines, and event logs.
- `tests/standins/gh.ts` — Fake GitHub CLI (`gh`) and local HTTP (HyperText Transfer Protocol) attachment upload server.
- `tests/standins/claude.ts` and `codex.ts` — Run the real hook commands cuddy wired, for the events a fixture scripts.
- `tests/standins/` — Stand-ins for `claude`, `codex`, `pi`, `agy`, `tmux`, and `trufflehog` that record exact invoked arguments and environment variables to `$CUDDY_STANDIN_DIR/calls.jsonl`.

## Seeding a Live Demo Deck

To inspect the web Deck visually in a real browser on Linux or macOS against realistic synthetic data (projects `roastery-web`, `ledger-api`, `docs-kit`, org `acme`, synthetic git worktrees, Tasks, and usage gauges) without touching your personal `~/.cuddy` (prepend `tests/standins/bin` to `PATH` so stand-in `hc`/`gh` executables are used instead of real tools on your machine):

```bash
SCRATCH=$(mktemp -d)
PATH="$PWD/tests/standins/bin:$PATH" \
  HOME="$SCRATCH" CUDDY_HOME="$SCRATCH" CUDDY_STANDIN_DIR="$SCRATCH/standins" \
  bun scripts/seed-deck.ts busy

# Start the Deck against that scratch home on a separate port
PATH="$PWD/tests/standins/bin:$PATH" \
  HOME="$SCRATCH" CUDDY_HOME="$SCRATCH" CUDDY_STANDIN_DIR="$SCRATCH/standins" \
  bun run src/index.ts ui --port 18558
```

Available presets: `busy` (all Waiting card types, active boats, tasks, Tidy items), `clear` (calm-sea lighthouse), `quiet` (empty recent logbook), and `first` (fresh empty install).
