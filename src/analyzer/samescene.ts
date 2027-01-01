import type { Frames } from "./video.js";

/**
 * « Même plan ? » — test d'une coupe candidate entre la frame a (avant) et b (après).
 * Une vraie coupe change presque toutes les zones de l'image. Un zoom rapide, un assombrissement, un calque (infobulle, sous-titre,
 * inventaire, bouton) laissent la plupart des zones identiques une fois compensés un agrandissement (échelle 1 à 3, position libre)
 * et, zone par zone, un gain/décalage de luminance (corrélation normalisée). Le score est la part des zones TEXTURÉES retrouvées.
 */
export const GRID_X = 6;
export const GRID_Y = 8;
export const SS = { stdMin: 5, rho: 0.85, ratio: 10 };
const MIN_ZONES = 4;
const SCALE_STEP = 1.07;
const MAX_SCALE = 3;
const SHIFTS = [-8, -4, 0, 4, 8];
const OFFSETS = [0, 0.25, 0.5, 0.75, 1];

export interface Half {
  w: number;
  h: number;
  px: Float32Array;
}

function reduce2(w0: number, h0: number, get: (i: number) => number): Half {
  const w = w0 >> 1;
  const h = h0 >> 1;
  const px = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = (get(2 * y * w0 + 2 * x) + get(2 * y * w0 + 2 * x + 1) + get((2 * y + 1) * w0 + 2 * x) + get((2 * y + 1) * w0 + 2 * x + 1)) / 4;
  return { w, h, px };
}

/** Réduit une frame de moitié (moyenne 2×2). */
export function halfFrame(f: Frames, i: number): Half {
  const base = i * f.w * f.h;
  return reduce2(f.w, f.h, (k) => f.data[base + k]!);
}

const quarter = (h: Half): Half => reduce2(h.w, h.h, (k) => h.px[k]!);

/** Zones d'une grille GRID_X × GRID_Y : indice de zone de chaque pixel (-1 = hors grille). */
function zoneMap(w: number, h: number): Int16Array {
  const zw = Math.floor(w / GRID_X);
  const zh = Math.floor(h / GRID_Y);
  const m = new Int16Array(w * h).fill(-1);
  for (let y = 0; y < zh * GRID_Y; y++) for (let x = 0; x < zw * GRID_X; x++) m[y * w + x] = Math.floor(y / zh) * GRID_X + Math.floor(x / zw);
  return m;
}

const Z = GRID_X * GRID_Y;

class Matcher {
  readonly zmap: Int16Array;
  private readonly n = new Float64Array(Z);
  private readonly sa = new Float64Array(Z);
  private readonly sb = new Float64Array(Z);
  private readonly saa = new Float64Array(Z);
  private readonly sbb = new Float64Array(Z);
  private readonly sab = new Float64Array(Z);
  private readonly zsize: number;
  readonly tmp: Float32Array;

  constructor(readonly w: number, readonly h: number) {
    this.zmap = zoneMap(w, h);
    this.zsize = Math.floor(w / GRID_X) * Math.floor(h / GRID_Y);
    this.tmp = new Float32Array(w * h);
  }

  /** Image `src` vue par un agrandissement `s` dont le coin haut-gauche (ox, oy) est exprimé dans src (bilinéaire) ; hors image → NaN. */
  warp(src: Half, s: number, ox: number, oy: number): void {
    const { w, h } = this;
    const px = src.px;
    const out = this.tmp;
    for (let y = 0; y < h; y++) {
      const sy = oy + y / s;
      const y0 = Math.floor(sy);
      const fy = sy - y0;
      for (let x = 0; x < w; x++) {
        const sx = ox + x / s;
        const x0 = Math.floor(sx);
        if (x0 < 0 || x0 >= w - 1 || y0 < 0 || y0 >= h - 1) {
          out[y * w + x] = NaN;
          continue;
        }
        const fx = sx - x0;
        const i = y0 * w + x0;
        out[y * w + x] = (px[i]! * (1 - fx) + px[i + 1]! * fx) * (1 - fy) + (px[i + w]! * (1 - fx) + px[i + w + 1]! * fx) * fy;
      }
    }
  }

  /** Part (0..1) des zones texturées de `ref` retrouvées dans `this.tmp` ; -1 si trop peu de zones texturées. */
  score(ref: Float32Array): number {
    const { n, sa, sb, saa, sbb, sab, zmap, tmp } = this;
    n.fill(0), sa.fill(0), sb.fill(0), saa.fill(0), sbb.fill(0), sab.fill(0);
    for (let k = 0; k < zmap.length; k++) {
      const z = zmap[k]!;
      const b = tmp[k]!;
      if (z < 0 || b !== b) continue;
      const a = ref[k]!;
      n[z]!++;
      sa[z]! += a;
      sb[z]! += b;
      saa[z]! += a * a;
      sbb[z]! += b * b;
      sab[z]! += a * b;
    }
    let counted = 0;
    let matched = 0;
    for (let z = 0; z < Z; z++) {
      const c = n[z]!;
      if (c < this.zsize / 2) continue;
      const vaa = saa[z]! - (sa[z]! * sa[z]!) / c;
      const vbb = sbb[z]! - (sb[z]! * sb[z]!) / c;
      const sdA = Math.sqrt(Math.max(0, vaa) / c);
      const sdB = Math.sqrt(Math.max(0, vbb) / c);
      if (sdA < SS.stdMin && sdB < SS.stdMin) continue; // deux zones plates : ne prouvent rien
      counted++;
      if (sdA < 1e-6 || sdB < 1e-6) continue;
      const vab = sab[z]! - (sa[z]! * sb[z]!) / c;
      if (vab / Math.sqrt(vaa * vbb) >= SS.rho && Math.min(sdA, sdB) >= Math.max(sdA, sdB) / SS.ratio) matched++;
    }
    return counted < MIN_ZONES ? -1 : matched / counted;
  }
}

interface Best {
  score: number;
  s: number;
  fx: number;
  fy: number;
  forward: boolean;
}

/**
 * Meilleur score « même plan » entre a et b (frames réduites de moitié) : recherche grossière (quart de résolution, échelle 1 à 3,
 * 5×5 positions de recadrage, décalages pour l'échelle 1) dans les deux sens, puis affinage à demi-résolution autour du meilleur.
 * -1 = indéterminé (images presque plates).
 */
export function sameScene(a: Half, b: Half): number {
  const qa = quarter(a);
  const qb = quarter(b);
  const mq = new Matcher(qa.w, qa.h);
  let best: Best = { score: -2, s: 1, fx: 0, fy: 0, forward: true };
  for (const forward of [true, false]) {
    const zoomed = forward ? qb : qa;
    const plain = forward ? qa : qb;
    for (let s = 1; s <= MAX_SCALE + 1e-9; s *= SCALE_STEP) {
      if (s < SCALE_STEP) {
        for (const dy of SHIFTS) {
          for (const dx of SHIFTS) {
            mq.warp(plain, 1, dx / 2, dy / 2);
            const sc = mq.score(zoomed.px);
            if (sc > best.score) best = { score: sc, s: 1, fx: dx / 2, fy: dy / 2, forward };
          }
        }
      } else {
        for (const fy of OFFSETS) {
          for (const fx of OFFSETS) {
            mq.warp(plain, s, fx * (qa.w - qa.w / s), fy * (qa.h - qa.h / s));
            const sc = mq.score(zoomed.px);
            if (sc > best.score) best = { score: sc, s, fx, fy, forward };
          }
        }
      }
    }
  }
  if (best.score >= 0.6 || best.score < 0) return best.score;
  // affinage à demi-résolution autour du meilleur
  const mh = new Matcher(a.w, a.h);
  const zoomed = best.forward ? b : a;
  const plain = best.forward ? a : b;
  let out = best.score;
  const s0 = best.s;
  for (let s = Math.max(1, s0 / 1.04); s <= s0 * 1.04 + 1e-9; s *= 1.02) {
    const rx = a.w - a.w / s;
    const ry = a.h - a.h / s;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const ox = s === 1 ? best.fx * 2 + dx : (best.fx + dx * 0.08) * rx;
        const oy = s === 1 ? best.fy * 2 + dy : (best.fy + dy * 0.08) * ry;
        mh.warp(plain, s, ox, oy);
        out = Math.max(out, mh.score(zoomed.px));
      }
    }
  }
  return out;
}
