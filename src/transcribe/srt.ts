import type { TranscriptWord } from "../restyle/transcript.js";

const ts = (s: number): string => {
  const ms = Math.round(s * 1000);
  const p = (n: number, w: number) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000), 2)}:${p(Math.floor(ms / 60_000) % 60, 2)}:${p(Math.floor(ms / 1000) % 60, 2)},${p(ms % 1000, 3)}`;
};

/** Un sous-titre par mot : à ouvrir dans un lecteur vidéo pour vérifier les temps à l'oreille. */
export function toSrt(words: TranscriptWord[]): string {
  return words.map((w, i) => `${i + 1}\n${ts(w.start_s)} --> ${ts(w.end_s)}\n${w.text}\n`).join("\n");
}
