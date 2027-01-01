import { relative } from "node:path";
import type { Effect } from "../effects.js";
import { rng } from "../effects.js";
import { probeSource } from "../probe.js";
import type { Recipe } from "../recipe.js";
import type { LoadedStyle } from "./load.js";

/** Ce que la référence fait, et où : une transition à une coupe, ou un punch-in qui démarre à `frame`. */
export type StyleEvent =
  | { kind: "cut"; frame: number; transition: "hard_cut" | "whip_blur" | "glitch" | "flash" }
  /** `frames` : durée du punch-in (défaut : montée + palier + retour du style) ; 1 = un punch d'une seule frame, suivi du tremblement. */
  | { kind: "punch"; frame: number; frames?: number };

const posix = (p: string) => p.split("\\").join("/");

/**
 * Ajoute à la recette les effets et sons du style, aux endroits donnés par `events` (mêmes places que la référence).
 * Pure et déterministe : les tirages (échelle du punch) utilisent la graine de la recette.
 */
export function applyStyle(recipe: Recipe, events: StyleEvent[], loaded: LoadedStyle, recipeDir: string): Recipe {
  const { style } = loaded;
  const N = recipe.duration_frames;
  const fps = recipe.fps;
  const effects: Effect[] = [...recipe.effects];
  const sources = { ...recipe.sources };
  const sfxFrames = new Map<string, number>();

  const sfx = (name: string, at: number): void => {
    const key = `sfx_${name}`;
    sources[key] ??= posix(relative(recipeDir, loaded.sfxPath(name)));
    let len = sfxFrames.get(name);
    if (len === undefined) {
      len = Math.max(1, Math.ceil(probeSource(loaded.sfxPath(name)).duration * fps));
      sfxFrames.set(name, len);
    }
    const end = Math.min(N, at + len);
    if (end > at) effects.push({ type: "sfx", start_frame: at, end_frame: end, source: key, src_in_frame: 0, volume: style.sfx.volume, duck_db: style.sfx.duck_db });
  };
  const centered = (c: number, frames: number): [number, number] => {
    const start = Math.max(0, Math.min(N - frames, c - Math.floor(frames / 2)));
    return [start, Math.min(N, start + frames)];
  };

  const sorted = [...events].sort((a, b) => a.frame - b.frame || (a.kind < b.kind ? -1 : 1));
  sorted.forEach((ev, i) => {
    if (ev.kind === "cut") {
      const t = style.transitions;
      // le flou (et le glitch) démarrent SUR la coupe : la frame d'avant est nette, la 1re du nouveau plan est la plus floue
      const blurAt = (start: number) => {
        const e = Math.min(N, start + Math.max(2, t.whip_blur.frames));
        effects.push({ type: "whip_blur", start_frame: start, end_frame: e, angle: t.whip_blur.angle, strength: t.whip_blur.strength, shape: "decay_after", hold_frames: t.whip_blur.hold_frames });
      };
      if (ev.transition === "whip_blur") {
        blurAt(ev.frame);
        sfx(style.sfx.on_transition, ev.frame);
      } else if (ev.transition === "glitch") {
        // « blur_in_glitch » : flou d'entrée + bandes décalées sur les premières frames
        blurAt(ev.frame);
        const e = Math.min(N, ev.frame + t.glitch.frames);
        effects.push({ type: "glitch", start_frame: ev.frame, end_frame: e, rgb_shift_px: t.glitch.rgb_shift_px, bands: t.glitch.bands, band_height_px: t.glitch.band_height_px, shift_px: t.glitch.shift_px });
        sfx(style.sfx.on_glitch, ev.frame);
      } else if (ev.transition === "flash") {
        // l'éclair démarre sur la coupe : la frame de la coupe reste la première du nouveau plan, détectable à la frame près
        const s = Math.min(ev.frame, Math.max(0, N - t.flash.frames));
        const e = Math.min(N, s + t.flash.frames);
        effects.push({ type: "flash", start_frame: s, end_frame: e, color: t.flash.color, peak: t.flash.peak });
        sfx(style.sfx.on_transition, s);
      }
    } else {
      const p = style.punch_zoom;
      const len = ev.frames ?? p.rise_frames + p.hold_frames + p.return_frames;
      const s = ev.frame;
      const e = Math.min(N, s + len);
      if (e - s < 1) return;
      const to = p.to[0] + (p.to[1] - p.to[0]) * rng(recipe.seed, 5000 + i, ev.frame)();
      effects.push({ type: "punch_zoom", start_frame: s, end_frame: e, from: p.from, to: Number(to.toFixed(3)), rise_frames: Math.min(p.rise_frames, e - s), after: "return", return_frames: p.return_frames, easing: "ease_out", center: { x: 0.5, y: 0.5 } });
      // un punch d'une frame s'arrête sur la coupe : le tremblement continue sur le début du plan suivant
      if (style.shake.on_punch) effects.push({ type: "shake", start_frame: s, end_frame: ev.frames === 1 ? Math.min(N, e + p.return_frames) : e, amplitude_px: style.shake.amplitude_px, freq: style.shake.freq });
      sfx(style.sfx.on_punch, s);
    }
  });

  recipe.text.forEach((t, idx) => {
    const end = Math.min(t.end_frame, t.start_frame + style.text.pop.pop_frames);
    if (end > t.start_frame) {
      effects.push({ type: "text_pop", text: idx, start_frame: t.start_frame, end_frame: end, pop_frames: style.text.pop.pop_frames, start_scale: style.text.pop.start_scale, overshoot: style.text.pop.overshoot, fade_out_frames: 0 });
    }
  });
  return { ...recipe, sources, effects };
}
