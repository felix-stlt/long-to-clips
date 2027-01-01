import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { Criteria } from "./types.js";

export interface ManifestClip {
  file: string;
  start_s: number;
  end_s: number;
  /** Frames de la SOURCE : début inclus, fin exclue. */
  start_frame: number;
  end_frame: number;
  duration_s: number;
  duration_frames: number;
  score: number;
  criteria: Criteria;
  first_words: string;
  word_count: number;
}

export interface Manifest {
  version: 1;
  source: string;
  source_hash: string;
  options_hash: string;
  fps: number;
  options: Record<string, unknown>;
  picker: string;
  requested_clips: number;
  clips: ManifestClip[];
  warnings: string[];
}

const SAMPLE = 1 << 20;

/** Empreinte de la source : taille + 3 échantillons de 1 Mio (début, milieu, fin) — pas de lecture complète d'un gros fichier. */
export function hashSource(file: string): string {
  const size = statSync(file).size;
  const h = createHash("sha256").update(String(size));
  const fd = openSync(file, "r");
  try {
    for (const pos of [0, Math.max(0, Math.floor(size / 2) - SAMPLE / 2), Math.max(0, size - SAMPLE)]) {
      const buf = Buffer.alloc(Math.min(SAMPLE, size));
      const got = readSync(fd, buf, 0, buf.length, pos);
      h.update(buf.subarray(0, got));
    }
  } finally {
    closeSync(fd);
  }
  return h.digest("hex").slice(0, 32);
}

export const hashJson = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 32);
