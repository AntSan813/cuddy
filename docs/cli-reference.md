# CLI & MCP Reference

Every action in the web Deck has a matching Command Line Interface (CLI) command, and core ticket, task, service, and browser operations are also exposed over stdio via the Model Context Protocol (MCP) server (`cuddy mcp`). Most verbs accept `--json` for structured output.

## Daily Loop & Agents

| Command | Description |
| --- | --- |
| `cuddy [--range <r>]` | Show waiting items, active agents, and the recent logbook |
| `cuddy start <ticket> [--harness <h>] [--trust ask\|auto] [--no-kickoff] [--take]` | Start an agent on a ticket (creates workspace if needed; in Herdr Core, or in `tmux` when `terminal_backend: tmux` is set) |
| `cuddy start --next [--project <p>]` | Claim and start the oldest ready ticket (lowest ID with status `refined`, settled dependencies, and no live agent) |
| `cuddy stop <target>` | Stop an agent and tear down its terminal process tree |
| `cuddy resume <ticket> [--take]` | Resume the ticket's last harness session ID in its workspace |
| `cuddy open <target>` | Print or open the agent's Remote Control link or terminal attach target |
| `cuddy peek <target> [--lines <n>]` | Read the agent's current terminal buffer without sending input |
| `cuddy fleet` | Show running agents, harness fuel gauges, and machine capacity |
| `cuddy adopt <terminal> <ticket>` | Attach a manually started terminal session to a ticket |
| `cuddy seen <ticket> [--run <id>]` | Acknowledge a finished run and clear it from the Waiting list |
| `cuddy run forget <run> --yes` | Mark an unreachable run as lost without killing any process |
| `cuddy orchestrator start\|list\|stop [<project>]` | Manage per-project orchestrator agents (`--model`) |

`<target>` accepts a ticket slug (`acme-42`), a run ID (`12`), or a terminal address (`t3`, `workstation/t3`).

## Tickets & Views

| Command | Description |
| --- | --- |
| `cuddy ticket new "<title>" [--project <p>] [--status <s>]` | Create a ticket (`inbox`, `refined`, `in_progress`, `blocked`, `in_review`, `done`; use `ticket archive` to archive) |
| `cuddy ticket list [--all]` | List tickets in the current project or across all projects |
| `cuddy ticket view <slug> [--json]` | Show ticket details, dependencies, PR (Pull Request) reviews, and images |
| `cuddy ticket edit <slug> [--field <f> --value <v>]` | Edit a ticket in `$EDITOR` or update a single field |
| `cuddy ticket status <slug> <status>` | Transition ticket status |
| `cuddy ticket dep add\|rm <slug> --on <other>` | Add or remove ticket dependencies |
| `cuddy ticket rank <slug> --before\|--after <other>` | Reorder ticket ranking |
| `cuddy ticket ready [--project <p>]` | List refined tickets with all dependencies settled and no live agent |
| `cuddy ticket archive <slug> [--reason "<why>"]` | Soft-archive a ticket |
| `cuddy ticket image add\|rm\|list <slug> [<file>]` | Attach images that copy automatically into the ticket's workspace |
| `cuddy ticket file "<title>" --reason "<why>"` | File an out-of-scope follow-up into the inbox (agent-friendly) |
| `cuddy ticket note "<text>"` | Append a technical note to the current ticket |
| `cuddy ticket export <dir>` | Export tickets to standalone Markdown files |
| `cuddy view list\|save\|rm\|move` | Manage saved Chart views |
| `cuddy undo <event-id>` | Undo a ticket or view change recorded in the event ledger |

## Tasks (Human Pins & Agent Plan)

| Command | Description |
| --- | --- |
| `cuddy task add "<title>" [--ticket <slug>] [--body "<text>"] [--agent]` | Add a task under the workspace's ticket (or `--ticket`) |
| `cuddy task list [--ticket <slug>\|--all] [--source human\|agent] [--status open\|all\|<s>]` | List tasks (`human` pins/tasks first, then `agent` plan) |
| `cuddy task view <id>` | View full task metadata, pin selector/URL, and message thread |
| `cuddy task start\|done\|resolve\|reopen <id>` | Move task state (`done --note "<text>"`) |
| `cuddy task block <id> "<reason>"` / `cuddy task unblock <id>` | Mark or clear a blocked task |
| `cuddy task reply <id> "<message>" [--agent]` | Append to the task conversation thread |
| `cuddy task update <id> [--title "<text>"] [--loop-step-id <step>\|--no-step]` | Reword a task or move it to another loop step |
| `cuddy task rm <id>` | Delete a task and its messages |

## Annotations (Pins Waiting for Triage)

A pin dropped on a workspace's tab arrives as a pending annotation. Its agent triages each one: attach it to a task, file a new task for it, or dismiss it with a reason.

| Command | Description |
| --- | --- |
| `cuddy annotation list [--ticket <slug>] [--state pending\|attached\|dismissed\|all]` | List annotations (pending ones by default, oldest first) |
| `cuddy annotation attach <annotation> <task>` | Attach it to a task of its ticket; the comment joins the task's thread |
| `cuddy annotation dismiss <annotation> "<reason>"` | Close it without a task |
| `cuddy task add "<title>" --annotation <annotation>` | File a new task for it, attached in the same write |

## Dev Loop

Every ticket has a loop of steps: read → plan → build → verify → ship for a change, or read → investigate → report for findings (`ticket new --deliverable findings`). No step blocks work; the loop shows where it stands.

| Command | Description |
| --- | --- |
| `cuddy loop view [--ticket <slug>]` | Show its steps, the one under way, evidence, and linked tasks |
| `cuddy loop start <step> [--note "<text>"]` | Start a step (the one under way is paused) |
| `cuddy loop done <step> [--next-step-id <step>]` | Finish a step, and optionally start the next in the same write |
| `cuddy loop skip <step> "<reason>"` | Skip a step this work doesn't need |
| `cuddy loop add-step <id> --label "<text>" --after <ids> --reason "<why>"` | Add a step |
| `cuddy loop amend --ops <json> --reason "<why>" [--expected-revision <n>]` | Revise the graph, every operation or none |
| `cuddy loop evidence <step> --kind <kind> --status <status> --summary "<text>"` | Attach proof to a step |

## Workspaces & Services

| Command | Description |
| --- | --- |
| `cuddy workspace create <branch> [--project <p>]` | Create an isolated git worktree, allocate ports, and seed `.env` |
| `cuddy workspace cd <branch>` | Change into workspace directory (via shell completion wrapper) |
| `cuddy workspace list` / `workspace status` | List workspaces or view cross-workspace git/service health |
| `cuddy workspace sync` | Pull latest base branch across workspaces |
| `cuddy workspace sync-files` | Copy `sync_files` from the main checkout into the workspace |
| `cuddy workspace convert <branch> [--back]` | Convert between single worktree and multi-repo folder workspace |
| `cuddy workspace add-repo <branch> <project>` | Add a second project's worktree to a folder workspace |
| `cuddy workspace cleanup <branch> \| --stale` | Stop services and remove a workspace (checks for unmerged/untracked work) |
| `cuddy svc start\|stop\|restart [svc...]` | Manage workspace services (`svc` is an alias for `service`; `--wait` waits for health) |
| `cuddy svc ps` / `svc wait <svc>` / `svc why <svc>` | Check health, block until healthy, or diagnose failures |
| `cuddy svc logs <svc> [-f]` | Tail service logs (`--since 10m`) |
| `cuddy svc env` / `svc urls` / `svc open <svc>` | Regenerate `.env`, print Caddy URLs, or open a service in the browser |

## Web Deck, Chrome, GitHub & System

| Command | Description |
| --- | --- |
| `cuddy init [--yes]` | Auto-detect services (`addressable: true` for web/app services), scaffold `cuddy.yaml` + `CLAUDE.md`, and register the project |
| `cuddy serve [--port <n>] [--host <h>]` | Run the web Deck, SSE live updates, Chrome bridge, and watcher (`127.0.0.1:8558`) |
| `cuddy serve install\|status\|uninstall` | Manage the background service for `cuddy serve` (Linux `systemd --user` unit, macOS `launchd` agent) |
| `cuddy ui [--port <n>] [--host <h>]` | Run the web UI without the background watcher |
| `cuddy daemon start\|stop\|status\|reload` | Manage the Caddy reverse proxy for `*.dev.localhost` and previews |
| `cuddy chrome token [--rotate]` | Print or rotate the `~/.cuddy/chrome-token` bearer secret |
| `cuddy chrome status\|tabs\|connect\|snapshot\|threads\|reply\|resolve\|done` | Inspect/drive Chrome tabs and manage Canvas threads from any shell |
| `cuddy pr sync\|list\|reviews\|ack` | Sync and inspect GitHub pull requests, reviews, and check failures via `gh` |
| `cuddy pr attach <pr> --body-file <f> --attach <path>[#alt]` | Upload screenshots/GIFs to GitHub user-attachments and patch the PR body |
| `cuddy pair [--name <device>] \| --list \| --revoke <id>` | Pair/revoke remote LAN (Local Area Network) devices via QR code |
| `cuddy config show` / `config set --<key> <val>` | View or update `~/.cuddy/config.yaml` settings |
| `cuddy projects add\|list\|rm\|edit\|rename` | Manage registered repositories |
| `cuddy skills link [--check]` | Link the bundled skills (`review`, `self-review`, `pr-media`) into `~/.agents/skills` |
| `cuddy db backup\|rehearse\|migrate` | Safe backup, dry-run rehearsal, and migration of `~/.cuddy/cuddy.db` |
| `cuddy doctor [--json]` | Run read-only diagnostics with copy-paste fixes |
| `cuddy upgrade` | Pull latest commits from `origin` and rebuild dependencies/extension |
| `cuddy completion zsh\|bash` | Print shell wrapper and tab completions |

## MCP Server Tools (`cuddy mcp <workspace-dir>`)

Wired automatically into Claude Code, Codex, Antigravity, and pi sessions (and mirrored 1:1 as CLI commands above):

- **Ticket tools:** `ticket_view`, `ticket_list`, `ticket_file`, `ticket_note`
- **Task tools:** `task_add`, `task_list`, `task_view`, `task_update`, `task_start`, `task_done`, `task_block`, `task_unblock`, `task_reply`
- **Annotation tools:** `annotation_list`, `annotation_attach`, `annotation_dismiss`
- **Dev loop tools:** `loop_view`, `loop_start`, `loop_done`, `loop_skip`, `loop_add_step`
- **Service tools:** `service_status`, `service_wait`, `service_why`, `service_logs`
- **Browser tools:** `browser_tabs`, `browser_connect`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_scroll`, `browser_hover`, `browser_press`, `browser_console`, `browser_network`, `browser_threads`, `browser_thread_create`, `browser_reply`
