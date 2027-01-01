/**
 * Lancement des commandes du moteur dans les tests, identique sous Windows et Linux :
 * `spawnSync(process.execPath, [TSX_CLI, "src/xxx.ts", ...])`. `node_modules/.bin/tsx` est un script shell
 * (Node ne sait pas l'exécuter sous Windows) et `npx` ne se lance pas sans shell.
 */
import { join } from "node:path";

export const TSX_CLI = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
