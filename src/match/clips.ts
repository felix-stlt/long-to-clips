import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { AnalyzeError } from "../analysis.js";
import { BLACK_LUMA, computeMetrics, detectCuts } from "../analyzer/cuts.js";
import { decodeGray, probeVideo, type Frames, type VideoInfo } from "../analyzer/video.js";
import { MatchError } from "./types.js";

export const HIST_BINS = 32;
/** Deux frames consécutives dont l'écart moyen (sur 255) est sous ce seuil sont « identiques ». */
const FROZEN_DIFF = 0.2;
/** Nombre de frames identiques de suite à partir duquel un passage est figé. */
export const FROZEN_MIN_FRAMES = 8;
/** Netteté (moyenne des 2 % de plus forts contours) sous laquelle une frame est très floue. */
const BLUR_SHARP = 6;
const MOTION_SAT = 10;
const SHARP_SAT = 60;

export interface ClipFile {
  name: string;
  path: string;
  info: VideoInfo;
}

export interface ClipData extends ClipFile {
  index: number;
  /** Nombre de frames une fois ramené au fps de la recette. */
  frames: number;
  /** 1 = frame inutilisable (noire, figée ou très floue). */
  bad: Uint8Array;
  /** cutPrefix[i] = nombre de coupes du brut dont la première frame est < i. */
  cutPrefix: Int32Array;
  cuts: number[];
  /** Qualité par frame, 0..1. */
  motion: Float32Array;
  sharp: Float32Array;
  /** Histogramme de luminance par frame (HIST_BINS valeurs). */
  hist: Float32Array;
  stats: { black: number; frozen: number; blurry: number };
}

function safeName(file: string): string {
  const base = basename(file, extname(file)).replace(/[^A-Za-z0-9_.-]+/g, "_");
  return base || "clip";
}

/** Liste les clips (ordre alphabétique des noms de fichier) et vérifie que chacun est une vraie vidéo. */
export function scanClips(clipsPath: string): ClipFile[] {
  const root = resolve(clipsPath);
  let st;
  try {
    st = statSync(root);
  } catch {
    throw new MatchError(`Dossier de clips introuvable : ${clipsPath}`);
  }
  const files = st.isDirectory()
    ? readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((n) => join(root, n))
    : [root];
  if (!files.length) throw new MatchError(`Aucun clip dans le dossier : ${clipsPath}`);

  const used = new Set<string>();
  return files.map((path) => {
    let info: VideoInfo;
    try {
      info = probeVideo(path);
    } catch (e) {
      if (e instanceof AnalyzeError) throw new MatchError(`Ce fichier n'est pas une vidéo exploitable : ${path} (${e.message})`);
      throw e;
    }
    let name = safeName(path);
    for (let k = 2; used.has(name); k++) name = `${safeName(path)}_${k}`;
    used.add(name);
    return { name, path, info };
  });
}

/** Frames de la recette que le clip peut fournir, d'après la seule durée du conteneur (sans décoder). */
export function quickFrames(c: ClipFile, fps: number): number {
  return Math.floor(c.info.duration * fps + 1e-6);
}

/** Moyenne des 2 % de plus forts contours (|laplacien|) : grande si l'image est nette, faible si elle est floue ou plate. */
function sharpness(f: Frames, i: number, counts: Uint32Array): number {
  const { w, h } = f;
  const base = i * w * h;
  counts.fill(0);
  const d = f.data;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const o = base + y * w + x;
      const lap = Math.abs(4 * d[o]! - d[o - 1]! - d[o + 1]! - d[o - w]! - d[o + w]!);
      counts[lap]!++;
    }
  }
  const total = (w - 2) * (h - 2);
  const want = Math.max(1, Math.floor(total * 0.02));
  let got = 0;
  let sum = 0;
  for (let v = counts.length - 1; v >= 0 && got < want; v--) {
    const take = Math.min(counts[v]!, want - got);
    sum += take * v;
    got += take;
  }
  return sum / got;
}

/** Décode le clip au fps de la recette et note chaque frame. Tout est déterministe. */
export async function analyzeClip(file: ClipFile, index: number, fps: number): Promise<ClipData> {
  let frames: Frames;
  try {
    frames = await decodeGray(file.path, file.info, fps);
  } catch (e) {
    if (e instanceof AnalyzeError) throw new MatchError(`Lecture impossible de ${file.path} : ${e.message}`);
    throw e;
  }
  const n = frames.count;
  const size = frames.w * frames.h;
  const m = computeMetrics(frames);
  const isBlack = Array.from(m.luma, (l) => l < BLACK_LUMA);
  const cuts = detectCuts(m, isBlack, frames);

  const hist = new Float32Array(n * HIST_BINS);
  const sharp = new Float32Array(n);
  const motion = new Float32Array(n);
  const counts = new Uint32Array(4 * 255 + 1);
  for (let i = 0; i < n; i++) {
    const base = i * size;
    const h = i * HIST_BINS;
    for (let k = 0; k < size; k++) hist[h + (frames.data[base + k]! >> 3)]!++;
    for (let b = 0; b < HIST_BINS; b++) hist[h + b]! /= size;
    sharp[i] = sharpness(frames, i, counts);
    motion[i] = Math.min(m.diff[i]! / MOTION_SAT, 1);
  }

  const bad = new Uint8Array(n);
  const stats = { black: 0, frozen: 0, blurry: 0 };
  for (let i = 0; i < n; i++) {
    if (isBlack[i]) (bad[i] = 1), stats.black++;
    else if (sharp[i]! < BLUR_SHARP) (bad[i] = 1), stats.blurry++;
  }
  // Passages figés : au moins FROZEN_MIN_FRAMES frames de suite quasi identiques.
  let i = 1;
  while (i < n) {
    if (m.diff[i]! > FROZEN_DIFF) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && m.diff[j + 1]! <= FROZEN_DIFF) j++;
    if (j - i + 2 >= FROZEN_MIN_FRAMES) {
      for (let k = i - 1; k <= j; k++) if (!bad[k]) (bad[k] = 1), stats.frozen++;
    }
    i = j + 1;
  }

  const cutPrefix = new Int32Array(n + 1);
  const isCut = new Uint8Array(n);
  for (const c of cuts) isCut[c] = 1;
  for (let k = 0; k < n; k++) cutPrefix[k + 1] = cutPrefix[k]! + isCut[k]!;
  return { ...file, index, frames: n, bad, cutPrefix, cuts, motion, sharp: sharp.map((s) => Math.min(s / SHARP_SAT, 1)), hist, stats };
}

/** Distance d'histogramme (0..1) entre deux frames : sert à savoir si un raccord sera une vraie coupe. */
export function histDistance(a: ClipData, fa: number, b: ClipData, fb: number): number {
  let d = 0;
  for (let k = 0; k < HIST_BINS; k++) d += Math.abs(a.hist[fa * HIST_BINS + k]! - b.hist[fb * HIST_BINS + k]!);
  return d / 2;
}
