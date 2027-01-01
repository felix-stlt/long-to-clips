import { execFileSync, spawn } from "node:child_process";
import { AnalyzeError } from "../analysis.js";

export const ANALYSIS_WIDTH = 160;
export const MAX_DURATION_S = 90;

export interface VideoInfo {
  fps: number;
  width: number;
  height: number;
  /** Durée container en secondes (0 si inconnue). */
  duration: number;
  hasAudio: boolean;
}

function rational(s: string | undefined): number {
  if (!s) return 0;
  const [a, b] = s.split("/").map(Number);
  return b ? a! / b : a ?? 0;
}

export function probeVideo(file: string): VideoInfo {
  let out: string;
  try {
    out = execFileSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type,width,height,r_frame_rate,avg_frame_rate,nb_frames,duration:format=duration", "-of", "json", file],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch {
    throw new AnalyzeError(`Fichier illisible par ffprobe (pas une vidéo valide ?) : ${file}`);
  }
  const j = JSON.parse(out) as {
    streams?: { codec_type: string; width?: number; height?: number; r_frame_rate?: string; avg_frame_rate?: string }[];
    format?: { duration?: string };
  };
  const v = (j.streams ?? []).find((s) => s.codec_type === "video");
  if (!v || !v.width || !v.height) throw new AnalyzeError(`Aucune piste vidéo dans ${file}`);
  const rate = rational(v.r_frame_rate) || rational(v.avg_frame_rate);
  const fps = Math.round(rate);
  if (!(fps > 0)) throw new AnalyzeError(`fps illisible (ffprobe : ${v.r_frame_rate})`);
  return {
    fps,
    width: v.width,
    height: v.height,
    duration: Number(j.format?.duration ?? 0) || 0,
    hasAudio: (j.streams ?? []).some((s) => s.codec_type === "audio"),
  };
}

export interface Frames {
  w: number;
  h: number;
  count: number;
  /** count × (w*h) octets, niveaux de gris plein champ (0 = noir). */
  data: Buffer;
}

/** Décode TOUTES les frames en gris basse résolution via pipe rawvideo. */
/** `fps` : rééchantillonne à ce fps (frames de la recette) ; sinon toutes les frames natives. */
export function decodeGray(file: string, info: VideoInfo, fps?: number): Promise<Frames> {
  const w = ANALYSIS_WIDTH;
  const h = Math.max(2, 2 * Math.round((w * info.height) / info.width / 2));
  return new Promise((resolve, reject) => {
    const p = spawn(
      "ffmpeg",
      [
        "-v", "error", "-nostdin", "-i", file, "-map", "0:v:0",
        "-vf", `${fps ? `fps=${fps},` : ""}scale=${w}:${h}:flags=area:out_range=full,format=gray`,
        "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "gray", "-",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (c: Buffer) => chunks.push(c));
    p.stderr.on("data", (c: Buffer) => (err += c));
    p.on("error", (e) => reject(new AnalyzeError(`Impossible de lancer ffmpeg : ${e.message}`)));
    p.on("close", (code) => {
      if (code !== 0) return reject(new AnalyzeError(`Décodage échoué : ${err.trim()}`));
      const data = Buffer.concat(chunks);
      const size = w * h;
      const count = Math.floor(data.length / size);
      if (count === 0) return reject(new AnalyzeError("Aucune frame décodée"));
      resolve({ w, h, count, data: data.subarray(0, count * size) });
    });
  });
}
