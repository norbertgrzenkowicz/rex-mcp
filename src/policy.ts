import type { Config } from "./config.js";
import type { BlockId, SessionId } from "./ids.js";
import type { OwnershipSnapshot } from "./ownership.js";

export function isRunnersLabel(label: string): boolean {
  return /(?:^|\s)Runners(?:\s+\d+)?$/i.test(label.trim());
}

export function requireMainLabel(label: string): void {
  if (isRunnersLabel(label)) {
    throw new Error("policy: Runners is reserved for overflow tasks. Target the main <project> session with rex_run.");
  }
}

export const placementInstructions =
  "Use rex_list to find the main <project> session. Create it with rex_session_create only if absent. " +
  "Keep coding-agent conversations there, never in <project> Runners. Use rex_run with role=agent for conversations. " +
  "rex_run splits the main screen first, even without an anchor, up to the pane limit in rex_status. " +
  "Only overflow tasks use the separate <project> Runners session. Always target <project> and let rex_run route overflow.";

/** Always refused, even if the label is removed from config or the session is owned. */
export const HARD_PROTECTED_LABELS = ["wispy-fjord"] as const;
export const PROTECTED_TMUX_SESSION = "claude-rc";

export function effectiveProtectedLabels(extra: readonly string[]): string[] {
  const labels = new Set<string>(HARD_PROTECTED_LABELS.map((l) => l.toLowerCase()));
  for (const label of extra) labels.add(label.toLowerCase());
  return [...labels];
}

export type Access =
  | "read"
  | "create"
  | "write-session"
  | "close-block"
  | "kill-session"
  | "client"
  | "lua";
export type Rule = Access | "placement" | "blocked" | "unblocked";

export interface SessionRef {
  readonly id: SessionId;
  readonly label: string;
}

export type Decision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly rule: string; readonly reason: string };

export interface PolicyInput {
  readonly rule: Rule;
  readonly sessions: readonly SessionRef[];
  readonly block?: BlockId;
  readonly owned: OwnershipSnapshot;
  readonly config: Pick<Config, "writeAllowlist" | "allowLua" | "allowClientActions" | "protectedSessionLabels">;
  readonly method?: string;
}

const ALLOW: Decision = { allowed: true };

export function decide(input: PolicyInput): Decision {
  const { rule, sessions, owned, config } = input;
  if (rule === "read" || rule === "create") return ALLOW;
  if (sessions.length > 0) {
    const protectedLabels = effectiveProtectedLabels(config.protectedSessionLabels);
    const protectedSession = sessions.find((s) => protectedLabels.includes((s.label ?? "").toLowerCase()));
    if (protectedSession) {
      return {
        allowed: false,
        rule: "protected-session",
        reason: `session ${protectedSession.label || protectedSession.id} (${protectedSession.id}) is protected and cannot be modified by rex-mcp`,
      };
    }
  }
  switch (rule) {
    case "placement":
      return { allowed: false, rule, reason: "use rex_run to place new panes within capacity" };
    case "unblocked":
      return ALLOW;
    case "blocked":
      return {
        allowed: false,
        rule: "blocked-method",
        reason: `method ${input.method} is blocked unless listed in unblockMethods`,
      };
    case "client":
      return config.allowClientActions
        ? ALLOW
        : { allowed: false, rule: "client", reason: "client actions need allowClientActions" };
    case "lua":
      return config.allowLua ? ALLOW : { allowed: false, rule: "lua", reason: "Lua needs allowLua" };
    case "write-session":
    case "close-block":
    case "kill-session": {
      if (sessions.length === 0) {
        return { allowed: false, rule, reason: "a write must name a target session" };
      }
      if (rule === "write-session") {
        const denied = sessions.find(
          (s) =>
            !owned.sessions.has(s.id) &&
            !config.writeAllowlist.some((e) => e !== "*" && (e === s.id || e === s.label)),
        );
        return denied
          ? {
              allowed: false,
              rule: "write-session",
              reason: `session ${denied.label} (${denied.id}) is neither owned by rex-mcp nor in writeAllowlist`,
            }
          : ALLOW;
      }
      if (rule === "close-block") {
        const denied = sessions.find(
          (s) =>
            !owned.sessions.has(s.id) &&
            !(input.block !== undefined && owned.blocks.get(input.block)?.session === s.id),
        );
        return denied
          ? {
              allowed: false,
              rule: "not-owned",
              reason: `session ${denied.label} (${denied.id}) is neither owned by rex-mcp nor the owner of block ${input.block ?? "(none)"}`,
            }
          : ALLOW;
      }
      const denied = sessions.find((s) => !owned.sessions.has(s.id));
      return denied
        ? {
            allowed: false,
            rule: "not-owned",
            reason: `session ${denied.label} (${denied.id}) is not owned by rex-mcp; allowlisted sessions are never destroyed`,
          }
        : ALLOW;
    }
  }
}
