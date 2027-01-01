import type { Easing } from "../analysis.js";
import type { Frames } from "./video.js";

const MIN_LEN = 6;
const MIN_ERR = 0.25; // écart moyen minimal entre 1ʳᵉ et dernière frame pour parler de zoom
const GAIN = 0.5; // l'erreur au meilleur zoom doit être ≤ GAIN × erreur sans zoom
const MIN_ZOOM = 1.02;
const MAX_ZOOM = 1.4;

const EASINGS: Record<Easing, (p: number) => number> = {
  linear: (p) => p,
  ease_in: (p) => p * p,
  ease_out: (p) => 1 - (1 - p) * (1 - p),
  ease_in_out: (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2),
};

/** Écart moyen entre `ref` agrandie de `s` autour du centre et `tgt`, sur une grille 1 px sur 2. */
export function zoomError(ref: Uint8Array, tgt: Uint8Array, w: number, h: number, s: number): number {
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  let sum = 0;
  let cnt = 0;
  for (let y = 2; y < h - 2; y += 2) {
    const sy = cy + (y - cy) / s;
    const y0 = Math.floor(sy);
    const fy = sy - y0;
    for (let x = 2; x < w - 2; x += 2) {
      const sx = cx + (x - cx) / s;
      const x0 = Math.floor(sx);
      const fx = sx - x0;
      const i = y0 * w + x0;
      const v =
        (ref[i]! * (1 - fx) + ref[i + 1]! * fx) * (1 - fy) + (ref[i + w]! * (1 - fx) + ref[i + w + 1]! * fx) * fy;
      sum += Math.abs(v - tgt[y * w + x]!);
      cnt++;
    }
  }
  return sum / cnt;
}

function bestScale(ref: Uint8Array, tgt: Uint8Array, w: number, h: number, lo: number, hi: number, step: number) {
  let best = { s: lo, e: Infinity };
  for (let s = lo; s <= hi + 1e-9; s += step) {
    const e = zoomError(ref, tgt, w, h, s);
    if (e < best.e) best = { s, e };
  }
  return best;
}

function refine(ref: Uint8Array, tgt: Uint8Array, w: number, h: number, s0: number, span: number) {
  return bestScale(ref, tgt, w, h, Math.max(1, s0 - span), s0 + span, span / 4);
}

export interface ZoomResult {
  from: number;
  to: number;
  easing: Easing;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Zoom du segment [start,end). L'échelle est relative à l'extrémité la moins zoomée (1.0) :
 * le contenu absolu du plan source n'est pas observable.
 */
export function analyzeZoom(f: Frames, start: number, end: number): ZoomResult | null {
  const len = end - start;
  if (len < MIN_LEN) return null;
  const size = f.w * f.h;
  const at = (i: number) => f.data.subarray(i * size, (i + 1) * size) as unknown as Uint8Array;
  const first = at(start);
  const last = at(end - 1);

  const e0 = zoomError(first, last, f.w, f.h, 1);
  if (e0 < MIN_ERR) return null;

  const zin = bestScale(first, last, f.w, f.h, 1.01, MAX_ZOOM, 0.01);
  const zout = bestScale(last, first, f.w, f.h, 1.01, MAX_ZOOM, 0.01);
  const zoomIn = zin.e <= zout.e;
  const coarse = zoomIn ? zin : zout;
  if (coarse.e > GAIN * e0) return null;
  const fine = refine(zoomIn ? first : last, zoomIn ? last : first, f.w, f.h, coarse.s, 0.01);
  const r = fine.s;
  if (r < MIN_ZOOM) return null;

  // Courbe mesurée : échelle de chaque frame échantillonnée relative à l'extrémité de référence.
  const ref = zoomIn ? first : last;
  const samples = Math.min(len, 16);
  let bestEasing: Easing = "linear";
  let bestErr = Infinity;
  const measured: { t: number; p: number }[] = [];
  for (let k = 0; k < samples; k++) {
    const idx = Math.round((k * (len - 1)) / (samples - 1));
    const s = idx === 0 && zoomIn ? 1 : idx === len - 1 && !zoomIn ? 1 : bestScale(ref, at(start + idx), f.w, f.h, 1, r + 0.02, 0.005).s;
    const z = s; // échelle relative à la frame de référence (1.0 en zoom-in à idx 0, 1.0 en zoom-out à la fin)
    const p = zoomIn ? (z - 1) / (r - 1) : (z - r) / (1 - r);
    measured.push({ t: idx / (len - 1), p });
  }
  for (const name of Object.keys(EASINGS) as Easing[]) {
    let e = 0;
    for (const m of measured) e += (m.p - EASINGS[name](m.t)) ** 2;
    if (e < bestErr) (bestErr = e), (bestEasing = name);
  }
  return zoomIn ? { from: 1, to: r3(r), easing: bestEasing } : { from: r3(r), to: 1, easing: bestEasing };
}
