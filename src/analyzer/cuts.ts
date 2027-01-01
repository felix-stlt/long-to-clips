import type { Frames } from "./video.js";
import { halfFrame, sameScene } from "./samescene.js";
import { zoomError } from "./zoom.js";

export const BLACK_LUMA = 8;
const T_FLOOR = 8; // écart moyen minimal (sur 255) pour qu'une coupe soit crédible
const HIST_BINS = 32;
const ALIGN_RANGE = 8; // ± px sur l'image réduite de moitié (80 px) → ± 16 px à 160 px

export interface FrameMetrics {
  luma: Float64Array;
  /** diff[i] = écart moyen entre les frames i-1 et i (diff[0] = 0). */
  diff: Float64Array;
  /** residual[i] = écart après compensation d'un mouvement de translation. */
  residual: Float64Array;
  /** hist[i] = distance d'histogramme (0..1) entre i-1 et i. */
  hist: Float64Array;
}

function half(f: Frames, i: number): { w: number; h: number; px: Uint8Array } {
  const w = f.w >> 1;
  const h = f.h >> 1;
  const px = new Uint8Array(w * h);
  const base = i * f.w * f.h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = base + 2 * y * f.w + 2 * x;
      px[y * w + x] = (f.data[o]! + f.data[o + 1]! + f.data[o + f.w]! + f.data[o + f.w + 1]!) >> 2;
    }
  }
  return { w, h, px };
}

/** Écart moyen entre a et b décalé de (dx,dy), sur la zone de recouvrement. */
function shifted(a: Uint8Array, b: Uint8Array, w: number, h: number, dx: number, dy: number): number {
  const x0 = Math.max(0, dx);
  const x1 = Math.min(w, w + dx);
  const y0 = Math.max(0, dy);
  const y1 = Math.min(h, h + dy);
  const n = (x1 - x0) * (y1 - y0);
  if (n < (w * h) / 4) return Infinity;
  let s = 0;
  for (let y = y0; y < y1; y++) {
    const ra = y * w;
    const rb = (y - dy) * w - dx;
    for (let x = x0; x < x1; x++) s += Math.abs(a[ra + x]! - b[rb + x]!);
  }
  return s / n;
}

function alignedResidual(prev: Uint8Array, cur: Uint8Array, w: number, h: number): number {
  let best = shifted(cur, prev, w, h, 0, 0);
  let bx = 0;
  let by = 0;
  for (let dy = -ALIGN_RANGE; dy <= ALIGN_RANGE; dy += 2) {
    for (let dx = -ALIGN_RANGE; dx <= ALIGN_RANGE; dx += 2) {
      const e = shifted(cur, prev, w, h, dx, dy);
      if (e < best) (best = e), (bx = dx), (by = dy);
    }
  }
  for (let dy = by - 1; dy <= by + 1; dy++) {
    for (let dx = bx - 1; dx <= bx + 1; dx++) {
      if (Math.abs(dx) > ALIGN_RANGE || Math.abs(dy) > ALIGN_RANGE) continue;
      best = Math.min(best, shifted(cur, prev, w, h, dx, dy));
    }
  }
  return best;
}

/** Écart minimal entre deux frames si l'une est un agrandissement centré de l'autre (punch-in, zoom rapide). */
function scaleResidual(f: Frames, i: number): number {
  const size = f.w * f.h;
  const prev = f.data.subarray((i - 1) * size, i * size) as unknown as Uint8Array;
  const cur = f.data.subarray(i * size, (i + 1) * size) as unknown as Uint8Array;
  let best = Infinity;
  let bs = 1;
  let bdir = 0;
  for (let s = 1.04; s <= 1.4001; s += 0.04) {
    const a = zoomError(prev, cur, f.w, f.h, s);
    const b = zoomError(cur, prev, f.w, f.h, s);
    if (a < best) (best = a), (bs = s), (bdir = 0);
    if (b < best) (best = b), (bs = s), (bdir = 1);
  }
  for (let s = bs - 0.04; s <= bs + 0.0401; s += 0.01) {
    if (s < 1.01) continue;
    best = Math.min(best, bdir === 0 ? zoomError(prev, cur, f.w, f.h, s) : zoomError(cur, prev, f.w, f.h, s));
  }
  return best;
}

export function computeMetrics(f: Frames): FrameMetrics {
  const size = f.w * f.h;
  const n = f.count;
  const luma = new Float64Array(n);
  const diff = new Float64Array(n);
  const residual = new Float64Array(n);
  const hist = new Float64Array(n);
  let prevHist = new Float64Array(HIST_BINS);
  let prevHalf: ReturnType<typeof half> | null = null;

  for (let i = 0; i < n; i++) {
    const base = i * size;
    const hh = new Float64Array(HIST_BINS);
    let sum = 0;
    for (let k = 0; k < size; k++) {
      const v = f.data[base + k]!;
      sum += v;
      hh[v >> 3]!++;
    }
    luma[i] = sum / size;
    for (let b = 0; b < HIST_BINS; b++) hh[b]! /= size;
    if (i > 0) {
      const pb = base - size;
      let d = 0;
      for (let k = 0; k < size; k++) d += Math.abs(f.data[base + k]! - f.data[pb + k]!);
      diff[i] = d / size;
      let hd = 0;
      for (let b = 0; b < HIST_BINS; b++) hd += Math.abs(hh[b]! - prevHist[b]!);
      hist[i] = hd / 2;
    }
    prevHist = hh;
    const cur = half(f, i);
    // L'alignement n'est utile que si les frames diffèrent assez ; sinon résidu = écart brut.
    residual[i] =
      i > 0 && diff[i]! > 3
        ? Math.min(diff[i]!, alignedResidual(prevHalf!.px, cur.px, cur.w, cur.h), scaleResidual(f, i))
        : diff[i]!;
    prevHalf = cur;
  }
  return { luma, diff, residual, hist };
}

function quantile(values: number[], q: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
}

/**
 * Réglages de la détection des coupes. UN SEUL jeu pour toutes les vidéos ; rien n'est lu dans les fichiers de vérité.
 * Une coupe est un pic ISOLÉ du résidu (après compensation de décalage et d'agrandissement) qui change presque toute l'image :
 * - `ratioA/B/C` : rapport du pic à la médiane des résidus de la vidéo autour (± `WINDOW` frames, doublons exclus) ;
 * - `promB/C` : rapport du pic au calme juste avant / juste après (les frames voisines aussi fortes sont sautées : montée d'un zoom, calque) ;
 * - `burst`, `isolatedMinDiff`, `ssRamp` : une salve de ≤ 2 frames très contrastée au milieu d'un calme complet est une coupe même si les plans se ressemblent (le score « même plan » n'est pas consulté) ;
 * - `ssA/ssC` : score « même plan » (samescene.ts) maximal : en dessous de `ssA` le pic peut être modéré, en dessous de `ssC` il doit être net.
 */
export const CUT_PARAMS = {
  rmin: 15,
  window: 30,
  ratioA: 3.5,
  ratioB: 2.5,
  promB: 2.5,
  ratioC: 3.5,
  promC: 4,
  ssA: 0.15,
  ssC: 0.3,
  skip: 0.4,
  nms: 3,
  burst: 0.25,
  isolatedMinDiff: 30,
  ssRamp: 0.45,
  strongR: 50,
  strongRatio: 5,
  strongProm: 3,
  ssStrong: 0.65,
  promRamp: 6,
} as const;

/** Médiane des résidus ≥ 2 (les frames dupliquées d'un 30 fps converti en 60 valent ~0) ; au moins 2. */
function calm(values: number[]): number {
  const v = values.filter((x) => x >= 2);
  return Math.max(2, v.length ? quantile(v, 0.5) : 2);
}

/** Frames de début de coupe (i = première frame du nouveau plan), hors bords de plans noirs. */
export function detectCuts(m: FrameMetrics, isBlack: boolean[], frames: Frames, debug?: (frame: number, info: Record<string, number | boolean>) => void): number[] {
  const P = CUT_PARAMS;
  const n = m.luma.length;
  const r = m.residual;
  const rmin = P.rmin;

  // pics isolés (coupes possibles) : ils ne comptent pas dans le « calme » de leurs voisins, sinon des coupes rapprochées s'étouffent
  const spike = new Uint8Array(n);
  for (let i = 1; i < n - 1; i++) if (r[i]! >= rmin && r[i]! >= 3 * Math.max(r[i - 1]!, r[i + 1]!)) spike[i] = 1;
  const found: { i: number; r: number; ss: number; isolated: boolean }[] = [];
  for (let i = 1; i < n; i++) {
    if (isBlack[i] || isBlack[i - 1] || r[i]! < rmin) continue;
    // Salve isolée : au plus 2 frames consécutives dont l'écart brut dépasse BURST × celui du pic, entourées de frames calmes
    // (coupe sèche, flash d'une frame). Rien ne se produit avant ni après : même si les deux plans se ressemblent, c'est une coupe.
    let lo = i;
    while (lo > 1 && m.diff[lo - 1]! >= P.burst * m.diff[i]!) lo--;
    let hi = i;
    while (hi < n - 1 && m.diff[hi + 1]! >= P.burst * m.diff[i]!) hi++;
    const isolated = hi - lo + 1 <= 2 && m.diff[i]! >= P.isolatedMinDiff;
    const around: number[] = [];
    for (let k = Math.max(1, i - P.window); k <= Math.min(n - 1, i + P.window); k++) if (Math.abs(k - i) > 1 && !spike[k]) around.push(r[k]!);
    const ratio = r[i]! / calm(around);
    if (!isolated && ratio < P.ratioB) continue;
    let k = i - 1;
    while (k > i - 7 && k > 1 && r[k]! >= P.skip * r[i]!) k--;
    const pre: number[] = [];
    for (let j = Math.max(1, k - 4); j <= k; j++) if (!spike[j]) pre.push(r[j]!);
    let q = i + 1;
    while (q < i + 7 && q < n && r[q]! >= P.skip * r[i]!) q++;
    const post: number[] = [];
    for (let j = q; j < Math.min(n, q + 5); j++) if (!spike[j]) post.push(r[j]!);
    const prom = r[i]! / Math.max(calm(pre), calm(post));
    const sharp = ratio >= P.ratioA || prom >= P.promB;
    const clear = ratio >= P.ratioC && prom >= P.promC;
    if (!isolated && !sharp && !clear && !(r[i]! >= P.strongR)) continue;
    const ss0 = sameScene(halfFrame(frames, i - 1), halfFrame(frames, i));
    const ss = ss0 < 0 ? 0 : ss0; // images presque plates : rien ne prouve que c'est le même plan
    debug?.(i, { r: r[i]!, ratio, prom, ss, isolated, sharp, clear });
    const afterRamp = k < i - 1 && ratio >= P.ratioA && r[i]! / calm(post) >= P.promRamp; // coupe qui suit une montée de zoom (punch-in) : les plans voisins se ressemblent plus
    const strongCut = r[i]! >= P.strongR && ratio >= P.strongRatio && prom >= P.strongProm;
    if (isolated || (strongCut && ss < P.ssStrong) || (afterRamp && ss < P.ssRamp) || (ss < P.ssA && sharp) || (ss < P.ssC && clear)) found.push({ i, r: r[i]!, ss, isolated });
  }
  // un seul pic par groupe de frames voisines : le plus fort et le plus « coupe » (les salves isolées sont toutes gardées)
  const order = found.filter((c) => !c.isolated).sort((a, b) => b.r * (1 - b.ss) - a.r * (1 - a.ss));
  const kept: typeof found = found.filter((c) => c.isolated);
  for (const c of order) if (kept.every((k) => Math.abs(k.i - c.i) > P.nms)) kept.push(c);
  // montée en puissance vers une coupe voisine plus forte (punch-in juste avant la coupe) : pas une coupe
  const byFrame = new Map(kept.map((c) => [c.i, c]));
  return kept
    .filter((c) => !(byFrame.has(c.i + 1) && byFrame.get(c.i + 1)!.r > c.r && r[c.i - 1]! > 0.25 * c.r))
    .map((c) => c.i)
    .sort((a, b) => a - b);
}

const FLASH_MAX_FRAMES = 2;

/**
 * Un éclair de 1 à 2 frames sur un même plan (blanc/noir/mélange) fait deux « coupes » collées : on les retire quand
 * la frame juste avant et la frame juste après l'éclair sont quasi identiques (même plan). Un plan court entre deux plans
 * différents (flash de la brique 2) est conservé.
 */
export function dropFlashes(cuts: number[], f: Frames): number[] {
  const size = f.w * f.h;
  const gap = (a: number, b: number) => {
    let d = 0;
    for (let k = 0; k < size; k++) d += Math.abs(f.data[a * size + k]! - f.data[b * size + k]!);
    return d / size;
  };
  const drop = new Set<number>();
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i]!;
    const b = cuts[i + 1]!;
    if (b - a <= FLASH_MAX_FRAMES && a > 0 && b < f.count && gap(a - 1, b) < T_FLOOR) (drop.add(a), drop.add(b));
  }
  return cuts.filter((c) => !drop.has(c));
}
