import type { Config } from "./config.js";
import type { EventLog } from "./events.js";
import { parseBlockId, parseSessionId, parseWindowId, type BlockId, type SessionId, type WindowId } from "./ids.js";
import type { Ownership, OwnershipSnapshot } from "./ownership.js";
import { decide, effectiveProtectedLabels, requireMainLabel, type SessionRef } from "./policy.js";
import { planPlacement, type SessionView, type SplitDirection, type PlacementPlan } from "./placement.js";
import { RexError, sliceUtf8Tail, type RexCli } from "./rex.js";

export interface CallerContext {
  readonly session: SessionId;
  readonly block: BlockId;
}

export interface RunRequest {
  readonly command: readonly string[];
  readonly cwd?: string;
  readonly split?: SplitDirection;
  readonly anchorBlock?: BlockId;
  readonly ratio?: number;
  readonly label: string;
  readonly task?: string;
  readonly role?: "agent" | "helper";
  readonly keepOpen?: boolean;
  readonly waitSeconds?: number;
  readonly closeOnTimeout?: boolean;
  readonly tailLines?: number;
  readonly maxBytes?: number;
}

export interface WaitOutcome {
  readonly done: boolean;
  readonly timed_out: boolean;
  readonly exit_code?: number;
  readonly match?: string;
  readonly closed?: true;
}

export interface RunOutcome {
  readonly session_id: SessionId;
  readonly block_ids: BlockId[];
  readonly window_id?: WindowId;
  readonly window_label?: string;
  readonly split?: SplitDirection;
  readonly anchor_block?: BlockId;
  readonly output?: string;
  readonly capture_error?: string;
  readonly closed?: boolean;
  readonly close_error?: string;
  readonly wait?: WaitOutcome;
}

export function rexWindowNewArgs(input: {
  session: string;
  windowLabel: string;
  cwd?: string;
  keepOpen?: boolean;
  command: readonly string[];
}): string[] {
  return [
    "window", "new", "-s", input.session, input.windowLabel,
    "--focus=false", "--json",
    ...(input.cwd ? ["-c", input.cwd] : []),
    ...(input.keepOpen ? ["--keep-open"] : []),
    "--",
    ...input.command,
  ];
}

export function rexRunArgs(input: {
  session: string;
  block: BlockId;
  cwd?: string;
  split: SplitDirection;
  ratio?: number;
  label?: string;
  keepOpen?: boolean;
  command: readonly string[];
}): string[] {
  return [
    "run", "--json", "--focus=false", "-s", input.session,
    "-b", input.block,
    ...(input.cwd ? ["-c", input.cwd] : []),
    `--split=${input.split}`,
    ...(input.ratio !== undefined ? ["--ratio", String(input.ratio)] : []),
    ...(input.label ? ["--label", input.label] : []),
    ...(input.keepOpen ? ["--keep-open"] : []),
    "--",
    ...input.command,
  ];
}

export interface CaptureOptions {
  format?: "text" | "html" | "vt";
  tail_lines?: number;
  unwrap?: boolean;
  max_bytes?: number;
  timeoutMs?: number;
}

export async function captureAt(
  rex: Pick<RexCli, "exec">,
  session: SessionId,
  block: BlockId | undefined,
  o: CaptureOptions,
): Promise<string> {
  const max = o.max_bytes ?? 200_000;
  const args = [
    "capture", "-s", session, ...(block ? ["-b", block] : []),
    "--trim", `--format=${o.format ?? "text"}`, ...(o.unwrap ? ["--unwrap"] : []),
  ];
  const r = await rex.exec(args, {
    timeoutMs: o.timeoutMs,
    maxStdoutBytes: o.tail_lines !== undefined ? Math.max(max * 4, 2_000_000) : max,
  });
  if (r.timedOut) throw new RexError(args, r.code, r.stderr || "timed out", r.stdout);
  if (r.code !== 0) throw new RexError(args, r.code, r.stderr, r.stdout);
  if (o.tail_lines !== undefined) {
    const text = r.stdout.replace(/\n$/, "").split("\n").slice(-o.tail_lines).join("\n");
    const tail = sliceUtf8Tail(Buffer.from(text, "utf8"), max);
    return tail.droppedBytes > 0
      ? `[rex-mcp: truncated ${tail.droppedBytes} bytes from the front]\n${tail.text}`
      : tail.text;
  }
  if (r.stdoutTruncated) {
    return `[rex-mcp: truncated ${r.stdoutDroppedBytes ?? 0} bytes from the front]\n${r.stdout}`;
  }
  return r.stdout;
}

export interface SweepSessionFact {
  readonly id: SessionId;
  readonly label: string;
}

export interface SweepBlockFact {
  readonly id: BlockId;
  readonly session: SessionId;
  readonly creatorName?: string;
  readonly exited: boolean;
}

export interface SweepPlan {
  readonly closeBlocks: readonly { readonly session: SessionId; readonly block: BlockId }[];
  readonly killSessions: readonly SessionId[];
  readonly pruneSessions: readonly SessionId[];
  readonly pruneBlocks: readonly BlockId[];
  readonly skipped: readonly {
    readonly id: string;
    readonly reason: "protected" | "not-reapable" | "in-flight" | "running" | "grace";
  }[];
}

export interface SweepReport {
  readonly at: string;
  readonly dryRun?: true;
  readonly prunedSessions: number;
  readonly prunedBlocks: number;
  readonly closedBlocks: readonly BlockId[];
  readonly killedSessions: readonly SessionId[];
  readonly skipped: SweepPlan["skipped"];
  readonly errors: readonly string[];
}

export interface SweepPlanInput {
  readonly owned: OwnershipSnapshot;
  readonly liveSessions: ReadonlyMap<SessionId, SweepSessionFact>;
  readonly liveBlocksBySession: ReadonlyMap<SessionId, ReadonlyMap<BlockId, SweepBlockFact>>;
  readonly exitedSince: ReadonlyMap<BlockId, number>;
  readonly emptySince?: ReadonlyMap<SessionId, number>;
  readonly inFlight: ReadonlySet<BlockId>;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly config: Pick<Config, "protectedSessionLabels" | "reapGraceMs">;
  readonly now: number;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function planSweep(input: SweepPlanInput): SweepPlan {
  const { owned, liveSessions, liveBlocksBySession, exitedSince, emptySince, inFlight, config, now } = input;
  const checkPidAlive = input.isPidAlive ?? defaultIsPidAlive;
  const closeBlocks: { session: SessionId; block: BlockId }[] = [];
  const killSessions: SessionId[] = [];
  const pruneSessions: SessionId[] = [];
  const pruneBlocks: BlockId[] = [];
  const skipped: { id: string; reason: SweepPlan["skipped"][number]["reason"] }[] = [];
  const policyConfig = {
    writeAllowlist: [] as string[],
    allowLua: false,
    allowClientActions: false,
    protectedSessionLabels: config.protectedSessionLabels,
  };

  for (const id of owned.sessions.keys()) {
    if (!liveSessions.has(id)) pruneSessions.push(id);
  }

  for (const block of owned.blocks.values()) {
    const liveBlocks = liveBlocksBySession.get(block.session);
    if (!liveSessions.has(block.session) || (liveBlocksBySession.has(block.session) && !liveBlocks?.has(block.id))) {
      pruneBlocks.push(block.id);
      continue;
    }
    if (!block.reapable) {
      skipped.push({ id: block.id, reason: "not-reapable" });
      continue;
    }
    if (inFlight.has(block.id) || (block.holderPid !== undefined && checkPidAlive(block.holderPid))) {
      skipped.push({ id: block.id, reason: "in-flight" });
      continue;
    }
    const liveSession = liveSessions.get(block.session)!;
    const decision = decide({
      rule: "close-block",
      sessions: [liveSession],
      block: block.id,
      owned,
      config: policyConfig,
    });
    if (!decision.allowed) {
      skipped.push({ id: block.id, reason: "protected" });
      continue;
    }
    const fact = liveBlocks?.get(block.id);
    if (!fact || !fact.exited) {
      skipped.push({ id: block.id, reason: "running" });
      continue;
    }
    const exitedAt = exitedSince.get(block.id);
    if (exitedAt === undefined || now - exitedAt < config.reapGraceMs) {
      skipped.push({ id: block.id, reason: "grace" });
      continue;
    }
    closeBlocks.push({ session: block.session, block: block.id });
  }

  for (const session of owned.sessions.values()) {
    if (!liveSessions.has(session.id)) continue;
    const liveBlocks = liveBlocksBySession.get(session.id);
    if (!liveBlocks || liveBlocks.size > 0) continue;
    const liveSession: SessionRef = liveSessions.get(session.id)!;
    const decision = decide({
      rule: "kill-session",
      sessions: [liveSession],
      owned,
      config: policyConfig,
    });
    if (!decision.allowed) {
      skipped.push({ id: session.id, reason: "protected" });
      continue;
    }
    const emptyAt = emptySince?.get(session.id) ?? session.createdAt;
    if (now - emptyAt < config.reapGraceMs) {
      skipped.push({ id: session.id, reason: "grace" });
      continue;
    }
    killSessions.push(session.id);
  }

  return { closeBlocks, killSessions, pruneSessions, pruneBlocks, skipped };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isGoneError(err: unknown): boolean {
  if (!(err instanceof RexError)) return false;
  return /not[_ ]found|session_not_found|no such|does not exist/i.test(`${err.stderr}\n${err.stdout}`);
}

type Destination = {
  session: SessionId;
  placement: Exclude<PlacementPlan, { kind: "full" }>;
} | {
  placement: { kind: "new-session"; windowLabel: string };
};

function isAgent(req: RunRequest): boolean {
  if (req.role === "agent") return true;
  const [program = "", ...args] = req.command;
  const executable = program.split("/").pop() ?? "";
  const agent = /^(?:.*\/)?(?:claude|codex|opencode|gemini|cursor-agent|agy)$/i;
  if (agent.test(executable)) return true;
  if (/^(env|command|exec|npx|bunx)$/.test(executable)) return args.some((arg) => agent.test(arg));
  if (/^(sh|bash|zsh|fish)$/.test(executable)) {
    return args.some((arg) => arg.split(/[\s;&|]+/).some((word) => agent.test(word)));
  }
  return false;
}

interface LifecycleDeps {
  rex: RexCli;
  owned: Ownership;
  events?: Pick<EventLog, "subscribe">;
  config: Config;
  callerContext?: CallerContext;
}

export class Lifecycle {
  private readonly rex: RexCli;
  private readonly owned: Ownership;
  private readonly events?: Pick<EventLog, "subscribe">;
  private readonly config: Config;
  private readonly callerContext?: CallerContext;
  private creationQueue = Promise.resolve();
  private readonly inFlight = new Set<BlockId>();
  private readonly exitedSince = new Map<BlockId, number>();
  private readonly emptySince = new Map<SessionId, number>();
  private readonly reapTimers = new Map<BlockId, ReturnType<typeof setTimeout>>();
  private janitorTimer?: ReturnType<typeof setInterval>;
  private unsubscribeEvents?: () => void;
  private sweepInFlight?: Promise<SweepReport>;
  lastSweep?: SweepReport;

  constructor(deps: LifecycleDeps) {
    this.rex = deps.rex;
    this.owned = deps.owned;
    this.events = deps.events;
    this.config = deps.config;
    this.callerContext = deps.callerContext;
  }

  private async destination(session: SessionId, req: RunRequest, agent: boolean): Promise<Destination> {
    const readView = async (id: SessionId) => {
      const view = await this.rex.json<SessionView & { label: string }>(["api", "call", "-s", id, "session.view"]);
      if (!view?.label) throw new Error("Missing Rex session layout");
      return view;
    };
    const view = await readView(session);
    const project = view.label.trim();
    requireMainLabel(project);
    const input = {
      blockLabel: req.label,
      maxPanesPerWindow: this.config.maxPanesPerWindow,
      explicitSplit: req.split,
      explicitRatio: req.ratio,
      ownedBlocks: this.owned.snapshot().blocks,
    };
    const placement = planPlacement({
      ...input,
      view,
      role: agent ? "agent" : "helper",
      anchorBlock: req.anchorBlock ?? (this.callerContext?.session === session ? this.callerContext.block : undefined),
    });
    if (placement.kind !== "full") return { session, placement };
    if (agent) throw new Error("policy: main session is full. Free a main pane before starting a coding agent.");
    if (!project || project.startsWith("-")) throw new Error("Invalid project label for overflow");

    const { sessions } = await this.rex.json<{ sessions: { session_id: string; label: string }[] }>(["ls", "--json"]);
    const base = `${project} Runners`;
    const runners = new Map<number, typeof sessions[number]>();
    for (const entry of sessions) {
      const name = entry.label.trim().toLowerCase();
      if (!name.startsWith(base.toLowerCase())) continue;
      const suffix = name.slice(base.length);
      if (suffix && !/^ [1-9]\d*$/.test(suffix)) continue;
      const number = suffix ? Number(suffix) : 1;
      if (runners.has(number)) throw new Error(`Ambiguous overflow session: ${entry.label}`);
      runners.set(number, entry);
    }
    for (const [, match] of [...runners].sort(([a], [b]) => a - b)) {
      const id = parseSessionId(match.session_id);
      const runner = await readView(id);
      if (runner.label !== match.label) throw new Error("Overflow session changed during placement");
      const next = planPlacement({ ...input, view: runner, overflow: true });
      if (next.kind === "full") continue;
      const decision = decide({
        rule: "write-session", sessions: [{ id, label: match.label }],
        owned: this.owned.snapshot(), config: this.config,
      });
      if (!decision.allowed) throw new Error(`policy: refused by rule ${decision.rule}: ${decision.reason}`);
      return { session: id, placement: next };
    }
    let number = 1;
    while (runners.has(number)) number++;
    const label = number === 1 ? base : `${base} ${number}`;
    if (effectiveProtectedLabels(this.config.protectedSessionLabels).includes(label.toLowerCase())) {
      throw new Error(`policy: protected-session: ${label}`);
    }
    return { placement: { kind: "new-session", windowLabel: label } };
  }

  private async createPane(main: SessionId, req: RunRequest) {
    const agent = isAgent(req);
    const destination = await this.destination(main, req, agent);
    const { placement } = destination;
    const label = req.label;
    const keepOpen = req.keepOpen || req.waitSeconds !== undefined;
    let session: SessionId;
    type CreatedWindow = { block_ids?: string[]; window_id?: string };
    let created: CreatedWindow;
    if ("session" in destination) {
      session = destination.session;
      const common = { session, cwd: req.cwd, keepOpen, command: req.command };
      const plan = destination.placement;
      created = await this.rex.json(plan.kind === "split"
        ? rexRunArgs({ ...common, block: plan.anchor, split: plan.direction, ratio: plan.ratio, label })
        : rexWindowNewArgs({ ...common, windowLabel: plan.windowLabel }));
    } else {
      const name = destination.placement.windowLabel;
      const result = await this.rex.json<{ session_id: string; initial_windows: CreatedWindow[] }>([
        "new", name, "--json", "--window", name,
        ...(req.cwd ? ["-c", req.cwd] : []),
        ...(keepOpen ? ["--keep-open"] : []),
        "--", ...req.command,
      ]);
      session = parseSessionId(result.session_id);
      this.owned.add(session);
      created = result.initial_windows[0]!;
    }
    const blockIds: BlockId[] = [];
    for (const raw of created?.block_ids ?? []) {
      if (typeof raw === "string" && raw.startsWith("block:")) blockIds.push(parseBlockId(raw));
    }
    const windowId =
      typeof created?.window_id === "string" && created.window_id.startsWith("window:")
        ? parseWindowId(created.window_id)
        : undefined;
    const holderPid = req.waitSeconds !== undefined ? process.pid : undefined;
    for (const bid of blockIds) {
      this.owned.addBlock(bid, session, {
        reapable: !req.keepOpen,
        ...(agent ? {} : { role: "helper" as const }),
        ...(placement.kind === "split" && placement.parentBlock ? { parentBlock: placement.parentBlock } : {}),
        ...(holderPid !== undefined ? { holderPid } : {}),
      });
    }
    if (placement.kind !== "split") {
      for (const bid of blockIds) {
        try {
          await this.rex.json(["api", "call", "-s", session, "session.set_block_label", "-"], {
            stdin: JSON.stringify({ session_id: session, block_id: bid, label }),
          });
        } catch {
          // A short-lived unwaited command may exit before the relabel completes.
        }
      }
    }
    const placementMeta = {
      ...(placement.windowLabel !== undefined ? { window_label: placement.windowLabel } : {}),
      ...(placement.kind === "split" ? { split: placement.direction, anchor_block: placement.anchor } : {}),
    };
    return { session, blockIds, windowId, placementMeta };
  }

  async run(main: SessionId, req: RunRequest): Promise<RunOutcome> {
    const label = req.label.trim();
    if (label === "") throw new Error("input: rex_run requires a non-empty label");
    if (label.startsWith("-")) throw new Error("input: block label must not start with '-'");
    if (req.task?.trim().startsWith("-")) throw new Error("input: task must not start with '-'");

    const creation = this.creationQueue.then(() => this.createPane(main, { ...req, label }));
    this.creationQueue = creation.then(() => {}, () => {});
    const { session, blockIds, windowId, placementMeta } = await creation;
    const result = {
      session_id: session,
      block_ids: blockIds,
      ...(windowId ? { window_id: windowId } : {}),
      ...placementMeta,
    };
    if (req.waitSeconds === undefined) return { ...result, closed: false };
    const timeoutSeconds = req.waitSeconds;
    const closedSet = new Set<BlockId>();
    for (const bid of blockIds) this.inFlight.add(bid);
    try {
      const wait = blockIds[0]
        ? await this.waitExit(session, blockIds[0], timeoutSeconds)
        : { done: true, timed_out: false };
      let output: string | undefined;
      let captureError: string | undefined;
      if (blockIds[0]) {
        try {
          output = await captureAt(this.rex, session, blockIds[0], {
            unwrap: true,
            tail_lines: req.tailLines,
            max_bytes: req.maxBytes,
            timeoutMs: 10_000,
          });
        } catch (err) {
          captureError = errorText(err);
        }
      }
      const shouldClose =
        !req.keepOpen && (wait.done || (wait.timed_out && req.closeOnTimeout === true));
      let closed = false;
      let closeError: string | undefined;
      if (shouldClose) {
        const errors: string[] = [];
        for (const bid of blockIds) {
          try {
            await this.closeBlock(session, bid);
            closedSet.add(bid);
          } catch (err) {
            errors.push(errorText(err));
          }
        }
        closed = errors.length === 0;
        closeError = errors.join("; ") || undefined;
      }
      return {
        ...result,
        output,
        ...(captureError ? { capture_error: captureError } : {}),
        closed,
        ...(closeError ? { close_error: closeError } : {}),
        wait,
      };
    } catch (err) {
      if (!req.keepOpen) {
        for (const bid of blockIds) {
          try {
            await this.closeBlock(session, bid);
            closedSet.add(bid);
          } catch {
            // keep the original error
          }
        }
      }
      throw err;
    } finally {
      for (const bid of blockIds) {
        this.inFlight.delete(bid);
        if (!closedSet.has(bid) && this.owned.hasBlock(bid)) {
          this.owned.addBlock(bid, session, { reapable: !req.keepOpen });
          if (!req.keepOpen && this.exitedSince.has(bid)) this.scheduleReap(session, bid);
        }
      }
    }
  }

  async waitExit(session: SessionId, block: BlockId, timeoutSeconds: number): Promise<WaitOutcome> {
    const args = ["wait", "-s", session, block, "--for", `${timeoutSeconds}s`, "--json"];
    const r = await this.rex.exec(args, { timeoutMs: (timeoutSeconds + 15) * 1000 });
    let payload: { exit_code?: unknown } | undefined;
    try {
      payload = r.stdout.trim() ? (JSON.parse(r.stdout) as { exit_code?: unknown }) : undefined;
    } catch {
      payload = undefined;
    }
    if (typeof payload?.exit_code === "number") {
      return { done: true, timed_out: false, exit_code: payload.exit_code };
    }
    if (r.timedOut || /timed out/i.test(r.stderr)) return { done: false, timed_out: true };
    if (r.code === 0) return { done: true, timed_out: false };
    throw new RexError(args, r.code, r.stderr, r.stdout);
  }

  async waitMatch(
    session: SessionId,
    block: BlockId,
    pattern: RegExp,
    timeoutSeconds: number,
    opts?: { tailLines?: number; maxBytes?: number },
  ): Promise<WaitOutcome> {
    let backoffMs = 200;
    const deadline = Date.now() + timeoutSeconds * 1000;
    let exited = false;
    let exitCode: number | undefined;
    let closed = false;
    let lastText: string | undefined;
    let wakeResolve: (() => void) | undefined;
    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    let woken = false;

    const wake = () => {
      woken = true;
      if (wakeTimer !== undefined) {
        clearTimeout(wakeTimer);
        wakeTimer = undefined;
      }
      if (wakeResolve) {
        const resolve = wakeResolve;
        wakeResolve = undefined;
        resolve();
      }
    };

    const unsubscribe = this.events?.subscribe((e) => {
      if ((e.kind === "block_activity" || e.kind === "child_exited") && e.session === session && e.block === block) {
        if (e.kind === "block_activity") {
          backoffMs = 200;
        } else {
          exited = true;
          if (e.exitCode !== undefined) exitCode = e.exitCode;
        }
        wake();
      } else if (
        (e.kind === "block_closed" && e.session === session && e.block === block) ||
        (e.kind === "session_destroyed" && e.session === session)
      ) {
        closed = true;
        wake();
      }
    });

    const sleep = (ms: number): Promise<void> => {
      if (woken) {
        woken = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        wakeResolve = resolve;
        wakeTimer = setTimeout(() => {
          wakeTimer = undefined;
          wakeResolve = undefined;
          resolve();
        }, ms);
      });
    };

    try {
      for (;;) {
        const remainingMs = deadline - Date.now();
        let text: string;
        try {
          text = await captureAt(this.rex, session, block, {
            unwrap: true,
            tail_lines: opts?.tailLines,
            max_bytes: opts?.maxBytes,
            timeoutMs: Math.min(5_000, Math.max(500, remainingMs)),
          });
        } catch (err) {
          if (isGoneError(err)) return { done: false, timed_out: false, closed: true };
          if (err instanceof RexError && /timed out/i.test(err.stderr) && Date.now() >= deadline) {
            return { done: false, timed_out: true };
          }
          throw err;
        }
        const m = pattern.exec(text);
        if (m) return { done: true, timed_out: false, match: m[0] };
        if (text !== lastText) {
          lastText = text;
          backoffMs = 200;
        }
        if (closed) return { done: false, timed_out: false, closed: true };
        if (exited) {
          return {
            done: false,
            timed_out: false,
            ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
          };
        }
        if (Date.now() >= deadline) return { done: false, timed_out: true };
        await sleep(Math.min(backoffMs, Math.max(1, deadline - Date.now())));
        backoffMs = Math.min(backoffMs * 2, 1_500);
      }
    } finally {
      unsubscribe?.();
      if (wakeTimer !== undefined) clearTimeout(wakeTimer);
      wakeResolve = undefined;
    }
  }

  async closeBlock(session: SessionId, block: BlockId): Promise<{ closed: true; already_gone?: true }> {
    try {
      await this.rex.run(["block", "close", "-s", session, block]);
    } catch (err) {
      if (isGoneError(err)) {
        this.forgetBlock(block);
        return { closed: true, already_gone: true };
      }
      throw err;
    }
    this.forgetBlock(block);
    return { closed: true };
  }

  async killSession(session: SessionId): Promise<{ killed: true; already_gone?: true }> {
    try {
      await this.rex.run(["kill", session]);
    } catch (err) {
      if (isGoneError(err)) {
        this.forgetSession(session);
        return { killed: true, already_gone: true };
      }
      throw err;
    }
    this.forgetSession(session);
    return { killed: true };
  }

  startJanitor(): void {
    if (this.unsubscribeEvents) return;
    this.unsubscribeEvents = this.events?.subscribe((e) => {
      if (e.kind === "block_closed") {
        this.cancelReapTimer(e.block);
        this.exitedSince.delete(e.block);
        this.owned.removeBlock(e.block);
      } else if (e.kind === "session_destroyed") {
        for (const block of this.owned.snapshot().blocks.values()) {
          if (block.session === e.session) {
            this.cancelReapTimer(block.id);
            this.exitedSince.delete(block.id);
          }
        }
        this.owned.remove(e.session);
      } else if (e.kind === "child_exited") {
        const record = this.owned.getBlock(e.block);
        if (!record || !record.reapable) return;
        this.exitedSince.set(e.block, Date.now());
        if (!this.inFlight.has(e.block)) this.scheduleReap(e.session, e.block);
      }
    });
    if (this.config.janitorIntervalMs > 0) {
      this.janitorTimer = setInterval(() => {
        void this.sweep().catch(() => {});
      }, this.config.janitorIntervalMs);
      this.janitorTimer.unref();
    }
  }

  stopJanitor(): void {
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    if (this.janitorTimer !== undefined) {
      clearInterval(this.janitorTimer);
      this.janitorTimer = undefined;
    }
    for (const timer of this.reapTimers.values()) clearTimeout(timer);
    this.reapTimers.clear();
  }

  sweep(opts?: { dryRun?: boolean; now?: number }): Promise<SweepReport> {
    if (this.sweepInFlight) return this.sweepInFlight;
    const pending = this.runSweep(opts).finally(() => {
      if (this.sweepInFlight === pending) this.sweepInFlight = undefined;
    });
    this.sweepInFlight = pending;
    return pending;
  }

  private async runSweep(opts?: { dryRun?: boolean; now?: number }): Promise<SweepReport> {
    const now = opts?.now ?? Date.now();
    const observedAt = Date.now();
    const liveSessions = new Map<SessionId, SweepSessionFact>();
    const listed = await this.rex.json<{ sessions?: { session_id: string; label?: string }[] }>(["ls", "--json"]);
    for (const s of listed?.sessions ?? []) {
      if (typeof s.session_id !== "string" || !s.session_id.startsWith("session:")) continue;
      const id = parseSessionId(s.session_id);
      liveSessions.set(id, { id, label: typeof s.label === "string" ? s.label : "" });
    }
    const owned = this.owned.snapshot();
    const candidates = new Set<SessionId>();
    for (const id of owned.sessions.keys()) {
      if (liveSessions.has(id)) candidates.add(id);
    }
    for (const block of owned.blocks.values()) {
      if (liveSessions.has(block.session)) candidates.add(block.session);
    }
    const liveBlocksBySession = new Map<SessionId, Map<BlockId, SweepBlockFact>>();
    for (const sid of candidates) {
      const listedBlocks = await this.rex.json<{ blocks?: { block_id: string; creator_name?: string }[] }>([
        "block", "ls", "-s", sid, "--json",
      ]);
      const map = new Map<BlockId, SweepBlockFact>();
      for (const b of listedBlocks?.blocks ?? []) {
        if (typeof b.block_id !== "string" || !b.block_id.startsWith("block:")) continue;
        const bid = parseBlockId(b.block_id);
        let exited = false;
        const record = owned.blocks.get(bid);
        const heldByOther = record?.holderPid !== undefined && defaultIsPidAlive(record.holderPid);
        if (record && record.reapable && !this.inFlight.has(bid) && !heldByOther && b.creator_name === "com.superlogical.terminal") {
          try {
            const proc = await this.rex.json<{ last_exit?: unknown } | null>([
              "block", "call", "-s", sid, "-b", bid, "process",
            ]);
            exited = proc?.last_exit != null;
          } catch {
            exited = false;
          }
          if (exited && !this.exitedSince.has(bid)) {
            this.exitedSince.set(bid, this.events ? now : record.createdAt);
          }
        }
        map.set(bid, {
          id: bid,
          session: sid,
          ...(b.creator_name !== undefined ? { creatorName: b.creator_name } : {}),
          exited,
        });
      }
      liveBlocksBySession.set(sid, map);
      if (map.size > 0) {
        this.emptySince.delete(sid);
      } else if (!this.emptySince.has(sid)) {
        this.emptySince.set(sid, this.events ? now : (owned.sessions.get(sid)?.createdAt ?? now));
      }
    }
    const plan = planSweep({
      owned,
      liveSessions,
      liveBlocksBySession,
      exitedSince: this.exitedSince,
      emptySince: this.emptySince,
      inFlight: this.inFlight,
      config: this.config,
      now,
    });
    let prunedSessions = 0;
    let prunedBlocks = 0;
    const closedBlocks: BlockId[] = [];
    const killedSessions: SessionId[] = [];
    const errors: string[] = [];
    const dryRun = opts?.dryRun === true;
    if (dryRun) {
      prunedSessions = plan.pruneSessions.length;
      prunedBlocks = plan.pruneBlocks.length;
      closedBlocks.push(...plan.closeBlocks.map((c) => c.block));
      killedSessions.push(...plan.killSessions);
    } else {
      const liveBlockIdSets = new Map<SessionId, Set<BlockId>>();
      for (const [sid, map] of liveBlocksBySession) liveBlockIdSets.set(sid, new Set(map.keys()));
      const pruned = this.owned.prune(new Set(liveSessions.keys()), liveBlockIdSets, { now, observedBefore: observedAt });
      prunedSessions = pruned.sessions;
      prunedBlocks = pruned.blocks;
      for (const { session, block } of plan.closeBlocks) {
        try {
          await this.closeBlock(session, block);
          closedBlocks.push(block);
        } catch (err) {
          errors.push(`${block}: ${errorText(err)}`);
        }
      }
      for (const sid of plan.killSessions) {
        try {
          const recheck = await this.rex.json<{ blocks?: unknown[] }>(["block", "ls", "-s", sid, "--json"]);
          if ((recheck?.blocks?.length ?? 0) > 0) {
            this.emptySince.delete(sid);
            continue;
          }
          await this.killSession(sid);
          killedSessions.push(sid);
        } catch (err) {
          errors.push(`${sid}: ${errorText(err)}`);
        }
      }
    }
    const report: SweepReport = {
      at: new Date(now).toISOString(),
      ...(dryRun ? { dryRun: true as const } : {}),
      prunedSessions,
      prunedBlocks,
      closedBlocks,
      killedSessions,
      skipped: plan.skipped,
      errors,
    };
    this.lastSweep = report;
    return report;
  }

  private scheduleReap(session: SessionId, block: BlockId): void {
    this.cancelReapTimer(block);
    const timer = setTimeout(() => {
      this.reapTimers.delete(block);
      void this.reapBlock(session, block).catch(() => {});
    }, this.config.reapGraceMs);
    timer.unref();
    this.reapTimers.set(block, timer);
  }

  private async reapBlock(session: SessionId, block: BlockId): Promise<void> {
    if (this.inFlight.has(block)) return;
    const owned = this.owned.snapshot();
    const record = owned.blocks.get(block);
    if (!record || record.session !== session || !record.reapable) return;
    if (record.holderPid !== undefined && defaultIsPidAlive(record.holderPid)) return;
    const listed = await this.rex.json<{ sessions?: { session_id: string; label?: string }[] }>(["ls", "--json"]);
    const match = (listed?.sessions ?? []).find((s) => s.session_id === session);
    if (!match) return;
    const liveSession: SessionRef = { id: session, label: match.label ?? "" };
    const decision = decide({
      rule: "close-block",
      sessions: [liveSession],
      block,
      owned,
      config: {
        writeAllowlist: [],
        allowLua: false,
        allowClientActions: false,
        protectedSessionLabels: this.config.protectedSessionLabels,
      },
    });
    if (!decision.allowed) return;
    const proc = await this.rex.json<{ last_exit?: unknown } | null>([
      "block", "call", "-s", session, "-b", block, "process",
    ]);
    if (proc?.last_exit == null) return;
    if (this.inFlight.has(block)) return;
    await this.closeBlock(session, block);
  }

  private cancelReapTimer(block: BlockId): void {
    const timer = this.reapTimers.get(block);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.reapTimers.delete(block);
    }
  }

  private forgetBlock(block: BlockId): void {
    this.owned.removeBlock(block);
    this.exitedSince.delete(block);
    this.cancelReapTimer(block);
  }

  private forgetSession(session: SessionId): void {
    this.emptySince.delete(session);
    const removed = this.owned.remove(session);
    for (const block of removed) {
      this.exitedSince.delete(block.id);
      this.cancelReapTimer(block.id);
    }
  }
}
