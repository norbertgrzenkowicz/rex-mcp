#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CLOSE_HELP, mainClose } from "./close.js";
import { loadConfig } from "./config.js";
import { EventLog } from "./events.js";
import { parseBlockId, parseSessionId } from "./ids.js";
import { Lifecycle, type CallerContext } from "./lifecycle.js";
import { Ownership } from "./ownership.js";
import { RexCli } from "./rex.js";
import { buildServer } from "./server.js";

const CLEANUP_HELP = `rex-mcp cleanup [--dry-run]

Close owned reapable blocks whose program exited at least reapGraceMs ago,
and kill owned sessions with no live blocks. --dry-run prints the plan report
without changing Rex or the ownership files. Prints a JSON SweepReport.
`;

const command = process.argv[2];
async function run(): Promise<void> {
  if (command === "close") {
    if (process.argv.includes("--help") || process.argv.includes("-h")) {
      console.log(CLOSE_HELP);
      return;
    }
    try {
      process.exitCode = await mainClose();
    } catch (err) {
      console.error(`rex-mcp close: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "cleanup") {
    if (process.argv.includes("--help") || process.argv.includes("-h")) {
      console.log(CLEANUP_HELP);
      return;
    }
    const dryRun = process.argv.includes("--dry-run");
    try {
      const config = loadConfig();
      for (const w of config.warnings) console.error(`rex-mcp: warning: ${w}`);
      const rex = new RexCli(config.rexPath, config.server);
      const owned = new Ownership(config.stateFile, { readOnly: dryRun });
      const lifecycle = new Lifecycle({ rex, owned, config });
      const report = await lifecycle.sweep({ dryRun });
      console.log(JSON.stringify(report));
    } catch (err) {
      console.error(`rex-mcp cleanup: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }
  if (command !== undefined) {
    console.error(
      `rex-mcp: unknown command ${JSON.stringify(command)}. Run with no arguments to start the MCP server, "close" to close this Rex block, or "cleanup" to sweep orphaned blocks and sessions.`,
    );
    process.exitCode = 2;
    return;
  }

  const config = loadConfig();
  for (const w of config.warnings) console.error(`rex-mcp: warning: ${w}`);
  const rex = new RexCli(config.rexPath, config.server);
  const events = new EventLog(rex);
  const owned = new Ownership(config.stateFile);
  const envSession = process.env.REX_SESSION;
  const envBlock = process.env.REX_BLOCK;
  const callerContext: CallerContext | undefined =
    envSession?.startsWith("session:") && envBlock?.startsWith("block:")
      ? { session: parseSessionId(envSession), block: parseBlockId(envBlock) }
      : undefined;
  const lifecycle = new Lifecycle({
    rex,
    owned,
    events,
    config,
    ...(callerContext ? { callerContext } : {}),
  });
  const core = { rex, config, owned, events, lifecycle };

  events.start();
  lifecycle.startJanitor();
  const transport = new StdioServerTransport();
  const shutdown = () => {
    lifecycle.stopJanitor();
    events.stop();
    process.exit(0);
  };
  transport.onclose = shutdown;
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await buildServer(core).connect(transport);
}

await run();
