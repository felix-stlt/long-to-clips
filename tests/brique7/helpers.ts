import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ff } from "../brique1/helpers.js";

/** Générateur pseudo-aléatoire déterministe (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface TWord {
  text: string;
  start_s: number;
  end_s: number;
}

export interface LongSpec {
  duration: number;
  /** Début (s) des passages « intéressants » plantés. */
  planted: number[];
  plantedLen: number;
  fps?: number;
  w?: number;
  h?: number;
  seed?: number;
}

export interface LongTruth {
  file: string;
  words: TWord[];
  /** Indices (dans `words`) du premier et du dernier mot de chaque phrase. */
  sentenceStarts: number[];
  sentenceEnds: number[];
  planted: [number, number][];
  fps: number;
}

const SR = 16000;

/**
 * Source synthétique : une voix en bips (un bip de 500 Hz par mot, aux instants exacts du transcript).
 * Passages plantés : parole dense, volume animé, image qui bouge. Remplissage : parole lente, longs silences, plan fixe.
 * Un carré rouge de 20 px marque le centre (recadrage « cover »).
 */
export function makeLong(dir: string, name: string, spec: LongSpec): LongTruth {
  const fps = spec.fps ?? 25;
  const w = spec.w ?? 480;
  const h = spec.h ?? 270;
  const rand = rng(spec.seed ?? 1);
  const planted: [number, number][] = spec.planted.map((s) => [s, s + spec.plantedLen]);
  const inPlanted = (t: number) => planted.some(([a, b]) => t >= a && t < b);
  const words: TWord[] = [];
  const sentenceStarts: number[] = [];
  const sentenceEnds: number[] = [];
  let t = 0.5;
  let n = 0;
  while (t < spec.duration - 2) {
    const plantedNow = inPlanted(t);
    const limit = plantedNow ? planted.find(([a, b]) => t >= a && t < b)![1] : (planted.find(([a]) => a > t)?.[0] ?? spec.duration - 1);
    const len = plantedNow ? 0.25 : 0.4;
    const gap = plantedNow ? 0.1 : 0.35;
    const count = plantedNow ? 6 + Math.floor(rand() * 4) : 5 + Math.floor(rand() * 4);
    let k = 0;
    for (; k < count; k++) {
      if (t + len > limit - 0.2 || t + len > spec.duration - 1) break;
      if (k === 0) sentenceStarts.push(words.length);
      words.push({ text: `${k === 0 && !plantedNow && n % 5 === 0 ? "donc" : "mot" + n}${k === count - 1 ? "." : ""}`, start_s: Number(t.toFixed(3)), end_s: Number((t + len).toFixed(3)) });
      n++;
      t += len + (k === count - 1 ? 0 : gap);
    }
    if (k > 0) sentenceEnds.push(words.length - 1);
    // pause entre phrases : courte (0,8 s) dans un passage planté, 0,8 à 4,3 s dans le remplissage (souvent > 1,5 s)
    t += plantedNow ? 0.8 : 0.8 + rand() * 3.5;
    if (!plantedNow) {
      const next = planted.find(([a]) => a > t - 0.01);
      if (next && t > next[0] - 1.2 && t < next[0]) t = next[0];
    }
  }
  // audio : un bip par mot, amplitude constante (remplissage) ou animée (passage planté)
  const total = Math.ceil(spec.duration * SR);
  const pcm = Buffer.alloc(total * 2);
  for (const wd of words) {
    const a = Math.floor(wd.start_s * SR);
    const b = Math.min(total, Math.floor(wd.end_s * SR));
    const live = inPlanted(wd.start_s);
    for (let i = a; i < b; i++) {
      const tt = i / SR;
      const fade = Math.min(1, (i - a) / 80, (b - i) / 80);
      const amp = live ? 0.5 * (0.55 + 0.45 * Math.sin(2 * Math.PI * 2.2 * tt)) : 0.15;
      pcm.writeInt16LE(Math.round(32767 * amp * fade * Math.sin(2 * Math.PI * 500 * tt)), i * 2);
    }
  }
  const wav = join(dir, `${name}.wav`);
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0);
  hdr.writeUInt32LE(36 + pcm.length, 4);
  hdr.write("WAVEfmt ", 8);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(SR, 24);
  hdr.writeUInt32LE(SR * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write("data", 36);
  hdr.writeUInt32LE(pcm.length, 40);
  writeFileSync(wav, Buffer.concat([hdr, pcm]));
  const en = planted.map(([a, b]) => `between(t,${a},${b})`).join("+") || "0";
  const file = join(dir, `${name}.mp4`);
  ff([
    "-f", "lavfi", "-i", `color=c=0x303030:s=${w}x${h}:r=${fps}:d=${spec.duration}`,
    "-f", "lavfi", "-i", `testsrc2=s=${w}x${h}:r=${fps}:d=${spec.duration}`,
    "-i", wav,
    "-filter_complex", `[0:v][1:v]overlay=enable='${en}',drawbox=x=iw/2-10:y=ih/2-10:w=20:h=20:color=red:t=fill,format=yuv420p[v]`,
    "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-g", String(fps * 2), "-c:a", "aac", "-b:a", "64k", "-shortest", file,
  ]);
  return { file, words, sentenceStarts, sentenceEnds, planted, fps };
}

export function writeWords(file: string, words: TWord[]): string {
  writeFileSync(file, JSON.stringify(words));
  return file;
}

/** Évalue une fraction ffprobe « 30000/1001 ». */
export const frac = (s: string): number => {
  const [a, b] = s.split("/").map(Number);
  return b ? a! / b : a!;
};

export interface ClipInfo {
  width: number;
  height: number;
  fps: number;
  duration: number;
  hasAudio: boolean;
  nbFrames: number;
  vcodec: string;
}

export function probeClip(file: string): ClipInfo {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "stream=codec_type,codec_name,width,height,avg_frame_rate,nb_read_frames:format=duration", "-of", "json", file], { encoding: "utf8" })) as {
    streams: { codec_type: string; codec_name: string; width?: number; height?: number; avg_frame_rate?: string; nb_read_frames?: string }[];
    format: { duration: string };
  };
  const v = j.streams.find((s) => s.codec_type === "video")!;
  return { width: v.width!, height: v.height!, fps: frac(v.avg_frame_rate!), duration: Number(j.format.duration), hasAudio: j.streams.some((s) => s.codec_type === "audio"), nbFrames: Number(v.nb_read_frames), vcodec: v.codec_name };
}

/** Un pixel (rgb) de la frame n d'une vidéo. */
export function pixelAt(file: string, frame: number, x: number, y: number): [number, number, number] {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `format=rgb24,select=eq(n\\,${frame}),crop=1:1:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 20 });
  return [r.stdout[0]!, r.stdout[1]!, r.stdout[2]!];
}

/** Audio mono 16 kHz d'un fichier, en flottants. */
export function decodeAudio(file: string, start_s = 0, dur_s?: number): Float32Array {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...(start_s ? ["-ss", String(start_s)] : []), "-i", file, ...(dur_s ? ["-t", String(dur_s)] : []), "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"], { maxBuffer: 1 << 30 });
  const b = r.stdout;
  const out = new Float32Array(Math.floor(b.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(i * 2) / 32768;
  return out;
}

export const rms = (a: Float32Array, from = 0, to = a.length): number => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i]! * a[i]!;
  return Math.sqrt(s / Math.max(1, to - from));
};

/** Mots du transcript qui chevauchent [a, b) (secondes). */
export const wordsIn = (words: TWord[], a: number, b: number): TWord[] => words.filter((w) => w.end_s > a && w.start_s < b);
