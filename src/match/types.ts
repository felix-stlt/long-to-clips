export class MatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MatchError";
  }
}

/** Passage du brut candidat pour un segment. Toutes les frames sont des frames de la RECETTE (fps de la référence). */
export interface SourceWindow {
  /** Nom de la source dans la recette. */
  source: string;
  /** Rang du clip dans l'ordre alphabétique. */
  source_index: number;
  /** `src_in_frame` de la recette. */
  start_frame: number;
  length_frames: number;
  /** Qualité 0..1 (mouvement, netteté). */
  score: number;
  /** Vrai si le raccord avec le plan précédent de la sortie sera une vraie coupe visible. */
  cut_visible: boolean;
  /** Nombre de frames de ce passage déjà utilisées (0 hors `--allow-reuse`). */
  reuse_frames: number;
}

export interface SegmentToFill {
  duration_frames: number;
  /** Rang du segment dans la liste des segments de la référence. */
  index: number;
}

/**
 * Choisit le passage de brut d'un segment. `pool` n'est jamais vide, trié par (clip, frame de début) ;
 * il ne contient que des passages propres (ni coupe du brut, ni noir, ni figé, ni flou).
 */
export interface MomentPicker {
  pick(segment: SegmentToFill, pool: SourceWindow[]): SourceWindow;
}
