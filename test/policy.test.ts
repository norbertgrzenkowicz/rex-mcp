import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, sanitizeWriteAllowlist } from "../src/config.ts";
import type { BlockId, SessionId } from "../src/ids.ts";
import { classifyBlockMethod, classifyMethod } from "../src/methods.ts";
import type { OwnershipSnapshot } from "../src/ownership.ts";
import { decide, effectiveProtectedLabels, type PolicyInput, type Rule } from "../src/policy.ts";

const asSession = (id: string) => id as SessionId;
const asBlock = (id: string) => id as BlockId;

function withTempConfig(raw: unknown, fn: (env: NodeJS.ProcessEnv) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-policy-cfg-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ stateFile: join(dir, "state.json"), ...(raw as object) }));
  try {
    fn({ ...process.env, REX_MCP_CONFIG: path });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshot(
  sessions: string[] = [],
  blocks: { id: string; session: string; reapable?: boolean; createdAt?: number }[] = [],
): OwnershipSnapshot {
  return {
    sessions: new Map(sessions.map((id) => [asSession(id), { id: asSession(id), createdAt: 1 }])),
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

const baseConfig: PolicyInput["config"] = {
  writeAllowlist: [],
  allowLua: false,
  allowClientActions: false,
  protectedSessionLabels: [],
};

test("sanitizeWriteAllowlist trims entries and ignores wildcard and empty values", () => {
  const result = sanitizeWriteAllowlist([" * ", "\t*\n", "  session:abc ", "", "   ", "daily"]);
  assert.deepEqual(result, { allowlist: ["session:abc", "daily"], ignoredWildcard: true });
  assert.deepEqual(sanitizeWriteAllowlist(["session:x"]), { allowlist: ["session:x"], ignoredWildcard: false });
});

test("loadConfig strips wildcard writeAllowlist entries, populates warnings, and keeps valid entries", () => {
  withTempConfig(
    { writeAllowlist: ["*", "session:abc", "daily", " * "], protectedSessionLabels: ["scratch"] },
    (env) => {
      const config = loadConfig(env);
      assert.deepEqual(config.writeAllowlist, ["session:abc", "daily"]);
      assert.deepEqual(config.protectedSessionLabels, ["scratch"]);
      assert.deepEqual(config.warnings, [
        'writeAllowlist entry "*" was ignored; wildcard writes disable ownership isolation',
      ]);
      assert.equal(config.maxPanesPerWindow, 8);
      assert.equal(config.janitorIntervalMs, 60_000);
      assert.equal(config.reapGraceMs, 30_000);
    },
  );
});

test("loadConfig has no warnings without a wildcard and accepts janitor timings", () => {
  withTempConfig({ writeAllowlist: ["session:abc"], janitorIntervalMs: 0, reapGraceMs: 5_000 }, (env) => {
    const config = loadConfig(env);
    assert.deepEqual(config.writeAllowlist, ["session:abc"]);
    assert.deepEqual(config.warnings, []);
    assert.equal(config.janitorIntervalMs, 0);
    assert.equal(config.reapGraceMs, 5_000);
  });
});

test("effectiveProtectedLabels lowercases and deduplicates the union", () => {
  assert.deepEqual(effectiveProtectedLabels(["Scratch", "scratch", "WISPY-FJORD"]), ["wispy-fjord", "scratch"]);
});

test("decide allows read, create, and unblocked rules", () => {
  for (const rule of ["read", "create", "unblocked"] as const) {
    assert.equal(decide({ rule, sessions: [], owned: snapshot(), config: baseConfig }).allowed, true);
  }
});

test("decide refuses blocked methods and names the method", () => {
  const decision = decide({
    rule: "blocked",
    sessions: [],
    owned: snapshot(),
    config: baseConfig,
    method: "server.stop",
  });
  assert.equal(decision.allowed, false);
  if (!decision.allowed) {
    assert.equal(decision.rule, "blocked-method");
    assert.match(decision.reason, /server\.stop/);
  }
});

test("decide gates client and lua rules on config flags", () => {
  const deniedClient = decide({ rule: "client", sessions: [], owned: snapshot(), config: baseConfig });
  assert.equal(deniedClient.allowed, false);
  if (!deniedClient.allowed) assert.equal(deniedClient.rule, "client");
  assert.equal(
    decide({ rule: "client", sessions: [], owned: snapshot(), config: { ...baseConfig, allowClientActions: true } }).allowed,
    true,
  );

  const deniedLua = decide({ rule: "lua", sessions: [], owned: snapshot(), config: baseConfig });
  assert.equal(deniedLua.allowed, false);
  if (!deniedLua.allowed) assert.equal(deniedLua.rule, "lua");
  assert.equal(
    decide({ rule: "lua", sessions: [], owned: snapshot(), config: { ...baseConfig, allowLua: true } }).allowed,
    true,
  );
});

test("decide write-session allows owned sessions and allowlisted IDs or labels", () => {
  const owned = snapshot(["session:owned"]);
  const ownedSession = { id: asSession("session:owned"), label: "work" };
  assert.equal(decide({ rule: "write-session", sessions: [ownedSession], owned, config: baseConfig }).allowed, true);

  const byId = decide({
    rule: "write-session",
    sessions: [{ id: asSession("session:abc"), label: "work" }],
    owned: snapshot(),
    config: { ...baseConfig, writeAllowlist: ["session:abc"] },
  });
  assert.equal(byId.allowed, true);

  const byLabel = decide({
    rule: "write-session",
    sessions: [{ id: asSession("session:abc"), label: "daily" }],
    owned: snapshot(),
    config: { ...baseConfig, writeAllowlist: ["daily"] },
  });
  assert.equal(byLabel.allowed, true);
});

test("decide write-session refuses unowned, wildcard, and unnamed writes", () => {
  const unowned = decide({
    rule: "write-session",
    sessions: [{ id: asSession("session:abc"), label: "work" }],
    owned: snapshot(),
    config: baseConfig,
  });
  assert.equal(unowned.allowed, false);
  if (!unowned.allowed) assert.equal(unowned.rule, "write-session");

  const wildcard = decide({
    rule: "write-session",
    sessions: [{ id: asSession("session:abc"), label: "work" }],
    owned: snapshot(),
    config: { ...baseConfig, writeAllowlist: ["*"] },
  });
  assert.equal(wildcard.allowed, false);
  if (!wildcard.allowed) assert.equal(wildcard.rule, "write-session");

  const unnamed = decide({ rule: "write-session", sessions: [], owned: snapshot(), config: baseConfig });
  assert.equal(unnamed.allowed, false);
  if (!unnamed.allowed) {
    assert.equal(unnamed.rule, "write-session");
    assert.equal(unnamed.reason, "a write must name a target session");
  }
});

test("decide close-block allows owned sessions for any block and allowlisted sessions only for recorded blocks", () => {
  const owned = snapshot(["session:owned"]);
  const anyBlock = decide({
    rule: "close-block",
    sessions: [{ id: asSession("session:owned"), label: "work" }],
    block: asBlock("block:unrecorded"),
    owned,
    config: baseConfig,
  });
  assert.equal(anyBlock.allowed, true);

  const config = { ...baseConfig, writeAllowlist: ["session:allow"] };
  const recordedSession = { id: asSession("session:allow"), label: "daily" };
  const recorded = decide({
    rule: "close-block",
    sessions: [recordedSession],
    block: asBlock("block:ran"),
    owned: snapshot([], [{ id: "block:ran", session: "session:allow" }]),
    config,
  });
  assert.equal(recorded.allowed, true);

  const otherBlock = decide({
    rule: "close-block",
    sessions: [recordedSession],
    block: asBlock("block:other"),
    owned: snapshot([], [{ id: "block:ran", session: "session:allow" }]),
    config,
  });
  assert.equal(otherBlock.allowed, false);
  if (!otherBlock.allowed) assert.equal(otherBlock.rule, "not-owned");

  const missingBlock = decide({
    rule: "close-block",
    sessions: [recordedSession],
    owned: snapshot([], [{ id: "block:ran", session: "session:allow" }]),
    config,
  });
  assert.equal(missingBlock.allowed, false);
  if (!missingBlock.allowed) assert.equal(missingBlock.rule, "not-owned");

  const empty = decide({ rule: "close-block", sessions: [], owned, config });
  assert.equal(empty.allowed, false);
  if (!empty.allowed) {
    assert.equal(empty.rule, "close-block");
    assert.equal(empty.reason, "a write must name a target session");
  }
});

test("decide kill-session allows only owned sessions and never allowlisted ones", () => {
  const owned = decide({
    rule: "kill-session",
    sessions: [{ id: asSession("session:owned"), label: "work" }],
    owned: snapshot(["session:owned"]),
    config: baseConfig,
  });
  assert.equal(owned.allowed, true);

  const allowlisted = decide({
    rule: "kill-session",
    sessions: [{ id: asSession("session:allow"), label: "daily" }],
    owned: snapshot(),
    config: { ...baseConfig, writeAllowlist: ["session:allow"] },
  });
  assert.equal(allowlisted.allowed, false);
  if (!allowlisted.allowed) {
    assert.equal(allowlisted.rule, "not-owned");
    assert.match(allowlisted.reason, /allowlisted sessions are never destroyed/);
  }

  const empty = decide({ rule: "kill-session", sessions: [], owned: snapshot(["session:owned"]), config: baseConfig });
  assert.equal(empty.allowed, false);
  if (!empty.allowed) assert.equal(empty.rule, "kill-session");
});

test("decide refuses protected labels on every write, close, and kill even when owned or allowlisted", () => {
  const cases: { label: string; protectedSessionLabels: string[] }[] = [
    { label: "wispy-fjord", protectedSessionLabels: [] },
    { label: "Wispy-Fjord", protectedSessionLabels: [] },
    { label: "scratch", protectedSessionLabels: ["scratch"] },
    { label: "SCRATCH", protectedSessionLabels: ["Scratch"] },
  ];
  for (const { label, protectedSessionLabels } of cases) {
    const config = {
      ...baseConfig,
      allowLua: true,
      allowClientActions: true,
      protectedSessionLabels,
      writeAllowlist: ["session:target", label],
    };
    const owned = snapshot(["session:target"], [{ id: "block:mine", session: "session:target" }]);
    const sessions = [{ id: asSession("session:target"), label }];
    for (const rule of ["write-session", "close-block", "kill-session", "lua", "client", "unblocked"] as const) {
      const decision = decide({ rule: rule as Rule, sessions, block: asBlock("block:mine"), owned, config });
      assert.equal(decision.allowed, false, `${rule} must refuse ${label}`);
      if (!decision.allowed) {
        assert.equal(decision.rule, "protected-session");
        assert.match(decision.reason, /is protected and cannot be modified by rex-mcp/);
      }
    }
  }
});

test("decide protected-session refuses one protected session in a multi-session write", () => {
  const decision = decide({
    rule: "write-session",
    sessions: [
      { id: asSession("session:other"), label: "other" },
      { id: asSession("session:fjord"), label: "wispy-fjord" },
    ],
    owned: snapshot(["session:other"]),
    config: baseConfig,
  });
  assert.equal(decision.allowed, false);
  if (!decision.allowed) assert.equal(decision.rule, "protected-session");
});

test("classifyMethod maps session kill methods and block.close", () => {
  assert.equal(classifyMethod("session.destroy", undefined, []), "kill-session");
  assert.equal(classifyMethod("session.close_window", undefined, []), "kill-session");
  assert.equal(classifyMethod("block.close", undefined, []), "close-block");
});

test("classifyMethod and classifyBlockMethod share the block.method classification", () => {
  assert.equal(classifyMethod("block.method", { method: "format" }, []), "read");
  assert.equal(classifyMethod("block.method", { method: "process" }, []), "read");
  assert.equal(classifyMethod("block.method", { method: "write" }, []), "write-session");
  assert.equal(classifyBlockMethod("format"), "read");
  assert.equal(classifyBlockMethod("process"), "read");
  assert.equal(classifyBlockMethod("write"), "write-session");
  for (const name of ["format", "size", "process", "write", "unknown_method"]) {
    assert.equal(classifyBlockMethod(name), classifyMethod("block.method", { method: name }, []));
  }
});

test("pane limits must be positive integers", () => {
  for (const value of [0, -1, 1.5]) {
    withTempConfig({ maxPanesPerWindow: value }, (env) => assert.throws(() => loadConfig(env), /maxPanesPerWindow/));
  }
  withTempConfig({ maxPanesPerWindow: 4 }, (env) => assert.equal(loadConfig(env).maxPanesPerWindow, 4));
});

test("raw creation methods cannot bypass placement even if listed in unblockMethods", () => {
  for (const method of ["session.new_block", "session.new_layer", "session.new_split", "session.new_window"]) {
    const rule = classifyMethod(method, {}, [method]);
    assert.equal(rule, "placement");
    assert.equal(decide({ rule, sessions: [], owned: snapshot(), config: baseConfig }).allowed, false);
  }
});
