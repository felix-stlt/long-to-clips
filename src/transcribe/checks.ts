import { MIN_WORD_S } from "./align.js";

export interface CheckedWord {
  text: string;
  start_s: number;
  end_s: number;
  suspect?: true;
}

export interface CheckStats {
  /** Mots écartés (texte vide, entièrement hors de l'audio). */
  dropped: number;
  /** Mots corrigés (fin avant début, chevauchement, fin hors de l'audio). */
  fixed: number;
  suspects: number;
}

const MAX_WORD_S = 5;

/**
 * Contrôles : temps croissants, aucun chevauchement, aucun mot hors de la durée, durée raisonnable.
 * Corrige quand c'est possible ; sinon marque `suspect: true`. Ne crée jamais de texte.
 */
export function checkWords(input: { text: string; start_s: number; end_s: number }[], durationS: number): { words: CheckedWord[]; stats: CheckStats } {
  const stats: CheckStats = { dropped: 0, fixed: 0, suspects: 0 };
  const list: CheckedWord[] = [];
  for (const w of input) {
    const text = String(w.text ?? "").trim();
    if (!text || !Number.isFinite(w.start_s) || !Number.isFinite(w.end_s)) {
      stats.dropped++;
      continue;
    }
    if (w.start_s >= durationS) {
      stats.dropped++;
      continue;
    }
    list.push({ text, start_s: Math.max(0, w.start_s), end_s: w.end_s });
  }
  list.sort((a, b) => a.start_s - b.start_s);
  for (let i = 0; i < list.length; i++) {
    const w = list[i]!;
    const flag = () => {
      if (!w.suspect) (w.suspect = true), stats.suspects++;
    };
    if (w.end_s <= w.start_s) {
      // fin avant le début : on prend la durée minimale, jusqu'au mot suivant s'il est trop proche
      w.end_s = w.start_s + MIN_WORD_S;
      stats.fixed++;
      flag();
    }
    if (w.end_s > durationS) {
      w.end_s = durationS;
      stats.fixed++;
      if (w.end_s - w.start_s < MIN_WORD_S) flag();
    }
    if (w.end_s - w.start_s > MAX_WORD_S) flag();
    const next = list[i + 1];
    if (next && w.end_s > next.start_s) {
      w.end_s = next.start_s;
      stats.fixed++;
      if (w.end_s - w.start_s < MIN_WORD_S) flag();
    }
  }
  for (const w of list) {
    w.start_s = Number(w.start_s.toFixed(3));
    w.end_s = Number(w.end_s.toFixed(3));
    if (w.end_s <= w.start_s) w.end_s = Number((w.start_s + 0.001).toFixed(3));
  }
  return { words: list, stats };
}
