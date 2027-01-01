export class SplitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SplitError";
  }
}

export interface Word {
  text: string;
  start_s: number;
  end_s: number;
}

/** Phrase de la source, en frames de la source. `first`/`last` = indices (inclus) dans la liste de mots. */
export interface Sentence {
  first: number;
  last: number;
  /** Coupe de début autorisée (frame de début du clip) ou null si le silence avant est trop court. */
  cutIn: number | null;
  /** Coupe de fin autorisée (frame de fin EXCLUE du clip) ou null. */
  cutOut: number | null;
}

export interface Criteria {
  density: number;
  energy: number;
  motion: number;
  silence: number;
  hook: number;
}

/** Fenêtre candidate : intervalle [start_frame, end_frame) de la source. */
export interface Candidate {
  start_frame: number;
  end_frame: number;
  first_word: number;
  last_word: number;
  score: number;
  criteria: Criteria;
}

export interface PickContext {
  clips: number;
  /** Écart minimal entre deux clips, en frames. */
  minGapFrames: number;
  seed: number;
  fps: number;
}

/**
 * Choix des moments : reçoit toutes les fenêtres valides, renvoie au plus `clips` fenêtres disjointes (écart ≥ minGapFrames).
 * L'ordre du résultat est libre (le programme le remet dans l'ordre chronologique). Un sélecteur IA peut remplacer celui par défaut.
 */
export interface ClipPicker {
  readonly id: string;
  pick(candidates: Candidate[], ctx: PickContext): Candidate[];
}
