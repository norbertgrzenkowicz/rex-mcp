import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { EventLog, parseRexEvent, type EventListener, type RexEvent } from "../src/events.ts";
import { RexCli, sliceUtf8Tail } from "../src/rex.ts";

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }

  close(code: number | null = 0): void {
    this.exitCode = code;
    this.emit("close", code, null);
  }
}

function fakeRex(): { rex: RexCli; children: FakeChild[] } {
  const children: FakeChild[] = [];
  const rex = {
    stream(): ChildProcessWithoutNullStreams {
      const child = new FakeChild();
      children.push(child);
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  } as unknown as RexCli;
  return { rex, children };
}

const settle = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function feed(child: FakeChild, ...events: unknown[]): Promise<void> {
  for (const event of events) {
    child.stdout.write((typeof event === "string" ? event : JSON.stringify(event)) + "\n");
  }
  await settle();
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met before timeout");
    await settle(10);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), ms);
      timer.unref();
    }),
  ]);
}

test("parseRexEvent recognizes nested block_closed events", () => {
  const raw = {
    type: "session_event",
    payload: {
      session_id: "session:s1",
      event: { type: "block_closed", payload: { block_id: "block:b1" } },
    },
  };
  assert.deepEqual(parseRexEvent(raw), {
    kind: "block_closed",
    session: "session:s1",
    block: "block:b1",
  });
});

test("parseRexEvent recognizes top-level and nested session_destroyed events", () => {
  assert.deepEqual(parseRexEvent({ type: "session_destroyed", payload: { session_id: "session:s1" } }), {
    kind: "session_destroyed",
    session: "session:s1",
  });
  assert.deepEqual(parseRexEvent({ type: "session_destroyed", payload: { session: { session_id: "session:s2" } } }), {
    kind: "session_destroyed",
    session: "session:s2",
  });
  assert.deepEqual(
    parseRexEvent({
      type: "session_event",
      payload: { session_id: "session:s3", event: { type: "session_destroyed", payload: {} } },
    }),
    { kind: "session_destroyed", session: "session:s3" },
  );
});

test("parseRexEvent recognizes child_exited with and without exit code", () => {
  const withCode = {
    type: "session_event",
    payload: {
      session_id: "session:s1",
      event: {
        type: "block_event",
        payload: { block_id: "block:b1", name: "child_exited", payload: { exit_code: 3 } },
      },
    },
  };
  assert.deepEqual(parseRexEvent(withCode), {
    kind: "child_exited",
    session: "session:s1",
    block: "block:b1",
    exitCode: 3,
  });
  const withoutCode = {
    type: "session_event",
    payload: {
      session_id: "session:s1",
      event: {
        type: "block_event",
        payload: { block_id: "block:b1", name: "child_exited" },
      },
    },
  };
  const parsed = parseRexEvent(withoutCode);
  assert.deepEqual(parsed, { kind: "child_exited", session: "session:s1", block: "block:b1" });
  assert.equal("exitCode" in parsed, false);
});

test("parseRexEvent recognizes process_changed and title_changed block activity", () => {
  for (const name of ["process_changed", "title_changed"] as const) {
    assert.deepEqual(
      parseRexEvent({
        type: "session_event",
        payload: {
          session_id: "session:s1",
          event: { type: "block_event", payload: { block_id: "block:b1", name } },
        },
      }),
      { kind: "block_activity", session: "session:s1", block: "block:b1", name },
    );
  }
});

test("parseRexEvent falls back to other for unknown and malformed events", () => {
  const rawPing = { type: "ping", payload: { session_id: "session:s1" } };
  assert.deepEqual(parseRexEvent(rawPing), {
    kind: "other",
    type: "ping",
    session: "session:s1",
    raw: rawPing,
  });

  const rawNonString = { type: 42 };
  assert.deepEqual(parseRexEvent(rawNonString), {
    kind: "other",
    type: "unknown",
    raw: rawNonString,
  });

  assert.deepEqual(parseRexEvent(null), { kind: "other", type: "unknown", raw: null });

  const badBlock = {
    type: "session_event",
    payload: {
      session_id: "session:s1",
      event: { type: "block_closed", payload: { block_id: "not-a-block" } },
    },
  };
  assert.equal(parseRexEvent(badBlock).kind, "other");

  const unknownBlockEvent = {
    type: "session_event",
    payload: {
      session_id: "session:s1",
      event: { type: "block_event", payload: { block_id: "block:b1", name: "mystery" } },
    },
  };
  assert.deepEqual(parseRexEvent(unknownBlockEvent), {
    kind: "other",
    type: "session_event",
    session: "session:s1",
    raw: unknownBlockEvent,
  });

  const badSession = {
    type: "session_event",
    payload: {
      session_id: "bogus",
      event: { type: "session_destroyed" },
    },
  };
  assert.deepEqual(parseRexEvent(badSession), {
    kind: "other",
    type: "session_event",
    raw: badSession,
  });

  const badTopSession = { type: "session_destroyed", payload: { session_id: "bogus" } };
  assert.deepEqual(parseRexEvent(badTopSession), {
    kind: "other",
    type: "session_destroyed",
    raw: badTopSession,
  });
});

test("ring rollover keeps cursor 0 lossless and marks stale cursors dropped", async () => {
  const { rex, children } = fakeRex();
  const log = new EventLog(rex, 3);
  log.start();
  const child = children[0]!;
  try {
    await feed(child, ...Array.from({ length: 5 }, (_, i) => ({ type: "ping", n: i + 1 })));

    const fromZero = await log.poll(0, 0, {}, 10);
    assert.deepEqual(fromZero.events.map((e) => e.seq), [3, 4, 5]);
    assert.equal(fromZero.dropped, undefined);

    const atOldestMinusOne = await log.poll(2, 0, {}, 10);
    assert.deepEqual(atOldestMinusOne.events.map((e) => e.seq), [3, 4, 5]);
    assert.equal(atOldestMinusOne.dropped, undefined);

    const behind = await log.poll(1, 0, {}, 10);
    assert.deepEqual(behind.events.map((e) => e.seq), [3, 4, 5]);
    assert.equal(behind.dropped, true);

    const future = await log.poll(10, 0, {}, 10);
    assert.equal(future.dropped, true);
    assert.deepEqual(future.events.map((e) => e.seq), [3, 4, 5]);
    assert.equal(future.cursor, 5);

    const recovered = await log.poll(5, 0, {}, 10);
    assert.equal(recovered.dropped, undefined);
    assert.deepEqual(recovered.events, []);
    assert.equal(recovered.cursor, 5);

    const waiting = log.poll(0, 2_000, { types: ["future"] }, 10);
    await settle();
    await feed(child, { type: "future" });
    const longPolled = await withTimeout(waiting, 1_000);
    assert.equal(longPolled.dropped, undefined);
    assert.deepEqual(longPolled.events.map((e) => e.event), [{ type: "future" }]);
  } finally {
    log.stop();
  }
});

test("limit pagination advances the cursor through buffered events", async () => {
  const { rex, children } = fakeRex();
  const log = new EventLog(rex, 10);
  log.start();
  try {
    await feed(children[0]!, ...Array.from({ length: 5 }, (_, i) => ({ type: "ping", n: i + 1 })));

    const p1 = await log.poll(0, 0, {}, 2);
    assert.deepEqual(p1.events.map((e) => e.seq), [1, 2]);
    assert.equal(p1.cursor, 2);

    const p2 = await log.poll(p1.cursor, 0, {}, 2);
    assert.deepEqual(p2.events.map((e) => e.seq), [3, 4]);
    assert.equal(p2.cursor, 4);

    const p3 = await log.poll(p2.cursor, 0, {}, 2);
    assert.deepEqual(p3.events.map((e) => e.seq), [5]);
    assert.equal(p3.cursor, 5);

    const p4 = await log.poll(p3.cursor, 0, {}, 2);
    assert.deepEqual(p4.events, []);
    assert.equal(p4.cursor, 5);
  } finally {
    log.stop();
  }
});

test("stop cancels reconnect and resolves a blocked poll immediately", async () => {
  const { rex, children } = fakeRex();
  const log = new EventLog(rex);
  log.start();
  const child = children[0]!;
  try {
    await feed(child, { type: "ping" });
    child.close(0);
    const waiting = log.poll(0, 60_000, { types: ["never"] }, 10);
    await settle();
    const started = Date.now();
    log.stop();
    const result = await withTimeout(waiting, 1_000);
    assert.ok(Date.now() - started < 500);
    assert.deepEqual(result, { events: [], cursor: 0 });
    await settle(650);
    assert.equal(children.length, 1);
  } finally {
    log.stop();
  }
});

test("unexpected stream close marks pre-gap cursors dropped and reconnects", async () => {
  const { rex, children } = fakeRex();
  const log = new EventLog(rex);
  log.start();
  try {
    const first = children[0]!;
    await feed(first, { type: "ping" });
    const initial = await log.poll(0, 0, {}, 10);
    assert.equal(initial.cursor, 1);

    first.close(1);

    const gap = await log.poll(1, 0, {}, 10);
    assert.equal(gap.dropped, true);
    assert.equal(gap.cursor, 2);

    const noSpin = await log.poll(gap.cursor, 30, {}, 10);
    assert.equal(noSpin.dropped, undefined);
    assert.deepEqual(noSpin.events, []);
    assert.equal(noSpin.cursor, 2);

    await waitFor(() => children.length === 2);
    const second = children[1]!;
    await feed(second, { type: "pong" });

    const afterGap = await log.poll(1, 0, {}, 10);
    assert.equal(afterGap.dropped, true);
    assert.deepEqual(afterGap.events.map((e) => e.seq), [3]);
    assert.equal(afterGap.cursor, 3);

    const clean = await log.poll(3, 0, {}, 10);
    assert.equal(clean.dropped, undefined);
  } finally {
    log.stop();
  }
});

test("subscribe delivers parsed events until unsubscribed", async () => {
  const { rex, children } = fakeRex();
  const log = new EventLog(rex);
  log.start();
  try {
    const child = children[0]!;
    const seen: { event: RexEvent; seq: number }[] = [];
    const listener: EventListener = (event, seq) => seen.push({ event, seq });
    const unsubscribe = log.subscribe(listener);
    log.subscribe(() => {
      throw new Error("listener failure");
    });

    await feed(
      child,
      {
        type: "session_event",
        payload: {
          session_id: "session:s1",
          event: { type: "block_closed", payload: { block_id: "block:b1" } },
        },
      },
      { type: "ping" },
    );

    assert.deepEqual(seen, [
      { event: { kind: "block_closed", session: "session:s1", block: "block:b1" }, seq: 1 },
      { event: { kind: "other", type: "ping", raw: { type: "ping" } }, seq: 2 },
    ]);

    unsubscribe();
    unsubscribe();
    await feed(child, { type: "later" });
    assert.equal(seen.length, 2);
  } finally {
    log.stop();
  }
});

test("sliceUtf8Tail never splits multi-byte characters", () => {
  const text = "zażółć gęślą jaźń 😀🚀";
  const buf = Buffer.from(text, "utf8");
  assert.deepEqual(sliceUtf8Tail(buf, buf.length + 10), { text, droppedBytes: 0 });
  assert.deepEqual(sliceUtf8Tail(buf, buf.length), { text, droppedBytes: 0 });

  const emoji = Buffer.from("😀", "utf8");
  assert.deepEqual(sliceUtf8Tail(emoji, 3), { text: "", droppedBytes: 4 });
  assert.deepEqual(sliceUtf8Tail(emoji, 1), { text: "", droppedBytes: 4 });

  const polish = Buffer.from("żółw", "utf8");
  assert.deepEqual(sliceUtf8Tail(polish, 5), { text: "ółw", droppedBytes: 2 });
  assert.deepEqual(sliceUtf8Tail(polish, 6), { text: "ółw", droppedBytes: 2 });

  for (let max = 0; max <= buf.length; max++) {
    const result = sliceUtf8Tail(buf, max);
    assert.equal(result.text.includes("\uFFFD"), false, `max=${max}`);
    assert.ok(buf.subarray(result.droppedBytes).equals(Buffer.from(result.text, "utf8")), `max=${max}`);
  }
});

test("RexCli.exec bounds stdout and drops a partial UTF-8 head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-mcp-stdout-"));
  const cli = new RexCli(process.execPath);
  try {
    const large = join(dir, "large.cjs");
    writeFileSync(large, `process.stdout.write("zażółć gęślą jaźń 😀 ".repeat(40000));`);
    const full = await cli.exec([large]);
    assert.ok(Buffer.byteLength(full.stdout) > 500_000);
    assert.equal(full.stdoutTruncated, undefined);
    assert.equal(full.stdoutDroppedBytes, undefined);

    const expected = sliceUtf8Tail(Buffer.from(full.stdout, "utf8"), 64);
    const cut = await cli.exec([large], { maxStdoutBytes: 64 });
    assert.equal(cut.stdoutTruncated, true);
    assert.equal(cut.stdoutDroppedBytes, expected.droppedBytes);
    assert.equal(cut.stdout, expected.text);
    assert.equal(cut.stdout.includes("\uFFFD"), false);
    assert.ok(Buffer.byteLength(cut.stdout) <= 64);

    const small = join(dir, "small.cjs");
    writeFileSync(small, `process.stdout.write("zażółć 😀");`);
    const kept = await cli.exec([small], { maxStdoutBytes: 100 });
    assert.equal(kept.stdout, "zażółć 😀");
    assert.equal(kept.stdoutTruncated, undefined);
    assert.equal(kept.stdoutDroppedBytes, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
