import { SLICE_S } from "./audio.js";
import type { TranscriptWord } from "../restyle/transcript.js";

/** Rayon de recherche autour de la frontière annoncée par Gemini (+ 20 ms : résolution de la mesure). */
export const SNAP_S = 0.15;
export const MIN_WORD_S = 0.08;
export const PAUSE_S = 0.3;

const pct = (v: Float32Array, q: number): number => {
  const s = Float32Array.from(v).sort();
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? -120;
};

/**
 * Recale les temps de mots sur l'énergie réelle de l'audio. Chaque frontière est déplacée vers le bord de parole le plus proche
 * (début de mot : montée d'énergie ; fin : descente), à défaut vers le creux d'énergie le plus proche, à ± 150 ms.
 * Une frontière ne sort jamais de l'intervalle des mots voisins ; un mot dure au moins 80 ms ; une pause > 300 ms reste une pause.
 */
export function realign(words: TranscriptWord[], energy: Float32Array): TranscriptWord[] {
  if (!words.length || !energy.length) return words.map((w) => ({ ...w }));
  const floor = pct(energy, 0.1);
  const top = pct(energy, 0.95);
  const thr = floor + 0.35 * (top - floor);
  const speech = (i: number) => energy[i]! > thr;
  const onsets: number[] = [];
  const offsets: number[] = [];
  for (let i = 1; i < energy.length; i++) {
    if (speech(i) && !speech(i - 1)) onsets.push(i * SLICE_S);
    if (!speech(i) && speech(i - 1)) offsets.push(i * SLICE_S);
  }
  const nearest = (list: number[], t: number): number | undefined => {
    let best: number | undefined;
    for (const x of list) if (Math.abs(x - t) <= SNAP_S + 0.02 && (best === undefined || Math.abs(x - t) < Math.abs(best - t))) best = x;
    return best;
  };
  const trough = (t: number): number => {
    const a = Math.max(0, Math.round((t - SNAP_S) / SLICE_S));
    const b = Math.min(energy.length - 1, Math.round((t + SNAP_S) / SLICE_S));
    let best = Math.min(Math.max(a, Math.round(t / SLICE_S)), b);
    for (let i = a; i <= b; i++) if (energy[i]! < energy[best]! - 1 || (Math.abs(energy[i]! - energy[best]!) <= 1 && Math.abs(i * SLICE_S - t) < Math.abs(best * SLICE_S - t))) best = i;
    return best * SLICE_S;
  };
  const out = words.map((w) => ({ ...w }));
  const snapped = words.map((w) => ({ s: nearest(onsets, w.start_s) ?? trough(w.start_s), e: nearest(offsets, w.end_s) ?? trough(w.end_s) }));
  let prevEnd = 0;
  for (let i = 0; i < out.length; i++) {
    const w = words[i]!;
    let s = Math.max(snapped[i]!.s, prevEnd);
    const nextOrig = i + 1 < words.length ? words[i + 1]!.start_s : Infinity;
    let e = Math.min(Math.max(snapped[i]!.e, s + MIN_WORD_S), Math.max(nextOrig, s + MIN_WORD_S));
    // une vraie pause annoncée (> 300 ms) reste une pause : sinon on garde la frontière d'origine (bornée)
    if (i > 0 && w.start_s - words[i - 1]!.end_s > PAUSE_S && s - out[i - 1]!.end_s < PAUSE_S) s = Math.max(prevEnd, w.start_s);
    if (i + 1 < words.length && nextOrig - w.end_s > PAUSE_S && snapped[i + 1]!.s - e < PAUSE_S) e = Math.max(s + MIN_WORD_S, Math.min(w.end_s, snapped[i + 1]!.s - PAUSE_S));
    e = Math.max(e, s + MIN_WORD_S);
    out[i]!.start_s = Number(s.toFixed(3));
    out[i]!.end_s = Number(e.toFixed(3));
    prevEnd = out[i]!.end_s;
  }
  return out;
}
