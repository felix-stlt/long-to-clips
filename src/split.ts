import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MatchError, parseArgs } from "./match.js";
import { makeTranscriber, type Engine } from "./transcribe.js";
import { RecipeError } from "./recipe.js";
import { restyle } from "./restyle.js";
import { FileTranscriber, LocalWhisperTranscriber, RestyleError, validateWords, type Transcriber } from "./restyle/transcript.js";
import { loadStyle } from "./style/load.js";
import { StyleError } from "./style/schema.js";
import { BLOCK_S, buildFeatures, makeReduced, type Features } from "./split/features.js";
import { hashJson, hashSource, type Manifest, type ManifestClip } from "./split/manifest.js";
import { probeVideo, type SourceProbe } from "./split/probe.js";
import { renderClipAsync } from "./split/render.js";
import { cpus } from "node:os";
import { makeCandidate } from "./split/score.js";
import { GreedyClipPicker } from "./split/select.js";
import { SplitError, type Candidate, type ClipPicker, type Word } from "./split/types.js";
import { buildSentences, candidateRanges } from "./split/windows.js";
import { PARAMS, WEIGHTS, WEIGHTS_VERSION } from "./split-weights.js";

export { SplitError } from "./split/types.js";
export type { Candidate, ClipPicker, PickContext } from "./split/types.js";
export { GreedyClipPicker } from "./split/select.js";

const USAGE =
  "Usage : npx tsx src/split.ts long.mp4 sortie/ [--clips N] [--min s] [--max s] [--transcript mots.json] [--seed n] [--restyle style.json] [--strict] [--allow-no-speech] [--no-ai] [--engine gemini|local] [--jobs N]";

export interface SplitOptions {
  clips?: number;
  min?: number;
  max?: number;
  /** Fichier de mots `[{text,start_s,end_s}]` (même format que la brique 6). */
  transcript?: string;
  seed?: number;
  /** Style (brique 6) appliqué à chaque clip ; sorties dans `sortie/styled/`. */
  restyle?: string;
  strict?: boolean;
  allowNoSpeech?: boolean;
  /** Accepté pour la compatibilité : rien n'utilise d'IA distante. */
  noAi?: boolean;
  sentenceGap?: number;
  picker?: ClipPicker;
  transcriber?: Transcriber;
  /** Moteur de transcription par son nom (gemini, local) quand ni `transcript` ni `transcriber` ne sont donnés. */
  engine?: Engine;
  /** Clips rendus en même temps (défaut : cœurs − 1). Ne change pas les clips produits. */
  jobs?: number;
  log?: (line: string) => void;
}

export interface SplitResult {
  manifest: Manifest;
  outDir: string;
  /** Secondes par étape. */
  timings: Record<string, number>;
  /** Vrai si tout était déjà fait (reprise complète). */
  resumed: boolean;
  styled: string[];
}

interface State {
  run_hash: string;
  clips: (ManifestClip & { words: Word[] })[];
  warnings: string[];
  done: Record<string, number>;
  styled: Record<string, string>;
}

const STATE = ".split-state.json";

function fail(m: string): never {
  throw new SplitError(m);
}

function checkOptions(o: Required<Pick<SplitOptions, "clips" | "min" | "max" | "seed">>): void {
  if (!Number.isInteger(o.clips) || o.clips < 1) fail(`--clips doit être un entier ≥ 1 (reçu ${o.clips})`);
  if (!(o.min > 0) || !(o.max > 0)) fail(`--min et --max doivent être des durées en secondes > 0 (reçu ${o.min} et ${o.max})`);
  if (o.min > o.max) fail(`--min (${o.min} s) est plus grand que --max (${o.max} s)`);
  if (!Number.isInteger(o.seed)) fail(`--seed doit être un entier (reçu ${o.seed})`);
}

function prepareOutDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    const probe = join(dir, ".ecriture-test");
    writeFileSync(probe, "");
    rmSync(probe);
  } catch {
    fail(`Dossier de sortie non inscriptible : ${dir}`);
  }
}

const isActive = (f: Features): boolean => f.db.some((d) => d > PARAMS.voiced_db);

/** Mots « de remplacement » pour une vidéo sans voix : plages d'audio actif, sinon plans séparés par les changements d'image. */
export function pseudoWords(f: Features, durationS: number): Word[] {
  const out: Word[] = [];
  let start = -1;
  let quiet = 0;
  const flush = (endBlock: number) => {
    if (start >= 0 && (endBlock - start) * BLOCK_S >= 0.2) out.push({ text: "[son]", start_s: start * BLOCK_S, end_s: endBlock * BLOCK_S });
    start = -1;
  };
  for (let b = 0; b < f.db.length; b++) {
    if (f.db[b]! > PARAMS.voiced_db) {
      if (start < 0) start = b;
      quiet = 0;
    } else if (start >= 0 && ++quiet > 3) {
      flush(b - quiet + 1);
      quiet = 0;
    }
  }
  flush(f.db.length - quiet);
  if (out.length >= 2) return out;
  // repli : plans délimités par les changements d'image
  const sorted = [...f.motion].sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1] ?? 0;
  const thr = Math.max(25, 6 * med);
  const cuts = [0];
  for (let i = 1; i < f.motion.length; i++) if (f.motion[i]! > thr) cuts.push(i / PARAMS.analysis_fps);
  cuts.push(durationS);
  const shots: Word[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i]!;
    const b = cuts[i + 1]!;
    if (b - a >= 1) shots.push({ text: "[plan].", start_s: a + 0.15, end_s: b - 0.15 });
  }
  return shots.length >= 2 ? shots : out;
}

async function loadWords(o: SplitOptions, probe: SourceProbe, reduced: string, feat: Features, log: (l: string) => void): Promise<Word[]> {
  let words: Word[] = [];
  if (o.transcript) {
    if (!existsSync(o.transcript)) fail(`Transcript introuvable : ${o.transcript}`);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(o.transcript, "utf8"));
    } catch (e) {
      fail(`Transcript invalide (${o.transcript}) : JSON illisible (${(e as Error).message})`);
    }
    const list = Array.isArray(raw) ? raw : (raw as { words?: unknown } | null)?.words;
    if (Array.isArray(list) && list.length === 0) words = [];
    else {
      try {
        words = validateWords(raw, probe.duration_s, o.transcript);
      } catch (e) {
        if (e instanceof RestyleError) fail(e.message);
        throw e;
      }
    }
  } else if (probe.hasAudio && isActive(feat)) {
    const t = o.transcriber ?? (o.engine ? makeTranscriber(o.engine, probe.duration_s, { log }) : new LocalWhisperTranscriber(probe.duration_s));
    log(`transcription (${t.id})…`);
    try {
      words = await t.transcribe(reduced);
    } catch (e) {
      fail(`${(e as Error).message}\nFournissez les mots avec --transcript fichier.json ([{"text":"mot","start_s":0.5,"end_s":0.9}, …]).`);
    }
  }
  return words;
}

const round6 = (x: number) => Number(x.toFixed(6));
const posixName = (i: number) => `clip_${String(i + 1).padStart(2, "0")}.mp4`;

/** Une longue vidéo → N clips verticaux 1080×1920 qui commencent et finissent sur une phrase. */
export async function split(src: string, outDirArg: string, options: SplitOptions = {}): Promise<SplitResult> {
  const log = options.log ?? (() => {});
  const opt = { clips: options.clips ?? 15, min: options.min ?? 20, max: options.max ?? 60, seed: options.seed ?? 0 };
  checkOptions(opt);
  if (!existsSync(src)) fail(`Fichier introuvable : ${src}`);
  const outDir = resolve(outDirArg);
  const picker = options.picker ?? new GreedyClipPicker();
  const style = options.restyle ? loadStyle(options.restyle) : undefined;
  const probe = probeVideo(src);
  prepareOutDir(outDir);

  const timings: Record<string, number> = {};
  let t0 = Date.now();
  const lap = (name: string) => {
    timings[name] = (Date.now() - t0) / 1000;
    t0 = Date.now();
    log(`  ${name} : ${timings[name]!.toFixed(1)} s`);
  };

  const sourceHash = hashSource(src);
  const transcriptHash = options.transcript ? (existsSync(options.transcript) ? hashJson(readFileSync(options.transcript, "utf8")) : "absent") : options.transcriber?.id ?? options.engine ?? "local";
  const sentenceGap = options.sentenceGap ?? PARAMS.sentence_gap_s;
  const optionsForHash = { clips: opt.clips, min: opt.min, max: opt.max, seed: opt.seed, sentenceGap, allowNoSpeech: !!options.allowNoSpeech, picker: picker.id, weights: WEIGHTS_VERSION, params: [WEIGHTS, PARAMS], transcript: transcriptHash };
  const runHash = hashJson({ sourceHash, optionsForHash });

  const statePath = join(outDir, STATE);
  let state: State | undefined;
  if (existsSync(statePath)) {
    try {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as State;
      if (s.run_hash === runHash) state = s;
    } catch {
      /* état illisible : on refait */
    }
  }
  const resumedPlan = !!state;
  if (!state) {
    // autre source ou autres options : les anciens clips ne sont plus valables
    for (const f of readdirSync(outDir)) if (/^clip_\d+\.mp4$/.test(f) || f === "manifest.json") rmSync(join(outDir, f), { force: true });
    const tmp = mkdtempSync(join(tmpdir(), "split-"));
    try {
      log("analyse (version réduite 360 p, audio mono 16 kHz)…");
      const reduced = makeReduced(src, probe, tmp);
      lap("version réduite");
      const feat = buildFeatures(reduced, probe.hasAudio);
      lap("analyse audio et mouvement");
      let words = await loadWords(options, probe, reduced, feat, log);
      lap("transcription");
      const warnings: string[] = [];
      if (!words.length) {
        if (!options.allowNoSpeech) fail("Aucune voix trouvée dans la vidéo (ni --transcript). Ajoutez --allow-no-speech pour découper sur l'énergie audio et les changements de plan.");
        words = pseudoWords(feat, probe.duration_s);
        if (words.length < 2) fail("Aucune voix, aucun son et aucun changement de plan exploitables : rien à découper.");
        warnings.push("Aucune voix : découpe sur l'énergie audio et les changements de plan (--allow-no-speech).");
      }
      const sentences = buildSentences(words, probe.fps, probe.totalFrames, sentenceGap);
      const ranges = candidateRanges(sentences, Math.ceil(opt.min * probe.fps - 1e-9), Math.floor(opt.max * probe.fps + 1e-9));
      const candidates: Candidate[] = ranges.map((r) => makeCandidate(words, sentences, r, probe.fps, feat));
      log(`  ${sentences.length} phrases, ${candidates.length} fenêtres candidates`);
      const picked = picker.pick(candidates, { clips: opt.clips, minGapFrames: Math.ceil(PARAMS.min_clip_gap_s * probe.fps), seed: opt.seed, fps: probe.fps });
      picked.sort((a, b) => a.start_frame - b.start_frame);
      if (picked.length < opt.clips) {
        const msg = `Seulement ${picked.length} clip(s) valide(s) sur ${opt.clips} demandés (${candidates.length} fenêtres candidates, durée ${opt.min}–${opt.max} s, écart ≥ ${PARAMS.min_clip_gap_s} s).`;
        if (options.strict) fail(msg + " (--strict)");
        warnings.push(msg);
      }
      if (!picked.length) fail(`Aucun clip possible : ${candidates.length} fenêtres candidates pour une durée de ${opt.min} à ${opt.max} s.`);
      const clips = picked.map((c, i) => {
        const inside = words.slice(c.first_word, c.last_word + 1);
        return {
          file: posixName(i),
          start_s: Number((c.start_frame / probe.fps).toFixed(4)),
          end_s: Number((c.end_frame / probe.fps).toFixed(4)),
          start_frame: c.start_frame,
          end_frame: c.end_frame,
          duration_s: Number(((c.end_frame - c.start_frame) / probe.fps).toFixed(4)),
          duration_frames: c.end_frame - c.start_frame,
          score: Number(c.score.toFixed(6)),
          criteria: { density: round6(c.criteria.density), energy: round6(c.criteria.energy), motion: round6(c.criteria.motion), silence: round6(c.criteria.silence), hook: round6(c.criteria.hook) },
          first_words: inside.slice(0, 6).map((w) => w.text).join(" "),
          word_count: inside.length,
          words: inside.map((w) => ({ text: w.text, start_s: Number((w.start_s - c.start_frame / probe.fps).toFixed(3)), end_s: Number((w.end_s - c.start_frame / probe.fps).toFixed(3)) })),
        };
      });
      state = { run_hash: runHash, clips, warnings, done: {}, styled: {} };
      writeFileSync(statePath, JSON.stringify(state));
      lap("sélection");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  } else log("reprise : sélection déjà faite pour cette source et ces options");
  for (const w of state.warnings) log(`  attention : ${w}`);

  // rendu : seuls les clips manquants, `jobs` à la fois
  let rendered = 0;
  const todo = state.clips.filter((c) => !(existsSync(join(outDir, c.file)) && state.done[c.file] === statSync(join(outDir, c.file)).size));
  const width = Math.max(1, Math.floor(options.jobs ?? Math.max(1, cpus().length - 1)));
  let next = 0;
  const st = state;
  const worker = async () => {
    for (;;) {
      const c = todo[next++];
      if (!c) return;
      const f = join(outDir, c.file);
      await renderClipAsync(src, probe, c.start_frame, c.end_frame, f);
      st.done[c.file] = statSync(f).size;
      writeFileSync(statePath, JSON.stringify(st));
      rendered++;
      log(`  ${c.file} (${c.duration_s.toFixed(1)} s) rendu`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, todo.length) }, worker));
  if (rendered || !resumedPlan) lap("rendu des clips");

  const manifest: Manifest = {
    version: 1,
    source: src,
    source_hash: sourceHash,
    options_hash: runHash,
    fps: probe.fps,
    options: { clips: opt.clips, min: opt.min, max: opt.max, seed: opt.seed, sentence_gap_s: sentenceGap, allow_no_speech: !!options.allowNoSpeech },
    picker: picker.id,
    requested_clips: opt.clips,
    clips: state.clips.map(({ words: _w, ...c }) => c),
    warnings: state.warnings,
  };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  const styled: string[] = [];
  if (options.restyle && style) {
    // Un clip est déjà un montage de phrases entières : on garde sa durée, donc aucune pause n'est raccourcie par le style.
    const longest = Math.max(...state.clips.map((c) => c.duration_s));
    const styleHash = hashJson({ ref: options.restyle, style: style.style, seed: opt.seed, keep_pauses: longest });
    const styleTmp = mkdtempSync(join(tmpdir(), "split-"));
    try {
      const keep = { ...style.style, rhythm: { ...style.style.rhythm, max_pause_frames: Math.max(style.style.rhythm.max_pause_frames, Math.ceil(longest * style.style.format.fps) + 4) } };
      writeFileSync(join(styleTmp, "style.json"), JSON.stringify(keep));
      symlinkSync(join(style.dir, "sfx"), join(styleTmp, "sfx"));
      mkdirSync(join(outDir, "styled"), { recursive: true });
      for (const c of state.clips) {
        const out = join(outDir, "styled", c.file);
        styled.push(out);
        if (existsSync(out) && state.styled[c.file] === styleHash) continue;
        const tmp = mkdtempSync(join(tmpdir(), "split-"));
        try {
          const words = join(tmp, "mots.json");
          writeFileSync(words, JSON.stringify(c.words.filter((w) => w.end_s > w.start_s)));
          const r = await restyle(join(outDir, c.file), join(styleTmp, "style.json"), out, { transcript: words, seed: opt.seed, noAi: true, minWordsPerMinute: 0, workDir: join(tmp, "work"), ...(options.jobs ? { jobs: options.jobs } : {}) });
          timings[`stylisation ${c.file}`] = Object.values(r.timings).reduce((a, b) => a + b, 0);
          log(`  ${c.file} stylisé en ${timings[`stylisation ${c.file}`]!.toFixed(1)} s`);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
        state.styled[c.file] = styleHash;
        writeFileSync(statePath, JSON.stringify(state));
      }
    } finally {
      rmSync(styleTmp, { recursive: true, force: true });
    }
    lap("stylisation");
  }
  return { manifest, outDir, timings, resumed: resumedPlan && rendered === 0, styled };
}

async function main(argv: string[]): Promise<number> {
  try {
    const { positional, flags, values } = parseArgs(argv, ["--strict", "--allow-no-speech", "--no-ai"], ["--clips", "--min", "--max", "--transcript", "--seed", "--restyle", "--sentence-gap", "--engine", "--jobs"]);
    const [src, out] = positional;
    if (!src || !out || positional.length > 2) {
      console.error(USAGE);
      return 2;
    }
    const num = (name: string): number | undefined => {
      const v = values.get(name);
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n)) fail(`${name} attend un nombre (reçu « ${v} »)`);
      return n;
    };
    const clips = num("--clips");
    const min = num("--min");
    const max = num("--max");
    const seed = num("--seed");
    const gap = num("--sentence-gap");
    const transcript = values.get("--transcript");
    const restyleRef = values.get("--restyle");
    const r = await split(src, out, {
      ...(clips !== undefined ? { clips } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(gap !== undefined ? { sentenceGap: gap } : {}),
      ...(transcript ? { transcript } : {}),
      ...(restyleRef ? { restyle: restyleRef } : {}),
      ...(values.get("--jobs") ? { jobs: Number(values.get("--jobs")) } : {}),
      ...(values.get("--engine") ? { engine: values.get("--engine") as Engine } : {}),
      strict: flags.has("--strict"),
      allowNoSpeech: flags.has("--allow-no-speech"),
      noAi: flags.has("--no-ai"),
      log: (l) => console.log(l),
    });
    for (const w of r.manifest.warnings) console.error(`ATTENTION : ${w}`);
    console.log(`OK → ${r.manifest.clips.length} clip(s) dans ${r.outDir} (manifest.json)${r.resumed ? " [déjà fait, rien refait]" : ""}`);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return e instanceof SplitError || e instanceof RestyleError || e instanceof StyleError || e instanceof RecipeError || e instanceof MatchError ? 1 : 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
