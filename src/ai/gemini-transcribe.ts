/**
 * Transcription par Gemini : texte et temps APPROXIMATIFS par mot, recalés ensuite sur l'audio réel (src/transcribe/align.ts).
 * Seul fichier (avec gemini.ts) qui connaît Gemini. Clé : variable d'environnement GEMINI_API_KEY, jamais écrite ni affichée.
 * Confidentialité : l'audio est envoyé à Gemini.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { RestyleError, type Transcriber, type TranscriptWord } from "../restyle/transcript.js";
import { realign } from "../transcribe/align.js";
import { decodePcm, energyDb, planChunks, SLICE_S, wavOf, type Chunk } from "../transcribe/audio.js";
import { checkWords, type CheckedWord, type CheckStats } from "../transcribe/checks.js";

export const TRANSCRIBE_PROMPT_VERSION = "transcribe-v1";
const DEFAULT_BASE = "https://generativelanguage.googleapis.com";
const DEFAULT_MODEL = "gemini-3.1-flash-lite";
const rawWord = z.object({ text: z.string(), start_s: z.number(), end_s: z.number() });

export interface TranscribeReport {
  engine: string;
  model: string;
  words: number;
  audio_duration_s: number;
  suspects: number;
  suspect_words: string[];
  dropped: number;
  fixed: number;
  chunks: number;
  attempts: number;
  call_seconds: number;
  tokens: number | null;
  cache_hit: boolean;
}

export interface GeminiTranscriberOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  language?: string;
  /** Pas de cache sur disque. */
  noCache?: boolean;
  cacheDir?: string;
  /** Temps limite d'un appel (ms). */
  timeoutMs?: number;
  /** Attentes (ms) avant les essais 2 et 3. */
  retryWaitMs?: number[];
  log?: (line: string) => void;
}

interface CachedChunk extends Chunk {
  raw: { text: string; start_s: number; end_s: number }[];
}
interface Cached {
  chunks: CachedChunk[];
  tokens: number | null;
}

/** Retire la clé de tout texte destiné à un journal, une erreur ou un fichier. */
function scrub(text: string, key: string | undefined): string {
  return key ? text.split(key).join("[clé]") : text;
}

export class GeminiTranscriber implements Transcriber {
  readonly id: string;
  report: TranscribeReport | undefined;
  private readonly key: string | undefined;
  private readonly model: string;
  private readonly base: string;
  private readonly o: GeminiTranscriberOptions;

  constructor(opts: GeminiTranscriberOptions = {}) {
    this.o = opts;
    this.key = opts.apiKey ?? process.env.GEMINI_API_KEY;
    this.model = opts.model ?? process.env.GEMINI_MODEL ?? DEFAULT_MODEL;
    this.base = opts.baseUrl ?? process.env.GEMINI_BASE_URL ?? DEFAULT_BASE;
    this.id = `gemini:${this.model}:${TRANSCRIBE_PROMPT_VERSION}`;
  }

  private log(line: string) {
    this.o.log?.(scrub(line, this.key));
  }

  private prompt(language: string, durationS: number): string {
    return [
      `Transcris mot à mot la parole de cet extrait audio (langue : ${language}). Il dure ${durationS.toFixed(1)} secondes.`,
      'Réponds UNIQUEMENT par un tableau JSON strict : [{"text":"mot","start_s":0.52,"end_s":0.81}, ...].',
      "Un objet par mot prononcé, dans l'ordre ; start_s et end_s en secondes depuis le DÉBUT de cet extrait ; end_s > start_s ;",
      "recopie les mots tels qu'ils sont dits (ponctuation collée au mot si elle existe) ; n'invente aucun mot et ne comble aucun trou ;",
      "extrait sans parole → [].",
    ].join("\n");
  }

  /** Un appel avec 3 essais maximum, attente croissante et temps limite. Renvoie les mots bruts et les jetons. */
  private async callChunk(wav: Buffer, language: string, durationS: number, stats: { attempts: number }): Promise<{ words: { text: string; start_s: number; end_s: number }[]; tokens: number }> {
    if (!this.key) throw new RestyleError("GEMINI_API_KEY absente : définissez la variable d'environnement (ou utilisez --engine local / --transcript).");
    const waits = this.o.retryWaitMs ?? [1000, 3000];
    let last = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      stats.attempts++;
      try {
        const res = await fetch(`${this.base}/v1beta/models/${this.model}:generateContent`, {
          method: "POST",
          headers: { "x-goog-api-key": this.key, "Content-Type": "application/json" },
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 120_000),
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ inline_data: { mime_type: "audio/wav", data: wav.toString("base64") } }, { text: this.prompt(language, durationS) }] }],
            generationConfig: { temperature: 0, responseMimeType: "application/json" },
          }),
        });
        if (res.status === 429 || res.status >= 500) {
          last = `HTTP ${res.status}`;
        } else if (!res.ok) {
          throw new RestyleError(`Gemini a refusé la demande (HTTP ${res.status}) : ${scrub((await res.text()).slice(0, 200), this.key)}`);
        } else {
          const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: { totalTokenCount?: number } };
          const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
          const parsed = parseWords(text);
          if (parsed) return { words: parsed, tokens: body.usageMetadata?.totalTokenCount ?? 0 };
          last = "réponse non conforme (JSON [{text,start_s,end_s}] attendu)";
        }
      } catch (e) {
        if (e instanceof RestyleError) throw e;
        const n = (e as Error).name;
        last = n === "TimeoutError" || n === "AbortError" ? "temps limite dépassé" : `erreur réseau (${scrub((e as Error).message, this.key)})`;
      }
      this.log(`  Gemini : essai ${attempt}/3 échoué (${last})`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, waits[Math.min(attempt - 1, waits.length - 1)] ?? 1000));
    }
    throw new RestyleError(`Transcription Gemini impossible après 3 essais : ${last}.`);
  }

  async transcribe(media: string): Promise<TranscriptWord[]> {
    const language = this.o.language ?? "fr";
    const pcm = decodePcm(media);
    const durationS = pcm.length / 16000;
    const energy = energyDb(pcm);
    const chunks = planChunks(energy, durationS);
    const keyHash = createHash("sha256").update(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)).update(`\0${this.model}\0${language}\0${TRANSCRIBE_PROMPT_VERSION}`).digest("hex");
    const cacheDir = resolve(this.o.cacheDir ?? join(process.env.REEL_CACHE_DIR ?? ".cache", "transcribe"));
    const cacheFile = join(cacheDir, `${keyHash}.json`);

    const t0 = Date.now();
    const stats = { attempts: 0 };
    let cached: Cached | undefined;
    if (!this.o.noCache && existsSync(cacheFile)) {
      try {
        cached = JSON.parse(readFileSync(cacheFile, "utf8")) as Cached;
        this.log("  cache : réponse de Gemini déjà connue, aucun appel");
        // dernière utilisation = maintenant : la rétention du serveur efface le cache 7 jours après la DERNIÈRE utilisation
        try {
          const maintenant = new Date();
          utimesSync(cacheFile, maintenant, maintenant);
        } catch {
          /* sans effet sur la transcription */
        }
      } catch {
        cached = undefined;
      }
    }
    if (!cached) {
      const done: CachedChunk[] = [];
      let tokens = 0;
      for (const [i, c] of chunks.entries()) {
        this.log(`  Gemini : morceau ${i + 1}/${chunks.length} (${c.start_s.toFixed(1)}–${c.end_s.toFixed(1)} s)…`);
        const r = await this.callChunk(wavOf(pcm, c.start_s, c.end_s), language, c.end_s - c.start_s, stats);
        tokens += r.tokens;
        done.push({ ...c, raw: r.words });
      }
      cached = { chunks: done, tokens: tokens || null };
      if (!this.o.noCache) {
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(cacheFile, JSON.stringify(cached));
      }
    }
    const callSeconds = (Date.now() - t0) / 1000;

    const merged = assemble(cached.chunks);
    const aligned = realign(merged, energy);
    const { words, stats: cs } = checkWords(aligned, durationS);
    this.report = {
      engine: "gemini",
      model: this.model,
      words: words.length,
      audio_duration_s: Number(durationS.toFixed(2)),
      suspects: cs.suspects,
      suspect_words: words.filter((w) => w.suspect).map((w) => `${w.text}@${w.start_s}`),
      dropped: cs.dropped,
      fixed: cs.fixed,
      chunks: cached.chunks.length,
      attempts: stats.attempts,
      call_seconds: Number(callSeconds.toFixed(2)),
      tokens: cached.tokens,
      cache_hit: stats.attempts === 0,
    };
    this.lastWords = words;
    void SLICE_S;
    return words.map((w) => ({ text: w.text, start_s: w.start_s, end_s: w.end_s }));
  }

  /** Mots de la dernière transcription, avec le marquage `suspect`. */
  lastWords: CheckedWord[] = [];
  lastStats?: CheckStats;
}

/** Lit la réponse : tableau JSON strict (ou { words: [...] }, ou encadré de ```). null si elle n'est pas conforme. */
export function parseWords(text: string): { text: string; start_s: number; end_s: number }[] | null {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let raw: unknown;
  try {
    raw = JSON.parse(t);
  } catch {
    return null;
  }
  const list = Array.isArray(raw) ? raw : (raw as { words?: unknown } | null)?.words;
  const parsed = z.array(rawWord).safeParse(list);
  return parsed.success ? parsed.data : null;
}

/**
 * Recolle les morceaux (temps absolus). Dans la zone de recouvrement de deux morceaux consécutifs, on garde les mots du premier
 * jusqu'au milieu de la zone et ceux du second après : aucun mot en double, aucun mot inventé pour boucher un trou.
 */
export function assemble(chunks: CachedChunk[]): { text: string; start_s: number; end_s: number }[] {
  const out: { text: string; start_s: number; end_s: number }[] = [];
  chunks.forEach((c, i) => {
    const prev = chunks[i - 1];
    const next = chunks[i + 1];
    const from = prev ? (c.start_s + prev.end_s) / 2 : -Infinity;
    const to = next ? (next.start_s + c.end_s) / 2 : Infinity;
    for (const w of c.raw) {
      const s = c.start_s + w.start_s;
      if (s < from || s >= to) continue;
      out.push({ text: w.text, start_s: s, end_s: c.start_s + w.end_s });
    }
  });
  return out;
}
