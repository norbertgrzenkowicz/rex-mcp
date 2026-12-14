import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";

const LOCATION_VARS = ["REX_SESSION", "REX_BLOCK", "REX_WINDOW", "REX_CLIENT"];

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  stdoutTruncated?: true;
  stdoutDroppedBytes?: number;
}

export class RexError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly code: number | null,
    readonly stderr: string,
    readonly stdout: string,
  ) {
    super(`rex ${args.join(" ")} exited ${code}: ${(stderr || stdout).trim()}`);
  }
}

export interface ExecOptions {
  stdin?: string;
  timeoutMs?: number;
  /** How long to wait after SIGTERM before SIGKILL of the process group. */
  sigkillAfterMs?: number;
  maxStdoutBytes?: number;
}

function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined) {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // fall back to signalling the child alone
    }
  }
  try {
    child.kill(sig);
  } catch {
    // already reaped
  }
}

export function sliceUtf8Tail(buf: Buffer, maxBytes: number): { text: string; droppedBytes: number } {
  if (buf.length <= maxBytes) return { text: buf.toString("utf8"), droppedBytes: 0 };
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return { text: buf.subarray(start).toString("utf8"), droppedBytes: start };
}

export function stopProcessGroup(child: ChildProcess, sigkillAfterMs = 1_500): void {
  signalGroup(child, "SIGTERM");
  if (child.exitCode !== null || child.signalCode !== null) return;
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signalGroup(child, "SIGKILL");
  }, sigkillAfterMs);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
}

export class RexCli {
  constructor(
    private readonly path: string,
    private readonly server?: string,
  ) {}

  private spawn(args: readonly string[], detached = false): ChildProcessWithoutNullStreams {
    const env = { ...process.env };
    for (const name of LOCATION_VARS) delete env[name];
    const argv = this.server ? ["-S", this.server, ...args] : [...args];
    return spawn(this.path, argv, { env, stdio: ["pipe", "pipe", "pipe"], detached });
  }

  exec(args: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      // Own process group so a timed-out CLI cannot leave a forked child behind.
      const child = this.spawn(args, true);
      const maxStdoutBytes = opts.maxStdoutBytes !== undefined && opts.maxStdoutBytes > 0 ? opts.maxStdoutBytes : undefined;
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let stdoutTruncated: true | undefined;
      let stdoutDroppedBytes: number | undefined;
      let finalizeStdout: (() => void) | undefined;
      const killGroup = (sig: NodeJS.Signals) => signalGroup(child, sig);
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        fn();
      };
      child.stdin.on("error", () => {});
      if (maxStdoutBytes === undefined) {
        child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      } else {
        const cap = maxStdoutBytes + 4;
        const chunks: (Buffer | undefined)[] = [];
        let head = 0;
        let heldBytes = 0;
        let droppedBytes = 0;
        const append = (chunk: Buffer) => {
          chunks.push(chunk);
          heldBytes += chunk.length;
          let excess = heldBytes - cap;
          while (excess > 0 && head < chunks.length) {
            const front = chunks[head]!;
            if (front.length <= excess) {
              droppedBytes += front.length;
              heldBytes -= front.length;
              excess -= front.length;
              chunks[head] = undefined;
              head++;
            } else {
              droppedBytes += excess;
              chunks[head] = front.subarray(excess);
              heldBytes -= excess;
              excess = 0;
            }
          }
          if (head > 64 && head * 2 > chunks.length) {
            chunks.splice(0, head);
            head = 0;
          }
        };
        child.stdout.on("data", append);
        finalizeStdout = () => {
          const combined = Buffer.concat(chunks.slice(head) as Buffer[]);
          const tail = sliceUtf8Tail(combined, maxStdoutBytes);
          stdout = tail.text;
          const totalDropped = droppedBytes + tail.droppedBytes;
          if (totalDropped > 0) {
            stdoutTruncated = true;
            stdoutDroppedBytes = totalDropped;
          }
        };
      }
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        killTimer = setTimeout(() => killGroup("SIGKILL"), opts.sigkillAfterMs ?? 2_000);
      }, opts.timeoutMs ?? 30_000);
      child.on("error", (err) => finish(() => reject(err)));
      child.on("close", (code) => {
        finalizeStdout?.();
        if (timedOut) killGroup("SIGKILL");
        finish(() =>
          resolve({
            code,
            stdout,
            stderr,
            timedOut,
            ...(stdoutTruncated ? { stdoutTruncated, stdoutDroppedBytes } : {}),
          }),
        );
      });
      child.stdin.end(opts.stdin ?? "");
    });
  }

  async run(args: readonly string[], opts?: ExecOptions): Promise<string> {
    const r = await this.exec(args, opts);
    if (r.timedOut) throw new RexError(args, r.code, "timed out", r.stdout);
    if (r.code !== 0) throw new RexError(args, r.code, r.stderr, r.stdout);
    return r.stdout;
  }

  async json<T = unknown>(args: readonly string[], opts?: ExecOptions): Promise<T> {
    const out = await this.run(args, opts);
    return (out.trim() === "" ? null : JSON.parse(out)) as T;
  }

  stream(args: readonly string[]): ChildProcessWithoutNullStreams {
    const child = this.spawn(args, true);
    child.stdin.end();
    child.stderr.resume();
    return child;
  }
}
