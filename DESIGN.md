# rex-mcp design

rex-mcp is an MCP server that lets an AI assistant see and manage a Rex
server. The assistant starts it over stdio, either locally or on the Rex
machine over SSH, or reaches it through an HTTP proxy such as mcp-proxy. Every Rex operation goes through the `rex` CLI. The CLI is Rex's
supported surface, and the socket protocol behind it is not documented.

## Layers

```
src/stdio.ts        Transport entry, `close`, and `cleanup` subcommands.
src/server.ts       Builds an McpServer from the tool registry. Knows no transport.
src/tools.ts        The tool registry: one table of {name, description, input, handler}.
src/lifecycle.ts    Run creation and waiting, bounded capture, janitor, sweep planning.
src/placement.ts    Selects a tiled pane or reports that all eligible windows are full.
src/policy.ts       Pure decisions: may this caller read or write this target?
src/methods.ts      The API method classification table.
src/ownership.ts    The sessions and blocks this server created, persisted as per-entity files.
src/events.ts       EventLog: one long-running `rex events` child feeding a ring buffer.
src/rex.ts          RexCli: runs `rex`, parses JSON, maps failures to RexError.
src/config.ts       Loads and validates rex-mcp.config.json.
src/ids.ts          Branded ID types and their parsers.
```

Streamable HTTP later is one more entry file (`src/http.ts`) that builds the
same core and passes a different transport. No other file changes.

## Data shapes

- `SessionId`, `WindowId`, `BlockId` and `ClientId` are branded strings. They
  are parsed once from Rex output by their prefixes (`session:`, `window:`,
  `block:`, `client:`). Tools accept labels or IDs. The handler turns a label
  into a full ID once (`target.resolve` through `rex api call`) before it calls
  policy.
- `Config` holds `maxPanesPerWindow: number` (positive integer, default 8),
  `writeAllowlist: string[]` (session IDs or labels),
  `unblockMethods: string[]`, `allowLua: boolean`, `allowClientActions:
  boolean`, `stateFile: string`, `rexPath: string`, `server?: string`,
  `protectedSessionLabels: string[]` (extra labels refused on every write,
  close, kill, and janitor action; `wispy-fjord` is always refused),
  `janitorIntervalMs: number` (default 60000, `0` disables the periodic sweep)
  and `reapGraceMs: number` (default 30000, time an exited block or empty
  session must wait before the janitor closes or kills it). `"*"` in
  `writeAllowlist` is stripped during config load, reported as a warning on
  stderr and in `rex_status`, and ignored defensively inside `decide`. The
  `server` field is the hook for `-S HOST`. It is unset by default, which means
  the local server. The file is `$REX_MCP_CONFIG` if set, otherwise
  `rex-mcp.config.json` in this directory. A missing default file means all
  defaults. A relative `stateFile` resolves against this directory.
- `Ownership` is the set of `SessionId`s this server created, plus the blocks
  it created (`{id, session, reapable, createdAt}`, including a block in an
  allowlisted session). Each session and block lives in its own atomic JSON
  file under `${stateFile}.d/` (`s.<id>.json` and `b.<id>.json`), written
  through a unique temp file and rename with owner-only permissions. Multiple
  processes can update the store without a shared cache or lock. A legacy
  `stateFile` is imported once into `${stateFile}.d/` and left on disk
  untouched. A legacy array file and a `{sessions, blocks}` object both import
  with `reapable: false` for blocks. `reapable` is true only for blocks created
  by `rex_run` without `keep_open`. Destroyed sessions are pruned when they are
  seen gone, and blocks whose session or block ID is gone are dropped.
- `EventLog` is a ring buffer of `{ seq: number, at: string, event: unknown }`
  with capacity 5000. `seq` increases by one per event. `poll(cursor, waitMs,
  filter)` returns the events after `cursor` and the next cursor. If none are
  buffered yet, it waits up to `waitMs` for one (long polling). A cursor older
  than the oldest buffered event returns `{ dropped: true }` with the events it
  still has. The child process restarts with backoff if it exits.
- `Lifecycle` hides run creation and waiting, bounded capture, adaptive
  `rex_wait`, idempotent close and kill, and the janitor. `planSweep` is pure
  and returns a `SweepPlan` with close, kill, prune, and skipped lists.
  `sweep` executes a plan and returns a `SweepReport`, stored as
  `lastSweep`.

## Policy

Every tool falls into one access kind, recorded in its registry row:

| Access | Rule |
| --- | --- |
| `read` | Always allowed. Covers any session. |
| `write-session` | Allowed only if the target session is owned or allowlisted. |
| `create` | Requires a new project label. The created session is added to Ownership. |
| `close-block` | Allowed for an owned session, or for a recorded block in an allowlisted session. |
| `kill-session` | Allowed only for an owned session. Allowlisted sessions are never destroyed. |
| `client` | Allowed only if `allowClientActions`. |
| `lua` | Allowed only if `allowLua`. |

Every write, close, and kill refuses a session whose label is in
`effectiveProtectedLabels(config.protectedSessionLabels)`. That set always
contains `wispy-fjord` and is case-insensitive.

`api_call` takes any method name, so its access comes from `methods.ts`:

- **Read.** `session.list`, `session.view`, `session.list_blocks`,
  `session.list_clients`, `session.describe_block`, `session.help`, `help.all`,
  `target.resolve`, `target.complete`, `block_creator.list`, `client.list`,
  `client.inspect`, `client.keymap`, `hosts.list`, `server.status`,
  `server.version`, `server.whoami`. For `block.method`, the read-only block
  methods (`format`, `modes`, `process`, `size`, `title`, `pwd`,
  `program_status`, `input_mode`, `list_dir`, `blob_read`, `clipboard_read`)
  count as read.
- **Create.** `session.create` requires a project label and permits at most
  one initial window with a single block. Both creation tools reject duplicate
  project names and reserved Runners session or window names. The same
  reservation applies to `session.set_label` and `session.set_window_label`.
- **Placement.** `session.new_split`, `session.new_window`, `session.new_layer`
  and `session.new_block` must go through `rex_run`. The raw methods are
  refused even when listed in `unblockMethods`.
- **Blocked unless listed in `unblockMethods`.** An unblocked method is
  allowed outright and is tagged `unblocked`. A refusal names rule
  `blocked-method`. `server.stop`,
  `server.tailscale.*`, `server.apple.*`, `server.config_reload`, `hosts.put`,
  `hosts.remove`, `client.set_script`, `client.set_label`, `client.reply`,
  `client.action`, `client.key`. These are blocked at the method level.
- **Close-block.** `block.close`.
- **Kill-session.** `session.destroy` and `session.close_window`.
- **Client.** `client.perform`.
- **Everything else is write-session.** The session comes from
  `args.session_id` or the `session` tool argument. When both are given, both
  must be writable. A write with no session is refused.

A refused call returns an MCP tool error with `isError: true` and text that
starts with `policy:`. It also names the rule that refused it.

CLI boundary checks reject flag-shaped input before it reaches `rex`.
`rex_send_keys` passes `--` before keys. `rex_session_create` refuses a label
that starts with `-`. `rex_api_describe` and `rex_api_call` refuse a method
that starts with `-`. `rex_api_call` also refuses any `args` key that is a
case variant of `session_id` other than `session_id` itself, which prevents a
Go case-insensitive JSON decode from bypassing the policy target.
`rex_action_do` refuses an action name that starts with `-`, contains `/` or
`\`, or ends with `.lua`.

Every `rex` child is started with `REX_SESSION`, `REX_BLOCK`, `REX_WINDOW` and
`REX_CLIENT` removed from its environment. If the server is started inside a
Rex pane, the CLI cannot fall back to that pane's session.

## Placement

Keep coding conversations in the main `<project>` session. The server
instructions and `rex_run` description share this rule. Set `role: "agent"`
for conversations, including custom launchers. Recognized agent programs also
stay in main. Only helper tasks may overflow. The legacy `task` label cannot
select a destination or grant access.

Each Lifecycle queues pane creation through ownership recording so concurrent
calls see prior splits. Waiting runs outside the queue. Every call reads
`session.view`, including explicit splits and unanchored HTTP requests.
The planner tries an explicit or same-session stdio anchor, the active
window and then remaining windows. It skips legacy Runners tabs in main.
An empty session gets a named first window. Each eligible window has a
`maxPanesPerWindow` limit counting all tiled blocks. The focused agent or
first available agent anchors an unanchored helper. The first four helpers
for one agent form a grid on the right. With two to four agents the first
helper goes below its agent. The largest pane takes further splits when
the preferred layout fills. An explicit split changes direction within capacity.

When all eligible windows are full, an agent request fails. A helper uses
the separate `<project> Runners` session, then numbered sessions starting at
`<project> Runners 2` as each fills. The name comes from the main session.
New sessions use `rex new` with the command in the first pane. Existing
overflow sessions require an independent write check. The selected session
ID governs ownership, wait, capture and close. A free main pane takes
priority again on the next call.

## Tools

| Tool | Access | What it does |
| --- | --- | --- |
| `rex_status` | read | Server identity and version (`rex whoami --json`, `server.version`). Also returns the owned sessions and blocks, `last_sweep` when a sweep has run, and the active policy flags and config warnings. Prunes sessions gone from Rex. |
| `rex_list` | read | `kind` is one of `sessions`, `windows`, `blocks` or `clients`. `session` is required for windows and blocks. `sessions` prunes gone ownership and marks owned sessions. |
| `rex_session_view` | read | `session.view` snapshot: windows, layouts, focus. |
| `rex_capture` | read | Screen and scrollback through `captureAt`. Options are `format` (text, html, vt), `tail_lines`, `unwrap` and `max_bytes` (default 200000, truncated from the front on a UTF-8 boundary). The CLI output is capped by `maxStdoutBytes`. |
| `rex_block_info` | read | `rex block inspect` and the terminal `process` method. |
| `rex_send_text` | write-session | `rex send`, with the text passed on stdin. Optional `enter: true` presses Return afterwards. |
| `rex_send_keys` | write-session | `rex send-key -- KEY...`. |
| `rex_run` | write-session | Takes a short `label` and argv `command`. Options are `role`, `cwd`, `split`, `anchor_block`, `ratio`, `task`, `keep_open`, `wait_seconds`, `close_on_timeout`, `tail_lines` and `max_bytes`. Returns the actual `session_id` and `block_ids`. Records blocks with `reapable: !keep_open` and marks helpers with `role: "helper"`. With `wait_seconds`, adds `--keep-open`, waits, captures output and applies the close rules below. |
| `rex_session_create` | create | `rex new LABEL --json` with required project `label`, optional `cwd`, `window` (defaults to `label`) and `command`. Returns the session ID and first block ID. Records initial blocks as non-reapable. |
| `rex_session_kill` | kill-session | `rex kill SESSION_ID` through `Lifecycle.killSession`. Removes it from Ownership and reports `already_gone` when Rex says it is missing. |
| `rex_block_close` | close-block | `rex block close` through `Lifecycle.closeBlock`. Removes the block from Ownership and reports `already_gone` when Rex says it is missing. |
| `rex_events_poll` | read | Long-polls EventLog. Options are `cursor` (default 0, the oldest buffered event), `wait_ms` (at most 60000), `session` and `types` filters, and `limit`. `types` matches an event's `type` or a `session_event`'s inner type. |
| `rex_wait` | read | `until` is `exit` (`rex wait --for`) or `match` (capturing the screen against `pattern`, a JS regex). `waitExit` parses any `exit_code` JSON before checking a timeout. `waitMatch` subscribes to EventLog `block_activity`, `child_exited`, `block_closed` and `session_destroyed`, wakes immediately on those events, backs off from 200 ms to 1500 ms while idle, and caps each capture timeout at `min(5000 ms, remaining)`. Takes `timeout_seconds` and returns `{done, timed_out, exit_code?, match?, closed?}`. |
| `rex_api_list` | read | `rex api list` methods, each tagged with its policy class. |
| `rex_api_describe` | read | `rex api describe METHOD --json`. |
| `rex_api_call` | from `methods.ts` | `rex api call [-s SESSION] METHOD JSON`. Records created sessions and initial blocks as non-reapable, and drops a closed block or destroyed session from Ownership. |
| `rex_actions_list` | read | `rex actions --json`, or `rex -C CLIENT actions --json` for a client. |
| `rex_action_do` | see below | `rex do NAME --args JSON`. A client action (with `client`) needs `allowClientActions`. A block action needs a writable target session. Lua (`script`) needs `allowLua`. An init.lua action (`kind: "lua"` in `rex actions --json`) needs `allowLua` and a writable session, because its Lua can queue client actions. A name missing from the server's action list counts as a client action, because rex sends it to the only connected app. |

The server never passes `--focus=true`. It never uses client actions unless
config enables them.

## Closing what this server opened

Idle time never closes a block. A block closes when its program exits (Rex's
own rule, unless `keep_open`), when a waited `rex_run` finishes and
`keep_open` is not set, when `close_on_timeout` closes a timed-out waited run,
or when the creator closes it.

The janitor runs on an interval (`janitorIntervalMs`, disabled with `0`) and
subscribes to EventLog. `child_exited` on an owned reapable block records the
exit time and schedules a one-shot check after `reapGraceMs`. `block_closed`
and `session_destroyed` cancel timers and drop ownership records. `sweep`
reads `rex ls --json`, inspects each candidate live session with
`rex block ls -s SESSION --json`, and checks `process.last_exit` on owned
reapable terminal blocks. `planSweep` closes only owned `reapable: true`
terminal blocks that are not in flight, pass `policy.decide` with rule
`close-block`, report `last_exit !== null`, and have been exited for at least
`reapGraceMs`. It kills owned sessions with zero live blocks only after
`reapGraceMs` and only when `policy.decide` with rule `kill-session` allows
it. It never touches unowned sessions or blocks, `wispy-fjord` or other
protected labels, `keep_open` and legacy non-reapable blocks, running programs,
idle shells with `last_exit === null`, or non-terminal blocks. Concurrent
sweeps share one in-flight promise.

`rex-mcp cleanup [--dry-run]` runs the same sweep from the CLI and prints a
`SweepReport` as JSON. `--dry-run` reports planned actions without changing
Rex or Ownership. `rex_status` includes the last report as `last_sweep`.

`rex-mcp close` (the same binary as the server, with the argument `close`) is
how a program running inside a block closes that block. It reads `REX_SESSION`
and `REX_BLOCK` and takes no target argument. Before it talks to Rex it
refuses if a parent is `claude --remote-control` / `claude remote-control`, or
if it is under tmux session `claude-rc`. A set `TMUX` or `TMUX_PANE` whose
session cannot be read is refused as `protected-tmux-unverified`. After a
read-only `rex ls` it also refuses session label `wispy-fjord` (always, plus
any `protectedSessionLabels`), a session that is not on the server, and a
block that is neither in an owned session nor in the recorded block set. An
owned session's last block takes the session with it (`rex kill`). Any other
allowed block is `rex block close` only. An allowlisted session is never
killed.

A Claude Code `SessionEnd` hook is the documented way to run it. `Stop` fires
after every turn and would close a block the agent is still using.

## Processes

This server does not spawn `wl-copy` or `wl-paste`. Every `rex` child has a
`close` handler, which is what reaps it, so a child that exits does not stay a
zombie of rex-mcp. `exec` starts that child as its own process group. On
timeout the group gets SIGTERM and then SIGKILL, so a grandchild the CLI
forked cannot outlive the wait. `exec` can bound stdout with `maxStdoutBytes`
and keeps a UTF-8-safe tail with `sliceUtf8Tail`, which `captureAt` uses.

Orphaned `wl-copy --primary` processes are the Wayland primary-selection
helper. `wl-copy` forks itself into the background and serves the selection
until something replaces it; its parent is whatever asked to copy (the Rex
Linux client, a terminal clipboard hook, or a shell integration), not this
server. Closing a block goes through `rex block close`, which hangs the
terminal up. It does not scan the process table and it does not signal
processes in sessions this server does not own. A zombie whose parent is the
Rex server, rather than this Node process, is outside what rex-mcp can reap.

## Errors

`RexCli` parses JSON at the boundary. A non-zero exit becomes `RexError` with
the exit code and stderr. A tool handler returns that error as tool error text,
and the server keeps running. Nothing inside the core checks the same thing
twice.

## Test

`npm test` builds, runs the unit tests (`test/*.test.ts`, including
`test/lifecycle.test.ts` for lifecycle, janitor, sweep and CLI boundary
checks), then `test/integration.ts`. The unit tests need no Rex server. The
integration test starts `dist/stdio.js` with the SDK `Client` and
`StdioClientTransport`, creates `rex-mcp-test-<rand>`, runs every tool against
it, fills the main screen and checks overflow and return to main. It cleans
up both sessions. It checks `close_on_timeout` and that a closed
block leaves `rex_status.blocks`. It runs `rex-mcp cleanup --dry-run` and
checks a valid JSON report. It snapshots every session that exists before the
test (session IDs, labels, window and block IDs, labels) before and after, and
asserts the two match. It asserts that writes to a pre-existing session,
blocked methods, Lua and client actions are refused. It prints one `PASS` or
`FAIL` line per tool and exits non-zero on any failure.
