# cuddy

## Architecture

| Service | Path | Port | Caddy URL |
|---------|------|------|-----------|
| ui | `.` | 8558 | `ui.<workspace-slug>.dev.localhost` (per-workspace) |

`ui` is `addressable: true` — every workspace gets its own allocated port from
the 30000..30999 pool and Caddy reverse-proxies the slug-scoped URL to it. This
means you can run several `cuddy ui` instances in parallel — one per branch
worktree — and hit each at its own URL without port conflicts.

All UIs read/write the same SQLite at `~/.cuddy/cuddy.db`, so they're parallel
*renderers* of one shared dataset, not isolated databases. Use them to compare
UI rendering changes across branches.

## Development

This project is itself a cuddy-managed project. Each branch is a
workspace folder, `~/workspaces/cuddy/<branch>/`, holding its git worktree at
`cuddy/` (one made before the folder layout is the worktree itself).

```bash
cuddy workspace create <branch>   # create a workspace
cuddy workspace cd <branch>       # switch to it
cuddy svc start                   # boots ui on its allocated port
cuddy svc urls                    # prints the Caddy URL for this workspace
cuddy svc open ui                 # opens the URL in a browser
cuddy svc ps                      # status across this workspace's services
cuddy svc logs ui -f              # tail server logs
cuddy svc stop                    # stop ui
```

Add `--project cuddy` to any workspace subcommand to run it from outside
this repo dir (e.g. `cuddy workspace list --project cuddy` from your home
dir lists every cuddy worktree).

To run multiple UIs at once: `cuddy svc start` in each worktree. Caddy
(`cuddy daemon start` if it isn't already up) routes
`ui.<slug>.dev.localhost` → that worktree's allocated port.

## Tests

```bash
bun test               # all tests
bun test --watch       # watch mode
bun test tests/foo.ts  # single file
```

Tests use temp HOMEs (`tmpDir()`) and a temp-DB seam (`setDbPath`) so they
don't touch the real `~/.cuddy/`. See `docs/testing.md` for how tests are structured.

## Conventions

- **Track `cuddy` work with `cuddy` tickets.** Create a ticket (`cuddy ticket new "<title>" --project cuddy --status in_progress`) before starting non-trivial features, fixes, or cleanup on this repo, and mark it `done` (`cuddy ticket status <slug> done`) once verified and merged.
- **CLI-first.** Every dashboard action has a CLI equivalent.
- **A workspace is a folder holding one or more git worktrees** (a lone
  worktree is the case with one). Ask `layout.pathsOf(ws)` where its repos
  and state are; never join paths onto its folder.
- **No backend service required** for any core feature. Daemons (Caddy) are
  acceptable only when they enable something fundamentally impossible without
  one.
- **Single SQLite at `~/.cuddy/cuddy.db`** for all persistent ticket state
  across all projects.
- **Per-repo `cuddy.yaml`.** This repo's config (the one you're reading
  about) lives at `cuddy.yaml` in the repo root. The shipped CLI reads its
  *consumers'* `cuddy.yaml` from each project's repo root.
