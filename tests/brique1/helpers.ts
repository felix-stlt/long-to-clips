import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export function ff(args: string[]): void {
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
}

/** Génère les sources de test (vrais fichiers vidéo/audio via lavfi). */
export function makeSources(dir: string): void {
  // 640x360 (ratio ≠ 9:16, plus petit que la sortie) : carré blanc de 40 px centré sur fond gris.
  ff([
    "-f", "lavfi", "-i", "color=c=0x808080:s=640x360:r=30:d=4",
    "-vf", "drawbox=x=300:y=160:w=40:h=40:color=white:t=fill,format=yuv420p",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", `${dir}/box.mp4`,
  ]);
  // 25 fps (conversion vers 30), longue : src_in 200 en frames 30 fps.
  ff(["-f", "lavfi", "-i", "smptebars=s=480x270:r=25:d=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", `${dir}/bars.mp4`]);
  ff(["-f", "lavfi", "-i", "testsrc=s=640x360:r=24:d=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", `${dir}/testsrc.mp4`]);
  ff(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=5", "-c:a", "libmp3lame", `${dir}/ref.mp3`]);
  ff(["-f", "lavfi", "-i", "sine=frequency=2000:sample_rate=44100:duration=1", `${dir}/whoosh.wav`]);
}

export function ffprobeJson(file: string, args: string[]): any {
  return JSON.parse(execFileSync("ffprobe", ["-v", "error", "-of", "json", ...args, file], { encoding: "utf8" }));
}

export function countFrames(file: string): number {
  const j = ffprobeJson(file, ["-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames"]);
  return Number(j.streams[0].nb_read_frames);
}

/** Toutes les frames décodées en RGB24, w×h réduits optionnellement. */
export function decodeFrames(file: string, w: number, h: number, scale?: { w: number; h: number }): Buffer[] {
  const vf = scale ? `scale=${scale.w}:${scale.h}:flags=area,format=rgb24` : "format=rgb24";
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], {
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0) throw new Error(String(r.stderr));
  const fw = scale?.w ?? w;
  const fh = scale?.h ?? h;
  const size = fw * fh * 3;
  const out: Buffer[] = [];
  for (let o = 0; o + size <= r.stdout.length; o += size) out.push(r.stdout.subarray(o, o + size));
  return out;
}

export function meanLuma(rgb: Buffer): number {
  let s = 0;
  for (let i = 0; i < rgb.length; i += 3) s += 0.2126 * rgb[i]! + 0.7152 * rgb[i + 1]! + 0.0722 * rgb[i + 2]!;
  return s / (rgb.length / 3);
}

export function meanAbsDiff(a: Buffer, b: Buffer): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!);
  return s / a.length;
}

/** Hash des frames décodées (indépendant du muxage). */
export function frameHash(file: string): string {
  const out = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-f", "md5", "-"], { encoding: "utf8" });
  return createHash("sha256").update(out).digest("hex");
}

/** PCM mono 48 kHz float32 de la piste audio. */
export function decodeAudio(file: string): Float32Array {
  const r = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"],
    { maxBuffer: 1 << 30 },
  );
  if (r.status !== 0) throw new Error(String(r.stderr));
  const b = r.stdout;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** Amplitude de la composante `freq` sur [from, to) échantillons (Goertzel). */
export function toneAmplitude(pcm: Float32Array, from: number, to: number, freq: number, rate = 48000): number {
  const n = to - from;
  const w = (2 * Math.PI * freq) / rate;
  const coeff = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = from; i < to; i++) {
    const s = pcm[i]! + coeff * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return (2 * Math.sqrt(Math.max(power, 0))) / n;
}
