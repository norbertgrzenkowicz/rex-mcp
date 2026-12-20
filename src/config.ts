import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const DEFAULT_MAX_PANES = 8;
export const ROOT = fileURLToPath(new URL("..", import.meta.url));

const ConfigSchema = z
  .object({
    maxPanesPerWindow: z.number().int().positive().default(DEFAULT_MAX_PANES),
    writeAllowlist: z.array(z.string()).default([]),
    unblockMethods: z.array(z.string()).default([]),
    allowLua: z.boolean().default(false),
    allowClientActions: z.boolean().default(false),
    stateFile: z.string().default(".state/owned.json"),
    rexPath: z.string().default("rex"),
    server: z.string().optional(),
    protectedSessionLabels: z.array(z.string()).default([]),
    janitorIntervalMs: z.number().int().min(0).default(60_000),
    reapGraceMs: z.number().int().min(0).default(30_000),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema> & { readonly warnings: readonly string[] };

export function sanitizeWriteAllowlist(entries: readonly string[]): { allowlist: string[]; ignoredWildcard: boolean } {
  const allowlist: string[] = [];
  let ignoredWildcard = false;
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "*") {
      ignoredWildcard = true;
      continue;
    }
    allowlist.push(entry);
  }
  return { allowlist, ignoredWildcard };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const explicit = env.REX_MCP_CONFIG;
  const path = explicit ?? join(ROOT, "rex-mcp.config.json");
  let raw: unknown = {};
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (explicit || (err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`rex-mcp: cannot read config ${path}: ${(err as Error).message}`);
    }
  }
  const parsed = ConfigSchema.parse(raw);
  const { allowlist, ignoredWildcard } = sanitizeWriteAllowlist(parsed.writeAllowlist);
  const warnings: string[] = [];
  if (ignoredWildcard) {
    warnings.push('writeAllowlist entry "*" was ignored; wildcard writes disable ownership isolation');
  }
  return {
    ...parsed,
    writeAllowlist: allowlist,
    stateFile: resolve(ROOT, parsed.stateFile),
    warnings,
  };
}
