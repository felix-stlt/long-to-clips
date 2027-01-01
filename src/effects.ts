import { z } from "zod";

const frame = z.number().int().min(0);
const window = { start_frame: frame, end_frame: frame };
const easing = z.enum(["linear", "ease_out", "ease_in_out"]);

export const effectSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("punch_zoom"),
    ...window,
    from: z.number().positive().default(1),
    to: z.number().positive(),
    /** Frames de la montée (la dernière frame de la montée est à l'échelle `to`). */
    rise_frames: z.number().int().positive().default(2),
    /** hold : on garde `to` jusqu'à la fin de la fenêtre ; return : retour progressif à `from` sur `return_frames`. */
    after: z.enum(["hold", "return"]).default("return"),
    return_frames: z.number().int().positive().default(3),
    easing: easing.default("ease_out"),
    /** Centre du zoom, en fraction de la frame. */
    center: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).default({ x: 0.5, y: 0.5 }),
  }),
  z.object({
    type: z.literal("whip_blur"),
    ...window,
    /** Direction du flou, en degrés (0 = horizontal). */
    angle: z.number().default(0),
    /** Rayon maximal du flou, en pixels. */
    strength: z.number().positive(),
    /**
     * peak : monte puis redescend, maximal au centre de la fenêtre.
     * decay_after : la frame avant la fenêtre est nette, le flou est maximal à la PREMIÈRE frame (début d'un nouveau plan), puis décroît.
     */
    shape: z.enum(["peak", "decay_after"]).default("peak"),
    /** decay_after : nombre de frames (≥ 1) où le flou reste à sa valeur maximale avant de décroître. */
    hold_frames: z.number().int().min(0).default(0),
  }),
  z.object({
    type: z.literal("glitch"),
    ...window,
    rgb_shift_px: z.number().int().min(0).default(10),
    bands: z.number().int().min(0).default(6),
    band_height_px: z.number().int().positive().default(40),
    shift_px: z.number().int().min(0).default(40),
  }),
  z.object({
    type: z.literal("flash"),
    ...window,
    color: z.enum(["white", "black"]).default("white"),
    /** Part de la couleur de l'éclair mélangée au pic (0..1). */
    peak: z.number().min(0).max(1).default(0.8),
  }),
  z.object({
    type: z.literal("shake"),
    ...window,
    amplitude_px: z.number().positive(),
    /** Fréquence du tremblement, en Hz. */
    freq: z.number().positive().default(12),
  }),
  z.object({
    type: z.literal("text_pop"),
    ...window,
    /** Index dans `text` ; par défaut, les textes qui commencent à `start_frame`. */
    text: z.number().int().min(0).optional(),
    pop_frames: z.number().int().positive().default(4),
    start_scale: z.number().positive().default(0.7),
    overshoot: z.number().positive().default(1.08),
    /** Fondu de sortie sur les dernières frames de la fenêtre. */
    fade_out_frames: z.number().int().min(0).default(0),
  }),
  z.object({
    /** Autocollant animé : suite d'images PNG `source`/0000.png… (une par frame depuis start_frame, même taille), centrée en (x, y). */
    type: z.literal("sticker"),
    ...window,
    source: z.string(),
    x: z.number().int(),
    y: z.number().int(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("sfx"),
    ...window,
    source: z.string(),
    src_in_frame: frame.default(0),
    volume: z.number().min(0).default(1),
    /** Baisse (dB, ≥ 0) de l'audio de la recette pendant le son. */
    duck_db: z.number().min(0).default(0),
  }),
]);

export type Effect = z.infer<typeof effectSchema>;
export type EffectOf<T extends Effect["type"]> = Extract<Effect, { type: T }>;

const ease = (name: "linear" | "ease_out" | "ease_in_out", p: number): number => {
  const x = Math.min(1, Math.max(0, p));
  if (name === "ease_out") return 1 - (1 - x) * (1 - x);
  if (name === "ease_in_out") return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
  return x;
};

/** Échelle du punch_zoom à la frame `rel` (0 = première frame de la fenêtre) pour une fenêtre de `len` frames. */
export function punchScale(e: EffectOf<"punch_zoom">, rel: number, len: number): number {
  if (rel < e.rise_frames) return e.from + (e.to - e.from) * ease(e.easing, (rel + 1) / e.rise_frames);
  if (e.after === "return" && rel >= e.rise_frames) {
    const k = rel - (len - e.return_frames) + 1;
    if (k > 0) return e.to + (e.from - e.to) * ease(e.easing, k / (e.return_frames + 1));
  }
  return e.to;
}

/** Échelle du texte pendant l'apparition : start_scale → overshoot → 1.0, la dernière frame de l'apparition étant à 1.0. */
export function popScale(e: EffectOf<"text_pop">, rel: number): number {
  if (rel >= e.pop_frames) return 1;
  const p = (rel + 1) / e.pop_frames;
  if (p <= 0.6) return e.start_scale + (e.overshoot - e.start_scale) * ease("ease_out", p / 0.6);
  return e.overshoot + (1 - e.overshoot) * ease("ease_in_out", (p - 0.6) / 0.4);
}

/** Part de la couleur de l'éclair à la frame `rel` : triangle, égal à `peak` à la frame centrale (fenêtre de longueur impaire). */
export function flashMix(e: EffectOf<"flash">, rel: number, len: number): number {
  const center = (len - 1) / 2;
  return e.peak * Math.max(0, 1 - Math.abs(rel - center) / ((len + 1) / 2));
}

/** Rayon du flou à la frame `rel` d'une fenêtre de `len` frames. */
export function blurRadius(e: EffectOf<"whip_blur">, rel: number, len: number): number {
  if (e.shape === "decay_after") {
    const hold = Math.max(1, e.hold_frames);
    if (rel < hold) return e.strength;
    return e.strength * (1 - (rel - hold + 1) / (len - hold + 1));
  }
  return e.strength * Math.sin((Math.PI * (rel + 0.5)) / len);
}

/** Générateur à graine fixe (mulberry32) ; la graine mélange la graine de la recette, l'effet et la frame. */
export function rng(seed: number, effectIndex: number, frameIndex: number): () => number {
  let a = (Math.imul(seed + 1, 0x9e3779b1) ^ Math.imul(effectIndex + 1, 0x85ebca6b) ^ Math.imul(frameIndex + 1, 0xc2b2ae35)) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Décalages (px) du tremblement à la frame `rel`, bornés par ±amplitude_px, de moyenne proche de zéro. */
export function shakeOffset(e: EffectOf<"shake">, seed: number, effectIndex: number, rel: number, fps: number): { dx: number; dy: number } {
  const r = rng(seed, effectIndex, 0);
  const px = r() * 2 * Math.PI;
  const py = r() * 2 * Math.PI;
  const w = (2 * Math.PI * e.freq * rel) / fps;
  return { dx: Math.round(e.amplitude_px * Math.sin(w + px)), dy: Math.round(e.amplitude_px * Math.sin(1.37 * w + py)) };
}

/** Bandes du glitch à la frame `frameIndex` : position verticale (px) et décalage horizontal signé (|décalage| entre 0,75 et 1 × shift_px). */
export function glitchBands(e: EffectOf<"glitch">, seed: number, effectIndex: number, frameIndex: number, height: number): { y: number; dx: number }[] {
  const r = rng(seed, effectIndex, frameIndex);
  const out: { y: number; dx: number }[] = [];
  for (let i = 0; i < e.bands; i++) {
    const y = Math.floor(r() * Math.max(1, height - e.band_height_px));
    const sign = r() < 0.5 ? -1 : 1;
    const dx = sign * Math.round(e.shift_px * (0.75 + 0.25 * r()));
    out.push({ y: y - (y % 2), dx });
  }
  return out;
}
