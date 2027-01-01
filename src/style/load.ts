import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { styleSchema, StyleError, type Style } from "./schema.js";

export const STYLES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "styles");

export interface LoadedStyle {
  style: Style;
  /** Dossier du style (contient style.json et sfx/). */
  dir: string;
  /** Chemin absolu du fichier de chaque son utilisé. */
  sfxPath: (name: string) => string;
}

/** `ref` : nom d'un style de `styles/` ou chemin d'un dossier / d'un style.json. */
export function loadStyle(ref: string): LoadedStyle {
  const candidates = [ref, join(STYLES_DIR, ref)];
  let file: string | undefined;
  for (const c of candidates) {
    const abs = resolve(c);
    if (existsSync(abs) && statSync(abs).isDirectory() && existsSync(join(abs, "style.json"))) file = join(abs, "style.json");
    else if (existsSync(abs) && statSync(abs).isFile()) file = abs;
    if (file) break;
  }
  if (!file) throw new StyleError(`Style inconnu : "${ref}" (cherché dans ${STYLES_DIR} et comme chemin). Styles disponibles : voir le dossier styles/.`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new StyleError(`style.json illisible ou JSON invalide : ${file} (${(e as Error).message})`);
  }
  const parsed = styleSchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(racine)"}: ${i.message}`);
    throw new StyleError(`style.json invalide : ${file}\n${lines.join("\n")}`);
  }
  const dir = dirname(file);
  const sfxPath = (name: string) => join(dir, "sfx", `${name}.wav`);
  const missing = [...new Set([parsed.data.sfx.on_transition, parsed.data.sfx.on_punch, parsed.data.sfx.on_glitch])].filter((n) => !existsSync(sfxPath(n)));
  if (missing.length) {
    throw new StyleError(`Son manquant dans le style "${parsed.data.name}" : ${missing.map((n) => sfxPath(n)).join(", ")} (générez-les avec \`npm run style:sfx\` ou ajoutez vos fichiers .wav)`);
  }
  return { style: parsed.data, dir, sfxPath };
}
