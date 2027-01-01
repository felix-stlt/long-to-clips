import type { Candidate, ClipPicker, PickContext } from "./types.js";

const EPS = 1e-9;

/** Hachage déterministe (graine, frame) → [0, 1) : sert UNIQUEMENT à départager des scores identiques. */
export function tieBreak(seed: number, frame: number): number {
  let h = (Math.imul(frame | 0, 0x9e3779b1) ^ Math.imul((seed | 0) + 0x7f4a7c15, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/** Les N meilleures fenêtres sans chevauchement (écart ≥ minGapFrames). Score identique → graine, puis début. */
export class GreedyClipPicker implements ClipPicker {
  readonly id = "greedy-score";

  pick(candidates: Candidate[], ctx: PickContext): Candidate[] {
    const order = [...candidates].sort((a, b) => {
      if (Math.abs(a.score - b.score) > EPS) return b.score - a.score;
      const ta = tieBreak(ctx.seed, a.start_frame);
      const tb = tieBreak(ctx.seed, b.start_frame);
      if (ta !== tb) return ta - tb;
      return a.start_frame - b.start_frame || a.end_frame - b.end_frame;
    });
    const chosen: Candidate[] = [];
    for (const c of order) {
      if (chosen.length >= ctx.clips) break;
      if (chosen.every((k) => c.start_frame >= k.end_frame + ctx.minGapFrames || k.start_frame >= c.end_frame + ctx.minGapFrames)) chosen.push(c);
    }
    return chosen;
  }
}
