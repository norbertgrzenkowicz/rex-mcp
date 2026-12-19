# rex-mcp

TypeScript MCP server that lets AI assistants inspect and manage a Rex server via the `rex` CLI.

## Engineering & checks
- Keep Rex MCP small. Prefer existing Rex behavior and explicit tool calls over new settings or background services.
- Treat `task` as a placement label, not proof of ownership or completion. Never infer that a running pane is disposable from inactivity or a client disconnect.
- Run `npm run build` and `npm test` (`npm run test:unit` for fast offline tests) before finishing.
- Architecture and scope rules live in `DESIGN.md`.
- Read any Rex session, but write/kill only sessions this server created or was explicitly granted.

## Config
- Keep local `rex-mcp.config.json`, `.state`, and scratch logs untracked; update `rex-mcp.config.example.json` for schema changes.
