import { Rating, State, type Grade } from "@/lib/fsrs";
import type { CardKind } from "@/lib/database.types";

// Which exercise a card gets, chosen each time it's shown, from how well the
// word is known (the card's FSRS stability, roughly "days until you'd forget").
//
//                Dutch → English (recognise)      English → Dutch (produce)
//   first time   flip card                        pick the Dutch from 4
//   weak  (<3d)  flip card                        type the Dutch
//   medium       Dutch word in a sentence         type it; sometimes gap-fill or dictation
//   strong (21d) the sentence, or listen only     mostly gap-fill; else type or dictation
//
// Gap-fill: a sentence with the word blanked out, to be typed in the form the
// sentence needs ("Gisteren ___ ik naar huis" -> liep).
//
// A card you got wrong is relearning, which drops it back to the easiest step
// for its direction (flip card / pick from 4) until it's in review again.
// In a lesson, a right pick from 4 comes back a few cards later to be typed.
// de/het cards are always the de/het choice.

export type Exercise = "flashcard" | "context" | "listen" | "article" | "choose" | "type" | "dictation" | "cloze";

/** Exercises answered by picking or typing, so the app can grade them. */
export const ANSWERED: ReadonlySet<Exercise> = new Set(["article", "choose", "type", "dictation", "cloze"]);

export const WEAK_DAYS = 3;
export const STRONG_DAYS = 21;

type CardLike = { id: string; kind: CardKind; state: number; stability: number; reps: number };

export function pickExercise(
  card: CardLike,
  options: { hasExample: boolean; hasChoices: boolean; hasCloze: boolean; canSpeak: boolean },
): Exercise {
  if (card.kind === "article") return "article";

  // The same card at the same point always gets the same exercise, so the
  // screen doesn't change under you on a re-render, but varies between reviews.
  const roll = seededRandom(`${card.id}:${card.reps}`);
  const inReview = card.state === State.Review;

  if (card.kind === "recognise") {
    if (!inReview || card.stability < WEAK_DAYS) return "flashcard";
    if (card.stability >= STRONG_DAYS && options.canSpeak && (roll < 0.5 || !options.hasExample)) return "listen";
    return options.hasExample ? "context" : "flashcard";
  }

  // produce: pick from four when new, just missed (a miss leaves a new card's
  // stability well under a day; a right pick puts it above), or relearning.
  const shaky =
    card.state === State.New || card.state === State.Relearning || (card.state === State.Learning && card.stability < 1);
  if (shaky && options.hasChoices) return "choose";
  if (!inReview || card.stability < WEAK_DAYS) return "type";

  // Known: share the rolls out between gap-fill, dictation and typing,
  // with more gap-fill once the word is strong.
  const clozeShare = options.hasCloze ? (card.stability >= STRONG_DAYS ? 0.6 : 0.35) : 0;
  const dictationShare = options.canSpeak ? (card.stability >= STRONG_DAYS ? 0.15 : 0.3) : 0;
  if (roll < clozeShare) return "cloze";
  if (roll < clozeShare + dictationShare) return "dictation";
  return "type";
}

// How long a right answer may take before it counts as hard.
const SLOW_MS: Record<Exercise, number> = {
  flashcard: Infinity,
  context: Infinity,
  listen: Infinity,
  article: 8_000,
  choose: 10_000,
  type: 20_000,
  dictation: 25_000,
  cloze: 25_000,
};

/**
 * The grade for an answered exercise:
 * wrong -> Again; right but with a slip (typo, accents) or slow -> Hard; right -> Good.
 */
export function gradeAnswer(result: { correct: boolean; note: string | null; thinkMs: number; exercise: Exercise }): Grade {
  if (!result.correct) return Rating.Again;
  if (result.note || result.thinkMs > SLOW_MS[result.exercise]) return Rating.Hard;
  return Rating.Good;
}

// FNV-1a hash of the string, mapped to [0, 1).
function seededRandom(seed: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 2 ** 32;
}
