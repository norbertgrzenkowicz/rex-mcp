# rex-mcp

TypeScript MCP server that lets AI assistants inspect and manage a Rex server via the `rex` CLI.

## Engineering & checks
- Run `npm run build` and `npm test` (`npm run test:unit` for fast offline tests) before finishing.
- Architecture and scope rules live in `DESIGN.md`; encode repeated mistakes as unit tests.
- Read any Rex session, but write/kill only sessions this server created or was explicitly granted.

## Config & git
- Keep local `rex-mcp.config.json`, `.state`, and scratch logs untracked; update `rex-mcp.config.example.json` for schema changes.
- Commit only files you changed directly to `main`.
