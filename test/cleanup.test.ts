import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLOSE_HELP,
  executeClose,
  isClaudeRcTmux,
  isClaudeRemoteControl,
  mainClose,
  preflightClose,
  type RexReadWrite,
} from "../src/close.ts";
import { loadConfig } from "../src/config.ts";
import type { BlockId, SessionId } from "../src/ids.ts";
import type { OwnershipSnapshot } from "../src/ownership.ts";
import { Ownership } from "../src/ownership.ts";
import { decide, effectiveProtectedLabels } from "../src/policy.ts";
import { RexCli } from "../src/rex.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const asSession = (id: string) => id as SessionId;
const asBlock = (id: string) => id as BlockId;

function ownedSnapshot(sessions: string[], blocks: { id: string; session: string }[] = []): OwnershipSnapshot {
  return {
    sessions: new Map(sessions.map((id) => [asSession(id), { id: asSession(id), createdAt: 1 }])),
    blocks: new Map(
      blocks.map((b) => [
        asBlock(b.id),
        { id: asBlock(b.id), session: asSession(b.session), reapable: false, createdAt: 1 },
      ]),
    ),
  };
}

const basePolicyConfig = {
  writeAllowlist: [] as string[],
  allowLua: false,
  allowClientActions: false,
  protectedSessionLabels: effectiveProtectedLabels([]),
};

test("protected labels always include wispy-fjord", () => {
  assert.deepEqual(effectiveProtectedLabels([]), ["wispy-fjord"]);
  assert.ok(effectiveProtectedLabels(["other"]).includes("wispy-fjord"));
  assert.ok(effectiveProtectedLabels(["other"]).includes("other"));
});

test("claude remote-control and claude-rc detection", () => {
  assert.equal(isClaudeRemoteControl("claude\0--remote-control\0"), true);
  assert.equal(isClaudeRemoteControl("/usr/bin/claude\0remote-control"), true);
  assert.equal(isClaudeRemoteControl("node\0/opt/claude-code\0--remote-control"), true);
  assert.equal(isClaudeRemoteControl("claude\0--print\0hello"), false);
  assert.equal(isClaudeRemoteControl("vim\0--remote-control"), false);
  assert.equal(isClaudeRcTmux("tmux\0new-session\0-s\0claude-rc"), true);
  assert.equal(isClaudeRcTmux("/usr/bin/tmux\0new\0--session-name\0claude-rc"), true);
  assert.equal(isClaudeRcTmux("tmux\0new-session\0-s\0work"), false);
});

test("preflightClose refuses protected contexts and unverified tmux", () => {
  const base = {
    sessionId: "session:owned",
    blockId: "block:mine",
    tmuxSession: undefined as string | null | undefined,
    ancestry: [] as string[],
  };
  const remote = preflightClose({
    ...base,
    ancestry: ["node\0dist/stdio.js\0close", "claude\0--remote-control"],
  });
  assert.equal(remote?.rule, "protected-remote-control");

  const tmux = preflightClose({ ...base, tmuxSession: "claude-rc" });
  assert.equal(tmux?.rule, "protected-tmux");

  const unverified = preflightClose({ ...base, tmuxSession: null });
  assert.equal(unverified?.rule, "protected-tmux-unverified");

  const outside = preflightClose({ ...base, sessionId: undefined, blockId: undefined });
  assert.equal(outside?.rule, "not-inside-rex");

  assert.equal(preflightClose({ ...base, tmuxSession: "work" }), undefined);
});

test("decide close-block refuses protected sessions and foreign blocks", () => {
  const owned = ownedSnapshot(["session:owned"], [{ id: "block:mine", session: "session:owned" }]);
  const config = { ...basePolicyConfig, writeAllowlist: ["session:allow"] };

  const allowedOwned = decide({
    rule: "close-block",
    sessions: [{ id: asSession("session:owned"), label: "work" }],
    block: asBlock("block:mine"),
    owned,
    config,
  });
  assert.equal(allowedOwned.allowed, true);

  const allowedRecorded = decide({
    rule: "close-block",
    sessions: [{ id: asSession("session:allow"), label: "daily" }],
    block: asBlock("block:mine"),
    owned: ownedSnapshot([], [{ id: "block:mine", session: "session:allow" }]),
    config,
  });
  assert.equal(allowedRecorded.allowed, true);

  const protectedNamed = decide({
    rule: "close-block",
    sessions: [{ id: asSession("session:fjord"), label: "wispy-fjord" }],
    block: asBlock("block:mine"),
    owned: ownedSnapshot(["session:fjord"], [{ id: "block:mine", session: "session:fjord" }]),
    config,
  });
  assert.equal(protectedNamed.allowed, false);
  if (!protectedNamed.allowed) assert.equal(protectedNamed.rule, "protected-session");

  const foreign = decide({
    rule: "close-block",
    sessions: [{ id: asSession("session:allow"), label: "daily" }],
    block: asBlock("block:mine"),
    owned,
    config,
  });
  assert.equal(foreign.allowed, false);
  if (!foreign.allowed) assert.equal(foreign.rule, "not-owned");
});

function tempOwnership(): { owned: Ownership; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-own-"));
  return { owned: new Ownership(join(dir, "owned.json")), dir };
}

test("ownership reads a legacy session array and records blocks", () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-own-"));
  const file = join(dir, "owned.json");
  writeFileSync(file, JSON.stringify(["session:legacy"]) + "\n");
  const owned = new Ownership(file);
  assert.deepEqual(owned.list(), [asSession("session:legacy")]);
  assert.deepEqual(owned.listBlocks(), []);
  owned.addBlock(asBlock("block:b1"), asSession("session:allow"));
  const again = new Ownership(file);
  assert.equal(again.hasBlock(asBlock("block:b1")), true);
  assert.equal(again.has(asSession("session:legacy")), true);
  assert.equal(existsSync(file), true, "the legacy file is left untouched");
  const snapshot = again.snapshot();
  assert.equal(snapshot.blocks.get(asBlock("block:b1"))?.reapable, false);
  again.prune(new Set([asSession("session:legacy"), asSession("session:allow")]));
  assert.equal(again.hasBlock(asBlock("block:b1")), true, "a block in a live allowlisted session stays recorded");
  again.prune(new Set([asSession("session:legacy")]));
  assert.equal(again.hasBlock(asBlock("block:b1")), false, "a block whose session is gone is dropped");
  assert.equal(again.has(asSession("session:legacy")), true);
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  method: string;
  args: string[];
}

function fakeRex(script: { sessions: { session_id: string; label: string }[]; blocks: { block_id: string }[] }): RexReadWrite & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async json<T>(args: readonly string[]): Promise<T> {
      calls.push({ method: "json", args: [...args] });
      if (args[0] === "ls") return { sessions: script.sessions } as T;
      if (args[0] === "block") return { blocks: script.blocks } as T;
      throw new Error(`unexpected json ${args.join(" ")}`);
    },
    async run(args: readonly string[]): Promise<string> {
      calls.push({ method: "run", args: [...args] });
      return "";
    },
  };
}

test("executeClose never calls rex for a protected process or outside a block", async () => {
  const { owned, dir } = tempOwnership();
  const rex = fakeRex({ sessions: [{ session_id: "session:owned", label: "work" }], blocks: [] });
  const remote = await executeClose({
    env: { REX_SESSION: "session:owned", REX_BLOCK: "block:mine" },
    rex,
    owned,
    protectedLabels: effectiveProtectedLabels([]),
    ancestry: ["claude\0--remote-control"],
    tmuxSession: undefined,
  });
  assert.equal(remote.closed, false);
  assert.equal(remote.rule, "protected-remote-control");
  assert.deepEqual(rex.calls, []);

  const outside = await executeClose({
    env: {},
    rex,
    owned,
    protectedLabels: effectiveProtectedLabels([]),
    ancestry: [],
  });
  assert.equal(outside.rule, "not-inside-rex");
  assert.deepEqual(rex.calls, []);
  rmSync(dir, { recursive: true, force: true });
});

test("executeClose closes only the current block, and kills an owned session only when it is the last block", async () => {
  const { owned, dir } = tempOwnership();
  owned.add(asSession("session:owned"));
  owned.addBlock(asBlock("block:mine"), asSession("session:owned"));
  const rex = fakeRex({
    sessions: [
      { session_id: "session:owned", label: "work" },
      { session_id: "session:fjord", label: "wispy-fjord" },
    ],
    blocks: [
      { block_id: "block:mine" },
      { block_id: "block:other" },
    ],
  });
  const closed = await executeClose({
    env: { REX_SESSION: "session:owned", REX_BLOCK: "block:mine" },
    rex,
    owned,
    protectedLabels: effectiveProtectedLabels([]),
    ancestry: [],
  });
  assert.equal(closed.closed, true);
  assert.equal(closed.session_killed, false);
  assert.deepEqual(
    rex.calls.filter((c) => c.method === "run").map((c) => c.args),
    [["block", "close", "-s", "session:owned", "block:mine"]],
  );
  assert.equal(owned.hasBlock(asBlock("block:mine")), false);
  assert.equal(owned.has(asSession("session:owned")), true);

  const alone = fakeRex({
    sessions: [{ session_id: "session:owned", label: "work" }],
    blocks: [{ block_id: "block:only" }],
  });
  owned.addBlock(asBlock("block:only"), asSession("session:owned"));
  const killed = await executeClose({
    env: { REX_SESSION: "session:owned", REX_BLOCK: "block:only" },
    rex: alone,
    owned,
    protectedLabels: effectiveProtectedLabels([]),
    ancestry: [],
  });
  assert.equal(killed.session_killed, true);
  assert.deepEqual(
    alone.calls.filter((c) => c.method === "run").map((c) => c.args),
    [["kill", "session:owned"]],
  );
  assert.equal(owned.has(asSession("session:owned")), false);

  const fjordRex = fakeRex({
    sessions: [{ session_id: "session:fjord", label: "Wispy-Fjord" }],
    blocks: [{ block_id: "block:nope" }],
  });
  owned.add(asSession("session:fjord"));
  const fjord = await executeClose({
    env: { REX_SESSION: "session:fjord", REX_BLOCK: "block:nope" },
    rex: fjordRex,
    owned,
    protectedLabels: effectiveProtectedLabels([]),
    ancestry: [],
  });
  assert.equal(fjord.rule, "protected-session");
  assert.deepEqual(fjordRex.calls.filter((c) => c.method === "run"), []);
  rmSync(dir, { recursive: true, force: true });
});

test("executeClose closes a recorded block in an allowlisted session without killing it", async () => {
  const { owned, dir } = tempOwnership();
  owned.addBlock(asBlock("block:ran"), asSession("session:user"));
  const rex = fakeRex({
    sessions: [{ session_id: "session:user", label: "daily" }],
    blocks: [{ block_id: "block:ran" }],
  });
  const result = await executeClose({
    env: { REX_SESSION: "session:user", REX_BLOCK: "block:ran" },
    rex,
    owned,
    protectedLabels: effectiveProtectedLabels([]),
    ancestry: [],
  });
  assert.equal(result.session_killed, false);
  assert.deepEqual(
    rex.calls.filter((c) => c.method === "run").map((c) => c.args),
    [["block", "close", "-s", "session:user", "block:ran"]],
  );
  rmSync(dir, { recursive: true, force: true });
});

test("loadConfig keeps extra protected labels and the state file override", () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-cfg-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ stateFile: join(dir, "state.json"), protectedSessionLabels: ["scratch"] }));
  const config = loadConfig({ ...process.env, REX_MCP_CONFIG: configPath });
  assert.equal(config.stateFile, join(dir, "state.json"));
  assert.ok(effectiveProtectedLabels(config.protectedSessionLabels).includes("scratch"));
  assert.ok(effectiveProtectedLabels(config.protectedSessionLabels).includes("wispy-fjord"));
  rmSync(dir, { recursive: true, force: true });
});

test("mainClose refuses when it is not inside a block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-cli-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ stateFile: join(dir, "owned.json") }));
  const env = { ...process.env, REX_MCP_CONFIG: configPath };
  delete env.REX_SESSION;
  delete env.REX_BLOCK;
  delete env.REX_WINDOW;
  delete env.TMUX;
  delete env.TMUX_PANE;
  const code = await mainClose(env);
  assert.equal(code, 2);
  rmSync(dir, { recursive: true, force: true });
});

test("the close subcommand is wired and help does not touch Rex", () => {
  const help = spawnSync(process.execPath, [join(ROOT, "dist/stdio.js"), "close", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /wispy-fjord/);
  assert.match(CLOSE_HELP, /claude-rc/);
  const cleanupHelp = spawnSync(process.execPath, [join(ROOT, "dist/stdio.js"), "cleanup", "--help"], { encoding: "utf8" });
  assert.equal(cleanupHelp.status, 0);
  assert.match(cleanupHelp.stdout, /--dry-run/);
  const unknown = spawnSync(process.execPath, [join(ROOT, "dist/stdio.js"), "sweep"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command/);
  const refused = spawnSync(process.execPath, [join(ROOT, "dist/stdio.js"), "close"], {
    encoding: "utf8",
    env: { ...process.env, REX_SESSION: "", REX_BLOCK: "", TMUX: "", TMUX_PANE: "" },
  });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /refused by rule (not-inside-rex|protected-)/);
});

test("a timed-out child is reaped with its process group", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-kill-"));
  const marker = join(dir, "pids");
  const script = join(dir, "trap.sh");
  writeFileSync(
    script,
    `#!/bin/sh
printf '%s\\n' $$ > '${marker}'
trap '' TERM
sleep 120 &
printf '%s\\n' $! >> '${marker}'
wait
`,
  );
  chmodSync(script, 0o755);
  const cli = new RexCli(script);
  const started = Date.now();
  const result = await cli.exec([], { timeoutMs: 200, sigkillAfterMs: 400 });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 5_000, "timeout did not escalate to SIGKILL");
  const pids = readFileSync(marker, "utf8").trim().split("\n");
  const deadline = Date.now() + 1_000;
  for (const pid of pids) {
    for (;;) {
      if (!existsSync(`/proc/${pid}`)) break;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = /\) (.+)/.exec(stat)?.[1]?.[0];
      if (state && state !== "Z") throw new Error(`pid ${pid} still running (${state})`);
      if (Date.now() > deadline) throw new Error(`pid ${pid} was not reaped (state ${state ?? "gone"})`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test("source never launches wl-copy", () => {
  for (const file of readdirSync(join(ROOT, "src"))) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(join(ROOT, "src", file), "utf8");
    assert.equal(text.includes("wl-copy"), false, file);
    assert.equal(text.includes("wl-paste"), false, file);
  }
});
