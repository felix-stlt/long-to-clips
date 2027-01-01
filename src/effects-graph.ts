import { blurRadius, flashMix, glitchBands, punchScale, shakeOffset, type Effect, type EffectOf } from "./effects.js";
import type { Recipe } from "./recipe.js";

const num = (x: number) => String(Number(x.toFixed(6)));
const even = (n: number) => 2 * Math.ceil(n / 2);

export const VIDEO_EFFECTS = ["punch_zoom", "whip_blur", "glitch", "flash", "shake"] as const;
export const isVideoEffect = (e: Effect): boolean => (VIDEO_EFFECTS as readonly string[]).includes(e.type);

interface Op {
  effect: Effect;
  index: number;
  rel: number;
  len: number;
  frame: number;
}

/** Une opération sur UNE frame : renvoie les chaînes de filtres à ajouter et le nouveau libellé courant. */
function applyOp(op: Op, cur: string, tag: string, W: number, H: number, fps: number, seed: number): { chains: string[]; out: string } {
  const e = op.effect;
  const out = `${tag}_o`;
  const src = `[${cur}]`;
  const dst = `[${out}]`;
  switch (e.type) {
    case "punch_zoom": {
      const s = punchScale(e, op.rel, op.len);
      const sw = even(W * s);
      const sh = even(H * s);
      const x = Math.min(sw - W, Math.max(0, Math.round(e.center.x * (sw - W))));
      const y = Math.min(sh - H, Math.max(0, Math.round(e.center.y * (sh - H))));
      return { chains: [`${src}scale=${sw}:${sh}:flags=bicubic,crop=${W}:${H}:${x}:${y},setsar=1,format=yuv420p${dst}`], out };
    }
    case "whip_blur": {
      const r = blurRadius(e, op.rel, op.len);
      return { chains: [`${src}dblur=angle=${num(e.angle)}:radius=${num(r)},setsar=1,format=yuv420p${dst}`], out };
    }
    case "flash": {
      const m = flashMix(e, op.rel, op.len);
      return { chains: [`${src}drawbox=x=0:y=0:w=iw:h=ih:color=${e.color}@${num(m)}:t=fill,setsar=1,format=yuv420p${dst}`], out };
    }
    case "shake": {
      const a = e.amplitude_px;
      const k = Math.max((W + 2 * a) / W, (H + 2 * a) / H);
      const sw = even(W * k);
      const sh = even(H * k);
      const { dx, dy } = shakeOffset(e, seed, op.index, op.rel, fps);
      const x = Math.round((sw - W) / 2) + dx;
      const y = Math.round((sh - H) / 2) + dy;
      return { chains: [`${src}scale=${sw}:${sh}:flags=bicubic,crop=${W}:${H}:${x}:${y},setsar=1,format=yuv420p${dst}`], out };
    }
    case "glitch": {
      const bands = glitchBands(e, seed, op.index, op.frame, H);
      const chains: string[] = [];
      let base = cur;
      if (bands.length) {
        chains.push(`${src}split=${bands.length + 1}[${tag}_base]${bands.map((_, i) => `[${tag}_b${i}]`).join("")}`);
        base = `${tag}_base`;
        bands.forEach((b, i) => {
          chains.push(`[${tag}_b${i}]crop=${W}:${e.band_height_px}:0:${b.y}[${tag}_c${i}]`);
          chains.push(`[${base}][${tag}_c${i}]overlay=x=${b.dx}:y=${b.y}[${tag}_m${i}]`);
          base = `${tag}_m${i}`;
        });
      }
      const s = e.rgb_shift_px;
      const post = s > 0 ? `rgbashift=rh=${-s}:bh=${s}:edge=smear,` : "";
      chains.push(`[${base}]${post}setsar=1,format=yuv420p${dst}`);
      return { chains, out };
    }
    default:
      return { chains: [], out: cur };
  }
}

/**
 * Étage « effets vidéo » : découpe la vidéo en tronçons ; les frames sans effet passent telles quelles (trim → concat),
 * chaque frame sous effet est traitée seule avec des paramètres statiques calculés ici (graine fixe).
 * Retourne null s'il n'y a aucun effet vidéo (le graphe est alors celui de la brique 1, inchangé).
 */
export function buildEffectsStage(recipe: Recipe, input: string, output: string, range?: { a: number; b: number }): string[] | null {
  const { width: W, height: H, fps, duration_frames: N, seed } = recipe;
  const A = range?.a ?? 0;
  const B = range?.b ?? N;
  const per: Op[][] = Array.from({ length: N }, () => []);
  recipe.effects.forEach((effect, index) => {
    if (!isVideoEffect(effect)) return;
    const len = effect.end_frame - effect.start_frame;
    for (let f = effect.start_frame; f < Math.min(effect.end_frame, N); f++) per[f]!.push({ effect, index, rel: f - effect.start_frame, len, frame: f });
  });
  if (!per.slice(A, B).some((o) => o.length)) return null;

  const pieces: { a: number; b: number; ops: Op[] }[] = [];
  for (let f = A; f < B; ) {
    if (!per[f]!.length) {
      let g = f;
      while (g < B && !per[g]!.length) g++;
      pieces.push({ a: f, b: g, ops: [] });
      f = g;
    } else {
      pieces.push({ a: f, b: f + 1, ops: per[f]! });
      f++;
    }
  }
  const chains: string[] = [];
  chains.push(`${input}split=${pieces.length}${pieces.map((_, i) => `[es${i}]`).join("")}`);
  pieces.forEach((p, i) => {
    const trim = `[es${i}]trim=start_frame=${p.a - A}:end_frame=${p.b - A},setpts=PTS-STARTPTS`;
    if (!p.ops.length) {
      chains.push(`${trim},setsar=1,format=yuv420p[ev${i}]`);
      return;
    }
    let cur = `ep${i}_0`;
    chains.push(`${trim}[${cur}]`);
    p.ops.forEach((op, k) => {
      const r = applyOp(op, cur, `ep${i}_${k + 1}`, W, H, fps, seed);
      chains.push(...r.chains);
      cur = r.out;
    });
    chains.push(`[${cur}]null[ev${i}]`);
  });
  chains.push(`${pieces.map((_, i) => `[ev${i}]`).join("")}concat=n=${pieces.length}:v=1:a=0,setpts=N/${fps}/TB${output}`);
  return chains;
}

export type { EffectOf };
