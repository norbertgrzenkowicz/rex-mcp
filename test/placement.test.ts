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

test("1 agent: split down, halve each row, then overflow at four helpers", () => {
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
    const overflowView = viewWith([makeWindow("main", ids, rects)]);
    assert.deepEqual(
      plan(overflowView, { anchorBlock: bid("agent"), ownedBlocks, task: "implant" }),
      { kind: "new-window", windowLabel: "implant Runners", parentBlock: bid("agent") },
    );
    assert.deepEqual(
      plan(overflowView, { anchorBlock: bid("agent"), ownedBlocks }),
      { kind: "new-window", windowLabel: "main Runners", parentBlock: bid("agent") },
    );
  }
});

test("2 agents: independent per-agent helper caps, parentBlock and geometric helper matching", () => {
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
      task: "check",
    }),
    { kind: "new-window", windowLabel: "check Runners", parentBlock: bid("a") },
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

test("3-4 agents: one helper below the calling agent max, other agents' helpers do not count", () => {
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
      plan(viewWith([makeWindow("main", [...ids, "h"])]), { anchorBlock: bid("a"), ownedBlocks, task: "x" }),
      { kind: "new-window", windowLabel: "x Runners", parentBlock: bid("a") },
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

test("5+ agents overflow directly to a supportive Runners tab", () => {
  for (const ids of [
    ["a", "b", "c", "d", "e"],
    ["a", "b", "c", "d", "e", "f"],
  ]) {
    assert.deepEqual(
      plan(viewWith([makeWindow("main", ids)]), { anchorBlock: bid("a"), task: "big" }),
      { kind: "new-window", windowLabel: "big Runners", parentBlock: bid("a") },
    );
  }
});

test("explicit split with an anchor overrides placement planning", () => {
  const view = viewWith([makeWindow("Window e4eb3156", ["a", "b", "c", "d", "e"])]);
  assert.deepEqual(
    plan(view, { anchorBlock: bid("a"), explicitSplit: "left", explicitRatio: 22 }),
    { kind: "split", anchor: bid("a"), direction: "left", ratio: 22, parentBlock: bid("a") },
  );
  const noRatio = plan(view, { anchorBlock: bid("a"), explicitSplit: "above" });
  assert.deepEqual(noRatio, {
    kind: "split",
    anchor: bid("a"),
    direction: "above",
    parentBlock: bid("a"),
  });
  assert.equal("ratio" in noRatio, false);
  assert.equal("windowLabel" in noRatio, false);

  assert.deepEqual(plan(viewWith([], "work"), { explicitSplit: "right", explicitRatio: 30 }), {
    kind: "new-window",
    windowLabel: "work Runners",
  });
});

test("overflow tab naming falls back through task, non-generic window, session label, and block label", () => {
  assert.deepEqual(plan(viewWith([], "work"), { blockLabel: "pane" }), {
    kind: "new-window",
    windowLabel: "work Runners",
  });
  assert.deepEqual(plan(viewWith([], "work"), { task: "deploy", blockLabel: "pane" }), {
    kind: "new-window",
    windowLabel: "deploy Runners",
  });
  assert.deepEqual(plan(viewWith([], "work"), { task: "deploy Runners", blockLabel: "pane" }), {
    kind: "new-window",
    windowLabel: "deploy Runners",
  });
  assert.deepEqual(plan(viewWith([], "Window e4eb3156"), { blockLabel: "unit-tests" }), {
    kind: "new-window",
    windowLabel: "unit-tests Runners",
  });
  assert.deepEqual(plan(viewWith([], "   "), { blockLabel: "lint" }), {
    kind: "new-window",
    windowLabel: "lint Runners",
  });
  assert.deepEqual(
    plan(viewWith([makeWindow("main", ["other"])], "work"), { anchorBlock: bid("missing") }),
    { kind: "new-window", windowLabel: "work Runners", parentBlock: bid("missing") },
  );

  const genericOverflow = plan(
    viewWith([makeWindow("Window e4eb3156", ["a", "b", "c", "d", "e"])], "work"),
    { anchorBlock: bid("a") },
  );
  assert.deepEqual(genericOverflow, {
    kind: "new-window",
    windowLabel: "work Runners",
    parentBlock: bid("a"),
  });

  const inRunners = viewWith([
    makeWindow("implant Runners", ["r1", "r2"], {
      r1: [0, 0, 1, 1],
      r2: [0, 0, 2, 1],
    }),
  ]);
  assert.deepEqual(plan(inRunners, { anchorBlock: bid("r1") }), {
    kind: "split",
    anchor: bid("r2"),
    direction: "right",
    parentBlock: bid("r1"),
    windowLabel: "implant Runners",
  });
});

test("supportive Runners tabs split the largest pane, pack 8 panes, and spill into numbered tabs", () => {
  const wide = viewWith([
    makeWindow("build Runners", ["b1", "b2"], {
      b1: [0, 0, 4, 1],
      b2: [0, 0, 1, 2],
    }),
  ]);
  assert.deepEqual(plan(wide, { task: "build" }), {
    kind: "split",
    anchor: bid("b1"),
    direction: "right",
    windowLabel: "build Runners",
  });
  assert.deepEqual(plan(wide, { task: "build", explicitRatio: 30 }), {
    kind: "split",
    anchor: bid("b1"),
    direction: "right",
    ratio: 30,
    windowLabel: "build Runners",
  });

  const tall = viewWith([
    makeWindow("build Runners", ["b1", "b2"], {
      b1: [0, 0, 1, 2],
      b2: [0, 0, 4, 0.25],
    }),
  ]);
  assert.deepEqual(plan(tall, { task: "build" }), {
    kind: "split",
    anchor: bid("b1"),
    direction: "below",
    windowLabel: "build Runners",
  });

  const defaultRect = viewWith([makeWindow("  BUILD RUNNERS  ", ["b1"])]);
  assert.deepEqual(plan(defaultRect, { task: "build" }), {
    kind: "split",
    anchor: bid("b1"),
    direction: "right",
    windowLabel: "  BUILD RUNNERS  ",
  });

  const seven = Array.from({ length: 7 }, (_, i) => `b${i + 1}`);
  assert.deepEqual(plan(viewWith([makeWindow("build Runners", seven)]), { task: "build" }), {
    kind: "split",
    anchor: bid("b1"),
    direction: "right",
    windowLabel: "build Runners",
  });

  const eight = Array.from({ length: 8 }, (_, i) => `b${i + 1}`);
  assert.deepEqual(plan(viewWith([makeWindow("build Runners", eight)]), { task: "build" }), {
    kind: "new-window",
    windowLabel: "build Runners 2",
  });

  assert.deepEqual(
    plan(
      viewWith([
        makeWindow("build Runners", eight),
        makeWindow("build Runners 2", ["b1", "b2"], {
          b1: [0, 0, 1, 1],
          b2: [0, 0, 3, 1],
        }),
      ]),
      { task: "build", anchorBlock: bid("overflow") },
    ),
    {
      kind: "split",
      anchor: bid("b2"),
      direction: "right",
      parentBlock: bid("overflow"),
      windowLabel: "build Runners 2",
    },
  );

  assert.deepEqual(
    plan(
      viewWith([
        makeWindow("build Runners", []),
        makeWindow("build Runners 2", ["b1"]),
      ]),
      { task: "build" },
    ),
    {
      kind: "split",
      anchor: bid("b1"),
      direction: "right",
      windowLabel: "build Runners 2",
    },
  );

  assert.deepEqual(
    plan(viewWith([makeWindow("build Runners", []), makeWindow("build Runners 2", [])]), {
      task: "build",
    }),
    { kind: "new-window", windowLabel: "build Runners 3" },
  );
});

test("rexWindowNewArgs builds focus-free window new commands", () => {
  assert.deepEqual(
    rexWindowNewArgs({ session: "session:s", windowLabel: "work Runners", command: ["make", "test"] }),
    [
      "window", "new", "-s", "session:s", "work Runners",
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
  assert.equal(explicitRex.calls.length, 1);
  assert.deepEqual(explicitRex.calls[0]!.args, [
    "run", "--json", "--focus=false", "-s", "session:s",
    "-b", "block:anchor", "--split=below", "--ratio", "25",
    "--label", "pinned", "--", "echo", "hi",
  ]);
  assert.equal(explicitOutcome.split, "below");
  assert.equal(explicitOutcome.anchor_block, bid("anchor"));
  assert.equal("window_label" in explicitOutcome, false);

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
    block_ids: [bid("win1"), bid("win2")],
    window_id: "window:w2",
    window_label: "tests Runners",
    closed: false,
  });
  assert.equal(tabRex.calls.length, 4);
  assert.deepEqual(tabRex.calls[1]!.args, [
    "window", "new", "-s", "session:s", "tests Runners",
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
  assert.equal(failingOutcome.window_label, "work Runners");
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
      return { session_id: "session:other", label: "other-work", windows: [] };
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
  assert.equal(otherSession.window_label, "other-work Runners");
  assert.equal("split" in otherSession, false);
  const windowNewCalls = rex.calls.filter((c) => c.args[0] === "window" && c.args[1] === "new");
  assert.equal(windowNewCalls.length, 1);
  assert.equal(windowNewCalls[0]!.args.includes("other-work Runners"), true);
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
