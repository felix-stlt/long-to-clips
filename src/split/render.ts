import { spawn, spawnSync } from "node:child_process";
import { SplitError } from "./types.js";
import type { SourceProbe } from "./probe.js";

export const OUT_W = 1080;
export const OUT_H = 1920;

/** fps de sortie : celui de la source, plafonné à 60. */
export const outFps = (srcFps: number): number => Math.min(srcFps, 60);

/**
 * Rend le clip [start, end) (frames de la source) en 1080×1920 « cover » centré, H.264 veryfast, audio conservé.
 * Le départ est reculé d'un quart de frame : la première frame lue est exactement `start` malgré les arrondis des temps.
 */
function clipArgs(probe: SourceProbe, src: string, startFrame: number, endFrame: number, out: string): string[] {
  const n = endFrame - startFrame;
  const fps = probe.fps;
  const seek = Math.max(0, (startFrame - 0.25) / fps);
  const vf = [...(fps > 60 ? ["fps=60"] : []), `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase`, `crop=${OUT_W}:${OUT_H}`, "setsar=1", "format=yuv420p"].join(",");
  return [
    "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
    "-ss", seek.toFixed(6), "-i", src,
    "-t", (n / fps).toFixed(6),
    "-map", "0:v:0", ...(probe.hasAudio ? ["-map", "0:a:0"] : []),
    "-vf", vf, "-frames:v", String(fps > 60 ? Math.round((n / fps) * 60) : n),
    // 2 fils FIXES (et pas « un par cœur ») et sans anticipation synchronisée : le même clip est identique quel que soit --jobs et la machine
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-threads", "2", "-x264-params", "sync-lookahead=0",
    ...(probe.hasAudio ? ["-c:a", "aac", "-b:a", "160k"] : ["-an"]),
    "-fps_mode", "cfr", "-movflags", "+faststart", out,
  ];
}

export function renderClip(src: string, probe: SourceProbe, startFrame: number, endFrame: number, out: string): void {
  const r = spawnSync("ffmpeg", clipArgs(probe, src, startFrame, endFrame, out), { encoding: "utf8", maxBuffer: 1 << 24 });
  if (r.status !== 0) throw new SplitError(`Rendu du clip échoué : ${(r.stderr ?? "").trim().split("\n").slice(-2).join(" ")}`);
}

/** Comme `renderClip`, sans bloquer : permet de rendre plusieurs clips en même temps. */
export function renderClipAsync(src: string, probe: SourceProbe, startFrame: number, endFrame: number, out: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", clipArgs(probe, src, startFrame, endFrame, out), { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    p.on("error", (e) => reject(new SplitError(`Impossible de lancer ffmpeg : ${e.message}`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new SplitError(`Rendu du clip échoué : ${err.trim().split("\n").slice(-2).join(" ")}`))));
  });
}
