import { histDistance, type ClipData } from "./clips.js";
import { MatchError, type MomentPicker, type SourceWindow } from "./types.js";

/** Un raccord est une vraie coupe si les histogrammes de luminance des deux frames sont assez différents. */
const VISIBLE_CUT_HIST = 0.3;
/** Au-delà, on n'énumère plus chaque début possible : on prend un début sur k (déterministe). */
const MAX_POOL = 20000;
const W_MOTION = 0.6;
const W_SHARP = 0.4;

export interface Need {
  /** Rang du segment dans la référence. */
  index: number;
  duration_frames: number;
  /** Le segment juste avant est un plan « clip » (sinon, noir ou début : le raccord est toujours une coupe). */
  follows_clip: boolean;
}

export interface Placement {
  index: number;
  window: SourceWindow;
}

interface ClipIndex {
  clip: ClipData;
  badPrefix: Int32Array;
  scorePrefix: Float64Array;
  /** Frames utilisables (ni noires, ni figées, ni floues) à partir de la frame f incluse, dans ce clip. */
  goodFrom: Int32Array;
  used: Uint8Array;
}

function indexClip(clip: ClipData): ClipIndex {
  const n = clip.frames;
  const badPrefix = new Int32Array(n + 1);
  const scorePrefix = new Float64Array(n + 1);
  const goodFrom = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    badPrefix[i + 1] = badPrefix[i]! + clip.bad[i]!;
    scorePrefix[i + 1] = scorePrefix[i]! + W_MOTION * clip.motion[i]! + W_SHARP * clip.sharp[i]!;
  }
  for (let i = n - 1; i >= 0; i--) goodFrom[i] = goodFrom[i + 1]! + (clip.bad[i] ? 0 : 1);
  return { clip, badPrefix, scorePrefix, goodFrom, used: new Uint8Array(n) };
}

/** Un passage de `len` frames démarrant en `s` ne contient ni frame inutilisable ni coupe du brut. */
function clean(ci: ClipIndex, s: number, len: number): boolean {
  if (s + len > ci.clip.frames) return false;
  if (ci.badPrefix[s + len]! - ci.badPrefix[s]! !== 0) return false;
  // une coupe en s est la première frame du plan : permise ; une coupe dans (s, s+len) ne l'est pas
  return ci.clip.cutPrefix[s + len]! - ci.clip.cutPrefix[s + 1]! === 0;
}

export interface PlanOptions {
  picker: MomentPicker;
  allowReuse: boolean;
  fps: number;
}

/**
 * Place un passage de brut par segment « clip », dans l'ordre chronologique du brut.
 * Lève MatchError (matière insuffisante) sans avoir rien rendu.
 */
export function planPlacements(clips: ClipData[], needs: Need[], opts: PlanOptions): Placement[] {
  const idx = clips.map(indexClip);
  const totalNeed = needs.reduce((a, n) => a + n.duration_frames, 0);
  const goodTotal = idx.reduce((a, c) => a + c.goodFrom[0]!, 0);

  // Début le plus tardif possible de chaque segment pour que TOUS les suivants tiennent encore (placement au plus tard,
  // en partant de la fin du brut) : un choix « meilleur » mais trop tardif ferait manquer de matière plus loin.
  const latest: ({ ci: number; f: number } | null)[] = new Array(needs.length).fill(null);
  let bound = { ci: idx.length - 1, f: idx[idx.length - 1]!.clip.frames };
  for (let k = needs.length - 1; k >= 0; k--) {
    const len = needs[k]!.duration_frames;
    let found: { ci: number; f: number } | null = null;
    for (let ci = bound.ci; ci >= 0 && !found; ci--) {
      const c = idx[ci]!;
      const top = ci === bound.ci ? bound.f : c.clip.frames;
      for (let s = top - len; s >= 0; s--) {
        if (clean(c, s, len)) {
          found = { ci, f: s };
          break;
        }
      }
    }
    if (!found) break; // infeasible : l'erreur de matière insuffisante sera levée plus loin
    latest[k] = found;
    bound = found;
  }

  const placements: Placement[] = [];
  let unplaced = 0;
  let cursor = { ci: 0, f: 0 };
  let last: { ci: number; f: number } | null = null; // dernière frame source montrée (le segment précédent, s'il est « clip »)

  const build = (ci: number, s: number, len: number): SourceWindow => {
    const c = idx[ci]!;
    let reuse = 0;
    for (let k = s; k < s + len; k++) reuse += c.used[k]!;
    const visible = last === null || histDistance(idx[last.ci]!.clip, last.f, c.clip, s) > VISIBLE_CUT_HIST;
    return {
      source: c.clip.name,
      source_index: ci,
      start_frame: s,
      length_frames: len,
      score: (c.scorePrefix[s + len]! - c.scorePrefix[s]!) / len,
      cut_visible: visible,
      reuse_frames: reuse,
    };
  };

  const enumerate = (len: number, from: { ci: number; f: number } | null, limit: { ci: number; f: number } | null): SourceWindow[] => {
    const starts: [number, number][] = [];
    for (let ci = from ? from.ci : 0; ci < idx.length; ci++) {
      const c = idx[ci]!;
      const first = from && ci === from.ci ? from.f : 0;
      if (limit && ci > limit.ci) break;
      for (let s = first; s + len <= c.clip.frames; s++) {
        if (limit && ci === limit.ci && s > limit.f) break;
        if (!clean(c, s, len)) continue;
        starts.push([ci, s]);
      }
    }
    const stride = Math.max(1, Math.ceil(starts.length / MAX_POOL));
    const out: SourceWindow[] = [];
    for (let k = 0; k < starts.length; k += stride) out.push(build(starts[k]![0], starts[k]![1], len));
    return out;
  };

  for (const [k, need] of needs.entries()) {
    const len = need.duration_frames;
    if (!need.follows_clip) last = null;
    // 1) matière neuve après le curseur, en laissant de quoi remplir les segments suivants
    let pool = enumerate(len, cursor, latest[k] ?? null);
    // 2) sinon sans cette réserve (le manque sera signalé plus loin)
    if (!pool.length) pool = enumerate(len, cursor, null);
    // 3) sinon, avec --allow-reuse : on reprend depuis le début, en minimisant la matière déjà montrée
    if (!pool.length && opts.allowReuse) {
      const all = enumerate(len, null, null);
      const least = all.reduce((m, w) => Math.min(m, w.reuse_frames), Infinity);
      pool = all.filter((w) => w.reuse_frames === least);
    }
    if (!pool.length) {
      unplaced += len;
      last = null;
      continue;
    }
    const w = opts.picker.pick({ duration_frames: len, index: need.index }, pool);
    const c = idx[w.source_index]!;
    for (let k = w.start_frame; k < w.start_frame + len; k++) c.used[k] = 1;
    cursor = { ci: w.source_index, f: w.start_frame + len };
    last = { ci: w.source_index, f: w.start_frame + len - 1 };
    placements.push({ index: need.index, window: w });
  }

  if (unplaced > 0) {
    const short = Math.max(totalNeed - goodTotal, 0);
    const seconds = (short > 0 ? short : unplaced) / opts.fps;
    const usable = (goodTotal / opts.fps).toFixed(1);
    throw new MatchError(
      short > 0
        ? `Matière insuffisante : il manque ${seconds.toFixed(1)} s de brut utilisable (${(totalNeed / opts.fps).toFixed(1)} s demandées, ${usable} s utilisables dans ${clips.length} clip(s)). Ajoutez des clips ou utilisez --allow-reuse.`
        : `Matière insuffisante : il manque ${seconds.toFixed(1)} s de passages continus assez longs (${usable} s utilisables mais trop morcelés par les coupes, noirs et plans figés du brut). Ajoutez des clips ou utilisez --allow-reuse.`,
    );
  }
  return placements;
}
