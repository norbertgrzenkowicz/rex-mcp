import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseBlockId, parseSessionId, type BlockId, type SessionId } from "./ids.js";

export interface OwnedSession {
  readonly id: SessionId;
  readonly createdAt: number;
}

export interface OwnedBlock {
  readonly id: BlockId;
  readonly session: SessionId;
  readonly reapable: boolean;
  readonly createdAt: number;
  readonly holderPid?: number;
  readonly role?: "helper";
  readonly parentBlock?: BlockId;
}

export interface OwnershipSnapshot {
  readonly sessions: ReadonlyMap<SessionId, OwnedSession>;
  readonly blocks: ReadonlyMap<BlockId, OwnedBlock>;
}

interface DiskState {
  sessions?: unknown;
  blocks?: unknown;
}

interface LegacyState {
  sessions: SessionId[];
  blocks: { id: BlockId; session: SessionId }[];
}

function loadLegacy(file: string): LegacyState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { sessions: [], blocks: [] };
    throw new Error(`rex-mcp: ${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (Array.isArray(raw)) return { sessions: raw.map(parseSessionId), blocks: [] };
  if (!raw || typeof raw !== "object") {
    throw new Error(`rex-mcp: ${file} must hold a JSON array of session IDs or {sessions, blocks}`);
  }
  const disk = raw as DiskState;
  if (!Array.isArray(disk.sessions)) {
    throw new Error(`rex-mcp: ${file} must hold a JSON array of session IDs or {sessions, blocks}`);
  }
  const blocks: { id: BlockId; session: SessionId }[] = [];
  if (disk.blocks !== undefined) {
    if (!Array.isArray(disk.blocks)) throw new Error(`rex-mcp: ${file} blocks must be an array`);
    for (const entry of disk.blocks) {
      if (!entry || typeof entry !== "object") throw new Error(`rex-mcp: ${file} has a malformed block entry`);
      const e = entry as { id?: unknown; session?: unknown };
      blocks.push({ id: parseBlockId(e.id), session: parseSessionId(e.session) });
    }
  }
  return { sessions: disk.sessions.map(parseSessionId), blocks };
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException)?.code === code;
}

function parseSessionFile(file: string, raw: unknown): OwnedSession {
  if (!raw || typeof raw !== "object") throw new Error(`rex-mcp: ${file} has a malformed session record`);
  const r = raw as { id?: unknown; createdAt?: unknown };
  if (typeof r.createdAt !== "number") throw new Error(`rex-mcp: ${file} has an invalid createdAt`);
  return { id: parseSessionId(r.id), createdAt: r.createdAt };
}

function parseBlockFile(file: string, raw: unknown): OwnedBlock {
  if (!raw || typeof raw !== "object") throw new Error(`rex-mcp: ${file} has a malformed block record`);
  const r = raw as {
    id?: unknown;
    session?: unknown;
    reapable?: unknown;
    createdAt?: unknown;
    holderPid?: unknown;
    role?: unknown;
    parentBlock?: unknown;
  };
  if (typeof r.reapable !== "boolean") throw new Error(`rex-mcp: ${file} has an invalid reapable flag`);
  if (typeof r.createdAt !== "number") throw new Error(`rex-mcp: ${file} has an invalid createdAt`);
  const holderPid = typeof r.holderPid === "number" && Number.isInteger(r.holderPid) && r.holderPid > 0 ? r.holderPid : undefined;
  const role = r.role === "helper" ? "helper" : undefined;
  const parentBlock = typeof r.parentBlock === "string" ? parseBlockId(r.parentBlock) : undefined;
  return {
    id: parseBlockId(r.id),
    session: parseSessionId(r.session),
    reapable: r.reapable,
    createdAt: r.createdAt,
    ...(holderPid !== undefined ? { holderPid } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(parentBlock !== undefined ? { parentBlock } : {}),
  };
}

/**
 * Sessions this server created, plus blocks it created (including blocks in an
 * allowlisted session). Each entity lives in its own file so multiple processes
 * can read and update the store without a shared cache or lock.
 */
export class Ownership {
  private readonly dir: string;
  private readonly readOnly: boolean;

  constructor(private readonly file: string, opts: { readOnly?: boolean } = {}) {
    this.dir = `${file}.d`;
    this.readOnly = opts.readOnly === true;
    if (!this.readOnly) this.importLegacy();
  }

  snapshot(): OwnershipSnapshot {
    const sessions = new Map<SessionId, OwnedSession>();
    const blocks = new Map<BlockId, OwnedBlock>();
    if (this.readOnly && existsSync(this.file) && !existsSync(join(this.dir, ".imported"))) {
      const legacy = loadLegacy(this.file);
      const now = Date.now();
      for (const id of legacy.sessions) sessions.set(id, { id, createdAt: now });
      for (const block of legacy.blocks) {
        blocks.set(block.id, { id: block.id, session: block.session, reapable: false, createdAt: now });
      }
    }
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch (err) {
      if (isErrno(err, "ENOENT")) return { sessions, blocks };
      throw err;
    }
    for (const entry of entries) {
      if (entry.startsWith(".") || entry.endsWith(".tmp")) continue;
      const path = join(this.dir, entry);
      if (entry.startsWith("s.") && entry.endsWith(".json")) {
        const record = this.readJson(path, (raw) => parseSessionFile(path, raw));
        if (record) sessions.set(record.id, record);
      } else if (entry.startsWith("b.") && entry.endsWith(".json")) {
        const record = this.readJson(path, (raw) => parseBlockFile(path, raw));
        if (record) blocks.set(record.id, record);
      }
    }
    return { sessions, blocks };
  }

  has(id: SessionId): boolean {
    return existsSync(this.sessionFile(id));
  }

  hasBlock(id: BlockId): boolean {
    return existsSync(this.blockFile(id));
  }

  getBlock(id: BlockId): OwnedBlock | undefined {
    const path = this.blockFile(id);
    return this.readJson(path, (raw) => parseBlockFile(path, raw));
  }

  list(): SessionId[] {
    return [...this.snapshot().sessions.keys()];
  }

  listBlocks(): OwnedBlock[] {
    return [...this.snapshot().blocks.values()];
  }

  add(id: SessionId, createdAt = Date.now()): void {
    const path = this.sessionFile(id);
    if (existsSync(path)) return;
    this.ensureDir();
    this.writeAtomic(path, JSON.stringify({ id, createdAt }) + "\n");
  }

  remove(id: SessionId): OwnedBlock[] {
    rmSync(this.sessionFile(id), { force: true });
    const removed: OwnedBlock[] = [];
    for (const block of this.snapshot().blocks.values()) {
      if (block.session !== id) continue;
      rmSync(this.blockFile(block.id), { force: true });
      removed.push(block);
    }
    return removed;
  }

  addBlock(
    id: BlockId,
    session: SessionId,
    opts: { reapable?: boolean; createdAt?: number; holderPid?: number; role?: "helper"; parentBlock?: BlockId } = {},
  ): void {
    const existing = this.getBlock(id);
    const reapable = opts.reapable ?? false;
    const holderPid = opts.holderPid;
    const role = opts.role === undefined ? existing?.role : opts.role;
    const parentBlock = opts.parentBlock === undefined ? existing?.parentBlock : opts.parentBlock;
    if (
      existing &&
      existing.session === session &&
      existing.reapable === reapable &&
      existing.holderPid === holderPid &&
      existing.role === role &&
      existing.parentBlock === parentBlock
    ) {
      return;
    }
    const createdAt = opts.createdAt ?? existing?.createdAt ?? Date.now();
    this.ensureDir();
    const record: OwnedBlock = {
      id,
      session,
      reapable,
      createdAt,
      ...(holderPid !== undefined ? { holderPid } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(parentBlock !== undefined ? { parentBlock } : {}),
    };
    this.writeAtomic(this.blockFile(id), JSON.stringify(record) + "\n");
  }

  removeBlock(id: BlockId): OwnedBlock | undefined {
    const existing = this.getBlock(id);
    rmSync(this.blockFile(id), { force: true });
    return existing;
  }

  prune(
    liveSessions: ReadonlySet<SessionId>,
    liveBlocksBySession?: ReadonlyMap<SessionId, ReadonlySet<BlockId>>,
    opts: { staleTmpMs?: number; now?: number; observedBefore?: number } = {},
  ): { sessions: number; blocks: number } {
    const staleTmpMs = opts.staleTmpMs ?? 60_000;
    const now = opts.now ?? Date.now();
    const observedBefore = opts.observedBefore;
    const state = this.snapshot();
    let sessions = 0;
    let blocks = 0;
    for (const session of state.sessions.values()) {
      if (liveSessions.has(session.id)) continue;
      if (observedBefore !== undefined && session.createdAt >= observedBefore) continue;
      rmSync(this.sessionFile(session.id), { force: true });
      sessions++;
    }
    for (const block of state.blocks.values()) {
      if (observedBefore !== undefined && block.createdAt >= observedBefore) continue;
      const liveBlocks = liveBlocksBySession?.get(block.session);
      const dead =
        !liveSessions.has(block.session) ||
        (liveBlocksBySession !== undefined &&
          liveBlocksBySession.has(block.session) &&
          !liveBlocks?.has(block.id));
      if (!dead) continue;
      rmSync(this.blockFile(block.id), { force: true });
      blocks++;
    }
    this.pruneTmp(now, staleTmpMs);
    return { sessions, blocks };
  }

  private importLegacy(): void {
    const marker = join(this.dir, ".imported");
    if (!existsSync(this.file) || existsSync(marker)) return;
    const state = loadLegacy(this.file);
    this.ensureDir();
    for (const id of state.sessions) this.add(id);
    for (const block of state.blocks) {
      if (!this.hasBlock(block.id)) this.addBlock(block.id, block.session, { reapable: false });
    }
    this.writeAtomic(marker, JSON.stringify({ importedAt: Date.now() }) + "\n");
  }

  private pruneTmp(now: number, staleTmpMs: number): void {
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch (err) {
      if (isErrno(err, "ENOENT")) return;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".tmp")) continue;
      const path = join(this.dir, entry);
      try {
        const stat = statSync(path);
        if (now - stat.mtimeMs > staleTmpMs) rmSync(path, { force: true });
      } catch (err) {
        if (!isErrno(err, "ENOENT")) throw err;
      }
    }
  }

  private readJson<T>(path: string, parse: (raw: unknown) => T): T | undefined {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      if (isErrno(err, "ENOENT")) return undefined;
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`rex-mcp: ${path} is not valid JSON: ${(err as Error).message}`);
    }
    return parse(raw);
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }

  private writeAtomic(target: string, body: string): void {
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, target);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  private sessionFile(id: SessionId): string {
    return join(this.dir, `s.${encodeURIComponent(id)}.json`);
  }

  private blockFile(id: BlockId): string {
    return join(this.dir, `b.${encodeURIComponent(id)}.json`);
  }
}
