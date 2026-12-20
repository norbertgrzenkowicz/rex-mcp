import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../src/config.ts";
import type { EventListener, RexEvent } from "../src/events.ts";
import type { BlockId, SessionId } from "../src/ids.ts";
import {
  captureAt,
  Lifecycle,
  planSweep,
  rexRunArgs,
  type SweepBlockFact,
  type SweepSessionFact,
} from "../src/lifecycle.ts";
import { Ownership, type OwnershipSnapshot } from "../src/ownership.ts";
import { effectiveProtectedLabels } from "../src/policy.ts";
import { RexError, type ExecOptions, type ExecResult, type RexCli } from "../src/rex.ts";
import { tools, type Ctx, type Tool } from "../src/tools.ts";

const asSession = (id: string) => id as SessionId;
const asBlock = (id: string) => id as BlockId;

interface Call {
  method: "exec" | "run" | "json";
  args: string[];
  opts?: ExecOptions;
  stdin?: string;
}

interface FakeScript {
  exec?: (args: readonly string[], opts?: ExecOptions) => Partial<ExecResult> | Promise<Partial<ExecResult>>;
  run?: (args: readonly string[], opts?: ExecOptions) => string | Promise<string>;
  json?: (args: readonly string[], opts?: ExecOptions) => unknown | Promise<unknown>;
  view?: (args: readonly string[], opts?: ExecOptions) => unknown | Promise<unknown>;
}

const DEFAULT_VIEW = {
  session_id: "session:s",
  label: "work",
  windows: [
    {
      window_id: "window:w1",
      label: "main",
      layers: [
        {
          kind: "tiled",
          layout: { block_id: "block:anchor", rect: [0, 0, 1, 1] },
          blocks: [{ block_id: "block:anchor", label: "anchor" }],
        },
      ],
    },
  ],
};

class FakeRex {
  readonly calls: Call[] = [];
  constructor(private readonly script: FakeScript = {}) {}

  async exec(args: readonly string[], opts?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ method: "exec", args: [...args], ...(opts ? { opts } : {}) });
    const result = this.script.exec ? await this.script.exec(args, opts) : {};
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...result };
  }

  async run(args: readonly string[], opts?: ExecOptions): Promise<string> {
    this.calls.push({ method: "run", args: [...args], ...(opts ? { opts } : {}) });
    return this.script.run ? await this.script.run(args, opts) : "";
  }

  async json<T = unknown>(args: readonly string[], opts?: ExecOptions): Promise<T> {
    this.calls.push({ method: "json", args: [...args], ...(opts ? { opts } : {}) });
    if (args[0] === "api" && args.includes("session.view")) {
      return (this.script.view ? await this.script.view(args, opts) : DEFAULT_VIEW) as T;
    }
    if (this.script.json) return (await this.script.json(args, opts)) as T;
    if (args[0] === "ls") return { sessions: [] } as T;
    if (args[0] === "run") return { block_ids: ["block:b1"], window_id: "window:w1" } as T;
    if (args[0] === "block" && args[1] === "ls") return { blocks: [] } as T;
    if (args[0] === "actions") return { actions: [] } as T;
    return {} as T;
  }

  asRex(): RexCli {
    return this as unknown as RexCli;
  }
}

class FakeEvents {
  private readonly listeners = new Set<EventListener>();
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  emit(event: RexEvent): void {
    for (const listener of [...this.listeners]) listener(event, 0);
  }
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    maxPanesPerWindow: 8,
    writeAllowlist: [],
    unblockMethods: [],
    allowLua: false,
    allowClientActions: false,
    stateFile: join(tmpdir(), "rex-mcp-lifecycle-unused.json"),
    rexPath: "rex",
    protectedSessionLabels: [],
    janitorIntervalMs: 0,
    reapGraceMs: 30_000,
    warnings: [],
    ...overrides,
  };
}

function tempOwnership(t: { after(fn: () => void): void }): Ownership {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-lifecycle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new Ownership(join(dir, "owned.json"));
}

function makeLifecycle(
  owned: Ownership,
  script: FakeScript = {},
  opts: { events?: FakeEvents; config?: Partial<Config> } = {},
) {
  const rex = new FakeRex(script);
  const config = makeConfig(opts.config);
  const events = opts.events ?? new FakeEvents();
  const lifecycle = new Lifecycle({ rex: rex.asRex(), owned, events, config });
  return { rex, events, config, lifecycle };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met before timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function findTool(name: string): Tool {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} exists`);
  return tool;
}

async function callTool(name: string, args: Record<string, unknown>, ctx: Ctx): Promise<unknown> {
  return findTool(name).handler(args as never, ctx);
}

function makeCtx(
  owned: Ownership,
  rex: FakeRex,
  opts: { target?: Ctx["target"]; config?: Partial<Config>; events?: FakeEvents; lifecycle?: Lifecycle } = {},
): Ctx {
  const config = makeConfig(opts.config);
  const events = opts.events ?? new FakeEvents();
  const lifecycle = opts.lifecycle ?? new Lifecycle({ rex: rex.asRex(), owned, events, config });
  return {
    rex: rex.asRex(),
    config,
    owned,
    events: events as unknown as Ctx["events"],
    lifecycle,
    target: opts.target ?? { session: { id: asSession("session:s"), label: "work" } },
    authorize() {},
  };
}

function snap(
  sessions: { id: string; createdAt?: number }[] = [],
  blocks: { id: string; session: string; reapable?: boolean; createdAt?: number }[] = [],
): OwnershipSnapshot {
  return {
    sessions: new Map(
      sessions.map((s) => [asSession(s.id), { id: asSession(s.id), createdAt: s.createdAt ?? 1 }]),
    ),
    blocks: new Map(
      blocks.map((b) => [
        asBlock(b.id),
        {
          id: asBlock(b.id),
          session: asSession(b.session),
          reapable: b.reapable ?? false,
          createdAt: b.createdAt ?? 1,
        },
      ]),
    ),
  };
}

function liveSessionsMap(entries: [string, string][] = []): Map<SessionId, SweepSessionFact> {
  return new Map(entries.map(([id, label]) => [asSession(id), { id: asSession(id), label }]));
}

function liveBlocksMap(
  entries: [string, { id: string; exited: boolean; creatorName?: string }[]][] = [],
): Map<SessionId, Map<BlockId, SweepBlockFact>> {
  const result = new Map<SessionId, Map<BlockId, SweepBlockFact>>();
  for (const [sidRaw, blocks] of entries) {
    const sid = asSession(sidRaw);
    result.set(
      sid,
      new Map(
        blocks.map((b) => [
          asBlock(b.id),
          {
            id: asBlock(b.id),
            session: sid,
            ...(b.creatorName !== undefined ? { creatorName: b.creatorName } : {}),
            exited: b.exited,
          },
        ]),
      ),
    );
  }
  return result;
}

const planConfig = { protectedSessionLabels: effectiveProtectedLabels([]), reapGraceMs: 30_000 };

test("rexRunArgs builds create args without --wait and only adds --keep-open when asked", () => {
  const base = rexRunArgs({ session: "session:s", block: asBlock("block:a"), split: "left", command: ["make", "test"] });
  assert.deepEqual(base, ["run", "--json", "--focus=false", "-s", "session:s", "-b", "block:a", "--split=left", "--", "make", "test"]);
  assert.equal(base.includes("--wait"), false);
  assert.equal(base.includes("--keep-open"), false);

  const kept = rexRunArgs({
    session: "session:s",
    block: asBlock("block:a"),
    cwd: "/tmp",
    split: "right",
    ratio: 30,
    label: "job",
    keepOpen: true,
    command: ["sh", "-c", "echo hi"],
  });
  assert.deepEqual(kept, [
    "run", "--json", "--focus=false", "-s", "session:s",
    "-b", "block:a", "-c", "/tmp", "--split=right", "--ratio", "30", "--label", "job", "--keep-open",
    "--", "sh", "-c", "echo hi",
  ]);
  assert.equal(kept.includes("--wait"), false);
});

test("an unwaited run records ownership without waiting or closing", async (t) => {
  const owned = tempOwnership(t);
  let call = 0;
  const { rex, lifecycle } = makeLifecycle(owned, {
    json: () => ({ block_ids: [call++ === 0 ? "block:b1" : "block:b2"], window_id: "window:w1" }),
  });

  const background = await lifecycle.run(asSession("session:s"), {
    command: ["npm", "start"],
    label: "dev-server",
    anchorBlock: asBlock("block:anchor"),
  });
  assert.deepEqual(background, {
    session_id: "session:s",
    block_ids: ["block:b1"],
    window_id: "window:w1",
    window_label: "main",
    split: "right",
    anchor_block: asBlock("block:anchor"),
    closed: false,
  });
  assert.equal(owned.getBlock(asBlock("block:b1"))?.reapable, true);
  assert.equal(owned.getBlock(asBlock("block:b1"))?.role, "helper");
  assert.equal(owned.getBlock(asBlock("block:b1"))?.parentBlock, asBlock("block:anchor"));
  const create = rex.calls.find((c) => c.args[0] === "run")!;
  assert.equal(create.method, "json");
  assert.deepEqual(create.args.slice(0, 5), ["run", "--json", "--focus=false", "-s", "session:s"]);
  assert.equal(create.args.includes("--wait"), false);
  assert.equal(create.args.includes("--keep-open"), false);
  assert.equal(rex.calls.length, 2);

  const kept = await lifecycle.run(asSession("session:s"), {
    command: ["sleep", "99"],
    keepOpen: true,
    label: "sleeper",
    anchorBlock: asBlock("block:anchor"),
  });
  assert.equal(kept.closed, false);
  assert.equal(owned.getBlock(asBlock("block:b2"))?.reapable, false);
  const keptCreate = rex.calls.find((c) => c.args[0] === "run" && c.args.includes("--keep-open"))!;
  assert.ok(keptCreate);
  assert.equal(keptCreate.args.includes("--wait"), false);
  assert.equal(rex.calls.length, 4);
});

test("a waited run records reapable ownership before waiting, captures, and closes only the block", async (t) => {
  const owned = tempOwnership(t);
  let ownedDuringWait: boolean | undefined;
  let reapableDuringWait: boolean | undefined;
  const { rex, lifecycle } = makeLifecycle(owned, {
    json: () => ({ block_ids: ["block:b1"], window_id: "window:w1" }),
    async exec(args) {
      if (args[0] === "wait") {
        ownedDuringWait = owned.hasBlock(asBlock("block:b1"));
        reapableDuringWait = owned.getBlock(asBlock("block:b1"))?.reapable;
        return { code: 0, stdout: JSON.stringify({ exit_code: 4 }), stderr: "", timedOut: false };
      }
      if (args[0] === "capture") {
        return { code: 0, stdout: "AUTOCLOSE_MARKER\n", stderr: "", timedOut: false };
      }
      throw new Error(`unexpected exec ${args.join(" ")}`);
    },
    run(args) {
      if (args[0] === "block" && args[1] === "close") return "";
      throw new Error(`unexpected run ${args.join(" ")}`);
    },
  });

  const result = await lifecycle.run(asSession("session:s"), {
    command: ["sh", "-c", "echo AUTOCLOSE_MARKER; exit 4"],
    waitSeconds: 5,
    label: "autoclose",
    anchorBlock: asBlock("block:anchor"),
  });
  assert.equal(result.closed, true);
  assert.equal(result.output, "AUTOCLOSE_MARKER\n");
  assert.deepEqual(result.wait, { done: true, timed_out: false, exit_code: 4 });
  assert.equal(ownedDuringWait, true);
  assert.equal(reapableDuringWait, true);
  assert.equal(owned.hasBlock(asBlock("block:b1")), false);
  assert.deepEqual(
    rex.calls.map((c) => `${c.method}:${c.args[0]}`),
    ["json:api", "json:run", "exec:wait", "exec:capture", "run:block"],
  );
  const create = rex.calls[1]!;
  assert.ok(create.args.includes("--keep-open"));
  assert.equal(create.args.includes("--wait"), false);
  assert.deepEqual(rex.calls[4]!.args, ["block", "close", "-s", "session:s", "block:b1"]);
  assert.equal(
    rex.calls.some((c) => c.args[0] === "window" || (c.args[0] === "block" && c.args[1] === "ls")),
    false,
  );
});

test("a waited run with keepOpen records reapable false and does not close", async (t) => {
  const owned = tempOwnership(t);
  const { rex, lifecycle } = makeLifecycle(owned, {
    json: () => ({ block_ids: ["block:b1"], window_id: "window:w1" }),
    exec(args) {
      if (args[0] === "wait") {
        return { code: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "", timedOut: false };
      }
      if (args[0] === "capture") {
        return { code: 0, stdout: "partial\n", stderr: "", timedOut: false };
      }
      throw new Error(`unexpected exec ${args.join(" ")}`);
    },
    run(args) {
      throw new Error(`unexpected run ${args.join(" ")}`);
    },
  });

  const result = await lifecycle.run(asSession("session:s"), {
    command: ["make"],
    waitSeconds: 10,
    keepOpen: true,
    label: "keep",
    anchorBlock: asBlock("block:anchor"),
  });
  assert.equal(result.closed, false);
  assert.equal(result.output, "partial\n");
  assert.equal(owned.getBlock(asBlock("block:b1"))?.reapable, false);
  assert.equal(rex.calls.some((c) => c.args[0] === "block" && c.args[1] === "close"), false);
});

test("a waited run timeout leaves the block open by default and closes it with closeOnTimeout", async (t) => {
  for (const closeOnTimeout of [false, true]) {
    const ownedCase = tempOwnership(t);
    const { rex, lifecycle } = makeLifecycle(ownedCase, {
      json: () => ({ block_ids: ["block:hung"], window_id: "window:w1" }),
      exec(args) {
        if (args[0] === "wait") {
          return { code: null, stdout: "", stderr: "", timedOut: true };
        }
        if (args[0] === "capture") {
          return { code: 0, stdout: "partial\n", stderr: "", timedOut: false };
        }
        throw new Error(`unexpected exec ${args.join(" ")}`);
      },
      run(args) {
        if (args[0] === "block" && args[1] === "close") return "";
        throw new Error(`unexpected run ${args.join(" ")}`);
      },
    });

    const result = await lifecycle.run(asSession("session:s"), {
      command: ["sleep", "30"],
      waitSeconds: 1,
      closeOnTimeout: closeOnTimeout || undefined,
      label: "hung",
      anchorBlock: asBlock("block:anchor"),
    });
    assert.deepEqual(result.wait, { done: false, timed_out: true });
    if (closeOnTimeout) {
      assert.equal(result.closed, true);
      assert.equal(ownedCase.hasBlock(asBlock("block:hung")), false);
      assert.equal(rex.calls.some((c) => c.args[0] === "block" && c.args[1] === "close"), true);
    } else {
      assert.equal(result.closed, false);
      assert.equal(ownedCase.getBlock(asBlock("block:hung"))?.reapable, true);
      assert.equal(rex.calls.some((c) => c.args[0] === "block" && c.args[1] === "close"), false);
    }
  }
});

test("a waited run closes the block when capture fails and reports capture_error", async (t) => {
  const owned = tempOwnership(t);
  const { rex, lifecycle } = makeLifecycle(owned, {
    json: () => ({ block_ids: ["block:b1"], window_id: "window:w1" }),
    exec(args) {
      if (args[0] === "wait") {
        return { code: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "", timedOut: false };
      }
      if (args[0] === "capture") {
        return { code: 1, stdout: "", stderr: "capture failed", timedOut: false };
      }
      throw new Error(`unexpected exec ${args.join(" ")}`);
    },
    run(args) {
      if (args[0] === "block" && args[1] === "close") return "";
      throw new Error(`unexpected run ${args.join(" ")}`);
    },
  });

  const result = await lifecycle.run(asSession("session:s"), {
    command: ["true"],
    waitSeconds: 5,
    label: "capture-fail",
    anchorBlock: asBlock("block:anchor"),
  });
  assert.equal(result.closed, true);
  assert.equal(result.output, undefined);
  assert.match(result.capture_error ?? "", /capture failed/);
  assert.equal(owned.hasBlock(asBlock("block:b1")), false);
  assert.equal(rex.calls.some((c) => c.args[0] === "block" && c.args[1] === "close"), true);
});

test("a waited run closes the created block when waitExit throws and rethrows", async (t) => {
  const owned = tempOwnership(t);
  const { rex, lifecycle } = makeLifecycle(owned, {
    json: () => ({ block_ids: ["block:b1"], window_id: "window:w1" }),
    exec(args) {
      if (args[0] === "wait") {
        return { code: 1, stdout: "not json", stderr: "wait failed", timedOut: false };
      }
      throw new Error(`unexpected exec ${args.join(" ")}`);
    },
    run(args) {
      if (args[0] === "block" && args[1] === "close") return "";
      throw new Error(`unexpected run ${args.join(" ")}`);
    },
  });

  await assert.rejects(
    lifecycle.run(asSession("session:s"), {
      command: ["true"],
      waitSeconds: 5,
      label: "throws",
      anchorBlock: asBlock("block:anchor"),
    }),
    RexError,
  );
  assert.equal(owned.hasBlock(asBlock("block:b1")), false);
  assert.equal(rex.calls.some((c) => c.args[0] === "block" && c.args[1] === "close"), true);

  const keptOwned = tempOwnership(t);
  const kept = makeLifecycle(keptOwned, {
    json: () => ({ block_ids: ["block:b1"], window_id: "window:w1" }),
    exec: () => ({ code: 1, stdout: "not json", stderr: "wait failed", timedOut: false }),
    run(args) {
      throw new Error(`unexpected run ${args.join(" ")}`);
    },
  });
  await assert.rejects(
    kept.lifecycle.run(asSession("session:s"), {
      command: ["true"],
      waitSeconds: 5,
      keepOpen: true,
      label: "throws-keep",
      anchorBlock: asBlock("block:anchor"),
    }),
    RexError,
  );
  assert.equal(keptOwned.hasBlock(asBlock("block:b1")), true);
  assert.equal(kept.rex.calls.some((c) => c.args[0] === "block" && c.args[1] === "close"), false);
});

test("a waited run closes every created block even when an earlier close fails", async (t) => {
  const owned = tempOwnership(t);
  const { rex, lifecycle } = makeLifecycle(owned, {
    json: () => ({ block_ids: ["block:a", "block:b"], window_id: "window:w1" }),
    exec(args) {
      if (args[0] === "wait") {
        return { code: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "", timedOut: false };
      }
      if (args[0] === "capture") {
        return { code: 0, stdout: "ok\n", stderr: "", timedOut: false };
      }
      throw new Error(`unexpected exec ${args.join(" ")}`);
    },
    run(args) {
      if (args[0] === "block" && args[1] === "close") {
        if (args[4] === "block:a") throw new Error("close a failed");
        return "";
      }
      throw new Error(`unexpected run ${args.join(" ")}`);
    },
  });

  const result = await lifecycle.run(asSession("session:s"), {
    command: ["true"],
    waitSeconds: 5,
    label: "multi-close",
    anchorBlock: asBlock("block:anchor"),
  });
  assert.equal(result.closed, false);
  assert.match(result.close_error ?? "", /close a failed/);
  const closes = rex.calls.filter((c) => c.args[0] === "block" && c.args[1] === "close").map((c) => c.args[4]);
  assert.deepEqual(closes, ["block:a", "block:b"]);
  assert.equal(owned.hasBlock(asBlock("block:a")), true);
  assert.equal(owned.hasBlock(asBlock("block:b")), false);
});

test("waitExit parses exit_code JSON before timeout and tolerates non-JSON stdout", async (t) => {
  const owned = tempOwnership(t);
  const results: Partial<ExecResult>[] = [
    { code: null, stdout: JSON.stringify({ exit_code: 7 }), stderr: "", timedOut: true },
    { code: null, stdout: "", stderr: "", timedOut: true },
    { code: 1, stdout: "", stderr: "rex wait timed out", timedOut: false },
    { code: 0, stdout: "not json at all", stderr: "", timedOut: false },
    { code: 1, stdout: "still not json", stderr: "boom", timedOut: false },
  ];
  let index = 0;
  const { rex, lifecycle } = makeLifecycle(owned, {
    exec: () => results[index++]!,
  });

  assert.deepEqual(await lifecycle.waitExit(asSession("session:s"), asBlock("block:b"), 1), {
    done: true,
    timed_out: false,
    exit_code: 7,
  });
  assert.equal(rex.calls[0]!.opts?.timeoutMs, 16_000);
  assert.deepEqual(await lifecycle.waitExit(asSession("session:s"), asBlock("block:b"), 1), {
    done: false,
    timed_out: true,
  });
  assert.deepEqual(await lifecycle.waitExit(asSession("session:s"), asBlock("block:b"), 1), {
    done: false,
    timed_out: true,
  });
  assert.deepEqual(await lifecycle.waitExit(asSession("session:s"), asBlock("block:b"), 1), {
    done: true,
    timed_out: false,
  });
  await assert.rejects(
    lifecycle.waitExit(asSession("session:s"), asBlock("block:b"), 1),
    RexError,
  );
});

test("captureAt bounds stdout and reports front truncation", async () => {
  const calls: ExecOptions[] = [];
  const rexCli = new FakeRex({
    exec(args, opts) {
      calls.push(opts ?? {});
      if (args.includes("--unwrap")) return { code: 0, stdout: "a\nb\nc\n", stderr: "", timedOut: false };
      if (calls.length === 2) {
        return { code: 0, stdout: "abcdef", stderr: "", timedOut: false, stdoutTruncated: true, stdoutDroppedBytes: 5 };
      }
      return { code: 1, stdout: "", stderr: "failed", timedOut: false };
    },
  });

  const tailed = await captureAt(rexCli, asSession("session:s"), asBlock("block:b"), {
    unwrap: true,
    tail_lines: 2,
    max_bytes: 10,
  });
  assert.equal(tailed, "b\nc");
  assert.equal(calls[0]!.maxStdoutBytes, 2_000_000);

  const bounded = await captureAt(rexCli, asSession("session:s"), undefined, { max_bytes: 10 });
  assert.equal(bounded, "[rex-mcp: truncated 5 bytes from the front]\nabcdef");
  assert.equal(calls[1]!.maxStdoutBytes, 10);

  await assert.rejects(
    captureAt(rexCli, asSession("session:s"), undefined, { max_bytes: 10 }),
    RexError,
  );
});

test("waitMatch wakes on block_activity without waiting the full backoff", async (t) => {
  const owned = tempOwnership(t);
  const events = new FakeEvents();
  let captures = 0;
  let firstCaptureAt = 0;
  let secondCaptureAt = 0;
  const { lifecycle } = makeLifecycle(
    owned,
    {
      exec(args) {
        assert.equal(args[0], "capture");
        captures++;
        if (captures === 1) {
          firstCaptureAt = Date.now();
          setTimeout(
            () =>
              events.emit({
                kind: "block_activity",
                session: asSession("session:s"),
                block: asBlock("block:b"),
                name: "process_changed",
              }),
            20,
          );
          return { code: 0, stdout: "no marker yet", stderr: "", timedOut: false };
        }
        secondCaptureAt = Date.now();
        return { code: 0, stdout: "FOUND", stderr: "", timedOut: false };
      },
    },
    { events },
  );

  const result = await lifecycle.waitMatch(asSession("session:s"), asBlock("block:b"), /FOUND/, 2);
  assert.deepEqual(result, { done: true, timed_out: false, match: "FOUND" });
  assert.ok(
    secondCaptureAt - firstCaptureAt < 180,
    `woke in ${secondCaptureAt - firstCaptureAt}ms instead of 200ms`,
  );
});

test("waitMatch exits early on child_exited, block_closed, session_destroyed, and not_found", async (t) => {
  const owned = tempOwnership(t);

  const runWithEvent = async (event: RexEvent, timeoutMs = 1_000) => {
    const events = new FakeEvents();
    let captures = 0;
    const { lifecycle } = makeLifecycle(
      owned,
      {
        exec(args) {
          assert.equal(args[0], "capture");
          captures++;
          if (captures === 1) {
            setTimeout(() => events.emit(event), 10);
          }
          return { code: 0, stdout: "still nothing", stderr: "", timedOut: false };
        },
      },
      { events },
    );
    const started = Date.now();
    const result = await lifecycle.waitMatch(asSession("session:s"), asBlock("block:b"), /never/, 2);
    assert.ok(Date.now() - started < timeoutMs, "wait did not wake early");
    return result;
  };

  assert.deepEqual(
    await runWithEvent({
      kind: "child_exited",
      session: asSession("session:s"),
      block: asBlock("block:b"),
      exitCode: 9,
    }),
    { done: false, timed_out: false, exit_code: 9 },
  );
  assert.deepEqual(
    await runWithEvent({
      kind: "block_closed",
      session: asSession("session:s"),
      block: asBlock("block:b"),
    }),
    { done: false, timed_out: false, closed: true },
  );
  assert.deepEqual(
    await runWithEvent({
      kind: "session_destroyed",
      session: asSession("session:s"),
    }),
    { done: false, timed_out: false, closed: true },
  );

  const missing = makeLifecycle(owned, {
    exec: () => ({ code: 1, stdout: "", stderr: "session_not_found", timedOut: false }),
  });
  assert.deepEqual(
    await missing.lifecycle.waitMatch(asSession("session:s"), asBlock("block:b"), /never/, 1),
    { done: false, timed_out: false, closed: true },
  );
});

test("waitMatch caps each capture timeout at min(5000ms, remaining)", async (t) => {
  const owned = tempOwnership(t);

  const longTimeouts: (number | undefined)[] = [];
  const long = makeLifecycle(owned, {
    exec(args, opts) {
      assert.equal(args[0], "capture");
      longTimeouts.push(opts?.timeoutMs);
      return { code: 0, stdout: "idle", stderr: "", timedOut: false };
    },
  });
  const matched = await long.lifecycle.waitMatch(asSession("session:s"), asBlock("block:b"), /idle/, 10);
  assert.deepEqual(matched, { done: true, timed_out: false, match: "idle" });
  assert.deepEqual(longTimeouts, [5_000]);

  const shortTimeouts: (number | undefined)[] = [];
  const short = makeLifecycle(owned, {
    exec(args, opts) {
      assert.equal(args[0], "capture");
      shortTimeouts.push(opts?.timeoutMs);
      return { code: 0, stdout: "idle", stderr: "", timedOut: false };
    },
  });
  const timedOut = await short.lifecycle.waitMatch(asSession("session:s"), asBlock("block:b"), /never/, 0.05);
  assert.equal(timedOut.timed_out, true);
  assert.equal(shortTimeouts[0], 500);
});

test("waitMatch backs off from 200ms toward 1500ms while idle", async (t) => {
  const owned = tempOwnership(t);
  const times: number[] = [];
  const { lifecycle } = makeLifecycle(owned, {
    exec(args) {
      assert.equal(args[0], "capture");
      times.push(Date.now());
      return { code: 0, stdout: "same idle text", stderr: "", timedOut: false };
    },
  });

  const started = Date.now();
  const result = await lifecycle.waitMatch(asSession("session:s"), asBlock("block:b"), /never/, 0.85);
  assert.equal(result.timed_out, true);
  assert.ok(times.length >= 3, `expected at least 3 captures, got ${times.length}`);
  const gaps = times.slice(1).map((time, i) => time - times[i]!);
  assert.ok(gaps[0]! >= 160, `first gap was ${gaps[0]}ms`);
  assert.ok(gaps[1]! >= 320, `second gap was ${gaps[1]}ms`);
  assert.ok(Date.now() - started >= 550, "idle captures did not back off");
});

test("closeBlock and killSession are idempotent on not_found and drop ownership", async (t) => {
  const owned = tempOwnership(t);
  owned.add(asSession("session:s"));
  owned.addBlock(asBlock("block:b"), asSession("session:s"), { reapable: true });
  const gone = makeLifecycle(owned, {
    run(args) {
      if (args[0] === "block") throw new RexError(args, 1, "not_found: block", "");
      if (args[0] === "kill") throw new RexError(args, 1, "session_not_found", "");
      return "";
    },
  });

  assert.deepEqual(await gone.lifecycle.closeBlock(asSession("session:s"), asBlock("block:b")), {
    closed: true,
    already_gone: true,
  });
  assert.equal(owned.hasBlock(asBlock("block:b")), false);
  assert.deepEqual(await gone.lifecycle.killSession(asSession("session:s")), {
    killed: true,
    already_gone: true,
  });
  assert.equal(owned.has(asSession("session:s")), false);

  owned.add(asSession("session:s"));
  owned.addBlock(asBlock("block:c"), asSession("session:s"), { reapable: true });
  const ok = makeLifecycle(owned, { run: () => "" });
  assert.deepEqual(await ok.lifecycle.closeBlock(asSession("session:s"), asBlock("block:c")), {
    closed: true,
  });
  assert.equal(owned.hasBlock(asBlock("block:c")), false);
  assert.deepEqual(await ok.lifecycle.killSession(asSession("session:s")), { killed: true });
  assert.equal(owned.has(asSession("session:s")), false);
});

test("planSweep never touches unowned sessions or blocks", () => {
  const plan = planSweep({
    owned: snap(),
    liveSessions: liveSessionsMap([
      ["session:foreign", "work"],
      ["session:empty", "empty"],
    ]),
    liveBlocksBySession: liveBlocksMap([["session:foreign", [{ id: "block:f", exited: true }]]]),
    exitedSince: new Map([[asBlock("block:f"), 0]]),
    inFlight: new Set(),
    config: planConfig,
    now: 1_000_000,
  });
  assert.deepEqual(plan.closeBlocks, []);
  assert.deepEqual(plan.killSessions, []);
  assert.deepEqual(plan.pruneSessions, []);
  assert.deepEqual(plan.pruneBlocks, []);
  assert.deepEqual(plan.skipped, []);
});

test("planSweep refuses protected labels even when owned", () => {
  const now = 1_000_000;
  const owned = snap(
    [
      { id: "session:fjord", createdAt: 0 },
      { id: "session:scratch", createdAt: 0 },
      { id: "session:empty-protected", createdAt: 0 },
    ],
    [
      { id: "block:fj", session: "session:fjord", reapable: true, createdAt: 0 },
      { id: "block:scr", session: "session:scratch", reapable: true, createdAt: 0 },
    ],
  );
  const plan = planSweep({
    owned,
    liveSessions: liveSessionsMap([
      ["session:fjord", "Wispy-Fjord"],
      ["session:scratch", "scratch"],
      ["session:empty-protected", "wispy-fjord"],
    ]),
    liveBlocksBySession: liveBlocksMap([
      ["session:fjord", [{ id: "block:fj", exited: true }]],
      ["session:scratch", [{ id: "block:scr", exited: true }]],
      ["session:empty-protected", []],
    ]),
    exitedSince: new Map([
      [asBlock("block:fj"), 0],
      [asBlock("block:scr"), 0],
    ]),
    inFlight: new Set(),
    config: { protectedSessionLabels: effectiveProtectedLabels(["scratch"]), reapGraceMs: 30_000 },
    now,
  });
  assert.deepEqual(plan.closeBlocks, []);
  assert.deepEqual(plan.killSessions, []);
  assert.deepEqual(plan.skipped, [
    { id: "block:fj", reason: "protected" },
    { id: "block:scr", reason: "protected" },
    { id: "session:empty-protected", reason: "protected" },
  ]);
});

test("planSweep skips not-reapable, in-flight, running, and missing-fact blocks", () => {
  const now = 1_000_000;
  const owned = snap(
    [{ id: "session:s", createdAt: 0 }, { id: "session:nofact", createdAt: 0 }],
    [
      { id: "block:keep", session: "session:s", reapable: false, createdAt: 0 },
      { id: "block:flight", session: "session:s", reapable: true, createdAt: 0 },
      { id: "block:run", session: "session:s", reapable: true, createdAt: 0 },
      { id: "block:missing", session: "session:nofact", reapable: true, createdAt: 0 },
    ],
  );
  const plan = planSweep({
    owned,
    liveSessions: liveSessionsMap([
      ["session:s", "work"],
      ["session:nofact", "work"],
    ]),
    liveBlocksBySession: liveBlocksMap([
      [
        "session:s",
        [
          { id: "block:keep", exited: true },
          { id: "block:flight", exited: true },
          { id: "block:run", exited: false },
        ],
      ],
    ]),
    exitedSince: new Map([
      [asBlock("block:keep"), 0],
      [asBlock("block:flight"), 0],
      [asBlock("block:run"), 0],
    ]),
    inFlight: new Set([asBlock("block:flight")]),
    config: planConfig,
    now,
  });
  assert.deepEqual(plan.closeBlocks, []);
  assert.deepEqual(plan.skipped, [
    { id: "block:keep", reason: "not-reapable" },
    { id: "block:flight", reason: "in-flight" },
    { id: "block:run", reason: "running" },
    { id: "block:missing", reason: "running" },
  ]);
});

test("planSweep respects reapGraceMs before closing an exited block", () => {
  const owned = snap(
    [{ id: "session:s", createdAt: 0 }],
    [{ id: "block:b", session: "session:s", reapable: true, createdAt: 0 }],
  );
  const base = {
    owned,
    liveSessions: liveSessionsMap([["session:s", "work"]]),
    liveBlocksBySession: liveBlocksMap([["session:s", [{ id: "block:b", exited: true }]]]),
    exitedSince: new Map([[asBlock("block:b"), 100_000]]),
    inFlight: new Set<BlockId>(),
    config: planConfig,
  };
  const underGrace = planSweep({ ...base, now: 100_000 + 29_999 });
  assert.deepEqual(underGrace.closeBlocks, []);
  assert.deepEqual(underGrace.skipped, [{ id: "block:b", reason: "grace" }]);

  const atGrace = planSweep({ ...base, now: 100_000 + 30_000 });
  assert.deepEqual(atGrace.closeBlocks, [{ session: asSession("session:s"), block: asBlock("block:b") }]);
});

test("planSweep kills owned empty sessions only after reapGraceMs and never protected ones", () => {
  const now = 1_000_000;
  const owned = snap(
    [
      { id: "session:old", createdAt: 0 },
      { id: "session:fresh", createdAt: now - 1_000 },
      { id: "session:busy", createdAt: 0 },
      { id: "session:prot", createdAt: 0 },
    ],
    [{ id: "block:busy", session: "session:busy", reapable: false, createdAt: 0 }],
  );
  const plan = planSweep({
    owned,
    liveSessions: liveSessionsMap([
      ["session:old", "old"],
      ["session:fresh", "fresh"],
      ["session:busy", "busy"],
      ["session:prot", "scratch"],
    ]),
    liveBlocksBySession: liveBlocksMap([
      ["session:old", []],
      ["session:fresh", []],
      ["session:busy", [{ id: "block:busy", exited: false }]],
      ["session:prot", []],
    ]),
    exitedSince: new Map(),
    inFlight: new Set(),
    config: { protectedSessionLabels: effectiveProtectedLabels(["scratch"]), reapGraceMs: 30_000 },
    now,
  });
  assert.deepEqual(plan.killSessions, [asSession("session:old")]);
  assert.deepEqual(plan.skipped, [
    { id: "block:busy", reason: "not-reapable" },
    { id: "session:fresh", reason: "grace" },
    { id: "session:prot", reason: "protected" },
  ]);
});

test("sweep closes a reapable exited block after grace and skips protected, running, and non-terminal blocks", async (t) => {
  const owned = tempOwnership(t);
  const now = 1_000_000_000;
  const grace = 30_000;
  owned.add(asSession("session:s"), now - 100_000);
  owned.addBlock(asBlock("block:term"), asSession("session:s"), { reapable: true, createdAt: now - 100_000 });
  owned.addBlock(asBlock("block:keep"), asSession("session:s"), { reapable: false, createdAt: now - 100_000 });
  owned.addBlock(asBlock("block:running"), asSession("session:s"), { reapable: true, createdAt: now - 100_000 });
  owned.addBlock(asBlock("block:nonterm"), asSession("session:s"), { reapable: true, createdAt: now - 100_000 });
  owned.add(asSession("session:fjord"), now - 100_000);
  owned.addBlock(asBlock("block:fjord"), asSession("session:fjord"), { reapable: true, createdAt: now - 100_000 });

  const processCalls: string[] = [];
  const mutating: string[] = [];
  const { lifecycle } = makeLifecycle(
    owned,
    {
      json(args) {
        if (args[0] === "ls") {
          return {
            sessions: [
              { session_id: "session:s", label: "work" },
              { session_id: "session:fjord", label: "wispy-fjord" },
              { session_id: "session:foreign", label: "foreign" },
            ],
          };
        }
        if (args[0] === "block" && args[1] === "ls") {
          const sid = args[args.indexOf("-s") + 1];
          if (sid === "session:s") {
            return {
              blocks: [
                { block_id: "block:term", creator_name: "com.superlogical.terminal" },
                { block_id: "block:keep", creator_name: "com.superlogical.terminal" },
                { block_id: "block:running", creator_name: "com.superlogical.terminal" },
                { block_id: "block:nonterm", creator_name: "com.other" },
                { block_id: "block:unowned", creator_name: "com.superlogical.terminal" },
              ],
            };
          }
          if (sid === "session:fjord") {
            return { blocks: [{ block_id: "block:fjord", creator_name: "com.superlogical.terminal" }] };
          }
          throw new Error(`unexpected block ls for ${sid}`);
        }
        if (args[0] === "block" && args[1] === "call") {
          const bid = args[args.indexOf("-b") + 1]!;
          processCalls.push(bid);
          if (bid === "block:term" || bid === "block:fjord") return { last_exit: 0 };
          return { last_exit: null };
        }
        throw new Error(`unexpected json ${args.join(" ")}`);
      },
      run(args) {
        mutating.push(args.join(" "));
        return "";
      },
    },
    { config: { reapGraceMs: grace } },
  );

  const first = await lifecycle.sweep({ now });
  assert.deepEqual(first.closedBlocks, []);
  assert.deepEqual(mutating, []);
  assert.deepEqual([...processCalls].sort(), ["block:fjord", "block:running", "block:term"]);
  assert.ok(first.skipped.some((s) => s.id === "block:term" && s.reason === "grace"));
  assert.ok(first.skipped.some((s) => s.id === "block:keep" && s.reason === "not-reapable"));
  assert.ok(first.skipped.some((s) => s.id === "block:running" && s.reason === "running"));
  assert.ok(first.skipped.some((s) => s.id === "block:nonterm" && s.reason === "running"));
  assert.ok(first.skipped.some((s) => s.id === "block:fjord" && s.reason === "protected"));
  assert.equal(first.skipped.some((s) => s.id === "block:unowned"), false);
  assert.equal(owned.hasBlock(asBlock("block:term")), true);

  const second = await lifecycle.sweep({ now: now + grace });
  assert.deepEqual(second.closedBlocks, [asBlock("block:term")]);
  assert.deepEqual(mutating, ["block close -s session:s block:term"]);
  assert.equal(owned.hasBlock(asBlock("block:term")), false);
  assert.equal(owned.hasBlock(asBlock("block:keep")), true);
  assert.equal(owned.hasBlock(asBlock("block:fjord")), true);
  assert.equal(lifecycle.lastSweep, second);
});

test("sweep kills an owned empty session only after reapGraceMs and never a protected one", async (t) => {
  const owned = tempOwnership(t);
  const now = 2_000_000;
  const grace = 5_000;
  owned.add(asSession("session:old"), now - 10_000);
  owned.add(asSession("session:fresh"), now - 1_000);
  owned.add(asSession("session:fjord"), now - 10_000);
  const killed: string[] = [];
  const { lifecycle } = makeLifecycle(
    owned,
    {
      json(args) {
        if (args[0] === "ls") {
          return {
            sessions: [
              { session_id: "session:old", label: "old" },
              { session_id: "session:fresh", label: "fresh" },
              { session_id: "session:fjord", label: "wispy-fjord" },
            ],
          };
        }
        if (args[0] === "block" && args[1] === "ls") return { blocks: [] };
        throw new Error(`unexpected json ${args.join(" ")}`);
      },
      run(args) {
        if (args[0] === "kill") {
          killed.push(args[1]!);
          return "";
        }
        throw new Error(`unexpected run ${args.join(" ")}`);
      },
    },
    { config: { reapGraceMs: grace } },
  );

  const first = await lifecycle.sweep({ now });
  assert.deepEqual(first.killedSessions, []);
  assert.deepEqual(killed, []);
  assert.ok(first.skipped.some((s) => s.id === "session:old" && s.reason === "grace"));
  assert.ok(first.skipped.some((s) => s.id === "session:fresh" && s.reason === "grace"));
  assert.ok(first.skipped.some((s) => s.id === "session:fjord" && s.reason === "protected"));

  const stillGrace = await lifecycle.sweep({ now: now + grace - 2_000 });
  assert.deepEqual(stillGrace.killedSessions, []);
  assert.equal(owned.has(asSession("session:old")), true);

  const later = await lifecycle.sweep({ now: now + grace });
  assert.deepEqual(later.killedSessions.slice().sort(), [asSession("session:fresh"), asSession("session:old")]);
  assert.deepEqual(killed.slice().sort(), ["session:fresh", "session:old"]);
  assert.equal(owned.has(asSession("session:old")), false);
  assert.equal(owned.has(asSession("session:fresh")), false);
  assert.equal(owned.has(asSession("session:fjord")), true);
});

test("sweep dryRun reports planned actions without mutating Rex or Ownership", async (t) => {
  const owned = tempOwnership(t);
  const now = 5_000_000;
  owned.add(asSession("session:s"), now - 10_000);
  owned.addBlock(asBlock("block:b"), asSession("session:s"), { reapable: true, createdAt: now - 10_000 });
  owned.add(asSession("session:dead"), now - 10_000);
  owned.addBlock(asBlock("block:dead"), asSession("session:dead"), { reapable: true, createdAt: now - 10_000 });
  const { rex, lifecycle } = makeLifecycle(
    owned,
    {
      json(args) {
        if (args[0] === "ls") return { sessions: [{ session_id: "session:s", label: "work" }] };
        if (args[0] === "block" && args[1] === "ls") {
          if (args[args.indexOf("-s") + 1] === "session:s") {
            return { blocks: [{ block_id: "block:b", creator_name: "com.superlogical.terminal" }] };
          }
          throw new Error(`unexpected session ${args.join(" ")}`);
        }
        if (args[0] === "block" && args[1] === "call") return { last_exit: 0 };
        throw new Error(`unexpected json ${args.join(" ")}`);
      },
      run(args) {
        throw new Error(`dry run mutated rex: ${args.join(" ")}`);
      },
    },
    { config: { reapGraceMs: 1_000 } },
  );

  const first = await lifecycle.sweep({ dryRun: true, now });
  assert.equal(first.dryRun, true);
  assert.deepEqual(first.closedBlocks, []);
  assert.equal(first.prunedSessions, 1);
  assert.equal(first.prunedBlocks, 1);

  const second = await lifecycle.sweep({ dryRun: true, now: now + 1_000 });
  assert.equal(second.dryRun, true);
  assert.deepEqual(second.closedBlocks, [asBlock("block:b")]);
  assert.equal(second.prunedSessions, 1);
  assert.equal(second.prunedBlocks, 1);
  assert.equal(rex.calls.some((c) => c.method === "run"), false);
  assert.equal(owned.has(asSession("session:dead")), true);
  assert.equal(owned.hasBlock(asBlock("block:dead")), true);
  assert.equal(owned.hasBlock(asBlock("block:b")), true);
});

test("startJanitor reaps an exited reapable block after grace and forgets closed blocks", async (t) => {
  const owned = tempOwnership(t);
  const events = new FakeEvents();
  const grace = 30;
  owned.add(asSession("session:s"));
  owned.addBlock(asBlock("block:b"), asSession("session:s"), { reapable: true });
  owned.addBlock(asBlock("block:other"), asSession("session:s"), { reapable: true });
  const closed: string[] = [];
  const { lifecycle } = makeLifecycle(
    owned,
    {
      json(args) {
        if (args[0] === "ls") return { sessions: [{ session_id: "session:s", label: "work" }] };
        if (args[0] === "block" && args[1] === "call") return { last_exit: 0 };
        throw new Error(`unexpected json ${args.join(" ")}`);
      },
      run(args) {
        if (args[0] === "block" && args[1] === "close") {
          closed.push(args.join(" "));
          return "";
        }
        throw new Error(`unexpected run ${args.join(" ")}`);
      },
    },
    { events, config: { reapGraceMs: grace } },
  );
  lifecycle.startJanitor();
  t.after(() => lifecycle.stopJanitor());

  events.emit({
    kind: "block_closed",
    session: asSession("session:s"),
    block: asBlock("block:other"),
  });
  assert.equal(owned.hasBlock(asBlock("block:other")), false);

  events.emit({
    kind: "child_exited",
    session: asSession("session:s"),
    block: asBlock("block:b"),
    exitCode: 0,
  });
  await waitFor(() => closed.length === 1, 1_000);
  assert.deepEqual(closed, ["block close -s session:s block:b"]);
  assert.equal(owned.hasBlock(asBlock("block:b")), false);
});

test("rex_send_keys puts -- before keys so flag-like keys cannot override scope", async (t) => {
  const owned = tempOwnership(t);
  const rex = new FakeRex();
  const ctx = makeCtx(owned, rex, {
    target: { session: { id: asSession("session:s"), label: "work" }, block: asBlock("block:b") },
  });
  const result = await callTool("rex_send_keys", { keys: ["-s", "session:victim"] }, ctx);
  assert.deepEqual(result, { sent: true });
  assert.equal(rex.calls.length, 1);
  assert.deepEqual(rex.calls[0]!.args, [
    "send-key", "-s", "session:s", "-b", "block:b", "--", "-s", "session:victim",
  ]);
});

test("rex_session_create rejects a leading-dash label and records initial blocks as non-reapable", async (t) => {
  const owned = tempOwnership(t);
  const rejecting = new FakeRex();
  await assert.rejects(
    callTool("rex_session_create", { label: "-s" }, makeCtx(owned, rejecting)),
    /input:/,
  );
  assert.equal(rejecting.calls.length, 0);

  const rex = new FakeRex({
    json: (args) => args[0] === "ls" ? { sessions: [] } : ({
      session_id: "session:new",
      initial_windows: [{ window_id: "window:w", block_ids: ["block:init"] }],
    }),
  });
  const created = (await callTool(
    "rex_session_create",
    { label: "work" },
    makeCtx(owned, rex),
  )) as { session_id: string; block_id: string };
  assert.equal(created.session_id, "session:new");
  assert.equal(created.block_id, "block:init");
  assert.equal(owned.has(asSession("session:new")), true);
  assert.equal(owned.getBlock(asBlock("block:init"))?.reapable, false);
  assert.deepEqual(rex.calls[1]!.args, ["new", "work", "--json", "--window", "work"]);

  const rejectingWindow = new FakeRex();
  await assert.rejects(
    callTool("rex_session_create", { label: "work", window: "-s" }, makeCtx(owned, rejectingWindow)),
    /input:/,
  );
  assert.equal(rejectingWindow.calls.length, 0);
});

test("rex_api_call rejects leading-dash methods and case-variant session_id keys", async (t) => {
  const owned = tempOwnership(t);
  const rex = new FakeRex();
  const ctx = makeCtx(owned, rex);

  await assert.rejects(callTool("rex_api_call", { method: "-s", args: {} }, ctx), /input:/);
  await assert.rejects(
    callTool("rex_api_call", { method: "session.view", args: { SESSION_ID: "session:s" } }, ctx),
    /input:/,
  );
  await assert.rejects(
    callTool("rex_api_call", { method: "session.view", args: { Session_Id: "session:s" } }, ctx),
    /input:/,
  );
  await assert.rejects(
    callTool("rex_api_describe", { method: "-s" }, ctx),
    /input:/,
  );
  await assert.equal(rex.calls.length, 0);
});

test("rex_api_call records created sessions and drops closed blocks and destroyed sessions", async (t) => {
  const owned = tempOwnership(t);
  owned.add(asSession("session:s"));
  owned.addBlock(asBlock("block:b"), asSession("session:s"), { reapable: true });
  owned.add(asSession("session:new"));

  const rex = new FakeRex({
    json(args) {
      if (args.includes("target.resolve")) {
        return {
          results: [
            {
              status: "resolved",
              target: { kind: "session", session_id: "session:s", label: "work" },
            },
          ],
        };
      }
      if (args[0] === "ls") return { sessions: [] };
      if (args.includes("session.create")) {
        return {
          session_id: "session:new",
          initial_windows: [{ block_ids: ["block:init"] }],
        };
      }
      if (args.includes("block.close") || args.includes("session.destroy")) return null;
      throw new Error(`unexpected json ${args.join(" ")}`);
    },
  });

  const ctx = makeCtx(owned, rex, { target: {} });
  await callTool("rex_api_call", { method: "session.create", args: { label: "new" } }, ctx);
  assert.equal(owned.has(asSession("session:new")), true);
  assert.equal(owned.getBlock(asBlock("block:init"))?.reapable, false);

  await callTool(
    "rex_api_call",
    { method: "block.close", args: { session_id: "session:s", block_id: "block:b" } },
    ctx,
  );
  assert.equal(owned.hasBlock(asBlock("block:b")), false);

  await callTool(
    "rex_api_call",
    { method: "session.destroy", args: { session_id: "session:s" } },
    ctx,
  );
  assert.equal(owned.has(asSession("session:s")), false);
});

test("rex_action_do rejects .lua, path, and leading-dash action names", async (t) => {
  const owned = tempOwnership(t);
  const rex = new FakeRex();
  const ctx = makeCtx(owned, rex);
  for (const name of ["evil.lua", "init.LUA", "dir/action", "dir\\action", "-f", "--help"]) {
    await assert.rejects(callTool("rex_action_do", { name }, ctx), /input:/, name);
  }
  assert.equal(rex.calls.length, 0);
});

test("rex_block_close removes the block from Ownership", async (t) => {
  const owned = tempOwnership(t);
  owned.add(asSession("session:s"));
  owned.addBlock(asBlock("block:b"), asSession("session:s"), { reapable: true });
  const rex = new FakeRex();
  const ctx = makeCtx(owned, rex, {
    target: { session: { id: asSession("session:s"), label: "work" }, block: asBlock("block:b") },
  });
  const result = await callTool("rex_block_close", {}, ctx);
  assert.deepEqual(result, { closed: "block:b" });
  assert.equal(owned.hasBlock(asBlock("block:b")), false);
  assert.deepEqual(rex.calls[0]!.args, ["block", "close", "-s", "session:s", "block:b"]);
});

test("one-shot sweep without events reaps exited blocks past createdAt grace and skips fresh ones", async (t) => {
  const owned = tempOwnership(t);
  const now = 100_000;
  owned.add(asSession("session:s"), now - 60_000);
  owned.addBlock(asBlock("block:old"), asSession("session:s"), { reapable: true, createdAt: now - 40_000 });
  owned.addBlock(asBlock("block:fresh"), asSession("session:s"), { reapable: true, createdAt: now - 5_000 });
  const rex = new FakeRex({
    json(args) {
      if (args[0] === "ls") return { sessions: [{ session_id: "session:s", label: "work" }] };
      if (args[0] === "block" && args[1] === "ls") {
        return {
          blocks: [
            { block_id: "block:old", creator_name: "com.superlogical.terminal" },
            { block_id: "block:fresh", creator_name: "com.superlogical.terminal" },
          ],
        };
      }
      if (args[0] === "block" && args[1] === "call") return { last_exit: { exit_code: 0 } };
      return {};
    },
  });
  const lifecycle = new Lifecycle({ rex: rex.asRex(), owned, config: makeConfig({ reapGraceMs: 30_000 }) });
  const report = await lifecycle.sweep({ now });
  assert.deepEqual(report.closedBlocks, ["block:old"]);
  assert.equal(owned.hasBlock(asBlock("block:old")), false);
  assert.equal(owned.hasBlock(asBlock("block:fresh")), true);
  assert.deepEqual(report.skipped, [{ id: "block:fresh", reason: "grace" }]);
});

test("sweep skips exited block held by a live holderPid and reaps when holder is dead", async (t) => {
  const owned = tempOwnership(t);
  const now = 200_000;
  owned.add(asSession("session:s"), now - 60_000);
  owned.addBlock(asBlock("block:held"), asSession("session:s"), {
    reapable: true,
    createdAt: now - 50_000,
    holderPid: process.pid,
  });
  const planHeld = planSweep({
    owned: owned.snapshot(),
    liveSessions: new Map([[asSession("session:s"), { id: asSession("session:s"), label: "work" }]]),
    liveBlocksBySession: new Map([
      [
        asSession("session:s"),
        new Map([[asBlock("block:held"), { id: asBlock("block:held"), session: asSession("session:s"), exited: true }]]),
      ],
    ]),
    exitedSince: new Map([[asBlock("block:held"), now - 50_000]]),
    inFlight: new Set(),
    isPidAlive: () => true,
    config: { protectedSessionLabels: [], reapGraceMs: 30_000 },
    now,
  });
  assert.deepEqual(planHeld.closeBlocks, []);
  assert.deepEqual(planHeld.skipped, [{ id: "block:held", reason: "in-flight" }]);

  const planDeadHolder = planSweep({
    owned: owned.snapshot(),
    liveSessions: new Map([[asSession("session:s"), { id: asSession("session:s"), label: "work" }]]),
    liveBlocksBySession: new Map([
      [
        asSession("session:s"),
        new Map([[asBlock("block:held"), { id: asBlock("block:held"), session: asSession("session:s"), exited: true }]]),
      ],
    ]),
    exitedSince: new Map([[asBlock("block:held"), now - 50_000]]),
    inFlight: new Set(),
    isPidAlive: () => false,
    config: { protectedSessionLabels: [], reapGraceMs: 30_000 },
    now,
  });
  assert.deepEqual(planDeadHolder.closeBlocks, [{ session: asSession("session:s"), block: asBlock("block:held") }]);
});

test("sweep re-checks block list before killing an empty session", async (t) => {
  const owned = tempOwnership(t);
  const now = 300_000;
  owned.add(asSession("session:s"), now - 60_000);
  let lsCount = 0;
  const killed: string[] = [];
  const rex = new FakeRex({
    json(args) {
      if (args[0] === "ls") return { sessions: [{ session_id: "session:s", label: "work" }] };
      if (args[0] === "block" && args[1] === "ls") {
        lsCount++;
        return lsCount === 1 ? { blocks: [] } : { blocks: [{ block_id: "block:appeared" }] };
      }
      return {};
    },
    run(args) {
      if (args[0] === "kill") killed.push(args[1]!);
      return "";
    },
  });
  const lifecycle = new Lifecycle({ rex: rex.asRex(), owned, config: makeConfig({ reapGraceMs: 30_000 }) });
  const report = await lifecycle.sweep({ now });
  assert.deepEqual(report.killedSessions, []);
  assert.deepEqual(killed, []);
  assert.equal(owned.has(asSession("session:s")), true);
});

test("waitMatch returns timed_out when capture times out at deadline and closeBlock handles space 'not found'", async (t) => {
  const owned = tempOwnership(t);
  owned.addBlock(asBlock("block:b"), asSession("session:s"), { reapable: true });
  const { lifecycle } = makeLifecycle(owned, {
    async exec() {
      await new Promise((r) => setTimeout(r, 30));
      return { code: null, stdout: "", stderr: "timed out", timedOut: true };
    },
    run() {
      throw new RexError(["block", "close"], 1, "block block:b not found", "");
    },
  });
  const wait = await lifecycle.waitMatch(asSession("session:s"), asBlock("block:b"), /never/, 0.01);
  assert.deepEqual(wait, { done: false, timed_out: true });

  const closed = await lifecycle.closeBlock(asSession("session:s"), asBlock("block:b"));
  assert.deepEqual(closed, { closed: true, already_gone: true });
  assert.equal(owned.hasBlock(asBlock("block:b")), false);
});
