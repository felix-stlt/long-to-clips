import type { MomentPicker, SegmentToFill, SourceWindow } from "./types.js";

/** On préfère un raccord visible, mais on ne gaspille pas plus de ce nombre de frames pour l'obtenir. */
export const SLIDE_MAX_S = 4;

/** Matière dans l'ordre du brut : le premier passage disponible, décalé au plus de `slideMax` frames pour que la coupe se voie. */
export class SequentialPicker implements MomentPicker {
  constructor(private readonly slideMax: number) {}

  pick(_segment: SegmentToFill, pool: SourceWindow[]): SourceWindow {
    const first = pool[0]!;
    if (first.cut_visible) return first;
    for (const w of pool) {
      if (w.source_index !== first.source_index || w.start_frame - first.start_frame > this.slideMax) break;
      if (w.cut_visible) return w;
    }
    return first;
  }
}

/** Meilleur passage (score), parmi ceux qui font une vraie coupe si possible ; égalité → le plus tôt. */
export class BestPicker implements MomentPicker {
  pick(_segment: SegmentToFill, pool: SourceWindow[]): SourceWindow {
    const visible = pool.filter((w) => w.cut_visible);
    const from = visible.length ? visible : pool;
    let best = from[0]!;
    for (const w of from) if (w.score > best.score + 1e-9) best = w;
    return best;
  }
}
