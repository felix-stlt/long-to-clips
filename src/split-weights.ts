/**
 * Réglages de la brique 7 (choix des clips). Rien n'est en dur ailleurs : changer un poids ou un seuil se fait ici.
 * `WEIGHTS_VERSION` entre dans l'empreinte de reprise : le modifier invalide les sorties déjà produites.
 */
export const WEIGHTS_VERSION = 1;

/** Pondérations des critères (somme = 1). */
export const WEIGHTS = {
  /** mots par seconde */
  density: 0.3,
  /** variations de volume de la voix */
  energy: 0.2,
  /** mouvement / changements d'image */
  motion: 0.2,
  /** absence de silence long */
  silence: 0.15,
  /** début accrocheur */
  hook: 0.15,
} as const;

export const PARAMS = {
  /** Pause entre deux mots qui coupe une phrase (secondes). */
  sentence_gap_s: 0.6,
  /** Marge avant le premier mot et après le dernier (secondes). */
  margin_s: 0.15,
  /** Une coupe est toujours à au moins ce nombre de frames de toute frontière de mot. */
  min_cut_frames: 2,
  /** Silence considéré comme long (secondes). */
  long_silence_s: 1.5,
  /** Écart minimal entre deux clips (secondes). */
  min_clip_gap_s: 2,
  /** Densité de parole qui vaut la note 1 (mots par seconde). */
  density_ref: 3.5,
  /** Écart-type du volume (dB, blocs voisés) qui vaut la note 1. */
  energy_ref_db: 8,
  /** Bloc voisé : niveau minimal (dBFS) d'un bloc de 0,1 s. */
  voiced_db: -45,
  /** Différence moyenne entre deux images (0-255, 4 images/s, 48×48) qui vaut la note 1. */
  motion_ref: 8,
  /** Première phrase « courte » : jusqu'à ce nombre de mots la note est pleine, puis elle décroît sur `hook_decay_words`. */
  hook_short_words: 6,
  hook_decay_words: 10,
  /** Images par seconde de l'analyse réduite. */
  analysis_fps: 4,
  analysis_height: 360,
} as const;

/** Mots de liaison : une phrase qui commence par l'un d'eux n'est pas un bon début de clip. */
export const FILLER_STARTS = ["donc", "et", "mais", "euh", "heu", "ben", "bah", "alors", "ou", "car", "puis", "enfin", "bon", "du coup", "ouais", "hein", "voilà"] as const;
