import { spawnSync } from "node:child_process";
import { RestyleError } from "../restyle/transcript.js";

export const SR = 16000;
/** Une tranche d'énergie = 10 ms. */
export const SLICE_S = 0.01;
export const CHUNK_S = 60;
export const OVERLAP_S = 2;
/** La coupe d'un morceau est cherchée dans les dernières secondes avant sa fin nominale. */
const CUT_SEARCH_S = 6;

/** Audio mono 16 kHz du média, en entiers 16 bits. */
export function decodePcm(media: string): Int16Array {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", media, "-vn", "-ac", "1", "-ar", String(SR), "-f", "s16le", "-"], { maxBuffer: Infinity });
  if (r.status !== 0) throw new RestyleError(`Audio illisible par ffmpeg : ${media}`);
  const b = r.stdout as Buffer;
  const out = new Int16Array(Math.floor(b.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(i * 2);
  if (!out.length) throw new RestyleError(`Aucun son dans ${media}`);
  return out;
}

/** Énergie (dB, plancher −120) de chaque tranche de 10 ms. */
export function energyDb(pcm: Int16Array): Float32Array {
  const per = Math.round(SR * SLICE_S);
  const n = Math.floor(pcm.length / per);
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let s = 0;
    for (let i = 0; i < per; i++) {
      const v = pcm[k * per + i]! / 32768;
      s += v * v;
    }
    out[k] = 10 * Math.log10(Math.max(s / per, 1e-12));
  }
  return out;
}

export interface Chunk {
  start_s: number;
  end_s: number;
}

const argmin = (e: Float32Array, a: number, b: number): number => {
  let best = Math.max(0, a);
  for (let i = Math.max(0, a); i <= Math.min(e.length - 1, b); i++) if (e[i]! <= e[best]!) best = i;
  return best;
};

/** Morceaux de ≤ 60 s qui se recouvrent de 2 s, coupés dans le creux d'énergie le plus profond de leurs dernières secondes. */
export function planChunks(energy: Float32Array, durationS: number, chunkS = CHUNK_S, overlapS = OVERLAP_S): Chunk[] {
  if (durationS <= chunkS) return [{ start_s: 0, end_s: durationS }];
  const out: Chunk[] = [];
  let start = 0;
  for (;;) {
    const nominal = start + chunkS;
    if (nominal >= durationS) {
      out.push({ start_s: start, end_s: durationS });
      return out;
    }
    const cut = argmin(energy, Math.floor((nominal - CUT_SEARCH_S) / SLICE_S), Math.floor(nominal / SLICE_S)) * SLICE_S;
    out.push({ start_s: start, end_s: cut });
    const next = argmin(energy, Math.floor((cut - overlapS - 0.3) / SLICE_S), Math.floor((cut - overlapS + 0.3) / SLICE_S)) * SLICE_S;
    start = Math.max(next, start + 1);
  }
}

/** WAV 16 bits mono 16 kHz de pcm[from, to) (secondes). */
export function wavOf(pcm: Int16Array, from_s: number, to_s: number): Buffer {
  const a = Math.max(0, Math.floor(from_s * SR));
  const b = Math.min(pcm.length, Math.ceil(to_s * SR));
  const data = Buffer.alloc((b - a) * 2);
  for (let i = a; i < b; i++) data.writeInt16LE(pcm[i]!, (i - a) * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24);
  h.writeUInt32LE(SR * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
