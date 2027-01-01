import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildCommand } from "./filtergraph.js";
import { probeSource, type SourceInfo } from "./probe.js";
import { previewRecipe } from "./preview.js";
import { loadRecipe, RecipeError } from "./recipe.js";

export { RecipeError } from "./recipe.js";

/** Vérifie les sources avec ffprobe (après la validation pure, avant ffmpeg). */
function checkSources(
  recipe: ReturnType<typeof loadRecipe>["recipe"],
  sourcePaths: Record<string, string>,
): Record<string, SourceInfo> {
  const infos: Record<string, SourceInfo> = {};
  const problems: string[] = [];
  const probe = (name: string) => (infos[name] ??= probeSource(sourcePaths[name]!));

  recipe.video.forEach((seg, i) => {
    if (seg.type !== "clip") return;
    const info = probe(seg.source);
    if (!info.hasVideo) {
      problems.push(`video[${i}]: "${seg.source}" ne contient pas de piste vidéo`);
      return;
    }
    const needed = (seg.src_in_frame + (seg.end_frame - seg.start_frame)) / recipe.fps;
    if (info.duration > 0 && needed > info.duration + 3 / recipe.fps) {
      problems.push(
        `video[${i}]: demande jusqu'à ${needed.toFixed(2)} s de "${seg.source}" qui ne dure que ${info.duration.toFixed(2)} s`,
      );
    }
  });
  recipe.audio.forEach((a, i) => {
    if (!probe(a.source).hasAudio) problems.push(`audio[${i}]: "${a.source}" ne contient pas de piste audio`);
  });
  recipe.effects.forEach((e, i) => {
    if (e.type === "sfx" && !probe(e.source).hasAudio) problems.push(`effects[${i}]: le son "${e.source}" ne contient pas de piste audio`);
  });
  if (problems.length) throw new RecipeError(`Recette invalide :\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  return infos;
}

export interface RenderOptions {
  /** x264 sans perte (les tests comparent ainsi les frames pixel pour pixel ; la production reste en crf 16). */
  lossless?: boolean;
  /** Tronçons rendus en même temps (défaut : cœurs − 1, au moins 1). Ne change JAMAIS le fichier produit. */
  jobs?: number;
  /** Brouillon : x264 `ultrafast`, plus gros fichier, rendu plus rapide. */
  draft?: boolean;
  /** Aperçu : 540×960 (moitié), 30 images par seconde au plus, x264 `ultrafast`. Mêmes coupes (converties). */
  preview?: boolean;
}

/** Durée d'un tronçon : fixe, donc indépendante du nombre de jobs et de la machine (même recette → même fichier). */
export const CHUNK_SECONDS = 4;

export const defaultJobs = (): number => Math.max(1, cpus().length - 1);

/**
 * Fils x264 par tronçon : variable d'environnement RENDER_THREADS (défaut 1 = comportement historique).
 * Le fichier produit dépend de ce nombre, jamais du nombre de tronçons rendus en parallèle (--jobs).
 */
export function renderThreads(): number {
  const raw = process.env.RENDER_THREADS;
  if (raw === undefined || raw === "") return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new RecipeError(`RENDER_THREADS doit être un entier entre 1 et 16 (reçu « ${raw} »)`);
  return n;
}

/** Tronçons [a, b) de la vidéo ; un reste de moins d'un demi-tronçon est rattaché au précédent. */
export function chunkRanges(frames: number, fps: number): { a: number; b: number }[] {
  const size = Math.max(1, Math.round(CHUNK_SECONDS * fps));
  const out: { a: number; b: number }[] = [];
  for (let a = 0; a < frames; a += size) out.push({ a, b: Math.min(frames, a + size) });
  if (out.length > 1 && out[out.length - 1]!.b - out[out.length - 1]!.a < size / 2) {
    const last = out.pop()!;
    out[out.length - 1]!.b = last.b;
  }
  return out;
}

interface Plan {
  work: string;
  out: string;
  tmpOut: string;
  /** Commandes ffmpeg indépendantes : la piste audio puis un flux H.264 par tronçon. */
  jobs: string[][];
  mux: () => string[];
}

/** Prépare le dossier de travail et les commandes (aucun ffmpeg lancé). */
function prepare(recipePath: string, outPath: string, opts: RenderOptions): Plan {
  const { recipe, sourcePaths } = loadRecipe(recipePath);
  const infos = checkSources(recipe, sourcePaths);
  const work = mkdtempSync(join(tmpdir(), "reel-remake-"));
  const preset = opts.draft || opts.preview ? ("ultrafast" as const) : undefined;
  // l'aperçu rend la vidéo depuis une recette réduite ; la piste audio vient toujours de la recette d'origine
  const vrecipe = opts.preview ? previewRecipe(recipe) : recipe;
  const jobs: string[][] = [];
  const audio = buildCommand(recipe, sourcePaths, infos, work, { part: "audio" });
  for (const [file, content] of audio.textFiles) writeFileSync(file, content, "utf8");
  jobs.push([...audio.args, join(work, "audio.m4a")]);
  const ranges = chunkRanges(vrecipe.duration_frames, vrecipe.fps);
  ranges.forEach((range, k) => {
    // un dossier de textes par tronçon : les fichiers texte et le graphe portent les mêmes noms d'un tronçon à l'autre
    const dir = join(work, `c${k}`);
    mkdirSync(dir);
    const c = buildCommand(vrecipe, sourcePaths, infos, dir, { part: "video", range, seek: true, threads: renderThreads(), ...(opts.lossless ? { lossless: true } : {}), ...(preset ? { preset } : {}) });
    for (const [file, content] of c.textFiles) writeFileSync(file, content, "utf8");
    jobs.push([...c.args, join(work, `c${k}.h264`)]);
  });
  const out = resolve(outPath);
  const tmpOut = `${out}.tmp.mp4`;
  const mux = (): string[] => {
    // les flux H.264 des tronçons (chacun commence par une image-clé, SPS/PPS répétés) se recollent octet pour octet
    const all = join(work, "all.h264");
    writeFileSync(all, Buffer.alloc(0));
    for (let k = 0; k < ranges.length; k++) appendFileSync(all, readFileSync(join(work, `c${k}.h264`)));
    return ["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "h264", "-framerate", String(vrecipe.fps), "-i", all, "-i", join(work, "audio.m4a"), "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-video_track_timescale", String(vrecipe.fps * 100), "-fflags", "+bitexact", "-movflags", "+faststart", tmpOut];
  };
  return { work, out, tmpOut, jobs, mux };
}

const fail = (label: string, code: number | null, stderr: string): never => {
  throw new Error(`ffmpeg a échoué (${label}, code ${code}) :\n${stderr}`);
};

/** Rend `recipePath` vers `outPath`, un tronçon après l'autre. Même recette → même vidéo (octet pour octet). */
export function renderRecipe(recipePath: string, outPath: string, opts: RenderOptions = {}): void {
  const plan = prepare(recipePath, outPath, opts);
  try {
    plan.jobs.forEach((args, i) => {
      const r = spawnSync("ffmpeg", args, { encoding: "utf8" });
      if (r.error) throw new Error(`Impossible de lancer ffmpeg : ${r.error.message}`);
      if (r.status !== 0) fail(i === 0 ? "audio" : `tronçon ${i - 1}`, r.status, r.stderr);
    });
    const m = spawnSync("ffmpeg", plan.mux(), { encoding: "utf8" });
    if (m.status !== 0) {
      rmSync(plan.tmpOut, { force: true });
      fail("assemblage", m.status, m.stderr);
    }
    renameSync(plan.tmpOut, plan.out);
  } finally {
    rmSync(plan.work, { recursive: true, force: true });
  }
}

const run = (args: string[]): Promise<{ code: number | null; stderr: string }> =>
  new Promise((res, rej) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (c) => (stderr += c));
    p.on("error", (e) => rej(new Error(`Impossible de lancer ffmpeg : ${e.message}`)));
    p.on("close", (code) => res({ code, stderr }));
  });

/** Comme `renderRecipe`, mais avec `opts.jobs` tronçons en parallèle. Le fichier produit est identique quel que soit `jobs`. */
export async function renderRecipeAsync(recipePath: string, outPath: string, opts: RenderOptions = {}): Promise<void> {
  const plan = prepare(recipePath, outPath, opts);
  try {
    const width = Math.max(1, Math.floor(opts.jobs ?? defaultJobs()));
    let next = 0;
    let failure: Error | undefined;
    const worker = async () => {
      while (!failure) {
        const i = next++;
        if (i >= plan.jobs.length) return;
        const r = await run(plan.jobs[i]!);
        if (r.code !== 0) failure = new Error(`ffmpeg a échoué (${i === 0 ? "audio" : `tronçon ${i - 1}`}, code ${r.code}) :\n${r.stderr}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(width, plan.jobs.length) }, worker));
    if (failure) throw failure;
    const m = await run(plan.mux());
    if (m.code !== 0) {
      rmSync(plan.tmpOut, { force: true });
      fail("assemblage", m.code, m.stderr);
    }
    renameSync(plan.tmpOut, plan.out);
  } finally {
    rmSync(plan.work, { recursive: true, force: true });
  }
}

async function main(argv: string[]): Promise<number> {
  const flags = argv.filter((a) => a.startsWith("--"));
  const ji = argv.indexOf("--jobs");
  const jobs = ji >= 0 ? Number(argv[ji + 1]) : undefined;
  const [recipePath, outPath] = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1] === "--jobs"));
  if (!recipePath || !outPath || (jobs !== undefined && !(jobs >= 1))) {
    console.error("Usage : npx tsx src/render.ts recette.json sortie.mp4 [--jobs N] [--draft] [--preview]");
    return 2;
  }
  try {
    await renderRecipeAsync(recipePath, outPath, { ...(jobs ? { jobs } : {}), draft: flags.includes("--draft"), preview: flags.includes("--preview") });
    console.log(`OK → ${outPath}`);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return e instanceof RecipeError ? 1 : 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
