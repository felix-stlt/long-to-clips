import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { PARAMS } from "../split-weights.js";
import type { SourceProbe } from "./probe.js";
import { SplitError } from "./types.js";

export const BLOCK_S = 0.1;

export interface Features {
  hasAudio: boolean;
  /** Niveau (dBFS) de chaque bloc de 0,1 s de l'audio mono 16 kHz. */
  db: Float32Array;
  /** Différence moyenne (0-255) entre l'échantillon i-1 et i, à `analysis_fps` images par seconde (48×48 gris). */
  motion: Float32Array;
  /** Préfixes (blocs voisés) : nombre, somme et somme des carrés des dB. */
  pv: { n: Float64Array; s: Float64Array; q: Float64Array };
  pm: Float64Array;
}

/** Version réduite créée UNE fois : 360 p à `analysis_fps` images/s, audio mono 16 kHz (PCM). Toute l'analyse la relit. */
export function makeReduced(src: string, probe: SourceProbe, dir: string): string {
  const out = join(dir, "reduit.mkv");
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-i", src, "-map", "0:v:0", ...(probe.hasAudio ? ["-map", "0:a:0"] : []), "-vf", `fps=${PARAMS.analysis_fps},scale=-2:${PARAMS.analysis_height}`, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "35", "-g", "8", ...(probe.hasAudio ? ["-c:a", "pcm_s16le", "-ac", "1", "-ar", "16000"] : ["-an"]), out];
  const r = spawnSync("ffmpeg", args, { encoding: "utf8", maxBuffer: 1 << 24 });
  if (r.status !== 0) throw new SplitError(`Création de la version réduite échouée : ${(r.stderr ?? "").trim().split("\n").slice(-2).join(" ")}`);
  return out;
}

function pipe(args: string[]): Buffer {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], { maxBuffer: Infinity });
  if (r.status !== 0) throw new SplitError(`ffmpeg a échoué pendant l'analyse : ${String(r.stderr).trim().split("\n").slice(-2).join(" ")}`);
  return r.stdout;
}

/** Niveaux (dBFS) par bloc de 0,1 s. */
export function blockLevels(pcm: Buffer): Float32Array {
  const per = Math.round(16000 * BLOCK_S);
  const n = Math.floor(pcm.length / 2 / per);
  const out = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    let sum = 0;
    for (let i = 0; i < per; i++) {
      const v = pcm.readInt16LE((b * per + i) * 2) / 32768;
      sum += v * v;
    }
    out[b] = 10 * Math.log10(Math.max(sum / per, 1e-12));
  }
  return out;
}

/** Différences moyennes entre images successives de l'analyse (échantillon 0 = 0). */
export function motionSeries(gray: Buffer, size = 48 * 48): Float32Array {
  const n = Math.floor(gray.length / size);
  const out = new Float32Array(n);
  for (let f = 1; f < n; f++) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Math.abs(gray[f * size + i]! - gray[(f - 1) * size + i]!);
    out[f] = sum / size;
  }
  return out;
}

export function buildFeatures(reduced: string, hasAudio: boolean): Features {
  const db = hasAudio ? blockLevels(pipe(["-i", reduced, "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"])) : new Float32Array(0);
  const motion = motionSeries(pipe(["-i", reduced, "-an", "-vf", "scale=48:48,format=gray", "-f", "rawvideo", "-"]));
  return withPrefixes(db, motion, hasAudio);
}

export function withPrefixes(db: Float32Array, motion: Float32Array, hasAudio: boolean): Features {
  const n = new Float64Array(db.length + 1);
  const s = new Float64Array(db.length + 1);
  const q = new Float64Array(db.length + 1);
  for (let i = 0; i < db.length; i++) {
    const v = db[i]! > PARAMS.voiced_db;
    n[i + 1] = n[i]! + (v ? 1 : 0);
    s[i + 1] = s[i]! + (v ? db[i]! : 0);
    q[i + 1] = q[i]! + (v ? db[i]! * db[i]! : 0);
  }
  const pm = new Float64Array(motion.length + 1);
  for (let i = 0; i < motion.length; i++) pm[i + 1] = pm[i]! + motion[i]!;
  return { hasAudio, db, motion, pv: { n, s, q }, pm };
}

/** Écart-type du volume (dB) des blocs voisés de [t0, t1) ; 0 s'il y en a trop peu. */
export function energyStd(f: Features, t0: number, t1: number): number {
  const a = Math.max(0, Math.floor(t0 / BLOCK_S));
  const b = Math.min(f.db.length, Math.ceil(t1 / BLOCK_S));
  if (b <= a) return 0;
  const n = f.pv.n[b]! - f.pv.n[a]!;
  if (n < 5) return 0;
  const mean = (f.pv.s[b]! - f.pv.s[a]!) / n;
  const v = (f.pv.q[b]! - f.pv.q[a]!) / n - mean * mean;
  return Math.sqrt(Math.max(0, v));
}

/** Mouvement moyen de [t0, t1). */
export function motionMean(f: Features, t0: number, t1: number): number {
  const a = Math.max(1, Math.floor(t0 * PARAMS.analysis_fps));
  const b = Math.min(f.motion.length, Math.ceil(t1 * PARAMS.analysis_fps));
  if (b <= a) return 0;
  return (f.pm[b]! - f.pm[a]!) / (b - a);
}
