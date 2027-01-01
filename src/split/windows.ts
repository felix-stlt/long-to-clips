import { FILLER_STARTS, PARAMS } from "../split-weights.js";
import type { Sentence, Word } from "./types.js";

const END_PUNCT = /[.!?…]["»”')\]]*$/;

/** Frontières de mots en frames, arrondies vers l'EXTÉRIEUR (début plancher, fin plafond). */
export function wordFrames(words: Word[], fps: number): { fs: number[]; fe: number[] } {
  return { fs: words.map((w) => Math.floor(w.start_s * fps + 1e-9)), fe: words.map((w) => Math.ceil(w.end_s * fps - 1e-9)) };
}

/** Découpe en phrases : pause ≥ `gapS` entre deux mots, ou ponctuation finale. Renvoie aussi les coupes autorisées. */
export function buildSentences(words: Word[], fps: number, totalFrames: number, gapS: number = PARAMS.sentence_gap_s): Sentence[] {
  if (!words.length) return [];
  const { fs, fe } = wordFrames(words, fps);
  const M = Math.max(PARAMS.min_cut_frames, Math.round(PARAMS.margin_s * fps));
  const K = PARAMS.min_cut_frames;
  const out: Sentence[] = [];
  let first = 0;
  for (let i = 0; i < words.length; i++) {
    const last = i === words.length - 1;
    const gap = last ? Infinity : words[i + 1]!.start_s - words[i]!.end_s;
    if (!last && gap < gapS && !(END_PUNCT.test(words[i]!.text) && gap > 0)) continue;
    // coupe de début : après le mot précédent, avant le premier mot
    const prevEnd = first > 0 ? fe[first - 1]! : -Infinity;
    const lo = Math.max(prevEnd + K, 0);
    const hi = fs[first]! - K;
    const cutIn = lo <= hi ? Math.max(lo, fs[first]! - M) : null;
    // coupe de fin : après le dernier mot, avant le mot suivant
    const nextStart = last ? Infinity : fs[i + 1]!;
    const eLo = fe[i]! + K;
    const eHi = Math.min(nextStart - K, totalFrames);
    const cutOut = eLo <= eHi ? Math.min(eHi, fe[i]! + M) : null;
    out.push({ first, last: i, cutIn, cutOut });
    first = i + 1;
  }
  return out;
}

/** Vrai si le texte commence par un mot de liaison (« donc », « et », « du coup »…). */
export function startsWithFiller(text: string): boolean {
  const t = text.toLowerCase().replace(/^[^\p{L}]+/u, "").replace(/[’]/g, "'");
  return FILLER_STARTS.some((f) => t === f || new RegExp(`^${f}(?![\\p{L}])`, "u").test(t));
}

/** Fenêtres candidates : suites de phrases, durée dans [minFrames, maxFrames], coupes autorisées aux deux bouts. */
export function candidateRanges(sentences: Sentence[], minFrames: number, maxFrames: number): { si: number; sj: number; start: number; end: number }[] {
  const out: { si: number; sj: number; start: number; end: number }[] = [];
  for (let i = 0; i < sentences.length; i++) {
    const a = sentences[i]!;
    if (a.cutIn === null) continue;
    for (let j = i; j < sentences.length; j++) {
      const b = sentences[j]!;
      if (b.cutOut === null) continue;
      const n = b.cutOut - a.cutIn;
      if (n > maxFrames) break;
      if (n >= minFrames) out.push({ si: i, sj: j, start: a.cutIn, end: b.cutOut });
    }
  }
  return out;
}
