import type { Effect } from "./effects.js";
import type { Recipe } from "./recipe.js";

/** Aperçu : moitié de la taille, au plus 30 images par seconde. */
export const PREVIEW_MAX_FPS = 30;

const even = (n: number) => Math.max(2, 2 * Math.round(n / 2));

/**
 * Recette d'aperçu : taille / 2 (540×960 pour 1080×1920), 30 images par seconde au plus. Chaque numéro de frame est converti par
 * `round(frame × f)` : les coupes tombent sur la même seconde, à la frame d'aperçu près (une coupe sur une frame impaire à 60 fps
 * tombe sur la frame d'aperçu la plus proche). Les valeurs en pixels sont divisées par 2. L'audio n'est pas modifié (il se rend
 * depuis la recette d'origine).
 */
export function previewRecipe(r: Recipe): Recipe {
  const fps = Math.min(r.fps, PREVIEW_MAX_FPS);
  const f = fps / r.fps;
  const k = 0.5;
  const n = Math.max(1, Math.round(r.duration_frames * f));
  const fr = (x: number) => Math.min(n, Math.round(x * f));
  const frames = (x: number) => Math.max(1, Math.round(x * f));
  const px = (x: number) => Math.round(x * k);
  const video = r.video
    .map((s) => ({ ...s, start_frame: fr(s.start_frame), end_frame: s.end_frame >= r.duration_frames ? n : fr(s.end_frame), ...(s.type === "clip" ? { src_in_frame: Math.round(s.src_in_frame * f) } : {}) }))
    .filter((s) => s.end_frame > s.start_frame) as Recipe["video"];
  const effect = (e: Effect): Effect => {
    const start = Math.min(n - 1, fr(e.start_frame));
    const w = { start_frame: start, end_frame: Math.min(n, Math.max(start + 1, fr(e.end_frame))) };
    switch (e.type) {
      case "punch_zoom":
        return { ...e, ...w, rise_frames: frames(e.rise_frames), return_frames: frames(e.return_frames) };
      case "whip_blur":
        return { ...e, ...w, strength: Math.max(1, e.strength * k), hold_frames: e.hold_frames ? frames(e.hold_frames) : 0 };
      case "glitch":
        return { ...e, ...w, rgb_shift_px: px(e.rgb_shift_px), band_height_px: Math.max(1, px(e.band_height_px)), shift_px: px(e.shift_px) };
      case "shake":
        return { ...e, ...w, amplitude_px: Math.max(0.5, e.amplitude_px * k) };
      case "text_pop":
        return { ...e, ...w, pop_frames: frames(e.pop_frames), fade_out_frames: e.fade_out_frames ? frames(e.fade_out_frames) : 0 };
      default:
        return { ...e, ...w };
    }
  };
  return {
    ...r,
    fps,
    width: even(r.width * k),
    height: even(r.height * k),
    duration_frames: n,
    video,
    text: r.text
      .map((t) => ({ ...t, start_frame: Math.min(n - 1, fr(t.start_frame)), end_frame: Math.min(n, Math.max(fr(t.start_frame) + 1, fr(t.end_frame))), size_px: Math.max(1, px(t.size_px)), x: px(t.x), y: px(t.y), stroke_px: px(t.stroke_px) })),
    effects: r.effects.filter((e) => e.type !== "sfx").map(effect),
  };
}
