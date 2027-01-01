import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { analysisSchema, type Analysis } from "./analysis.js";
import { analyzeClip, quickFrames, scanClips } from "./match/clips.js";
import { planPlacements, type Need } from "./match/plan.js";
import { BestPicker, SequentialPicker, SLIDE_MAX_S } from "./match/pickers.js";
import { MatchError, type MomentPicker } from "./match/types.js";
import { parseRecipe, RecipeError, textItem, type Recipe } from "./recipe.js";

export { MatchError } from "./match/types.js";
export type { MomentPicker, SegmentToFill, SourceWindow } from "./match/types.js";

export type TextMode = "keep" | "none" | { file: string };

export interface MatchOptions {
  mode: "sequential" | "best";
  allowReuse: boolean;
  text: TextMode;
  /** Remplace sequential/best par n'importe quelle implémentation de MomentPicker. */
  picker?: MomentPicker;
  log?: (line: string) => void;
}

export const DEFAULT_OPTIONS: MatchOptions = { mode: "sequential", allowReuse: false, text: "keep" };

const textList = z.array(textItem);
const posix = (p: string) => p.split("\\").join("/");

/** Lit analyse.json ou analyse.text.json : renvoie l'analyse et le texte lu (vide si absent). */
function loadAnalysis(file: string): { analysis: Analysis; text: z.infer<typeof textList> } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    throw new MatchError(missing ? `Analyse introuvable : ${file}` : `Analyse invalide (JSON illisible) : ${file}`);
  }
  const a = analysisSchema.safeParse(raw);
  if (!a.success) {
    const lines = a.error.issues.map((i) => `  - ${i.path.join(".") || "(racine)"}: ${i.message}`);
    throw new MatchError(`Analyse invalide : ${file}\n${lines.join("\n")}`);
  }
  const analysis = a.data;
  let cursor = 0;
  analysis.segments.forEach((s, i) => {
    if (s.start_frame !== cursor || s.end_frame <= s.start_frame) {
      throw new MatchError(`Analyse invalide : segments[${i}] (${s.start_frame} → ${s.end_frame}) ne suit pas le précédent (attendu : début ${cursor})`);
    }
    cursor = s.end_frame;
  });
  if (cursor !== analysis.duration_frames) {
    throw new MatchError(`Analyse invalide : les segments couvrent 0 → ${cursor} mais duration_frames vaut ${analysis.duration_frames}`);
  }
  const t = textList.safeParse((raw as { text?: unknown }).text ?? []);
  if (!t.success) throw new MatchError(`Analyse invalide : le tableau text est mal formé (${t.error.issues[0]?.message ?? "?"})`);
  return { analysis, text: t.data };
}

function loadTextFile(file: string): z.infer<typeof textList> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new MatchError(`Fichier de texte illisible ou JSON invalide : ${file}`);
  }
  const list = Array.isArray(raw) ? raw : (raw as { text?: unknown } | null)?.text;
  const t = textList.safeParse(list);
  if (!t.success) {
    throw new MatchError(`Fichier de texte invalide : ${file} (${t.error.issues[0]?.path.join(".")}: ${t.error.issues[0]?.message})`);
  }
  return t.data;
}

/**
 * Construit la recette : base de temps et coupes de la référence, matière brute placée par `picker`,
 * audio de la référence, texte selon `--text`. N'appelle jamais le rendu.
 */
export async function matchRecipe(
  analysisPath: string,
  clipsPath: string,
  recipePath: string,
  options: Partial<MatchOptions> = {},
): Promise<Recipe> {
  const opts: MatchOptions = { ...DEFAULT_OPTIONS, ...options };
  const log = opts.log ?? (() => {});
  const { analysis, text: refText } = loadAnalysis(analysisPath);
  const fps = analysis.fps;
  const recipeDir = dirname(resolve(recipePath));

  const audioAbs = analysis.audio.file ? resolve(dirname(resolve(analysisPath)), analysis.audio.file) : null;
  if (audioAbs && !existsSync(audioAbs)) {
    throw new MatchError(`Audio de la référence introuvable : ${audioAbs} (listé dans ${analysisPath})`);
  }

  const files = scanClips(clipsPath);
  const needs: Need[] = [];
  analysis.segments.forEach((s, index) => {
    if (s.kind === "clip") needs.push({ index, duration_frames: s.end_frame - s.start_frame, follows_clip: index > 0 && analysis.segments[index - 1]!.kind === "clip" });
  });
  const totalNeed = needs.reduce((a, n) => a + n.duration_frames, 0);

  // Contrôle rapide sur les durées seules (ffprobe) : pas la peine de décoder si le brut est de toute façon trop court.
  if (!opts.allowReuse) {
    const have = files.reduce((a, f) => a + quickFrames(f, fps), 0);
    if (have < totalNeed) {
      throw new MatchError(
        `Matière insuffisante : il manque ${((totalNeed - have) / fps).toFixed(1)} s de brut (${(totalNeed / fps).toFixed(1)} s demandées, ${(have / fps).toFixed(1)} s disponibles dans ${files.length} clip(s)). Ajoutez des clips ou utilisez --allow-reuse.`,
      );
    }
  }

  const clips = [];
  for (const [i, f] of files.entries()) {
    const c = await analyzeClip(f, i, fps);
    log(`clip ${c.name} : ${c.frames} frames, ${c.cuts.length} coupe(s), ${c.stats.black} noires, ${c.stats.frozen} figées, ${c.stats.blurry} floues`);
    clips.push(c);
  }

  const picker = opts.picker ?? (opts.mode === "best" ? new BestPicker() : new SequentialPicker(Math.round(SLIDE_MAX_S * fps)));
  const placed = new Map(planPlacements(clips, needs, { picker, allowReuse: opts.allowReuse, fps }).map((p) => [p.index, p.window]));

  const sources: Record<string, string> = {};
  for (const c of clips) sources[c.name] = posix(relative(recipeDir, c.path));
  if (audioAbs) sources["ref_audio"] = posix(relative(recipeDir, audioAbs));

  const video = analysis.segments.map((s, index) => {
    if (s.kind === "black") return { type: "black" as const, start_frame: s.start_frame, end_frame: s.end_frame };
    const w = placed.get(index)!;
    return {
      type: "clip" as const,
      source: w.source,
      src_in_frame: w.start_frame,
      start_frame: s.start_frame,
      end_frame: s.end_frame,
      ...(s.zoom ? { zoom: s.zoom } : {}),
    };
  });

  const text = opts.text === "none" ? [] : opts.text === "keep" ? refText : loadTextFile(opts.text.file);
  const audio = audioAbs ? [{ source: "ref_audio", src_in_frame: 0, start_frame: 0, end_frame: analysis.duration_frames, volume: 1 }] : [];

  let recipe: Recipe;
  try {
    recipe = parseRecipe({ version: 1, fps, width: analysis.width, height: analysis.height, duration_frames: analysis.duration_frames, sources, video, text, audio });
  } catch (e) {
    if (e instanceof RecipeError) throw new MatchError(`Recette produite invalide (texte ou polices ?) :\n${e.message}`);
    throw e;
  }
  mkdirSync(recipeDir, { recursive: true });
  writeFileSync(recipePath, JSON.stringify(recipe, null, 2) + "\n");
  return recipe;
}

export interface ParsedArgs {
  positional: string[];
  options: Partial<MatchOptions>;
  flags: Set<string>;
  values: Map<string, string>;
}

/** Options communes à match et remake. */
export function parseArgs(argv: string[], extraFlags: string[] = [], extraValues: string[] = []): ParsedArgs {
  const positional: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const options: Partial<MatchOptions> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      positional.push(a);
    } else if (a === "--allow-reuse") {
      options.allowReuse = true;
    } else if (a === "--mode" || a === "--text" || extraValues.includes(a)) {
      const v = argv[++i];
      if (v === undefined) throw new MatchError(`${a} attend une valeur`);
      if (a === "--mode") {
        if (v !== "sequential" && v !== "best") throw new MatchError(`--mode : "${v}" inconnu (sequential ou best)`);
        options.mode = v;
      } else if (a === "--text") {
        options.text = v === "keep" || v === "none" ? v : { file: v };
      } else values.set(a, v);
    } else if (extraFlags.includes(a)) {
      flags.add(a);
    } else {
      throw new MatchError(`Option inconnue : ${a}`);
    }
  }
  return { positional, options, flags, values };
}

async function main(argv: string[]): Promise<number> {
  try {
    const { positional, options } = parseArgs(argv);
    const [analysisPath, clips, out] = positional;
    if (!analysisPath || !clips || !out || positional.length > 3) {
      console.error("Usage : npx tsx src/match.ts analyse.text.json clips/ recette.json [--mode sequential|best] [--text keep|none|fichier.json] [--allow-reuse]");
      return 2;
    }
    const r = await matchRecipe(analysisPath, clips, out, { ...options, log: (l) => console.log(l) });
    console.log(`OK → ${out} (${r.video.length} segments, ${r.duration_frames} frames)`);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return e instanceof MatchError ? 1 : 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
