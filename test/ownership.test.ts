import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BlockId, SessionId } from "../src/ids.ts";
import { Ownership } from "../src/ownership.ts";

const asSession = (id: string) => id as SessionId;
const asBlock = (id: string) => id as BlockId;

function tempStore(): { file: string; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-ownstore-"));
  return {
    file: join(dir, "owned.json"),
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("add is idempotent, stores createdAt, and is visible to another instance", () => {
  const { file, cleanup } = tempStore();
  const a = new Ownership(file);
  a.add(asSession("session:one"), 1234);
  a.add(asSession("session:one"), 9999);
  assert.equal(a.has(asSession("session:one")), true);
  assert.deepEqual(a.list(), [asSession("session:one")]);
  assert.deepEqual(a.snapshot().sessions.get(asSession("session:one")), {
    id: asSession("session:one"),
    createdAt: 1234,
  });

  const b = new Ownership(file);
  assert.equal(b.has(asSession("session:one")), true);
  b.add(asSession("session:two"));
  assert.deepEqual(a.list().sort(), [asSession("session:one"), asSession("session:two")]);
  cleanup();
});

test("session and block IDs with reserved characters round-trip", () => {
  const { file, cleanup } = tempStore();
  const owned = new Ownership(file);
  const session = asSession("session:a/b:c d");
  const block = asBlock("block:x/y:z");
  owned.add(session);
  owned.addBlock(block, session);
  const other = new Ownership(file);
  assert.equal(other.has(session), true);
  assert.deepEqual(other.snapshot().blocks.get(block), {
    id: block,
    session,
    reapable: false,
    createdAt: other.getBlock(block)?.createdAt,
  });
  cleanup();
});

test("blocks default to non-reapable, keep createdAt, and rewrite only on real change", () => {
  const { file, cleanup } = tempStore();
  const owned = new Ownership(file);
  const session = asSession("session:s");
  const block = asBlock("block:b");
  assert.equal(owned.getBlock(block), undefined);
  assert.equal(owned.hasBlock(block), false);

  owned.addBlock(block, session, { createdAt: 100 });
  assert.equal(owned.hasBlock(block), true);
  assert.deepEqual(owned.getBlock(block), { id: block, session, reapable: false, createdAt: 100 });
  assert.equal(owned.listBlocks().length, 1);

  owned.addBlock(block, session, { createdAt: 200 });
  assert.equal(owned.getBlock(block)?.createdAt, 100);

  owned.addBlock(block, asSession("session:other"), { createdAt: 300 });
  assert.deepEqual(owned.getBlock(block), {
    id: block,
    session: asSession("session:other"),
    reapable: false,
    createdAt: 300,
  });

  owned.addBlock(block, asSession("session:other"), { reapable: true, createdAt: 400 });
  assert.deepEqual(owned.getBlock(block), {
    id: block,
    session: asSession("session:other"),
    reapable: true,
    createdAt: 400,
  });
  cleanup();
});

test("removeBlock returns the removed record and undefined when missing", () => {
  const { file, cleanup } = tempStore();
  const owned = new Ownership(file);
  const block = asBlock("block:b");
  owned.addBlock(block, asSession("session:s"), { reapable: true, createdAt: 7 });
  assert.deepEqual(owned.removeBlock(block), {
    id: block,
    session: asSession("session:s"),
    reapable: true,
    createdAt: 7,
  });
  assert.equal(owned.removeBlock(block), undefined);
  assert.equal(owned.hasBlock(block), false);
  cleanup();
});

test("remove drops the session and only its blocks and returns them", () => {
  const { file, cleanup } = tempStore();
  const owned = new Ownership(file);
  const s1 = asSession("session:s1");
  const s2 = asSession("session:s2");
  const b1 = asBlock("block:b1");
  const b2 = asBlock("block:b2");
  const b3 = asBlock("block:b3");
  owned.add(s1);
  owned.add(s2);
  owned.addBlock(b1, s1, { createdAt: 1 });
  owned.addBlock(b2, s1, { createdAt: 2 });
  owned.addBlock(b3, s2, { createdAt: 3 });

  const removed = owned.remove(s1);
  assert.deepEqual(
    removed.map((b) => b.id).sort(),
    [b1, b2],
  );
  assert.equal(owned.has(s1), false);
  assert.equal(owned.hasBlock(b1), false);
  assert.equal(owned.hasBlock(b2), false);
  assert.equal(owned.has(s2), true);
  assert.equal(owned.hasBlock(b3), true);
  cleanup();
});

test("prune removes dead sessions and blocks and reports counts", () => {
  const { file, cleanup } = tempStore();
  const owned = new Ownership(file);
  const live = asSession("session:live");
  const dead = asSession("session:dead");
  const allow = asSession("session:allow");
  const bLive = asBlock("block:live");
  const bDeadInLive = asBlock("block:dead-in-live");
  const bInAllow = asBlock("block:in-allow");
  const bOrphan = asBlock("block:orphan");
  owned.add(live);
  owned.add(dead);
  owned.addBlock(bLive, live);
  owned.addBlock(bDeadInLive, live);
  owned.addBlock(bInAllow, allow);
  owned.addBlock(bOrphan, dead);

  const result = owned.prune(
    new Set([live, allow]),
    new Map([[live, new Set([bLive])]]),
  );
  assert.deepEqual(result, { sessions: 1, blocks: 2 });
  assert.equal(owned.has(dead), false);
  assert.equal(owned.has(live), true);
  assert.equal(owned.hasBlock(bLive), true);
  assert.equal(owned.hasBlock(bDeadInLive), false);
  assert.equal(owned.hasBlock(bInAllow), true, "blocks in live sessions without a live set are kept");
  assert.equal(owned.hasBlock(bOrphan), false);
  cleanup();
});

test("prune removes only stale tmp files and ignores dotfiles", () => {
  const { file, cleanup } = tempStore();
  const owned = new Ownership(file);
  const live = asSession("session:live");
  owned.add(live);
  const storeDir = `${file}.d`;
  const staleTmp = join(storeDir, "s.old.999.tmp");
  const freshTmp = join(storeDir, "s.new.999.tmp");
  writeFileSync(staleTmp, "partial");
  writeFileSync(freshTmp, "partial");
  const old = new Date(Date.now() - 120_000);
  utimesSync(staleTmp, old, old);
  const snapshot = owned.snapshot();
  assert.equal(snapshot.sessions.size, 1);
  assert.equal(snapshot.blocks.size, 0);

  const result = owned.prune(new Set([live]), undefined, { now: Date.now(), staleTmpMs: 60_000 });
  assert.deepEqual(result, { sessions: 0, blocks: 0 });
  assert.equal(existsSync(staleTmp), false);
  assert.equal(existsSync(freshTmp), true);
  cleanup();
});

test("legacy array and object files import once with non-reapable blocks", () => {
  const { file, cleanup } = tempStore();
  writeFileSync(file, JSON.stringify(["session:legacy"]) + "\n");
  const first = new Ownership(file);
  assert.deepEqual(first.list(), [asSession("session:legacy")]);
  assert.deepEqual(first.listBlocks(), []);
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(["session:legacy"]) + "\n");
  assert.equal(existsSync(join(`${file}.d`, ".imported")), true);

  writeFileSync(file, JSON.stringify(["session:changed"]) + "\n");
  const second = new Ownership(file);
  assert.deepEqual(second.list(), [asSession("session:legacy")]);
  cleanup();

  const objectStore = tempStore();
  writeFileSync(
    objectStore.file,
    JSON.stringify({
      sessions: ["session:a"],
      blocks: [{ id: "block:b", session: "session:allow" }],
    }),
  );
  const owned = new Ownership(objectStore.file);
  assert.deepEqual(owned.list(), [asSession("session:a")]);
  assert.deepEqual(owned.getBlock(asBlock("block:b")), {
    id: asBlock("block:b"),
    session: asSession("session:allow"),
    reapable: false,
    createdAt: owned.getBlock(asBlock("block:b"))?.createdAt,
  });
  objectStore.cleanup();
});

test("legacy import rejects invalid JSON and malformed entries", () => {
  const badJson = tempStore();
  writeFileSync(badJson.file, "{not json");
  assert.throws(() => new Ownership(badJson.file), /not valid JSON/);
  assert.equal(existsSync(join(`${badJson.file}.d`, ".imported")), false);
  badJson.cleanup();

  const badEntry = tempStore();
  writeFileSync(badEntry.file, JSON.stringify([42]));
  assert.throws(() => new Ownership(badEntry.file), /session: ID/);
  badEntry.cleanup();

  const badBlock = tempStore();
  writeFileSync(badBlock.file, JSON.stringify({ sessions: [], blocks: [null] }));
  assert.throws(() => new Ownership(badBlock.file), /malformed block entry/);
  badBlock.cleanup();
});

test("store directory is private and entity files are owner-only", () => {
  const { file, cleanup } = tempStore();
  const owned = new Ownership(file);
  owned.add(asSession("session:s"));
  owned.addBlock(asBlock("block:b"), asSession("session:s"));
  const storeDir = `${file}.d`;
  assert.equal(statSync(storeDir).mode & 0o777, 0o700);
  const files = readdirSync(storeDir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 2);
  for (const name of files) {
    assert.equal(statSync(join(storeDir, name)).mode & 0o777, 0o600, name);
  }
  cleanup();
});

test("concurrent processes never clobber each other's sessions or blocks", async () => {
  const { file, cleanup } = tempStore();
  const workerScript = `
    import { Ownership } from "./src/ownership.ts";
    const file = process.env.TEST_FILE;
    const worker = process.env.TEST_WORKER;
    const owned = new Ownership(file);
    for (let i = 0; i < 5; i++) {
      const sid = "session:w" + worker + "-" + i;
      const bid = "block:w" + worker + "-" + i;
      owned.add(sid);
      owned.addBlock(bid, sid, { reapable: true });
    }
  `;
  const workers = [0, 1, 2, 3].map(
    (w) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", workerScript], {
          env: { ...process.env, TEST_FILE: file, TEST_WORKER: String(w) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${w} exited ${code}: ${stderr}`))));
      }),
  );
  await Promise.all(workers);
  const owned = new Ownership(file);
  assert.equal(owned.list().length, 20);
  assert.equal(owned.listBlocks().length, 20);
  cleanup();
});

test("readOnly Ownership reads legacy state without mutating disk and prune respects observedBefore", () => {
  const { file, cleanup } = tempStore();
  writeFileSync(file, JSON.stringify(["session:legacy"]) + "\n");
  const ro = new Ownership(file, { readOnly: true });
  assert.deepEqual(ro.list(), [asSession("session:legacy")]);
  assert.equal(existsSync(`${file}.d`), false);

  const rw = new Ownership(file);
  rw.add(asSession("session:new"), 2_000);
  rw.addBlock(asBlock("block:new"), asSession("session:new"), { createdAt: 2_000 });
  const pruned = rw.prune(new Set([asSession("session:legacy")]), undefined, { observedBefore: 1_500 });
  assert.deepEqual(pruned, { sessions: 0, blocks: 0 });
  assert.equal(rw.has(asSession("session:new")), true);
  assert.equal(rw.hasBlock(asBlock("block:new")), true);
  cleanup();
});
