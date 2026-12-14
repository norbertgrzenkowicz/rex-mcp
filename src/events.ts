import { createInterface, type Interface } from "node:readline";
import type { ChildProcess } from "node:child_process";
import type { BlockId, SessionId } from "./ids.js";
import { stopProcessGroup, type RexCli } from "./rex.js";

export interface LoggedEvent {
  seq: number;
  at: string;
  event: unknown;
}

export interface EventFilter {
  session?: SessionId;
  types?: readonly string[];
}

export interface PollResult {
  events: LoggedEvent[];
  cursor: number;
  dropped?: true;
}

export type RexEvent =
  | { readonly kind: "block_closed"; readonly session: SessionId; readonly block: BlockId }
  | { readonly kind: "session_destroyed"; readonly session: SessionId }
  | { readonly kind: "child_exited"; readonly session: SessionId; readonly block: BlockId; readonly exitCode?: number }
  | { readonly kind: "block_activity"; readonly session: SessionId; readonly block: BlockId; readonly name: "process_changed" | "title_changed" }
  | { readonly kind: "other"; readonly type: string; readonly session?: SessionId; readonly raw: unknown };

export type EventListener = (event: RexEvent, seq: number) => void;

type RawObj = Record<string, unknown>;

const asObj = (value: unknown): RawObj | undefined =>
  typeof value === "object" && value !== null ? (value as RawObj) : undefined;

const asSessionId = (value: unknown): SessionId | undefined =>
  typeof value === "string" && value.startsWith("session:") ? (value as SessionId) : undefined;

const asBlockId = (value: unknown): BlockId | undefined =>
  typeof value === "string" && value.startsWith("block:") ? (value as BlockId) : undefined;

export function parseRexEvent(raw: unknown): RexEvent {
  const e = asObj(raw);
  const payload = asObj(e?.payload);
  const payloadSession = sessionOfPayload(payload);
  const type = typeof e?.type === "string" ? e.type : "unknown";

  if (type === "session_destroyed" && payloadSession) {
    return { kind: "session_destroyed", session: payloadSession };
  }

  if (type === "session_event") {
    const session = asSessionId(payload?.session_id);
    const event = asObj(payload?.event);
    if (session && event) {
      const eventPayload = asObj(event.payload);
      if (event.type === "session_destroyed") {
        return { kind: "session_destroyed", session };
      }
      if (event.type === "block_closed") {
        const block = asBlockId(eventPayload?.block_id);
        if (block) return { kind: "block_closed", session, block };
      }
      if (event.type === "block_event") {
        const block = asBlockId(eventPayload?.block_id);
        if (block) {
          const name = eventPayload?.name;
          if (name === "child_exited") {
            const inner = asObj(eventPayload?.payload);
            const exitCode = inner?.exit_code;
            return {
              kind: "child_exited",
              session,
              block,
              ...(typeof exitCode === "number" ? { exitCode } : {}),
            };
          }
          if (name === "process_changed" || name === "title_changed") {
            return { kind: "block_activity", session, block, name };
          }
        }
      }
    }
  }

  const validSession = payloadSession;
  return {
    kind: "other",
    type,
    ...(validSession ? { session: validSession } : {}),
    raw,
  };
}

function sessionOfPayload(payload: RawObj | undefined): SessionId | undefined {
  const fromSession = asObj(payload?.session)?.session_id;
  return asSessionId(payload?.session_id ?? fromSession);
}

function matches(event: unknown, filter: EventFilter): boolean {
  const e = asObj(event);
  const payload = asObj(e?.payload);
  if (filter.session) {
    const session = sessionOfPayload(payload);
    if (session !== filter.session) return false;
  }
  if (filter.types?.length) {
    const innerType = asObj(payload?.event)?.type;
    return filter.types.some((t) => t === e?.type || t === innerType);
  }
  return true;
}

const MAX_BACKOFF_MS = 30_000;

export class EventLog {
  private readonly ring: (LoggedEvent | undefined)[];
  private head = 0;
  private count = 0;
  private nextSeq = 1;
  private gapSeq = 0;
  private readonly waiters = new Set<() => void>();
  private readonly listeners = new Set<EventListener>();
  private child?: ChildProcess;
  private rl?: Interface;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private startedOnce = false;
  private backoffMs = 500;

  constructor(
    private readonly rex: RexCli,
    private readonly capacity = 5000,
  ) {
    this.ring = new Array(Math.max(1, capacity));
  }

  start(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.rl?.close();
    const child = this.rex.stream(["events", "--all", "--json"]);
    this.child = child;
    this.startedOnce = true;
    const rl = createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on("line", (line) => {
      if (!line.trim()) return;
      this.backoffMs = 500;
      try {
        this.push(JSON.parse(line));
      } catch {
        this.push({ type: "rex_mcp_unparsed", line });
      }
    });
    child.on("error", () => {});
    child.on("close", () => {
      if (this.stopped) return;
      if (this.child === child) this.child = undefined;
      if (this.startedOnce || this.nextSeq > 1) this.gapSeq = this.nextSeq++;
      this.reconnectTimer = setTimeout(() => this.start(), this.backoffMs);
      this.reconnectTimer.unref();
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.rl?.close();
    this.rl = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) stopProcessGroup(child);
    for (const wake of [...this.waiters]) wake();
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private push(event: unknown): void {
    const seq = this.nextSeq++;
    const logged: LoggedEvent = { seq, at: new Date().toISOString(), event };
    const ring = this.ring;
    if (this.count < ring.length) {
      ring[(this.head + this.count) % ring.length] = logged;
      this.count++;
    } else {
      ring[this.head] = logged;
      this.head = (this.head + 1) % ring.length;
    }
    for (const wake of this.waiters) wake();
    if (this.listeners.size === 0) return;
    const parsed = parseRexEvent(event);
    for (const listener of [...this.listeners]) {
      try {
        listener(parsed, seq);
      } catch {
        // a listener must not break event ingestion
      }
    }
  }

  private oldestSeq(): number {
    return this.count > 0 ? this.ring[this.head]!.seq : this.nextSeq;
  }

  async poll(cursor: number, waitMs: number, filter: EventFilter, limit: number): Promise<PollResult> {
    if (this.stopped) return { events: [], cursor };
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (this.stopped) return { events: [], cursor };
      const oldest = this.oldestSeq();
      const rolledOver = cursor > 0 && cursor > this.nextSeq - 1;
      const dropped = cursor > 0 && (cursor < oldest - 1 || cursor < this.gapSeq || rolledOver);
      const effectiveCursor = cursor === 0 || rolledOver ? oldest - 1 : cursor;
      const events: LoggedEvent[] = [];
      let lastSeq = effectiveCursor;
      let scanned = 0;
      let matched = 0;
      const startIndex = Math.max(0, effectiveCursor - oldest + 1);
      for (let i = startIndex; i < this.count; i++) {
        const logged = this.ring[(this.head + i) % this.ring.length]!;
        lastSeq = logged.seq;
        scanned++;
        if (matches(logged.event, filter)) {
          matched++;
          if (events.length < limit) events.push(logged);
        }
      }
      let next: number;
      if (matched > limit) next = events[events.length - 1]!.seq;
      else if (scanned > 0) next = lastSeq;
      else if (rolledOver || dropped) next = this.nextSeq - 1;
      else next = cursor;
      const remaining = deadline - Date.now();
      if (this.stopped) return { events: [], cursor };
      if (events.length > 0 || dropped || remaining <= 0) {
        return dropped ? { events, cursor: next, dropped: true } : { events, cursor: next };
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        this.waiters.add(wake);
      });
    }
  }
}
