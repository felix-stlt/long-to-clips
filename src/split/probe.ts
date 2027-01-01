import { execFileSync } from "node:child_process";
import { SplitError } from "./types.js";

export interface SourceProbe {
  width: number;
  height: number;
  /** Images par seconde de la source (exact, 30000/1001 → 29,97…). */
  fps: number;
  duration_s: number;
  hasAudio: boolean;
  totalFrames: number;
}

const rate = (r: string | undefined): number => {
  const [a, b] = (r ?? "0/1").split("/").map(Number);
  return b ? a! / b : a!;
};

/** Lit les caractéristiques de la source ; erreur claire si ce n'est pas une vidéo. */
export function probeVideo(file: string): SourceProbe {
  let out: string;
  try {
    out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height,avg_frame_rate,r_frame_rate:format=duration", "-of", "json", file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new SplitError(`Le fichier n'est pas une vidéo lisible : ${file}`);
  }
  const j = JSON.parse(out) as { streams?: { codec_type: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string }[]; format?: { duration?: string } };
  const v = (j.streams ?? []).find((s) => s.codec_type === "video");
  if (!v || !v.width || !v.height) throw new SplitError(`Le fichier n'est pas une vidéo (aucune piste vidéo) : ${file}`);
  const fps = rate(v.avg_frame_rate) || rate(v.r_frame_rate);
  const duration_s = Number(j.format?.duration ?? 0);
  if (!(fps > 0) || !(duration_s > 0)) throw new SplitError(`Vidéo illisible (fps ou durée inconnus) : ${file}`);
  return { width: v.width, height: v.height, fps, duration_s, hasAudio: (j.streams ?? []).some((s) => s.codec_type === "audio"), totalFrames: Math.floor(duration_s * fps + 1e-6) };
}
