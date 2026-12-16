import { parseBlockId, type BlockId } from "./ids.js";
import type { OwnedBlock } from "./ownership.js";

export type SplitDirection = "right" | "left" | "above" | "below";

export interface ViewLayoutNode {
  readonly rect?: readonly number[];
  readonly block_id?: string | null;
  readonly split?: {
    readonly direction?: string;
    readonly before?: ViewLayoutNode | null;
    readonly after?: ViewLayoutNode | null;
  } | null;
}

export interface ViewWindow {
  readonly window_id?: string | null;
  readonly label?: string;
  readonly focused_block_id?: string | null;
  readonly layers?: readonly {
    readonly kind?: string;
    readonly layout?: ViewLayoutNode | null;
    readonly blocks?: readonly { readonly block_id?: string | null; readonly label?: string }[] | null;
  }[] | null;
}

export interface SessionView {
  readonly session_id?: string | null;
  readonly label?: string;
  readonly active_window_id?: string | null;
  readonly windows?: readonly ViewWindow[] | null;
}

export type PlacementPlan =
  | {
      readonly kind: "split";
      readonly anchor: BlockId;
      readonly direction: SplitDirection;
      readonly ratio?: number;
      readonly parentBlock?: BlockId;
      readonly windowLabel?: string;
    }
  | {
      readonly kind: "new-window";
      readonly windowLabel: string;
      readonly parentBlock?: BlockId;
    };

export interface PlacementInput {
  readonly view: SessionView;
  readonly anchorBlock?: BlockId;
  readonly explicitSplit?: SplitDirection;
  readonly explicitRatio?: number;
  readonly task?: string;
  readonly blockLabel: string;
  readonly ownedBlocks: ReadonlyMap<BlockId, OwnedBlock>;
}

const DEFAULT_RECT: readonly [number, number, number, number] = [0, 0, 1, 1];

function rectOf(rects: ReadonlyMap<BlockId, readonly [number, number, number, number]>, block: BlockId): readonly [number, number, number, number] {
  return rects.get(block) ?? DEFAULT_RECT;
}

export function isGenericWindowLabel(label: string): boolean {
  const trimmed = label.trim();
  return trimmed === "" || /^Window\s+[0-9a-f]{6,}$/i.test(trimmed);
}

export function isRunnersWindowLabel(label: string): boolean {
  return /\bRunners(?:\s+\d+)?$/i.test(label.trim());
}

export function stripRunnersSuffix(label: string): string {
  return label.replace(/\s+Runners(?:\s+\d+)?$/i, "").trim();
}

function tiledLayer(w: ViewWindow) {
  const layers = w.layers ?? [];
  return layers.find((layer) => layer.kind === "tiled") ?? layers[0];
}

export function windowBlocks(w: ViewWindow): BlockId[] {
  const blocks = tiledLayer(w)?.blocks ?? [];
  const result: BlockId[] = [];
  for (const block of blocks) {
    if (typeof block.block_id === "string" && block.block_id.startsWith("block:")) {
      result.push(parseBlockId(block.block_id));
    }
  }
  return result;
}

export function collectRects(
  layout: ViewLayoutNode | null | undefined,
): Map<BlockId, readonly [number, number, number, number]> {
  const rects = new Map<BlockId, readonly [number, number, number, number]>();
  const walk = (node: ViewLayoutNode | null | undefined): void => {
    if (!node) return;
    if (
      typeof node.block_id === "string" &&
      node.block_id.startsWith("block:") &&
      Array.isArray(node.rect) &&
      node.rect.length >= 4 &&
      node.rect.slice(0, 4).every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      const r = node.rect;
      rects.set(parseBlockId(node.block_id), [r[0]!, r[1]!, r[2]!, r[3]!]);
    }
    if (node.split) {
      walk(node.split.before);
      walk(node.split.after);
    }
  };
  walk(layout);
  return rects;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function planPlacement(input: PlacementInput): PlacementPlan {
  const { view, anchorBlock, explicitSplit, explicitRatio, ownedBlocks } = input;
  const windows = view.windows ?? [];

  if (explicitSplit !== undefined && anchorBlock !== undefined) {
    return {
      kind: "split",
      anchor: anchorBlock,
      direction: explicitSplit,
      ...(explicitRatio !== undefined ? { ratio: explicitRatio } : {}),
      parentBlock: anchorBlock,
    };
  }

  let anchorWindow: ViewWindow | undefined;
  if (anchorBlock !== undefined) {
    anchorWindow = windows.find((w) => windowBlocks(w).includes(anchorBlock));
  }

  if (anchorBlock !== undefined && anchorWindow !== undefined && !isRunnersWindowLabel(anchorWindow.label ?? "")) {
    const W = anchorWindow;
    const blocks = windowBlocks(W);
    const rects = collectRects(tiledLayer(W)?.layout);
    const helpersInW = blocks.filter((b) => b !== anchorBlock && ownedBlocks.get(b)?.role === "helper");
    const agentsInW = blocks.filter((b) => !helpersInW.includes(b));
    const agentCount = agentsInW.length;

    const myHelpers = (): BlockId[] => {
      const byParent = helpersInW.filter((h) => ownedBlocks.get(h)?.parentBlock === anchorBlock);
      if (byParent.length > 0) return byParent;
      const anchorRect = rectOf(rects, anchorBlock);
      return helpersInW.filter((h) => {
        const hRect = rectOf(rects, h);
        const below = hRect[1] >= anchorRect[1] + anchorRect[3] - 0.02;
        const overlap = hRect[0] < anchorRect[0] + anchorRect[2] && anchorRect[0] < hRect[0] + hRect[2];
        return below && overlap;
      });
    };

    if (agentCount === 1) {
      if (helpersInW.length === 0) {
        return {
          kind: "split",
          anchor: anchorBlock,
          direction: "right",
          ratio: explicitRatio ?? 40,
          parentBlock: anchorBlock,
          windowLabel: W.label,
        };
      }
      if (helpersInW.length < 4) {
        let bottomHelper = helpersInW[0]!;
        let bestBottom = -Infinity;
        for (const helper of helpersInW) {
          const r = rectOf(rects, helper);
          const bottom = r[1] + r[3];
          if (bottom >= bestBottom) {
            bestBottom = bottom;
            bottomHelper = helper;
          }
        }
        return {
          kind: "split",
          anchor: bottomHelper,
          direction: "below",
          ...(explicitRatio !== undefined ? { ratio: explicitRatio } : {}),
          parentBlock: anchorBlock,
          windowLabel: W.label,
        };
      }
    } else if (agentCount === 2) {
      const helpers = myHelpers();
      if (helpers.length === 0) {
        return {
          kind: "split",
          anchor: anchorBlock,
          direction: "below",
          ratio: explicitRatio ?? 35,
          parentBlock: anchorBlock,
          windowLabel: W.label,
        };
      }
      if (helpers.length === 1) {
        return {
          kind: "split",
          anchor: helpers[0]!,
          direction: "right",
          ...(explicitRatio !== undefined ? { ratio: explicitRatio } : {}),
          parentBlock: anchorBlock,
          windowLabel: W.label,
        };
      }
    } else if (agentCount === 3 || agentCount === 4) {
      const helpers = myHelpers();
      if (helpers.length === 0) {
        return {
          kind: "split",
          anchor: anchorBlock,
          direction: "below",
          ratio: explicitRatio ?? 35,
          parentBlock: anchorBlock,
          windowLabel: W.label,
        };
      }
    }
  }

  // Overflow / supportive tab: "<Task> Runners", up to 8 panes per tab.
  let taskName = "";
  const taskCandidate = input.task !== undefined ? stripRunnersSuffix(input.task.trim()) : "";
  if (taskCandidate !== "" && !taskCandidate.startsWith("-")) {
    taskName = taskCandidate;
  } else if (anchorWindow?.label !== undefined) {
    const raw = anchorWindow.label.trim();
    if (raw !== "" && !raw.startsWith("-") && !isGenericWindowLabel(raw)) {
      const stripped = stripRunnersSuffix(raw);
      if (stripped !== "" && !stripped.startsWith("-")) taskName = stripped;
    }
  }
  if (taskName === "") {
    const raw = (view.label ?? "").trim();
    if (raw !== "" && !raw.startsWith("-") && !isGenericWindowLabel(raw)) {
      const stripped = stripRunnersSuffix(raw);
      if (stripped !== "" && !stripped.startsWith("-")) taskName = stripped;
    }
  }
  if (taskName === "") taskName = input.blockLabel.trim();

  const baseTitle = `${taskName} Runners`;
  const runnersRe = new RegExp(`^${escapeRegExp(baseTitle)}(?: \\d+)?$`, "i");
  for (const w of windows) {
    if (!runnersRe.test((w.label ?? "").trim())) continue;
    const blocks = windowBlocks(w);
    if (blocks.length === 0 || blocks.length >= 8) continue;
    const rects = collectRects(tiledLayer(w)?.layout);
    let largestBlock = blocks[0]!;
    let largestRect = rectOf(rects, largestBlock);
    let largestArea = largestRect[2] * largestRect[3];
    for (const block of blocks.slice(1)) {
      const r = rectOf(rects, block);
      const area = r[2] * r[3];
      if (area > largestArea) {
        largestArea = area;
        largestBlock = block;
        largestRect = r;
      }
    }
    const direction: SplitDirection = largestRect[2] >= largestRect[3] ? "right" : "below";
    return {
      kind: "split",
      anchor: largestBlock,
      direction,
      ...(explicitRatio !== undefined ? { ratio: explicitRatio } : {}),
      ...(anchorBlock !== undefined ? { parentBlock: anchorBlock } : {}),
      windowLabel: w.label,
    };
  }

  const used = new Set(windows.map((w) => (w.label ?? "").trim().toLowerCase()));
  let windowLabel = baseTitle;
  for (let n = 2; used.has(windowLabel.trim().toLowerCase()); n++) {
    windowLabel = `${baseTitle} ${n}`;
  }
  return {
    kind: "new-window",
    windowLabel,
    ...(anchorBlock !== undefined ? { parentBlock: anchorBlock } : {}),
  };
}
