import type { Word } from "./types.js";

/** Minuscules, sans accents ni ponctuation : « C'est » et « c’est » comptent pour le même mot. */
export function normalizeWord(w: string): string {
  return w.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[’‘`]/g, "'").replace(/[^a-z0-9']/g, "");
}

/** Découpe un texte en mots (les mots vides après normalisation sont écartés). */
export function textToWords(text: string): string[] {
  return text.split(/\s+/).filter((w) => normalizeWord(w) !== "");
}

export interface Alignment {
  /** Pour chaque mot de la vérité : indice du mot entendu qui lui correspond exactement, ou -1. */
  truthToHeard: number[];
  exact: number;
  rate: number;
}

/** Alignement par plus longue sous-suite commune (mots normalisés) : taux de mots de la vérité retrouvés à l'identique. */
export function alignWords(truth: string[], heard: string[]): Alignment {
  const a = truth.map(normalizeWord);
  const b = heard.map(normalizeWord);
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const truthToHeard = new Array<number>(n).fill(-1);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) truthToHeard[i++] = j++;
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  const exact = truthToHeard.filter((x) => x >= 0).length;
  return { truthToHeard, exact, rate: n ? exact / n : 0 };
}

/**
 * Brouillon de `words.json` : les mots de la vérité, datés par les mots entendus quand ils correspondent,
 * sinon interpolés entre leurs voisins (`heard: false`). À relire par un humain.
 */
export function draftWords(truth: string[], heard: Word[]): { text: string; start_s: number; end_s: number; heard: boolean }[] {
  const al = alignWords(truth, heard.map((w) => w.text));
  const out = truth.map((text, i) => {
    const h = al.truthToHeard[i]!;
    return h >= 0 ? { text, start_s: heard[h]!.start_s, end_s: heard[h]!.end_s, heard: true } : { text, start_s: NaN, end_s: NaN, heard: false };
  });
  const end = heard.length ? heard[heard.length - 1]!.end_s : 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i]!.heard) continue;
    let p = i - 1;
    while (p >= 0 && !out[p]!.heard) p--;
    let q = i + 1;
    while (q < out.length && !out[q]!.heard) q++;
    const t0 = p >= 0 ? out[p]!.end_s : 0;
    const t1 = q < out.length ? out[q]!.start_s : end;
    const span = Math.max(0, t1 - t0);
    const cnt = q - p - 1;
    const k = i - p - 1;
    out[i]!.start_s = Number((t0 + (span * k) / cnt).toFixed(3));
    out[i]!.end_s = Number((t0 + (span * (k + 1)) / cnt).toFixed(3));
  }
  return out;
}
