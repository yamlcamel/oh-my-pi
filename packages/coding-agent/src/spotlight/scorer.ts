import type { Scorer } from "./types";

/** The scorer shaping runs with: answers null, so every step takes its no-score rule. */
export const SCORE_FREE_SCORER: Scorer = { scoreFree: true, score: async () => null };
