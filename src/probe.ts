import { execFileSync } from "node:child_process";
import { RecipeError } from "./recipe.js";

export interface SourceInfo {
  hasVideo: boolean;
  hasAudio: boolean;
  /** Canaux de la 1re piste audio (0 si aucune). */
  audioChannels: number;
  width: number;
  height: number;
  /** Durée en secondes (container), 0 si inconnue. */
  duration: number;
}

export function probeSource(file: string): SourceInfo {
  let out: string;
  try {
    out = execFileSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type,width,height,channels:format=duration", "-of", "json", file],
      { encoding: "utf8" },
    );
  } catch {
    throw new RecipeError(`Source illisible par ffprobe : ${file}`);
  }
  const j = JSON.parse(out) as {
    streams?: { codec_type: string; width?: number; height?: number; channels?: number }[];
    format?: { duration?: string };
  };
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  return {
    hasVideo: !!v,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    audioChannels: streams.find((s) => s.codec_type === "audio")?.channels ?? 0,
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    duration: Number(j.format?.duration ?? 0) || 0,
  };
}
