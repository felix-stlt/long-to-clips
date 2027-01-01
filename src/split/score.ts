import { PARAMS, WEIGHTS } from "../split-weights.js";
import { energyStd, motionMean, type Features } from "./features.js";
import type { Candidate, Criteria, Sentence, Word } from "./types.js";
import { startsWithFiller } from "./windows.js";

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Notes 0..1 d'une fenêtre [start, end) (frames de la source). */
export function criteriaOf(words: Word[], sentences: Sentence[], si: number, sj: number, startFrame: number, endFrame: number, fps: number, feat: Features): Criteria {
  const t0 = startFrame / fps;
  const t1 = endFrame / fps;
  const first = sentences[si]!.first;
  const last = sentences[sj]!.last;
  const dur = t1 - t0;
  const nWords = last - first + 1;
  const density = clamp01(nWords / dur / PARAMS.density_ref);
  const energy = feat.hasAudio ? clamp01(energyStd(feat, t0, t1) / PARAMS.energy_ref_db) : 0;
  const motion = clamp01(motionMean(feat, t0, t1) / PARAMS.motion_ref);
  // silences longs : pauses entre mots (et avant le premier / après le dernier mot, dans la fenêtre)
  let longTime = 0;
  let prevEnd = t0;
  for (let k = first; k <= last; k++) {
    const gap = words[k]!.start_s - prevEnd;
    if (gap > PARAMS.long_silence_s) longTime += gap - PARAMS.long_silence_s;
    prevEnd = words[k]!.end_s;
  }
  const tail = t1 - prevEnd;
  if (tail > PARAMS.long_silence_s) longTime += tail - PARAMS.long_silence_s;
  const silence = clamp01(1 - longTime / (0.25 * dur));
  // début accrocheur : première phrase courte, et qui ne commence pas par un mot de liaison
  const s0 = sentences[si]!;
  const n0 = s0.last - s0.first + 1;
  const short = n0 <= PARAMS.hook_short_words ? 1 : clamp01(1 - (n0 - PARAMS.hook_short_words) / PARAMS.hook_decay_words);
  const hook = 0.5 * short + 0.5 * (startsWithFiller(words[first]!.text) ? 0 : 1);
  return { density, energy, motion, silence, hook };
}

export function totalScore(c: Criteria): number {
  return c.density * WEIGHTS.density + c.energy * WEIGHTS.energy + c.motion * WEIGHTS.motion + c.silence * WEIGHTS.silence + c.hook * WEIGHTS.hook;
}

export function makeCandidate(words: Word[], sentences: Sentence[], r: { si: number; sj: number; start: number; end: number }, fps: number, feat: Features): Candidate {
  const criteria = criteriaOf(words, sentences, r.si, r.sj, r.start, r.end, fps, feat);
  return { start_frame: r.start, end_frame: r.end, first_word: sentences[r.si]!.first, last_word: sentences[r.sj]!.last, score: totalScore(criteria), criteria };
}
