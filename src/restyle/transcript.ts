import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export class RestyleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestyleError";
  }
}

export interface TranscriptWord {
  text: string;
  start_s: number;
  end_s: number;
}

/** Transcrit la bande son d'un média en mots datés. */
export interface Transcriber {
  readonly id: string;
  transcribe(media: string): Promise<TranscriptWord[]>;
}

const wordSchema = z.object({ text: z.string().min(1), start_s: z.number().min(0), end_s: z.number().min(0) });

/** Vérifie la liste de mots (forme, ordre, durée du média) ; renvoie les mots triés. */
export function validateWords(raw: unknown, durationS: number, origin: string): TranscriptWord[] {
  const arr = Array.isArray(raw) ? raw : (raw as { words?: unknown } | null)?.words;
  const parsed = z.array(wordSchema).safeParse(arr);
  if (!parsed.success) {
    const i = parsed.error.issues[0]!;
    throw new RestyleError(`Transcript invalide (${origin}) : ${i.path.join(".") || "(racine)"} : ${i.message}. Format attendu : [{"text":"mot","start_s":0.5,"end_s":0.9}, ...]`);
  }
  const words = parsed.data;
  words.forEach((w, i) => {
    if (w.end_s <= w.start_s) throw new RestyleError(`Transcript invalide (${origin}) : le mot ${i} « ${w.text} » finit (${w.end_s} s) avant de commencer (${w.start_s} s)`);
    if (w.end_s > durationS + 0.05) throw new RestyleError(`Transcript invalide (${origin}) : le mot ${i} « ${w.text} » finit à ${w.end_s} s, après la fin du brut (${durationS.toFixed(2)} s)`);
    if (i > 0 && w.start_s < words[i - 1]!.start_s) throw new RestyleError(`Transcript invalide (${origin}) : les mots ne sont pas dans l'ordre chronologique (mot ${i} « ${w.text} »)`);
  });
  if (!words.length) throw new RestyleError(`Transcript invalide (${origin}) : aucun mot`);
  return words;
}

/** Lit des mots déjà transcrits (JSON). Utilisé par `--transcript` et par tous les tests. */
export class FileTranscriber implements Transcriber {
  readonly id: string;
  constructor(private readonly file: string, private readonly durationS: number) {
    this.id = `fichier:${file}`;
  }
  async transcribe(): Promise<TranscriptWord[]> {
    if (!existsSync(this.file)) throw new RestyleError(`Transcript introuvable : ${this.file}`);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (e) {
      throw new RestyleError(`Transcript invalide (${this.file}) : JSON illisible (${(e as Error).message})`);
    }
    return validateWords(raw, this.durationS, this.file);
  }
}

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "transcribe.py");

/** Transcription locale open source (faster-whisper, temps par mot). Échoue clairement si le module ou le modèle manque. */
export class LocalWhisperTranscriber implements Transcriber {
  readonly id = "faster-whisper";
  constructor(private readonly durationS: number, private readonly model = process.env.WHISPER_MODEL ?? "base") {}

  /** Vrai si `python3 -c "import faster_whisper"` passe. */
  static moduleAvailable(): boolean {
    try {
      execFileSync("python3", ["-c", "import faster_whisper"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  async transcribe(media: string): Promise<TranscriptWord[]> {
    if (!LocalWhisperTranscriber.moduleAvailable()) {
      throw new RestyleError("Transcription locale indisponible : le module Python faster-whisper n'est pas installé (pip install faster-whisper). Fournissez les mots avec --transcript fichier.json.");
    }
    let out: string;
    try {
      out = execFileSync("python3", [SCRIPT, media, this.model], { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = String((e as { stderr?: Buffer }).stderr ?? e).split("\n").filter(Boolean).slice(-2).join(" ");
      throw new RestyleError(`Transcription locale échouée (modèle « ${this.model} » introuvable ou non téléchargeable ?) : ${err}. Fournissez les mots avec --transcript fichier.json.`);
    }
    return validateWords(JSON.parse(out), this.durationS, "faster-whisper");
  }
}

/** En dessous, la vidéo est considérée sans parole : une voix normale fait 100 à 180 mots par minute, un faux texte sur de la musique ou des bruitages en fait moins de 15. */
export const MIN_WORDS_PER_MINUTE = 25;

/** Refuse un brut sans vraie parole : le style se cale sur la voix, sans elle il invente des coupes et des sous-titres. */
export function assertEnoughSpeech(words: readonly TranscriptWord[], durationS: number, minWordsPerMinute = MIN_WORDS_PER_MINUTE): void {
  const perMinute = durationS > 0 ? words.length / (durationS / 60) : 0;
  if (perMinute < minWordsPerMinute) {
    throw new RestyleError(
      `Cette vidéo ne contient presque pas de parole (${words.length} mot${words.length > 1 ? "s" : ""} en ${Math.round(durationS)} s). Le style « Sur ma vidéo » se cale sur la voix : choisis une vidéo où quelqu'un parle.`,
    );
  }
}
