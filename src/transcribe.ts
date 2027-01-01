import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "./match.js";
import { GeminiTranscriber } from "./ai/gemini-transcribe.js";
import type { TranscribeReport } from "./ai/gemini-transcribe.js";
import { FileTranscriber, LocalWhisperTranscriber, RestyleError, validateWords, type Transcriber, type TranscriptWord } from "./restyle/transcript.js";
import { toSrt } from "./transcribe/srt.js";
import { probeSource } from "./probe.js";

export type Engine = "gemini" | "local" | "file";
const USAGE = "Usage : npx tsx src/transcribe.ts media.(mp3|mp4) sortie.words.json [--engine gemini|local|file] [--from mots.json] [--language fr] [--srt] [--no-cache]";

/** Moteur de transcription par son nom (pour transcribe, restyle et split). `file` lit des mots déjà transcrits. */
export function makeTranscriber(engine: Engine, durationS: number, o: { language?: string; noCache?: boolean; from?: string; log?: (l: string) => void } = {}): Transcriber {
  if (engine === "gemini") return new GeminiTranscriber({ ...(o.language ? { language: o.language } : {}), ...(o.noCache ? { noCache: true } : {}), ...(o.log ? { log: o.log } : {}) });
  if (engine === "local") return new LocalWhisperTranscriber(durationS);
  if (engine === "file") {
    if (!o.from) throw new RestyleError("--engine file demande --from mots.json");
    return new FileTranscriber(o.from, durationS);
  }
  throw new RestyleError(`Moteur inconnu « ${engine as string} » (gemini, local ou file)`);
}

async function main(argv: string[]): Promise<number> {
  try {
    const { positional, flags, values } = parseArgs(argv, ["--srt", "--no-cache"], ["--engine", "--language", "--from"]);
    const [media, out] = positional;
    if (!media || !out || positional.length > 2) {
      console.error(USAGE);
      return 2;
    }
    if (!existsSync(media)) throw new RestyleError(`Média introuvable : ${media}`);
    const engine = (values.get("--engine") ?? "gemini") as Engine;
    const duration = probeSource(media).duration;
    const log = (l: string) => console.log(l);
    const t = makeTranscriber(engine, duration, { ...(values.get("--language") ? { language: values.get("--language")! } : {}), noCache: flags.has("--no-cache"), ...(values.get("--from") ? { from: values.get("--from")! } : {}), log });
    if (engine === "gemini") console.log("Confidentialité : l'audio est envoyé à Gemini (Google).");
    const words: TranscriptWord[] = await t.transcribe(media);
    validateWords(words, duration + 0.1, out);
    const checked = t instanceof GeminiTranscriber ? t.lastWords : words;
    writeFileSync(out, JSON.stringify(checked, null, 1) + "\n");
    const report: TranscribeReport | Record<string, unknown> = t instanceof GeminiTranscriber && t.report ? t.report : { engine, words: words.length, audio_duration_s: Number(duration.toFixed(2)) };
    const reportFile = out.replace(/\.words\.json$|\.json$/, "") + ".report.json";
    writeFileSync(reportFile, JSON.stringify(report, null, 2) + "\n");
    if (flags.has("--srt")) writeFileSync(out.replace(/\.words\.json$|\.json$/, "") + ".srt", toSrt(words));
    console.log(`Rapport : ${JSON.stringify(report)}`);
    console.log(`OK → ${out} (${words.length} mots), rapport : ${reportFile}${flags.has("--srt") ? ", sous-titres .srt à vérifier à l'oreille" : ""}`);
    void readFileSync;
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return e instanceof RestyleError ? 1 : 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
