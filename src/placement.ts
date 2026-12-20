import { DEFAULT_MAX_PANES } from "./config.js";
import { parseBlockId, type BlockId } from "./ids.js";
import { isRunnersLabel } from "./policy.js";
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
  | { readonly kind: "full" }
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
    };

export interface PlacementInput {
  readonly view: SessionView;
  readonly maxPanesPerWindow?: number;
  readonly anchorBlock?: BlockId;
  readonly explicitSplit?: SplitDirection;
  readonly explicitRatio?: number;
  readonly role?: "agent" | "helper";
  readonly overflow?: boolean;
  readonly blockLabel: string;
  readonly ownedBlocks: ReadonlyMap<BlockId, OwnedBlock>;
}

const DEFAULT_RECT: readonly [number, number, number, number] = [0, 0, 1, 1];

function rectOf(rects: ReadonlyMap<BlockId, readonly [number, number, number, number]>, block: BlockId): readonly [number, number, number, number] {
  return rects.get(block) ?? DEFAULT_RECT;
}

function tiledLayer(w: ViewWindow) {
  const layers = w.layers ?? [];
  return layers.find((layer) => layer.kind === "tiled") ?? layers.find((layer) => !layer.kind);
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

function gridSplit(
  window: ViewWindow,
  anchorBlock: BlockId,
  windowHelpers: BlockId[],
  agentCount: number,
  input: PlacementInput,
): PlacementPlan | undefined {
  const { ownedBlocks, explicitRatio } = input;
  const rects = collectRects(tiledLayer(window)?.layout);
  const myHelpers = (): BlockId[] => {
    const byParent = windowHelpers.filter((h) => ownedBlocks.get(h)?.parentBlock === anchorBlock);
    if (byParent.length > 0) return byParent;
    const anchorRect = rectOf(rects, anchorBlock);
    return windowHelpers.filter((h) => {
      const hRect = rectOf(rects, h);
      const below = hRect[1] >= anchorRect[1] + anchorRect[3] - 0.02;
      const overlap = hRect[0] < anchorRect[0] + anchorRect[2] && anchorRect[0] < hRect[0] + hRect[2];
      return below && overlap;
    });
  };

  if (agentCount === 1) {
    if (windowHelpers.length === 0) {
      return {
        kind: "split",
        anchor: anchorBlock,
        direction: "right",
        ratio: explicitRatio ?? 40,
        parentBlock: anchorBlock,
        windowLabel: window.label,
      };
    }
    if (windowHelpers.length < 4) {
      const widest = windowHelpers.reduce((a, b) =>
        rectOf(rects, b)[2] > rectOf(rects, a)[2] ? b : a,
      );
      const oneRow = windowHelpers.every((id) => rectOf(rects, id)[1] === rectOf(rects, widest)[1]);
      return {
        kind: "split",
        anchor: widest,
        direction: oneRow ? "below" : "right",
        ...(explicitRatio !== undefined ? { ratio: explicitRatio } : {}),
        parentBlock: anchorBlock,
        windowLabel: window.label,
      };
    }
  } else if (agentCount <= 4) {
    const helpers = myHelpers();
    if (helpers.length === 0) {
      return {
        kind: "split",
        anchor: anchorBlock,
        direction: "below",
        ratio: explicitRatio ?? 35,
        parentBlock: anchorBlock,
        windowLabel: window.label,
      };
    }
    if (agentCount === 2 && helpers.length === 1) {
      return {
        kind: "split",
        anchor: helpers[0]!,
        direction: "right",
        ...(explicitRatio !== undefined ? { ratio: explicitRatio } : {}),
        parentBlock: anchorBlock,
        windowLabel: window.label,
      };
    }
  }
}

function largestPane(window: ViewWindow, blocks: BlockId[]) {
  const rects = collectRects(tiledLayer(window)?.layout);
  const area = (id: BlockId) => {
    const [, , width, height] = rectOf(rects, id);
    return width * height;
  };
  const anchor = blocks.reduce((a, b) => area(b) > area(a) ? b : a);
  const [, , width, height] = rectOf(rects, anchor);
  const direction: SplitDirection = width >= height ? "right" : "below";
  return { anchor, direction };
}

export function planPlacement(input: PlacementInput): PlacementPlan {
  const { view, anchorBlock, explicitSplit, explicitRatio, ownedBlocks, overflow } = input;
  const windows = (view.windows ?? []).filter((w) => overflow || !isRunnersLabel(w.label ?? ""));
  if (!windows.length) {
    const label = view.label?.trim();
    return { kind: "new-window", windowLabel: label && !label.startsWith("-") ? label : input.blockLabel };
  }

  const limit = input.maxPanesPerWindow ?? DEFAULT_MAX_PANES;
  const candidates = windows.map((window) => ({ window, blocks: windowBlocks(window) }))
    .filter(({ blocks }) => blocks.length > 0 && blocks.length < limit);
  const target = candidates.find(({ blocks }) => anchorBlock && blocks.includes(anchorBlock))
    ?? candidates.find(({ window }) => window.window_id === view.active_window_id)
    ?? candidates[0];
  if (!target) return { kind: "full" };

  const { window, blocks } = target;
  const anchor = anchorBlock && blocks.includes(anchorBlock) ? anchorBlock : undefined;
  const helpers = blocks.filter((id) => ownedBlocks.get(id)?.role === "helper");
  const agents = blocks.filter((id) => !helpers.includes(id));
  const preferred = anchor ?? window.focused_block_id;
  const parent = agents.find((id) => id === preferred)
    ?? agents.find((id) => anchor && id === ownedBlocks.get(anchor)?.parentBlock)
    ?? agents[0];
  const helper = !overflow && input.role !== "agent";
  if (helper && parent && !explicitSplit) {
    const grid = gridSplit(window, parent, helpers, agents.length, input);
    if (grid) return grid;
  }

  const largest = largestPane(window, blocks);
  return {
    kind: "split",
    anchor: explicitSplit ? anchor ?? parent ?? largest.anchor : largest.anchor,
    direction: explicitSplit ?? largest.direction,
    ...(explicitRatio !== undefined ? { ratio: explicitRatio } : {}),
    ...(helper && parent ? { parentBlock: parent } : {}),
    windowLabel: window.label,
  };
}
