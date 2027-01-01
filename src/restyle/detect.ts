import { spawnSync } from "node:child_process";

/**
 * Plages du brut (frames à `fps`) noires ou figées, mesurées par ffmpeg (blackdetect, freezedetect).
 * Un plan noir ou figé de moins de 0,4 s est ignoré (un clignement, un plan fixe).
 */
export function detectBadRanges(file: string, fps: number, durationS: number): [number, number][] {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-an", "-vf", "blackdetect=d=0.4:pix_th=0.1,freezedetect=n=0.003:d=0.4", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 26 });
  const text = r.stderr ?? "";
  const ranges: [number, number][] = [];
  for (const m of text.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)) ranges.push([Number(m[1]), Number(m[2])]);
  const starts = [...text.matchAll(/lavfi\.freezedetect\.freeze_start:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...text.matchAll(/lavfi\.freezedetect\.freeze_end:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  starts.forEach((s, i) => ranges.push([s, ends[i] ?? durationS]));
  return ranges.map(([a, b]): [number, number] => [Math.round(a * fps), Math.round(b * fps)]);
}
