import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { MatchError, parseArgs } from "./match.js";
import { makeTranscriber, type Engine } from "./transcribe.js";
import { probeSource } from "./probe.js";
import { parseRecipe, RecipeError, type Recipe } from "./recipe.js";
import { renderRecipeAsync } from "./render.js";
import { detectBadRanges } from "./restyle/detect.js";
import { planMontage, type Plan } from "./restyle/plan.js";
import { assertEnoughSpeech, FileTranscriber, LocalWhisperTranscriber, RestyleError, type Transcriber } from "./restyle/transcript.js";
import { applyStyle, type StyleEvent } from "./style/apply.js";
import { loadStyle } from "./style/load.js";
import { StyleError } from "./style/schema.js";
import type { MomentPicker } from "./match/types.js";

export { RestyleError } from "./restyle/transcript.js";

const USAGE = "Usage : npx tsx src/restyle.ts brut.mp4 style.json|nom sortie.mp4 [--duration secondes] [--seed n] [--transcript mots.json] [--no-ai] [--engine gemini|local] [--jobs N] [--draft] [--preview] [--work-dir dossier]";

export interface RestyleOptions {
  /** Durée visée, en secondes (défaut : tout ce qui est utilisable). */
  duration?: number;
  seed?: number;
  /** Seuil de parole (mots/minute) sous lequel le brut est refusé ; 0 désactive le contrôle (utilisé par `split`, qui a déjà vérifié la parole). */
  minWordsPerMinute?: number;
  /** Fichier de mots déjà transcrits. */
  transcript?: string;
  /** Pas d'IA distante : seule la transcription locale est tentée. */
  noAi?: boolean;
  transcriber?: Transcriber;
  /** Moteur de transcription par son nom (gemini, local) quand ni `transcript` ni `transcriber` ne sont donnés. */
  engine?: Engine;
  picker?: MomentPicker;
  workDir?: string;
  /** Rendu sans perte (tests). */
  lossless?: boolean;
  /** Tronçons rendus en parallèle (défaut : cœurs − 1). La sortie ne dépend pas de ce nombre. */
  jobs?: number;
  /** Brouillon (x264 ultrafast) ou aperçu (540×960, 30 images/s). */
  draft?: boolean;
  preview?: boolean;
  log?: (line: string) => void;
}

export interface RestyleResult {
  recipePath: string;
  recipe: Recipe;
  plan: Plan;
  workDir: string;
  timings: Record<string, number>;
}

const posix = (p: string) => p.split("\\").join("/");

/** Recette (sans effets) d'un plan : plans du brut, sa bande son continue, un mot de sous-titre par texte. */
export function planToRecipe(plan: Plan, brutRel: string, hasAudio: boolean, style: ReturnType<typeof loadStyle>["style"], seed: number): Recipe {
  const { fps, width, height } = style.format;
  const audio: Recipe["audio"] = [];
  if (hasAudio) {
    for (const s of plan.segments) {
      const last = audio[audio.length - 1];
      if (last && last.src_in_frame + (last.end_frame - last.start_frame) === s.src_in && last.end_frame === s.start) last.end_frame = s.end;
      else audio.push({ source: "brut", src_in_frame: s.src_in, start_frame: s.start, end_frame: s.end, volume: 1 });
    }
  }
  const k = width / 1080;
  return parseRecipe({
    version: 1,
    fps,
    width,
    height,
    duration_frames: plan.duration_frames,
    sources: { brut: brutRel },
    video: plan.segments.map((s) => ({ type: "clip", source: "brut", src_in_frame: s.src_in, start_frame: s.start, end_frame: s.end })),
    text: plan.words.map((w) => ({
      text: w.text,
      start_frame: w.start,
      end_frame: w.end,
      font: style.text.font,
      size_px: Math.max(1, Math.round(width * style.text.size_frac)),
      x: Math.round(width / 2),
      y: Math.round(height * style.text.y_frac),
      anchor: "center",
      color: style.text.color,
      stroke_color: style.text.stroke_color,
      stroke_px: Math.round(style.text.stroke_px * k),
    })),
    audio,
    effects: [],
    seed,
  });
}

/** Un brut (avec sa voix) + un style → vidéo : transcription, plan de montage, effets du style, rendu. */
export async function restyle(brut: string, styleRef: string, outPath: string, options: RestyleOptions = {}): Promise<RestyleResult> {
  const log = options.log ?? (() => {});
  const timings: Record<string, number> = {};
  let t0 = Date.now();
  const lap = (name: string) => {
    timings[name] = (Date.now() - t0) / 1000;
    t0 = Date.now();
    log(`  ${name} : ${timings[name]!.toFixed(1)} s`);
  };
  // les entrées invalides échouent avant tout calcul
  const loaded = loadStyle(styleRef);
  const { style } = loaded;
  if (!existsSync(brut)) throw new RestyleError(`Brut introuvable : ${brut}`);
  const info = probeSource(brut);
  if (!info.hasVideo) throw new RestyleError(`Le brut ne contient pas de piste vidéo : ${brut}`);
  const seed = options.seed ?? 0;
  if (!Number.isInteger(seed)) throw new RestyleError(`--seed doit être un entier (reçu ${seed})`);
  if (options.duration !== undefined && !(options.duration > 0)) throw new RestyleError(`--duration doit être un nombre de secondes > 0 (reçu ${options.duration})`);

  const out = resolve(outPath);
  const workDir = resolve(options.workDir ?? join(dirname(out), `${basename(out).replace(/\.[^.]+$/, "")}.work`));
  mkdirSync(workDir, { recursive: true });
  const recipePath = join(workDir, "recette.json");

  const transcriber = options.transcriber ?? (options.transcript ? new FileTranscriber(options.transcript, info.duration) : options.engine ? makeTranscriber(options.engine, info.duration, { log }) : new LocalWhisperTranscriber(info.duration));
  log(`transcription (${transcriber.id})…`);
  const words = await transcriber.transcribe(brut);
  assertEnoughSpeech(words, info.duration, options.minWordsPerMinute);
  lap("transcription");

  const fps = style.format.fps;
  const bad = detectBadRanges(brut, fps, info.duration);
  lap("plans noirs et figés");

  const plan = planMontage({
    words,
    fps,
    sourceFrames: Math.floor(info.duration * fps),
    style,
    seed,
    ...(options.duration !== undefined ? { durationFrames: Math.round(options.duration * fps) } : {}),
    bad,
    ...(options.picker ? { picker: options.picker } : {}),
  });
  for (const w of plan.warnings) log(`  attention : ${w}`);
  lap("montage");

  const base = planToRecipe(plan, posix(relative(workDir, resolve(brut))), info.hasAudio, style, seed);
  const events: StyleEvent[] = [...plan.cuts.map((c): StyleEvent => ({ kind: "cut", frame: c.frame, transition: c.transition })), ...plan.punches.map((f): StyleEvent => ({ kind: "punch", frame: f, frames: 1 }))];
  const recipe = parseRecipe(JSON.parse(JSON.stringify(applyStyle(base, events, loaded, workDir))));
  writeFileSync(recipePath, JSON.stringify(recipe, null, 2) + "\n");
  log(`${plan.segments.length} plans, ${plan.cuts.length} coupes, ${plan.punches.length} punch-ins, ${plan.words.length} mots, ${recipe.effects.length} effets`);
  lap("recette");

  log("rendu…");
  mkdirSync(dirname(out), { recursive: true });
  await renderRecipeAsync(recipePath, out, { lossless: options.lossless ?? false, ...(options.jobs ? { jobs: options.jobs } : {}), draft: !!options.draft, preview: !!options.preview });
  lap("rendu");
  return { recipePath, recipe, plan, workDir, timings };
}

async function main(argv: string[]): Promise<number> {
  try {
    const { positional, options, flags, values } = parseArgs(argv, ["--no-ai", "--draft", "--preview"], ["--duration", "--seed", "--transcript", "--work-dir", "--engine", "--jobs"]);
    void options;
    const [brut, style, out] = positional;
    if (!brut || !style || !out || positional.length > 3) {
      console.error(USAGE);
      return 2;
    }
    const num = (name: string): number | undefined => {
      const v = values.get(name);
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n)) throw new RestyleError(`${name} attend un nombre (reçu « ${v} »)`);
      return n;
    };
    const duration = num("--duration");
    const seed = num("--seed");
    const transcript = values.get("--transcript");
    const workDir = values.get("--work-dir");
    const r = await restyle(brut, style, out, {
      ...(duration !== undefined ? { duration } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(transcript ? { transcript } : {}),
      ...(workDir ? { workDir } : {}),
      ...(values.get("--engine") ? { engine: values.get("--engine") as Engine } : {}),
      ...(values.get("--jobs") ? { jobs: Number(values.get("--jobs")) } : {}),
      draft: flags.has("--draft"),
      preview: flags.has("--preview"),
      noAi: flags.has("--no-ai"),
      log: (l) => console.log(l),
    });
    console.log(`OK → ${out} (recette : ${r.recipePath})`);
    return 0;
  } catch (e) {
    console.error(e instanceof z.ZodError ? e.message : (e as Error).message);
    return e instanceof RestyleError || e instanceof StyleError || e instanceof RecipeError || e instanceof MatchError ? 1 : 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
