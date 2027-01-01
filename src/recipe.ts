import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { effectSchema } from "./effects.js";

export const FONTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fonts");
const FONT_EXTENSIONS = [".otf", ".ttf"];

export class RecipeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeError";
  }
}

const frame = z.number().int().min(0);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "couleur attendue au format #RRGGBB");

const zoom = z.object({
  from: z.number().positive(),
  to: z.number().positive(),
  easing: z.enum(["linear", "ease_in", "ease_out", "ease_in_out"]).default("linear"),
});

const clipSegment = z.object({
  type: z.literal("clip"),
  source: z.string(),
  src_in_frame: frame,
  start_frame: frame,
  end_frame: frame,
  zoom: zoom.optional(),
  /** Version 2 : centre horizontal du recadrage, en fraction de la largeur de la source (défaut : centré). */
  center_x: z.number().min(0).max(1).optional(),
  /**
   * Version 2 : `fill` (défaut) remplit le cadre ; `inset` montre l'image source ENTIÈRE en vignette encadrée de blanc, centrée,
   * sur un fond flou et assombri de la même image (passages avec une incrustation qu'un recadrage couperait). Le zoom s'applique à la vignette.
   * `card` (accroche) : l'image recadrée au carré, encadrée de blanc, arrive par le bas avec un rebond sur un fond bleu clair à rayons qui tournent.
   */
  layout: z.enum(["fill", "inset", "card"]).optional(),
  /** Carte d'accroche : `square` (défaut) recadre au carré ; `full` garde l'image entière (passage avec une incrustation). */
  card_fit: z.enum(["square", "full"]).optional(),
  /** Version 2 : `stutter` = l'image saccade (`stutter_fps` images par seconde, défaut 2) ; `freeze` = première image du plan figée. */
  motion: z.enum(["stutter", "freeze"]).optional(),
  stutter_fps: z.number().positive().max(30).optional(),
  /** Version 2 : vitesse de lecture (0,25 à 4 ; 1 par défaut). La frame k du plan montre la frame source src_in + floor(k × speed). */
  speed: z.number().min(0.25).max(4).optional(),
  /** Carte : `false` = la carte est déjà en place (pas d'arrivée par le bas), pour une fin qui boucle sur l'accroche. */
  card_enter: z.boolean().optional(),
});

const blackSegment = z.object({
  type: z.literal("black"),
  start_frame: frame,
  end_frame: frame,
});

export const textItem = z.object({
  text: z.string().min(1),
  start_frame: frame,
  end_frame: frame,
  font: z.string().min(1),
  size_px: z.number().int().positive(),
  x: z.number().int(),
  y: z.number().int(),
  anchor: z.enum(["left", "center", "right"]).default("center"),
  color: color,
  stroke_color: color.optional(),
  stroke_px: z.number().int().min(0).default(0),
  /** Ombre portée (décalage en pixels, vers le bas à droite), noire à 55 %. */
  shadow_px: z.number().int().min(0).optional(),
  /** Apparition animée (comme un effet text_pop par défaut, attaché à ce texte) : rebond de `pop_frames` images. */
  pop: z.boolean().optional(),
  pop_frames: z.number().int().positive().max(30).optional(),
  pop_scale: z.number().positive().max(1).optional(),
});

export const videoSegment = z.discriminatedUnion("type", [clipSegment, blackSegment]);

export const audioItem = z.object({
  source: z.string(),
  src_in_frame: frame,
  start_frame: frame,
  end_frame: frame,
  volume: z.number().min(0).default(1),
});

export const recipeSchema = z.object({
  /** 1 : format d'origine ; 2 : ajoute `center_x` aux plans (les recettes version 1 restent valides). */
  version: z.union([z.literal(1), z.literal(2)]),
  fps: z.number().int().positive(),
  width: z.number().int().positive().refine((n) => n % 2 === 0, "doit être pair"),
  height: z.number().int().positive().refine((n) => n % 2 === 0, "doit être pair"),
  duration_frames: z.number().int().positive(),
  sources: z.record(z.string(), z.string().min(1)),
  video: z.array(videoSegment).min(1),
  text: z.array(textItem).default([]),
  audio: z.array(audioItem).default([]),
  /** Effets (voir src/effects.ts) ; le hasard vient de `seed`. */
  effects: z.array(effectSchema).default([]),
  seed: z.number().int().default(0),
  /** Version 2 : limiteur final de la piste audio (crête d'échantillon maximale, dBFS). */
  master: z.object({ limit_db: z.number().min(-24).max(0) }).optional(),
});

export type Recipe = z.infer<typeof recipeSchema>;
export type ClipSegment = z.infer<typeof clipSegment>;
export type TextItem = z.infer<typeof textItem>;
export type AudioItem = z.infer<typeof audioItem>;

export function fontPath(name: string): string | undefined {
  for (const ext of FONT_EXTENSIONS) {
    const p = resolve(FONTS_DIR, name + ext);
    if (existsSync(p)) return p;
  }
  return undefined;
}

export function availableFonts(): string[] {
  return readdirSync(FONTS_DIR)
    .filter((f) => FONT_EXTENSIONS.some((e) => f.endsWith(e)))
    .map((f) => f.replace(/\.[^.]+$/, ""));
}

/** Contrôles sémantiques (hors fichiers) : renvoie la liste des problèmes, vide si OK. */
function semanticIssues(r: Recipe): string[] {
  const issues: string[] = [];
  const n = r.duration_frames;

  let cursor = 0;
  r.video.forEach((seg, i) => {
    const at = `video[${i}]`;
    if (seg.end_frame <= seg.start_frame) {
      issues.push(`${at}: end_frame (${seg.end_frame}) doit être > start_frame (${seg.start_frame})`);
    }
    if (seg.start_frame > cursor) {
      issues.push(`${at}: trou entre les frames ${cursor} et ${seg.start_frame} (les segments doivent se suivre sans trou)`);
    } else if (seg.start_frame < cursor) {
      issues.push(`${at}: chevauchement, start_frame ${seg.start_frame} < fin du segment précédent ${cursor}`);
    }
    cursor = Math.max(cursor, seg.end_frame);
    if (seg.type === "clip" && seg.center_x !== undefined && r.version < 2) {
      issues.push(`${at}: center_x demande la version 2 de la recette`);
    }
    if (seg.type === "clip" && seg.motion !== undefined && r.version < 2) issues.push(`${at}: motion demande la version 2 de la recette`);
    if (seg.type === "clip" && seg.speed !== undefined && seg.speed !== 1 && (seg.motion !== undefined || seg.layout === "card" || r.version < 2)) issues.push(`${at}: speed demande la version 2, sans motion ni carte`);
    if (seg.type === "clip" && seg.layout !== undefined && r.version < 2) {
      issues.push(`${at}: layout demande la version 2 de la recette`);
    }
    if (seg.type === "clip" && !(seg.source in r.sources)) {
      issues.push(`${at}: source inconnue "${seg.source}" (sources déclarées : ${Object.keys(r.sources).join(", ") || "aucune"})`);
    }
  });
  if (cursor !== n) {
    issues.push(`video: les segments couvrent 0 → ${cursor} mais duration_frames vaut ${n}`);
  }

  if (r.master && r.version < 2) issues.push("master: demande la version 2 de la recette");

  r.text.forEach((t, i) => {
    const at = `text[${i}]`;
    if (t.end_frame <= t.start_frame) issues.push(`${at}: end_frame doit être > start_frame`);
    if (t.end_frame > n) issues.push(`${at}: end_frame (${t.end_frame}) dépasse duration_frames (${n})`);
    if (!fontPath(t.font)) {
      issues.push(`${at}: police "${t.font}" introuvable dans fonts/ (disponibles : ${availableFonts().join(", ")})`);
    }
  });

  r.audio.forEach((a, i) => {
    const at = `audio[${i}]`;
    if (a.end_frame <= a.start_frame) issues.push(`${at}: end_frame doit être > start_frame`);
    if (a.end_frame > n) issues.push(`${at}: end_frame (${a.end_frame}) dépasse duration_frames (${n})`);
    if (!(a.source in r.sources)) {
      issues.push(`${at}: source inconnue "${a.source}" (sources déclarées : ${Object.keys(r.sources).join(", ") || "aucune"})`);
    }
  });

  r.effects.forEach((e, i) => {
    const at = `effects[${i}] (${e.type})`;
    if (e.end_frame <= e.start_frame) issues.push(`${at}: end_frame doit être > start_frame`);
    if (e.end_frame > n) issues.push(`${at}: end_frame (${e.end_frame}) dépasse duration_frames (${n})`);
    if (e.type === "sticker" && !(e.source in r.sources)) issues.push(`${at}: source inconnue "${e.source}"`);
    if (e.type === "sticker" && r.version < 2) issues.push(`${at}: sticker demande la version 2 de la recette`);
    if (e.type === "sfx" && !(e.source in r.sources)) {
      issues.push(`${at}: source inconnue "${e.source}" (sources déclarées : ${Object.keys(r.sources).join(", ") || "aucune"})`);
    }
    if (e.type === "text_pop" && e.text !== undefined && e.text >= r.text.length) {
      issues.push(`${at}: text vaut ${e.text} mais la recette n'a que ${r.text.length} texte(s)`);
    }
  });

  return issues;
}

/** Valide un objet JSON déjà parsé. Lève RecipeError avec un message lisible. */
export function parseRecipe(raw: unknown): Recipe {
  const parsed = recipeSchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((iss) => {
      const path = iss.path.length ? iss.path.join(".") : "(racine)";
      return `  - ${path}: ${iss.message}`;
    });
    throw new RecipeError(`Recette invalide :\n${lines.join("\n")}`);
  }
  const issues = semanticIssues(parsed.data);
  if (issues.length) {
    throw new RecipeError(`Recette invalide :\n${issues.map((s) => `  - ${s}`).join("\n")}`);
  }
  return parsed.data;
}

export interface LoadedRecipe {
  recipe: Recipe;
  /** Chemins absolus des sources (relatifs au dossier de la recette). */
  sourcePaths: Record<string, string>;
}

/** Lit, valide la recette et vérifie que les fichiers sources existent. N'appelle jamais ffmpeg. */
export function loadRecipe(file: string): LoadedRecipe {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new RecipeError(`Recette illisible : ${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new RecipeError(`JSON invalide dans ${file} : ${(e as Error).message}`);
  }
  const recipe = parseRecipe(raw);

  const baseDir = dirname(resolve(file));
  const used = new Set<string>([
    ...recipe.video.flatMap((s) => (s.type === "clip" ? [s.source] : [])),
    ...recipe.audio.map((a) => a.source),
    ...recipe.effects.flatMap((e) => (e.type === "sfx" || e.type === "sticker" ? [e.source] : [])),
  ]);
  const sourcePaths: Record<string, string> = {};
  const missing: string[] = [];
  for (const [name, rel] of Object.entries(recipe.sources)) {
    const abs = resolve(baseDir, rel);
    sourcePaths[name] = abs;
    if (used.has(name) && !existsSync(abs)) missing.push(`  - source "${name}" : fichier introuvable ${abs}`);
  }
  if (missing.length) throw new RecipeError(`Fichiers sources manquants :\n${missing.join("\n")}`);
  return { recipe, sourcePaths };
}
