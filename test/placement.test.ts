import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../src/config.js";
import type { EventLog } from "../src/events.js";
import type { BlockId, SessionId } from "../src/ids.js";
import { Lifecycle, rexWindowNewArgs } from "../src/lifecycle.js";
import { Ownership, type OwnedBlock } from "../src/ownership.js";
import {
  planPlacement,
  type PlacementPlan,
  type SessionView,
  type ViewLayoutNode,
  type ViewWindow,
} from "../src/placement.js";
import type { ExecOptions, RexCli } from "../src/rex.js";
import { tools, type Ctx } from "../src/tools.js";

const sid = (id = "s"): SessionId => `session:${id}` as SessionId;
const bid = (id: string): BlockId => (id.startsWith("block:") ? id : `block:${id}`) as BlockId;

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    maxPanesPerWindow: 8,
    writeAllowlist: [],
    unblockMethods: [],
    allowLua: false,
    allowClientActions: false,
    stateFile: join(tmpdir(), "rex-mcp-placement-unused.json"),
    rexPath: "rex",
    protectedSessionLabels: [],
    janitorIntervalMs: 0,
    reapGraceMs: 30_000,
    warnings: [],
    ...overrides,
  };
}

function tempOwnership(t: { after(fn: () => void): void }): Ownership {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-placement-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new Ownership(join(dir, "owned.json"));
}

function layoutOf(
  ids: readonly string[],
  rects: Record<string, readonly number[]> = {},
): ViewLayoutNode | null {
  let node: ViewLayoutNode | null = null;
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i]!;
    const rect = [...(rects[id] ?? [0, 0, 1, 1])];
    node = {
      block_id: `block:${id}`,
      rect,
      ...(node ? { split: { direction: "row", before: null, after: node } } : {}),
    };
  }
  return node;
}

function makeWindow(
  label: string,
  ids: readonly string[],
  rects: Record<string, readonly number[]> = {},
): ViewWindow {
  return {
    window_id: `window:${label.replace(/\s+/g, "-")}`,
    label,
    layers: [
      {
        kind: "tiled",
        layout: layoutOf(ids, rects),
        blocks: ids.map((id) => ({ block_id: `block:${id}`, label: id })),
      },
    ],
  };
}

function viewWith(windows: ViewWindow[], label = "work"): SessionView {
  return {
    session_id: "session:s",
    label,
    active_window_id: windows[0]?.window_id ?? null,
    windows,
  };
}

function ownedMap(
  entries: Record<string, { role?: "helper"; parentBlock?: string }> = {},
): Map<BlockId, OwnedBlock> {
  const map = new Map<BlockId, OwnedBlock>();
  for (const [id, entry] of Object.entries(entries)) {
    map.set(bid(id), {
      id: bid(id),
      session: sid(),
      reapable: true,
      createdAt: 1,
      ...(entry.role !== undefined ? { role: entry.role } : {}),
      ...(entry.parentBlock !== undefined ? { parentBlock: bid(entry.parentBlock) } : {}),
    });
  }
  return map;
}

function plan(
  view: SessionView,
  extra: Partial<Parameters<typeof planPlacement>[0]> = {},
): PlacementPlan {
  return planPlacement({
    view,
    blockLabel: "pane",
    ownedBlocks: new Map(),
    ...extra,
  });
}

class StubRex {
  readonly calls: { args: string[]; opts?: ExecOptions }[] = [];
  constructor(private readonly handler: (args: string[], opts?: ExecOptions) => unknown = () => ({})) {}

  async json<T = unknown>(args: readonly string[], opts?: ExecOptions): Promise<T> {
    this.calls.push({ args: [...args], ...(opts ? { opts } : {}) });
    return (await this.handler([...args], opts)) as T;
  }

  asRex(): RexCli {
    return this as unknown as RexCli;
  }
}

test("1 agent: split down, halve each row, then keep splitting past the first four helpers", () => {
  const rects = {
    agent: [0, 0, 1, 1],
    h1: [1, 0, 0.5, 1],
    h2: [1, 1, 1, 1],
    h3: [1.5, 0, 0.5, 1],
    h4: [3, 0, 1, 1],
    h5: [3, 1, 1, 1],
  };
  const soloView = viewWith([makeWindow("main", ["agent"], rects)]);

  assert.deepEqual(plan(soloView, { anchorBlock: bid("agent") }), {
    kind: "split",
    anchor: bid("agent"),
    direction: "right",
    ratio: 40,
    parentBlock: bid("agent"),
    windowLabel: "main",
  });
  assert.deepEqual(plan(soloView, { anchorBlock: bid("agent"), explicitRatio: 55 }), {
    kind: "split",
    anchor: bid("agent"),
    direction: "right",
    ratio: 55,
    parentBlock: bid("agent"),
    windowLabel: "main",
  });

  for (const [count, expectedAnchor] of [
    [1, "h1"],
    [2, "h1"],
    [3, "h2"],
  ] as const) {
    const ids = ["agent", ...Array.from({ length: count }, (_, i) => `h${i + 1}`)];
    const ownedBlocks = ownedMap(
      Object.fromEntries(ids.slice(1).map((id) => [id, { role: "helper" as const }])),
    );
    assert.deepEqual(
      plan(viewWith([makeWindow("main", ids, count < 3 ? { ...rects, h1: [1, 0, 1, 1] } : rects)]), { anchorBlock: bid("agent"), ownedBlocks }),
      {
        kind: "split",
        anchor: bid(expectedAnchor),
        direction: count === 1 ? "below" : "right",
        parentBlock: bid("agent"),
        windowLabel: "main",
      },
    );
  }

  const helper3 = ownedMap({
    h1: { role: "helper" },
    h2: { role: "helper" },
    h3: { role: "helper" },
  });
  assert.deepEqual(
    plan(viewWith([makeWindow("main", ["agent", "h1", "h2", "h3"], rects)]), {
      anchorBlock: bid("agent"),
      ownedBlocks: helper3,
      explicitRatio: 25,
    }),
    {
      kind: "split",
      anchor: bid("h2"),
      direction: "right",
      ratio: 25,
      parentBlock: bid("agent"),
      windowLabel: "main",
    },
  );

  for (const count of [4, 5]) {
    const ids = ["agent", ...Array.from({ length: count }, (_, i) => `h${i + 1}`)];
    const ownedBlocks = ownedMap(
      Object.fromEntries(ids.slice(1).map((id) => [id, { role: "helper" as const }])),
    );
    const view = viewWith([makeWindow("main", ids, rects)]);
    assert.equal(plan(view, { anchorBlock: bid("agent"), ownedBlocks }).kind, "split");
    assert.equal(plan(view, { ownedBlocks }).kind, "split");
  }
});

test("2 agents: preferred helper layout, parentBlock and geometric helper matching", () => {
  const twoAgents = viewWith([makeWindow("main", ["a", "b"])]);
  assert.deepEqual(plan(twoAgents, { anchorBlock: bid("a") }), {
    kind: "split",
    anchor: bid("a"),
    direction: "below",
    ratio: 35,
    parentBlock: bid("a"),
    windowLabel: "main",
  });

  const withOwnHelpers = viewWith([makeWindow("main", ["a", "b", "ah", "bh"])]);
  const ownOwned = ownedMap({
    ah: { role: "helper", parentBlock: "a" },
    bh: { role: "helper", parentBlock: "b" },
  });
  assert.deepEqual(plan(withOwnHelpers, { anchorBlock: bid("a"), ownedBlocks: ownOwned }), {
    kind: "split",
    anchor: bid("ah"),
    direction: "right",
    parentBlock: bid("a"),
    windowLabel: "main",
  });
  assert.deepEqual(
    plan(withOwnHelpers, { anchorBlock: bid("a"), ownedBlocks: ownOwned, explicitRatio: 20 }),
    {
      kind: "split",
      anchor: bid("ah"),
      direction: "right",
      ratio: 20,
      parentBlock: bid("a"),
      windowLabel: "main",
    },
  );
  assert.deepEqual(plan(withOwnHelpers, { anchorBlock: bid("b"), ownedBlocks: ownOwned }), {
    kind: "split",
    anchor: bid("bh"),
    direction: "right",
    parentBlock: bid("b"),
    windowLabel: "main",
  });

  const aFull = ownedMap({
    h1: { role: "helper", parentBlock: "a" },
    h2: { role: "helper", parentBlock: "a" },
  });
  assert.deepEqual(
    plan(viewWith([makeWindow("main", ["a", "b", "h1", "h2"])]), {
      anchorBlock: bid("a"),
      ownedBlocks: aFull,
    }),
    { kind: "split", windowLabel: "main", anchor: bid("a"), direction: "right", parentBlock: bid("a") },
  );

  const geoView = viewWith([
    makeWindow("main", ["a", "b", "h"], {
      a: [0, 0, 2, 2],
      b: [2, 0, 2, 2],
      h: [0, 1.985, 2, 1],
    }),
  ]);
  assert.deepEqual(
    plan(geoView, { anchorBlock: bid("a"), ownedBlocks: ownedMap({ h: { role: "helper" } }) }),
    {
      kind: "split",
      anchor: bid("h"),
      direction: "right",
      parentBlock: bid("a"),
      windowLabel: "main",
    },
  );
  const geoMiss = viewWith([
    makeWindow("main", ["a", "b", "h"], {
      a: [0, 0, 2, 2],
      b: [2, 0, 2, 2],
      h: [2, 2, 2, 1],
    }),
  ]);
  assert.deepEqual(
    plan(geoMiss, { anchorBlock: bid("a"), ownedBlocks: ownedMap({ h: { role: "helper" } }) }),
    {
      kind: "split",
      anchor: bid("a"),
      direction: "below",
      ratio: 35,
      parentBlock: bid("a"),
      windowLabel: "main",
    },
  );
});

test("3-4 agents: first helper below the calling agent, then split available space", () => {
  for (const ids of [
    ["a", "b", "c"],
    ["a", "b", "c", "d"],
  ]) {
    assert.deepEqual(
      plan(viewWith([makeWindow("main", ids)]), { anchorBlock: bid("a") }),
      {
        kind: "split",
        anchor: bid("a"),
        direction: "below",
        ratio: 35,
        parentBlock: bid("a"),
        windowLabel: "main",
      },
    );
    const ownedBlocks = ownedMap({ h: { role: "helper", parentBlock: "a" } });
    assert.deepEqual(
      plan(viewWith([makeWindow("main", [...ids, "h"])]), { anchorBlock: bid("a"), ownedBlocks }),
      { kind: "split", windowLabel: "main", anchor: bid("a"), direction: "right", parentBlock: bid("a") },
    );
  }

  const otherAgentHelper = ownedMap({ h: { role: "helper", parentBlock: "b" } });
  assert.deepEqual(
    plan(
      viewWith([
        makeWindow("main", ["a", "b", "c", "d", "h"], {
          a: [0, 0, 2, 2],
          b: [2, 0, 2, 2],
          h: [2, 2, 2, 1],
        }),
      ]),
      { anchorBlock: bid("a"), ownedBlocks: otherAgentHelper },
    ),
    {
      kind: "split",
      anchor: bid("a"),
      direction: "below",
      ratio: 35,
      parentBlock: bid("a"),
      windowLabel: "main",
    },
  );
});

const eight = Array.from({ length: 8 }, (_, i) => `b${i + 1}`);

test("unanchored placement prefers the active main window and its focused agent", () => {
  const other = makeWindow("other", ["other"]);
  const main = { ...makeWindow("main", ["a", "b"]), focused_block_id: "block:b" };
  const view = { ...viewWith([other, main]), active_window_id: main.window_id };
  assert.deepEqual(plan(view), {
    kind: "split", anchor: bid("b"), direction: "below", ratio: 35, parentBlock: bid("b"), windowLabel: "main",
  });
  const anchored = plan(view, { anchorBlock: bid("other") });
  assert.ok(anchored.kind === "split" && anchored.windowLabel === "other");
  assert.deepEqual(plan(view, { anchorBlock: bid("missing") }), plan(view));
  assert.deepEqual(plan(view, { explicitSplit: "above", explicitRatio: 22 }), {
    kind: "split", anchor: bid("b"), direction: "above", ratio: 22, parentBlock: bid("b"), windowLabel: "main",
  });
});

test("Runners tabs never take new main work even when active or explicitly anchored", () => {
  const legacy = makeWindow("  old RUNNERS 2 ", ["r"]);
  const main = makeWindow("main", ["a"]);
  const view = viewWith([legacy, main]);
  for (const extra of [{}, { anchorBlock: bid("r"), explicitSplit: "left" as const }, { role: "agent" as const }]) {
    const result = plan(view, extra);
    assert.ok(result.kind === "split");
    assert.equal(result.anchor, bid("a"));
  }
  for (const windows of [[], [legacy]]) {
    assert.deepEqual(plan(viewWith(windows)), { kind: "new-window", windowLabel: "work" });
  }
});

test("eight panes fill a window even with an explicit split, and other main windows take priority over overflow", () => {
  const full = makeWindow("full", eight);
  for (const extra of [{}, { anchorBlock: bid("b1"), explicitSplit: "left" as const }, { overflow: true }]) {
    assert.deepEqual(plan(viewWith([full]), extra), { kind: "full" });
    const room = makeWindow("room", eight.slice(1));
    const result = plan(viewWith([full, room]), extra);
    assert.ok(result.kind === "split");
    assert.equal(result.windowLabel, "room");
    assert.notEqual(result.anchor, bid("b1"));
  }
});

test("the configured limit applies to both main and Runners screens", () => {
  for (const overflow of [false, true]) {
    const view = viewWith([makeWindow("work", ["a", "b"])]);
    assert.deepEqual(plan(view, { maxPanesPerWindow: 2, overflow }), { kind: "full" });
    assert.equal(plan(view, { maxPanesPerWindow: 3, overflow }).kind, "split");
  }
});

test("Runners splits the largest pane along its longer dimension", () => {
  for (const [width, height, direction] of [[4, 1, "right"], [1, 4, "below"]] as const) {
    const view = viewWith([makeWindow("work Runners", ["a", "b"], { b: [0, 0, width, height] })]);
    assert.deepEqual(plan(view, { overflow: true, explicitRatio: 30 }), {
      kind: "split", anchor: bid("b"), direction, ratio: 30, windowLabel: "work Runners",
    });
  }
});

test("only overflow helpers can create numbered Runners sessions, with independent ownership", async (t) => {
  const owned = tempOwnership(t);
  const rex = new StubRex((args) => {
    if (args.includes("session.view")) {
      return args.includes("session:r") ? viewWith([makeWindow("work Runners", eight)], "work Runners")
        : viewWith([makeWindow("custom", eight)]);
    }
    if (args[0] === "ls") return { sessions: [{ session_id: "session:r", label: "work Runners" }] };
    if (args[0] === "new") return { session_id: "session:r2", initial_windows: [{ block_ids: ["block:fresh"] }] };
    if (args.includes("session.set_block_label")) return null;
    throw new Error(args.join(" "));
  });
  const lifecycle = new Lifecycle({ rex: rex.asRex(), owned, config: makeConfig() });
  const req = { command: ["make"], label: "build", task: "other", cwd: "/tmp", keepOpen: true };
  await assert.rejects(lifecycle.run(sid(), { ...req, role: "agent" }), /main session is full/);
  await assert.rejects(lifecycle.run(sid(), { ...req, command: ["/bin/codex"] }), /main session is full/);
  await assert.rejects(lifecycle.run(sid(), { ...req, command: ["bash", "-lc", "exec claude"] }), /main session is full/);
  await assert.rejects(lifecycle.run(sid("r"), req), /reserved/);
  const run = await lifecycle.run(sid(), req);
  assert.equal(run.session_id, sid("r2"));
  assert.equal(owned.has(sid("r2")), true);
  assert.equal(owned.getBlock(bid("fresh"))?.session, sid("r2"));
  assert.deepEqual(rex.calls.find((c) => c.args[0] === "new")?.args, [
    "new", "work Runners 2", "--json", "--window", "work Runners 2", "-c", "/tmp", "--keep-open", "--", "make",
  ]);
});

test("reuse numbered overflow even after the first Runners session disappears", async (t) => {
  const owned = tempOwnership(t);
  const rex = new StubRex((args) => {
    if (args[0] === "ls") return { sessions: [
      { session_id: "session:other", label: "work Runners archive" },
      { session_id: "session:r2", label: "work Runners 2" },
    ] };
    if (args.includes("session.view")) return args.includes("session:r2")
      ? viewWith([makeWindow("work Runners 2", ["a"])], "work Runners 2") : viewWith([makeWindow("main", eight)]);
    if (args[0] === "run" && args.includes("session:r2")) return { block_ids: ["block:fresh"] };
    throw new Error(args.join(" "));
  });
  const config = makeConfig({ writeAllowlist: ["session:r2"] });
  const lifecycle = new Lifecycle({ rex: rex.asRex(), owned, config });
  const result = await lifecycle.run(sid(), { command: ["make"], label: "build" });
  assert.equal(result.session_id, sid("r2"));
  assert.equal(owned.has(sid("r2")), false);
  assert.equal(owned.getBlock(bid("fresh"))?.session, sid("r2"));
});

test("a matching overflow name grants no write permission and cannot bypass protection", async (t) => {
  const rex = new StubRex((args) => {
    if (args[0] === "ls") return { sessions: [{ session_id: "session:r", label: "work Runners" }] };
    if (args.includes("session.view")) return args.includes("session:r")
      ? viewWith([makeWindow("work Runners", ["a"])], "work Runners") : viewWith([makeWindow("main", eight)]);
    throw new Error(args.join(" "));
  });
  const owned = tempOwnership(t);
  const req = { command: ["true"], label: "ok" };
  await assert.rejects(new Lifecycle({ rex: rex.asRex(), owned, config: makeConfig() }).run(sid(), req), /write-session/);
  owned.add(sid("r"));
  const config = makeConfig({ protectedSessionLabels: ["work Runners"] });
  await assert.rejects(new Lifecycle({ rex: rex.asRex(), owned, config }).run(sid(), req), /protected-session/);
});

test("rexWindowNewArgs builds focus-free window new commands", () => {
  assert.deepEqual(
    rexWindowNewArgs({ session: "session:s", windowLabel: "work", command: ["make", "test"] }),
    [
      "window", "new", "-s", "session:s", "work",
      "--focus=false", "--json",
      "--", "make", "test",
    ],
  );
  assert.deepEqual(
    rexWindowNewArgs({
      session: "session:s",
      windowLabel: "implicit",
      cwd: "/tmp/work",
      keepOpen: true,
      command: ["sh", "-c", "echo hi"],
    }),
    [
      "window", "new", "-s", "session:s", "implicit",
      "--focus=false", "--json",
      "-c", "/tmp/work", "--keep-open",
      "--", "sh", "-c", "echo hi",
    ],
  );
});

test("Lifecycle.run uses rex run --split for splits and rex window new plus relabel for new tabs", async (t) => {
  const splitOwned = tempOwnership(t);
  const splitView = viewWith([makeWindow("main", ["anchor"])]);
  const splitRex = new StubRex((args) => {
    if (args[0] === "api" && args.includes("session.view")) return splitView;
    if (args[0] === "run") return { block_ids: ["block:new"], window_id: "window:w1" };
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  const splitLifecycle = new Lifecycle({
    rex: splitRex.asRex(),
    owned: splitOwned,
    config: makeConfig(),
  });
  const splitOutcome = await splitLifecycle.run(sid(), {
    command: ["sleep", "1"],
    label: "dev-server",
    anchorBlock: bid("anchor"),
    keepOpen: true,
  });
  assert.deepEqual(splitOutcome, {
    session_id: sid(),
    block_ids: [bid("new")],
    window_id: "window:w1",
    window_label: "main",
    split: "right",
    anchor_block: bid("anchor"),
    closed: false,
  });
  assert.equal(splitRex.calls.length, 2);
  assert.deepEqual(splitRex.calls[0]!.args, ["api", "call", "-s", "session:s", "session.view"]);
  assert.deepEqual(splitRex.calls[1]!.args, [
    "run", "--json", "--focus=false", "-s", "session:s",
    "-b", "block:anchor", "--split=right", "--ratio", "40",
    "--label", "dev-server", "--keep-open", "--", "sleep", "1",
  ]);
  const splitRecord = splitOwned.getBlock(bid("new"));
  assert.equal(splitRecord?.role, "helper");
  assert.equal(splitRecord?.parentBlock, bid("anchor"));
  assert.equal(splitRecord?.reapable, false);

  const explicitOwned = tempOwnership(t);
  const explicitRex = new StubRex((args) => {
    if (args.includes("session.view")) return splitView;
    if (args[0] === "run") return { block_ids: ["block:explicit"], window_id: "window:w1" };
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  const explicitLifecycle = new Lifecycle({
    rex: explicitRex.asRex(),
    owned: explicitOwned,
    config: makeConfig(),
  });
  const explicitOutcome = await explicitLifecycle.run(sid(), {
    command: ["echo", "hi"],
    label: "pinned",
    anchorBlock: bid("anchor"),
    split: "below",
    ratio: 25,
  });
  assert.equal(explicitRex.calls.length, 2);
  assert.deepEqual(explicitRex.calls[1]!.args, [
    "run", "--json", "--focus=false", "-s", "session:s",
    "-b", "block:anchor", "--split=below", "--ratio", "25",
    "--label", "pinned", "--", "echo", "hi",
  ]);
  assert.equal(explicitOutcome.split, "below");
  assert.equal(explicitOutcome.anchor_block, bid("anchor"));
  assert.equal(explicitOutcome.window_label, "main");

  const tabOwned = tempOwnership(t);
  const tabRex = new StubRex((args, opts) => {
    if (args[0] === "api" && args.includes("session.view")) {
      return viewWith([], "work");
    }
    if (args[0] === "window" && args[1] === "new") {
      return { block_ids: ["block:win1", "block:win2"], window_id: "window:w2" };
    }
    if (args[0] === "api" && args.includes("session.set_block_label")) {
      assert.equal(typeof opts?.stdin, "string");
      return null;
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  const tabLifecycle = new Lifecycle({ rex: tabRex.asRex(), owned: tabOwned, config: makeConfig() });
  const tabOutcome = await tabLifecycle.run(sid(), {
    command: ["echo", "hi"],
    label: "pane-label",
    task: "tests",
  });
  assert.deepEqual(tabOutcome, {
    session_id: sid(),
    block_ids: [bid("win1"), bid("win2")],
    window_id: "window:w2",
    window_label: "work",
    closed: false,
  });
  assert.equal(tabRex.calls.length, 4);
  assert.deepEqual(tabRex.calls[1]!.args, [
    "window", "new", "-s", "session:s", "work",
    "--focus=false", "--json", "--", "echo", "hi",
  ]);
  const labelCalls = tabRex.calls.slice(2);
  assert.deepEqual(
    labelCalls.map((c) => c.args),
    [
      ["api", "call", "-s", "session:s", "session.set_block_label", "-"],
      ["api", "call", "-s", "session:s", "session.set_block_label", "-"],
    ],
  );
  assert.deepEqual(
    labelCalls.map((c) => JSON.parse(c.opts!.stdin!)),
    [
      { session_id: "session:s", block_id: "block:win1", label: "pane-label" },
      { session_id: "session:s", block_id: "block:win2", label: "pane-label" },
    ],
  );
  assert.equal(tabOwned.getBlock(bid("win1"))?.role, "helper");
  assert.equal(tabOwned.getBlock(bid("win2"))?.role, "helper");
  assert.equal(tabOwned.getBlock(bid("win1"))?.parentBlock, undefined);

  const failingOwned = tempOwnership(t);
  const failingRex = new StubRex((args) => {
    if (args[0] === "api" && args.includes("session.view")) return viewWith([], "work");
    if (args[0] === "window" && args[1] === "new") return { block_ids: ["block:gone"], window_id: "window:w3" };
    if (args[0] === "api" && args.includes("session.set_block_label")) throw new Error("block gone");
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  const failingLifecycle = new Lifecycle({
    rex: failingRex.asRex(),
    owned: failingOwned,
    config: makeConfig(),
  });
  const failingOutcome = await failingLifecycle.run(sid(), {
    command: ["true"],
    label: "short-lived",
  });
  assert.equal(failingOutcome.window_label, "work");
  assert.deepEqual(failingOutcome.block_ids, [bid("gone")]);
});

test("callerContext auto-anchors only in its own session", async (t) => {
  const owned = tempOwnership(t);
  const rex = new StubRex((args) => {
    if (args[0] === "api" && args.includes("session.view")) {
      const session = args[args.indexOf("-s") + 1];
      if (session === "session:caller") {
        return viewWith([makeWindow("main", ["me"])], "caller-label");
      }
      return { session_id: "session:other", label: "other-work" };
    }
    if (args[0] === "run") return { block_ids: ["block:new1"], window_id: "window:w1" };
    if (args[0] === "window" && args[1] === "new") {
      return { block_ids: ["block:new2"], window_id: "window:w2" };
    }
    if (args[0] === "api" && args.includes("session.set_block_label")) return null;
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  const lifecycle = new Lifecycle({
    rex: rex.asRex(),
    owned,
    config: makeConfig(),
    callerContext: { session: sid("caller"), block: bid("me") },
  });

  const sameSession = await lifecycle.run(sid("caller"), { command: ["echo"], label: "child" });
  assert.equal(sameSession.split, "right");
  assert.equal(sameSession.anchor_block, bid("me"));
  assert.equal(sameSession.window_label, "main");
  const runCalls = rex.calls.filter((c) => c.args[0] === "run");
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0]!.args.includes("-b"), true);
  assert.equal(runCalls[0]!.args[runCalls[0]!.args.indexOf("-b") + 1], "block:me");
  assert.equal(owned.getBlock(bid("new1"))?.parentBlock, bid("me"));

  const otherSession = await lifecycle.run(sid("other"), { command: ["echo"], label: "other-child" });
  assert.equal(otherSession.window_label, "other-work");
  assert.equal("split" in otherSession, false);
  const windowNewCalls = rex.calls.filter((c) => c.args[0] === "window" && c.args[1] === "new");
  assert.equal(windowNewCalls.length, 1);
  assert.equal(windowNewCalls[0]!.args.includes("other-work"), true);
  assert.equal(windowNewCalls[0]!.args.includes("-b"), false);
  assert.equal(owned.getBlock(bid("new2"))?.parentBlock, undefined);
});

test("rex_run rejects blank or leading-dash labels and leading-dash task names", async (t) => {
  const owned = tempOwnership(t);
  const rex = new StubRex(() => {
    throw new Error("rex should not be called");
  });
  const config = makeConfig();
  const lifecycle = new Lifecycle({ rex: rex.asRex(), owned, config });
  const ctx: Ctx = {
    rex: rex.asRex(),
    config,
    owned,
    events: {} as EventLog,
    lifecycle,
    target: { session: { id: sid("s"), label: "work" } },
    authorize() {},
  };
  const rexRun = tools.find((tool) => tool.name === "rex_run");
  assert.ok(rexRun);

  await assert.rejects(
    rexRun.handler({ command: ["echo", "hi"], label: "   " } as never, ctx),
    /input: rex_run requires a non-empty label/,
  );
  await assert.rejects(
    rexRun.handler({ command: ["echo", "hi"], label: "-s" } as never, ctx),
    /input: block label must not start with '-'/,
  );
  await assert.rejects(
    rexRun.handler({ command: ["echo", "hi"], label: "ok", task: "-bad" } as never, ctx),
    /input: task must not start with '-'/,
  );
  assert.equal(rex.calls.length, 0);
});

test("OwnedBlock role and parentBlock survive holderPid clearing and reload", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-placement-own-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "owned.json");
  const owned = new Ownership(file);
  owned.addBlock(bid("child"), sid("s"), {
    reapable: true,
    role: "helper",
    parentBlock: bid("parent"),
    holderPid: 1234,
  });
  const initial = owned.getBlock(bid("child"));
  assert.equal(initial?.role, "helper");
  assert.equal(initial?.parentBlock, bid("parent"));
  assert.equal(initial?.holderPid, 1234);

  owned.addBlock(bid("child"), sid("s"), { reapable: true });
  const cleared = owned.getBlock(bid("child"));
  assert.equal(cleared?.role, "helper");
  assert.equal(cleared?.parentBlock, bid("parent"));
  assert.equal(cleared?.holderPid, undefined);

  const reloaded = new Ownership(file);
  assert.deepEqual(reloaded.snapshot().blocks.get(bid("child")), cleared);
});
