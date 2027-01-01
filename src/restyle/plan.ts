import { rng } from "../effects.js";
import type { MomentPicker, SegmentToFill, SourceWindow } from "../match/types.js";
import type { Style } from "../style/schema.js";
import { RestyleError, type TranscriptWord } from "./transcript.js";

/** Marge (frames) entre une coupe et le mot le plus proche, de chaque côté. */
export const WORD_MARGIN = 2;

export type Transition = "hard_cut" | "whip_blur" | "glitch" | "flash";
const TRANSITIONS: Transition[] = ["hard_cut", "whip_blur", "glitch", "flash"];

export interface PlanInput {
  words: TranscriptWord[];
  /** fps de la sortie : tous les temps du plan sont en frames à ce fps. */
  fps: number;
  /** Durée du brut, en frames à `fps`. */
  sourceFrames: number;
  style: Style;
  seed: number;
  /** Durée visée de la sortie, en frames (défaut : tout ce qui est utilisable). */
  durationFrames?: number;
  /** Plages du brut (frames noires ou figées) à retirer quand elles tombent dans une pause. */
  bad?: [number, number][];
  picker?: MomentPicker;
}

export interface PlanSegment {
  /** Première frame du brut. */
  src_in: number;
  start: number;
  end: number;
}

export interface PlannedWord {
  text: string;
  start: number;
  end: number;
}

export interface Plan {
  /** Morceaux du brut dans l'ordre de la sortie (un plan en compte plusieurs s'il enjambe une pause retirée). */
  segments: PlanSegment[];
  /** Les plans du rythme : durées tirées dans le style. */
  plans: { start: number; end: number }[];
  /** Une transition par coupe (début de chaque plan sauf le premier). */
  cuts: { frame: number; transition: Transition }[];
  /** Frame de chaque punch-in : une frame, juste avant une coupe. */
  punches: number[];
  words: PlannedWord[];
  duration_frames: number;
  warnings: string[];
}

/** Garde la fenêtre dont la durée est la plus proche de la durée tirée (égalité : la plus courte). */
export class ClosestLengthPicker implements MomentPicker {
  pick(segment: SegmentToFill, pool: SourceWindow[]): SourceWindow {
    let best = pool[0]!;
    for (const w of pool) {
      const d = Math.abs(w.length_frames - segment.duration_frames);
      const bd = Math.abs(best.length_frames - segment.duration_frames);
      if (d < bd || (d === bd && w.length_frames < best.length_frames)) best = w;
    }
    return best;
  }
}

type Interval = [number, number];

function mergeIntervals(v: Interval[]): Interval[] {
  const s = v.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Interval[] = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push([iv[0], iv[1]]);
  }
  return out;
}

/** Entiers de [lo, hi] (inclus) qui sont dans un intervalle inclus de `v` (trié, disjoint). */
function positionsIn(v: Interval[], lo: number, hi: number): number[] {
  const out: number[] = [];
  let a = 0;
  let b = v.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (v[m]![1] < lo) a = m + 1;
    else b = m;
  }
  for (let i = a; i < v.length && v[i]![0] <= hi; i++) {
    for (let p = Math.max(lo, v[i]![0]); p <= Math.min(hi, v[i]![1]); p++) out.push(p);
  }
  return out;
}

/** Nombres entiers par type (plus fort reste) pour que les proportions soient exactes à 1/n près. */
export function quotas(n: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const exact = weights.map((w) => (w / total) * n);
  const counts = exact.map(Math.floor);
  let left = n - counts.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; left > 0; k++, left--) counts[order[k % order.length]!.i]!++;
  return counts;
}

export function shuffle<T>(v: T[], r: () => number): T[] {
  const a = [...v];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Plan de montage pur et déterministe (aucun accès fichier) : quels passages du brut, dans quel ordre,
 * avec quelles coupes, transitions, punch-ins et fenêtres de sous-titres. Lève RestyleError si le brut est trop court.
 */
export function planMontage(input: PlanInput): Plan {
  const { fps, style, seed } = input;
  const sd = style.rhythm.segment_duration;
  // les mots sont arrondis vers l'extérieur (≤ 2 frames de pause en moins qu'en réalité) : on garde 2 frames de moins que le maximum
  const maxPause = style.rhythm.max_pause_frames - 2;
  const warnings: string[] = [];
  const picker = input.picker ?? new ClosestLengthPicker();
  const src = input.sourceFrames;
  if (!input.words.length) throw new RestyleError("Aucun mot dans le transcript : impossible de caler les coupes sur la parole");

  // 1. Blocs de parole (frames, arrondis vers l'extérieur) et pauses entre eux
  const blocks = mergeIntervals(input.words.map((w): Interval => [Math.max(0, Math.floor(w.start_s * fps)), Math.min(src, Math.ceil(w.end_s * fps))]));
  const gaps: { g0: number; g1: number; lead: boolean; trail: boolean }[] = [];
  gaps.push({ g0: 0, g1: blocks[0]![0], lead: true, trail: false });
  for (let i = 1; i < blocks.length; i++) gaps.push({ g0: blocks[i - 1]![1], g1: blocks[i]![0], lead: false, trail: false });
  gaps.push({ g0: blocks[blocks.length - 1]![1], g1: src, lead: false, trail: true });

  // 2. Positions de coupe permises (≥ 2 frames de tout mot) et plages retirées
  const valid: Interval[] = [];
  const removed: Interval[] = [];
  const bad = mergeIntervals((input.bad ?? []).map(([a, b]): Interval => [a, b]));
  const half = Math.floor(maxPause / 2);
  for (const g of gaps) {
    const lo = g.lead ? 0 : g.g0 + WORD_MARGIN;
    const hi = g.trail ? src : g.g1 - WORD_MARGIN;
    if (lo <= hi) valid.push([lo, hi]);
    const len = g.g1 - g.g0;
    if (len > maxPause) {
      if (g.lead) removed.push([0, g.g1 - half]);
      else if (g.trail) removed.push([g.g0 + half, src]);
      else removed.push([g.g0 + half, g.g1 - (maxPause - half)]);
    }
    if (lo <= hi) {
      for (const [a, b] of bad) {
        const r0 = Math.max(a, lo);
        const r1 = Math.min(b, hi);
        if (r1 > r0) removed.push([r0, r1]);
      }
    }
  }
  const validSet = mergeIntervals(valid.map(([a, b]): Interval => [a, b + 1])).map(([a, b]): Interval => [a, b - 1]);

  // 3. Passages conservés
  const cut = mergeIntervals(removed);
  const runs: { a: number; b: number; off: number }[] = [];
  let cursor = 0;
  let kept = 0;
  const addRun = (a: number, b: number) => {
    if (b > a) {
      runs.push({ a, b, off: kept });
      kept += b - a;
    }
  };
  for (const [a, b] of cut) {
    addRun(cursor, a);
    cursor = b;
  }
  addRun(cursor, src);

  // 4. Durée visée
  const tol = Math.max(0, Math.floor(0.5 * fps) - 1);
  let end = kept;
  if (input.durationFrames !== undefined) {
    const D = input.durationFrames;
    if (kept < D - tol) {
      const miss = (D - kept) / fps;
      throw new RestyleError(`Brut utilisable trop court : ${(kept / fps).toFixed(1)} s de matière (pauses, plans noirs et figés retirés) pour ${(D / fps).toFixed(1)} s demandées, il manque ${miss.toFixed(1)} s`);
    }
    if (kept > D + tol) {
      let best: number | null = null;
      const consider = (k: number) => {
        if (Math.abs(k - D) <= tol && (best === null || Math.abs(k - D) < Math.abs(best - D))) best = k;
      };
      for (const r of runs) {
        consider(r.off + (r.b - r.a));
        for (const p of positionsIn(validSet, Math.max(r.a + 1, r.a + (D - tol - r.off)), Math.min(r.b - 1, r.a + (D + tol - r.off)))) consider(r.off + p - r.a);
      }
      if (best === null) {
        best = D;
        warnings.push("aucune pause à ±0,5 s de la durée visée : la fin tombe au milieu d'un mot");
      }
      end = best;
    }
  }
  const used: { a: number; b: number }[] = [];
  for (const r of runs) {
    if (r.off >= end) break;
    used.push({ a: r.a, b: Math.min(r.b, r.a + (end - r.off)) });
  }

  // 5. Découpe en plans : durées tirées dans le style, fins de plan dans les pauses. Un plan peut enjamber une plage retirée
  //    (le saut est alors une coupe sans transition, imposée par la suppression de la pause).
  const E = used.reduce((acc, r) => acc + (r.b - r.a), 0);
  const offs: number[] = [];
  const keptValid: Interval[] = [];
  let acc = 0;
  for (const r of used) {
    offs.push(acc);
    if (acc > 0) keptValid.push([acc, acc]);
    for (const [lo, hi] of validSet) {
      const l = Math.max(lo, r.a + 1);
      const h = Math.min(hi, r.b - 1);
      if (h >= l) keptValid.push([acc + l - r.a, acc + h - r.a]);
    }
    acc += r.b - r.a;
  }
  const ends = mergeIntervals(keptValid.map(([a, b]): Interval => [a, b + 1])).map(([a, b]): Interval => [a, b - 1]);
  const rand = rng(seed, 7001, 0);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const plans: { start: number; end: number }[] = [];
  let pos = 0;
  while (pos < E) {
    const target = Math.min(sd.max, Math.max(sd.min, Math.round(sd.mean + sd.std * gauss())));
    const within = (lo: number, hi: number): number[] => {
      const v = positionsIn(ends, Math.max(pos + 1, lo), Math.min(E - 1, hi));
      if (E >= lo && E <= hi) v.push(E);
      return v;
    };
    let cands = within(pos + sd.min, pos + sd.max).filter((c) => E - c === 0 || E - c >= sd.min);
    if (!cands.length) cands = within(pos + sd.min, pos + sd.max);
    if (!cands.length) {
      cands = within(pos + 1, E).sort((x, y) => Math.abs(x - pos - target) - Math.abs(y - pos - target) || x - y).slice(0, 64);
      if (!cands.length) cands = [E];
    }
    const pool: SourceWindow[] = cands.map((c) => ({ source: "brut", source_index: 0, start_frame: pos, length_frames: c - pos, score: 1, cut_visible: true, reuse_frames: 0 }));
    const w = picker.pick({ duration_frames: target, index: plans.length }, pool);
    plans.push({ start: pos, end: pos + w.length_frames });
    pos += w.length_frames;
  }
  if (!plans.length) throw new RestyleError("Rien à monter : le brut ne contient aucun passage utilisable");
  const N = E;
  // morceaux du brut : un par plan et par passage conservé traversé
  const segments: PlanSegment[] = [];
  used.forEach((r, ri) => {
    const o = offs[ri]!;
    const len = r.b - r.a;
    for (const p of plans) {
      const k0 = Math.max(p.start, o);
      const k1 = Math.min(p.end, o + len);
      if (k1 > k0) segments.push({ src_in: r.a + k0 - o, start: k0, end: k1 });
    }
  });
  segments.sort((x, y) => x.start - y.start);

  // 6. Transitions (proportions exactes) et punch-ins (une frame avant une coupe)
  const boundaries = plans.slice(1).map((p) => p.start);
  const t = style.transitions;
  const counts = quotas(boundaries.length, [t.hard_cut.weight, t.whip_blur.weight, t.glitch.weight, t.flash.weight]);
  const types = shuffle(counts.flatMap((c, i) => Array<Transition>(c).fill(TRANSITIONS[i]!)), rng(seed, 7002, 0));
  const cuts = boundaries.map((frame, i) => ({ frame, transition: types[i]! }));

  const wanted = Math.round((style.punch_zoom.per_minute * N) / fps / 60);
  const gap = style.punch_zoom.min_gap_frames;
  const punches: number[] = [];
  const fits = (f: number) => punches.every((p) => Math.abs(p - f) >= gap);
  const eligible = boundaries.map((b) => b - 1);
  for (const f of shuffle(eligible, rng(seed, 7003, 0))) if (punches.length < wanted && fits(f)) punches.push(f);
  for (const f of eligible) if (punches.length < wanted && fits(f)) punches.push(f);
  punches.sort((a, b) => a - b);

  // 7. Sous-titres : un mot à la fois, dans sa fenêtre de parole, recalée sur la sortie
  const words: PlannedWord[] = [];
  let si = 0;
  for (const w of input.words) {
    const s = Math.floor(w.start_s * fps);
    const e = Math.ceil(w.end_s * fps);
    while (si < segments.length - 1 && s >= segments[si]!.src_in + (segments[si]!.end - segments[si]!.start)) si++;
    const seg = segments[si]!;
    if (s < seg.src_in || e > seg.src_in + (seg.end - seg.start)) continue; // mot retiré (hors de la partie conservée)
    let start = seg.start + Math.round(w.start_s * fps) - seg.src_in;
    const prev = words[words.length - 1];
    if (prev) {
      start = Math.max(start, prev.start + 1);
      prev.end = Math.min(prev.end, start);
    }
    if (start >= N) continue;
    const stop = Math.min(seg.end, seg.start + Math.round(w.end_s * fps) - seg.src_in);
    words.push({ text: w.text, start, end: Math.min(N, Math.max(start + 1, stop)) });
  }
  return { segments, plans, cuts, punches, words, duration_frames: N, warnings };
}
