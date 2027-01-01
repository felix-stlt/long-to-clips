import { describe, expect, it } from "vitest";
import { alignWords, draftWords, normalizeWord, textToWords } from "../../src/split/align.js";
import { GreedyClipPicker, tieBreak } from "../../src/split/select.js";
import { criteriaOf, totalScore } from "../../src/split/score.js";
import { withPrefixes } from "../../src/split/features.js";
import { buildSentences, candidateRanges, startsWithFiller } from "../../src/split/windows.js";
import type { Candidate, Word } from "../../src/split/types.js";

const w = (text: string, a: number, b: number): Word => ({ text, start_s: a, end_s: b });

describe("brique 7 — phrases et fenêtres", () => {
  const FPS = 30;
  it("coupe sur une pause ≥ 0,6 s, jamais plus près que 2 frames d'un mot", () => {
    const words = [w("un", 1, 1.3), w("deux", 1.4, 1.7), w("trois", 2.5, 2.8), w("quatre", 2.9, 3.2)];
    const s = buildSentences(words, FPS, 300);
    expect(s.map((x) => [x.first, x.last])).toEqual([[0, 1], [2, 3]]);
    // la pause 1,7 → 2,5 est coupée à ≥ 2 frames du mot précédent ET du suivant
    expect(s[0]!.cutOut! / FPS).toBeGreaterThanOrEqual(1.7 + 2 / FPS - 1e-9);
    expect(s[1]!.cutIn! / FPS).toBeLessThanOrEqual(2.5 - 2 / FPS + 1e-9);
    expect(s[0]!.cutIn! / FPS).toBeLessThanOrEqual(1 - 2 / FPS + 1e-9);
    // marge de 0,15 s respectée quand la pause la permet
    expect(s[1]!.cutIn!).toBe(Math.floor(2.5 * FPS) - Math.round(0.15 * FPS));
  });
  it("la ponctuation finale coupe aussi, mais pas si la pause est trop courte pour 2 frames de chaque côté", () => {
    const words = [w("fin.", 1, 1.3), w("début", 1.35, 1.6), w("suite", 3, 3.3)];
    const s = buildSentences(words, FPS, 300);
    expect(s.map((x) => [x.first, x.last])).toEqual([[0, 0], [1, 1], [2, 2]]);
    expect(s[0]!.cutOut).toBeNull();
    expect(s[1]!.cutIn).toBeNull();
    expect(candidateRanges(s, 1, 10_000).some((r) => r.si === 1)).toBe(false);
  });
  it("fenêtres : durée dans [min, max] et coupes autorisées seulement", () => {
    const words = Array.from({ length: 60 }, (_, i) => w(`m${i}`, i * 1.0, i * 1.0 + 0.3));
    const s = buildSentences(words, FPS, 60 * FPS, 0.6);
    expect(s).toHaveLength(60);
    const r = candidateRanges(s, 5 * FPS, 8 * FPS);
    expect(r.length).toBeGreaterThan(0);
    for (const x of r) {
      expect(x.end - x.start).toBeGreaterThanOrEqual(5 * FPS);
      expect(x.end - x.start).toBeLessThanOrEqual(8 * FPS);
    }
  });
  it("mots de liaison en tête de phrase", () => {
    for (const t of ["donc", "Donc,", "et", "Mais", "euh", "du coup on y va"]) expect(startsWithFiller(t), t).toBe(true);
    for (const t of ["étonnant", "bonjour", "ensuite", "regardez"]) expect(startsWithFiller(t), t).toBe(false);
  });
});

describe("brique 7 — notes", () => {
  const FPS = 30;
  const feat = (db: number[], motion: number[]) => withPrefixes(Float32Array.from(db), Float32Array.from(motion), true);
  it("une parole dense, vivante et en mouvement vaut plus qu'une parole lente et fixe", () => {
    const dense = Array.from({ length: 30 }, (_, i) => w(i === 0 ? "regardez" : `m${i}`, i * 0.5, i * 0.5 + 0.4));
    const slow = Array.from({ length: 8 }, (_, i) => w(i === 0 ? "donc" : `m${i}`, i * 2.5, i * 2.5 + 0.4));
    const sd = buildSentences(dense, FPS, 20 * FPS, 5);
    const ss = buildSentences(slow, FPS, 20 * FPS, 5);
    const loud = Array.from({ length: 150 }, (_, i) => -20 + 8 * Math.sin(i / 3));
    const flat = Array.from({ length: 150 }, () => -20);
    const a = criteriaOf(dense, sd, 0, 0, 0, 15 * FPS, FPS, feat(loud, new Array(60).fill(20)));
    const b = criteriaOf(slow, ss, 0, 0, 0, 15 * FPS, FPS, feat(flat, new Array(60).fill(0)));
    expect(totalScore(a)).toBeGreaterThan(totalScore(b));
    expect(a.density).toBeGreaterThan(b.density);
    expect(a.energy).toBeGreaterThan(b.energy);
    expect(a.motion).toBe(1);
    expect(b.motion).toBe(0);
    expect(b.hook).toBeLessThan(a.hook);
    for (const v of Object.values(a)) expect(v).toBeLessThanOrEqual(1);
  });
  it("un silence long fait baisser la note", () => {
    const words = [w("a", 0, 0.3), w("b", 0.4, 0.7), w("c", 8, 8.3), w("d", 8.4, 8.7)];
    const s = buildSentences(words, FPS, 12 * FPS, 20);
    const f = feat(new Array(120).fill(-20), new Array(48).fill(10));
    const quiet = criteriaOf(words, s, 0, 0, 0, 9 * FPS, FPS, f);
    expect(quiet.silence).toBeLessThan(1);
    const tight = criteriaOf([w("a", 0, 0.3), w("b", 0.4, 0.7)], buildSentences([w("a", 0, 0.3), w("b", 0.4, 0.7)], FPS, 12 * FPS, 20), 0, 0, 0, 2 * FPS, FPS, f);
    expect(tight.silence).toBe(1);
  });
});

describe("brique 7 — sélection", () => {
  const cand = (a: number, b: number, score: number): Candidate => ({ start_frame: a, end_frame: b, first_word: 0, last_word: 0, score, criteria: { density: 0, energy: 0, motion: 0, silence: 0, hook: 0 } });
  const ctx = { clips: 3, minGapFrames: 60, seed: 0, fps: 30 };
  it("N meilleures fenêtres disjointes, écart minimal respecté", () => {
    const all = [cand(0, 600, 0.9), cand(100, 700, 0.95), cand(650, 1250, 0.8), cand(700, 1300, 0.85), cand(1320, 1900, 0.5), cand(1400, 2000, 0.6), cand(2100, 2700, 0.7)];
    const got = new GreedyClipPicker().pick(all, ctx).sort((a, b) => a.start_frame - b.start_frame);
    expect(got.map((g) => g.start_frame)).toEqual([100, 1400, 2100]);
    for (let i = 1; i < got.length; i++) expect(got[i]!.start_frame).toBeGreaterThanOrEqual(got[i - 1]!.end_frame + ctx.minGapFrames);
    expect(got).toHaveLength(3);
    expect(got[0]!.score).toBe(0.95);
  });
  it("la graine ne départage que des scores identiques", () => {
    const distinct = Array.from({ length: 20 }, (_, i) => cand(i * 1000, i * 1000 + 600, 0.3 + i * 0.01));
    const run = (seed: number) => new GreedyClipPicker().pick(distinct, { ...ctx, clips: 5, seed }).map((c) => c.start_frame).sort((a, b) => a - b);
    expect(run(0)).toEqual(run(7));
    expect(run(0)).toEqual(run(123));
    // égalités totales : deux graines donnent des choix différents, une même graine le même
    const ties = Array.from({ length: 20 }, (_, i) => cand(i * 1000, i * 1000 + 600, 0.5));
    const t = (seed: number) => new GreedyClipPicker().pick(ties, { ...ctx, clips: 5, seed }).map((c) => c.start_frame).sort((a, b) => a - b);
    expect(t(1)).toEqual(t(1));
    expect(t(1)).not.toEqual(t(2));
  });
  it("tieBreak est déterministe et dans [0, 1)", () => {
    expect(tieBreak(3, 99)).toBe(tieBreak(3, 99));
    for (let i = 0; i < 50; i++) expect(tieBreak(i, i * 7)).toBeLessThan(1);
  });
});

describe("brique 7 — alignement de mots (brouillon de transcription)", () => {
  it("normalise accents, apostrophes, casse et ponctuation", () => {
    expect(normalizeWord("C’est !")).toBe("c'est");
    expect(normalizeWord("Évolué,")).toBe("evolue");
    expect(textToWords("Allez ! bouge  le villageois !")).toEqual(["Allez", "!", "bouge", "le", "villageois", "!"].filter((x) => x !== "!"));
  });
  it("taux de mots exacts avec omission, ajout et erreur", () => {
    const truth = "tu mets des blocs qui te serviront de porte".split(" ");
    const heard = "tu mets les blocs qui te servent de porte porte".split(" ");
    const a = alignWords(truth, heard);
    expect(a.exact).toBe(7);
    expect(a.rate).toBeCloseTo(7 / 9, 5);
    expect(alignWords(truth, truth).rate).toBe(1);
    expect(alignWords(truth, []).rate).toBe(0);
  });
  it("le brouillon garde tous les mots de la vérité, datés dans l'ordre", () => {
    const truth = "un deux trois quatre cinq".split(" ");
    const heard: Word[] = [w("un", 0, 0.4), w("trois", 1.2, 1.6), w("cinq", 2.4, 2.8)];
    const d = draftWords(truth, heard);
    expect(d.map((x) => x.text)).toEqual(truth);
    expect(d.map((x) => x.heard)).toEqual([true, false, true, false, true]);
    for (let i = 1; i < d.length; i++) expect(d[i]!.start_s).toBeGreaterThanOrEqual(d[i - 1]!.start_s);
    expect(d[1]!.start_s).toBeGreaterThanOrEqual(0.4);
    expect(d[1]!.end_s).toBeLessThanOrEqual(1.2);
  });
});
