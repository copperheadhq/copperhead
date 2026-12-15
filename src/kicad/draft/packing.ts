type Size = { w: number; h: number };
type Point = { x: number; y: number };
type Frame = Size & { cornerX: number; cornerY: number };

// At depth i there are at most i + 1 steps. Through eight boxes the
// entire tree has at most 1! + 2! + ... + 8! = 46,233 candidates.
const POSITION_BUDGET = 50_000;

/**
 * Pack measured boxes in grid units. Each later group must be to the right
 * of or below every earlier one. This admits rows, columns and staggered
 * layouts, without exchanging two groups along either reading direction.
 *
 * The bottom-right corners of earlier boxes (including the gutter) form a
 * staircase. Only its inside corners need trying: sliding the next box up
 * and left to one of them can only give subsequent boxes more room. Thus
 * the search minimises height, then width, for this order, unless capped.
 */
export function packGroups(boxes: readonly Size[], frame: Frame, gap: number): Point[] | null {
  const { w, h, cornerX, cornerY } = frame;
  const fits = (right: number, bottom: number): boolean =>
    right <= w && bottom <= h && (right <= cornerX || bottom <= cornerY);
  // Extend each box and the frame to the right and below by one gap.
  // The excluded corner retains its size. Area is only a rejection test.
  const area = boxes.reduce((sum, b) => sum + (b.w + gap) * (b.h + gap), 0);
  if (area > (w + gap) * (h + gap) - (w - cornerX) * (h - cornerY) || boxes.some((b) => !fits(b.w, b.h))) return null;

  const path: Point[] = [];
  let best: Point[] | null = null;
  let bestH = Infinity;
  let bestW = Infinity;
  // Depth-first search with an explicit stack so even a long infeasible
  // input is bounded by the position budget, independent of the JS stack.
  const edges = [{ x: Infinity, y: 0 }, { x: 0, y: Infinity }];
  const stack = [{ edges, step: 1, width: 0, height: 0 }];
  let remaining = POSITION_BUDGET;
  while (stack.length) {
    const depth = stack.length - 1;
    const node = stack[depth]!;
    if (depth === boxes.length) {
      best = path.slice();
      bestH = node.height;
      bestW = node.width;
      stack.pop();
      continue;
    }
    if (node.step === node.edges.length) {
      stack.pop();
      continue;
    }
    if (remaining-- === 0) break;
    // Descending x and ascending y, so equal scores favour the top row.
    const i = node.step++;
    const x = node.edges[i]!.x;
    const y = node.edges[i - 1]!.y;
    const right = x + boxes[depth]!.w;
    const bottom = y + boxes[depth]!.h;
    if (!fits(right, bottom)) continue;
    const width = Math.max(node.width, right);
    const height = Math.max(node.height, bottom);
    if (height > bestH || (height === bestH && width >= bestW)) continue;

    // Replace the steps covered by this box with its own outer corner.
    let from = i;
    let to = i;
    while (node.edges[from - 1]!.x <= right + gap) from--;
    while (node.edges[to]!.y <= bottom + gap) to++;
    const next = node.edges.slice();
    next.splice(from, to - from, { x: right + gap, y: bottom + gap });
    path[depth] = { x, y };
    stack.push({ edges: next, step: 1, width, height });
  }
  return best;
}
