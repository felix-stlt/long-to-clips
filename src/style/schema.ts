import { z } from "zod";

export class StyleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StyleError";
  }
}

const weight = z.number().min(0).max(1);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "couleur attendue au format #RRGGBB");

export const styleSchema = z.object({
  name: z.string().min(1),
  version: z.literal(1),
  /** D'où viennent les mesures : nombre de coupes de la référence (poids lors d'une fusion de styles ; 0 = rien de mesuré). */
  stats: z
    .object({
      cuts: z.number().int().min(0),
      /** false : le rythme (durée des plans) n'a pas pu être mesuré (un seul plan) ; les valeurs de `rhythm` sont alors celles du style de base. */
      rhythm_measured: z.boolean().optional(),
    })
    .optional(),
  text: z.object({
    font: z.string().min(1),
    color: hex,
    stroke_color: hex,
    stroke_px: z.number().int().min(0),
    /** Taille du mot en fraction de la largeur de la vidéo, et hauteur de son centre en fraction de la hauteur (restyle). */
    size_frac: z.number().positive().default(0.09),
    y_frac: z.number().min(0).max(1).default(0.5),
    pop: z.object({
      pop_frames: z.number().int().positive(),
      overshoot: z.number().positive(),
      start_scale: z.number().positive().default(0.7),
    }),
  }),
  transitions: z.object({
    hard_cut: z.object({ weight }),
    /** Flou d'entrée : maximal à la 1re frame du nouveau plan, `frames` = durée totale, dont `hold_frames` à force constante. */
    whip_blur: z.object({ weight, strength: z.number().positive(), frames: z.number().int().positive(), hold_frames: z.number().int().min(0).default(0), angle: z.number().default(0) }),
    glitch: z.object({
      weight,
      rgb_shift_px: z.number().int().min(0),
      bands: z.number().int().min(0),
      frames: z.number().int().positive(),
      band_height_px: z.number().int().positive().default(40),
      shift_px: z.number().int().min(0).default(40),
    }),
    flash: z.object({ weight, color: z.enum(["white", "black"]), frames: z.number().int().positive(), peak: z.number().min(0).max(1).default(0.8) }),
  }),
  /** Format de sortie et rythme du montage (restyle) ; durées en frames au `fps` du style. */
  format: z.object({ fps: z.number().int().positive(), width: z.number().int().positive(), height: z.number().int().positive() }).default({ fps: 60, width: 1080, height: 1920 }),
  rhythm: z
    .object({
      segment_duration: z.object({ mean: z.number().positive(), std: z.number().min(0), min: z.number().int().positive(), max: z.number().int().positive() }),
      /** Plus longue pause (sans parole) tolérée dans la sortie. */
      max_pause_frames: z.number().int().min(6),
    })
    .default({ segment_duration: { mean: 90, std: 40, min: 20, max: 240 }, max_pause_frames: 24 }),
  punch_zoom: z.object({
    per_minute: z.number().min(0),
    from: z.number().positive(),
    to: z.tuple([z.number().positive(), z.number().positive()]),
    rise_frames: z.number().int().positive(),
    hold_frames: z.number().int().min(0).default(4),
    return_frames: z.number().int().positive().default(3),
    /** Écart minimal entre deux punch-ins (restyle). */
    min_gap_frames: z.number().int().min(0).default(60),
  }),
  shake: z.object({
    on_punch: z.boolean(),
    amplitude_px: z.number().positive(),
    freq: z.number().positive().default(12),
  }),
  /** Noms de fichiers (sans extension) de `sfx/` ; `volume` et `duck_db` valent pour tous les sons du style. */
  sfx: z.object({
    on_transition: z.string().min(1),
    on_punch: z.string().min(1),
    on_glitch: z.string().min(1),
    volume: z.number().min(0).default(0.8),
    duck_db: z.number().min(0).default(4),
  }),
});

export type Style = z.infer<typeof styleSchema>;
