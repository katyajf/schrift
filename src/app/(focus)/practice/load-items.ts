import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CardRow, Database } from "@/lib/database.types";
import { arrangeLesson, shuffle } from "@/lib/lesson";
import type { SessionItem } from "./session";

export const LESSON_SIZE = 15;

// A fresh lesson: picked by the database (due, new, refreshers), ordered here.
// With a set id, only words from that set.
export async function loadLessonItems(supabase: SupabaseClient<Database>, setId?: string | null): Promise<SessionItem[]> {
  const { data: cards, error } = await supabase.rpc(
    "lesson_cards",
    setId ? { p_size: LESSON_SIZE, p_page_id: setId } : { p_size: LESSON_SIZE },
  );
  if (error) throw error;
  return arrangeLesson(await toSessionItems(supabase, cards ?? []));
}

// Turns card rows into what the session screen shows: the card's scheduling
// state, its word, and the first example sentence.
export async function toSessionItems(supabase: SupabaseClient<Database>, cards: CardRow[]): Promise<SessionItem[]> {
  if (!cards.length) return [];
  const entryIds = [...new Set(cards.map((c) => c.entry_id))];
  const hasProduce = cards.some((c) => c.kind === "produce");
  const [{ data: entries }, { data: examples }, { data: pool }] = await Promise.all([
    supabase
      .from("entries")
      .select("id, dutch, english, article, word_type, plural, past_singular, past_plural, past_participle, auxiliary, notes")
      .in("id", entryIds),
    supabase
      .from("example_sentences")
      .select("entry_id, dutch, english, source, position, target")
      .in("entry_id", entryIds)
      .order("position"),
    // Other words to use as wrong options in "pick the Dutch".
    hasProduce
      ? supabase.from("entries").select("id, dutch, english, article, word_type").limit(500)
      : Promise.resolve({ data: [] as ChoiceWord[] }),
  ]);

  const entryById = new Map((entries ?? []).map((e) => [e.id, e]));
  // The first sentence is shown with the word; any sentence that marks the
  // word's form can be a gap-fill, picked at random so it varies.
  const exampleByEntry = new Map<string, { dutch: string; english: string | null; ai: boolean }>();
  const clozesByEntry = new Map<string, { dutch: string; english: string | null; target: string }[]>();
  for (const ex of examples ?? []) {
    if (!exampleByEntry.has(ex.entry_id)) {
      exampleByEntry.set(ex.entry_id, { dutch: ex.dutch, english: ex.english, ai: ex.source === "ai" });
    }
    if (ex.target) {
      clozesByEntry.set(ex.entry_id, [...(clozesByEntry.get(ex.entry_id) ?? []), { dutch: ex.dutch, english: ex.english, target: ex.target }]);
    }
  }

  return cards.flatMap((card): SessionItem[] => {
    const entry = entryById.get(card.entry_id);
    if (!entry) return [];
    return [
      {
        card: {
          id: card.id,
          kind: card.kind,
          due: card.due,
          stability: card.stability,
          difficulty: card.difficulty,
          elapsed_days: card.elapsed_days,
          scheduled_days: card.scheduled_days,
          learning_steps: card.learning_steps,
          reps: card.reps,
          lapses: card.lapses,
          state: card.state,
          last_review: card.last_review,
        },
        entry,
        example: exampleByEntry.get(card.entry_id) ?? null,
        choices: card.kind === "produce" ? buildChoices(entry, pool ?? []) : null,
        cloze: shuffle(clozesByEntry.get(card.entry_id) ?? [])[0] ?? null,
      },
    ];
  });
}

type ChoiceWord = { id: string; dutch: string; english: string; article: string | null; word_type: string };

/** How an option is shown: the first variant, with de/het for nouns. */
function choiceLabel(word: Pick<ChoiceWord, "dutch" | "article" | "word_type">) {
  const first = word.dutch.split(/\s*[/;]\s*/)[0];
  return word.word_type === "noun" && word.article ? `${word.article} ${first}` : first;
}

// The right answer plus three other words, preferring the same word type so
// the odd one out isn't obvious. Null when there aren't enough words yet.
function buildChoices(word: ChoiceWord, pool: ChoiceWord[]): { options: string[]; answer: string } | null {
  const answer = choiceLabel(word);
  const english = word.english.trim().toLowerCase();
  const seen = new Set([answer.toLowerCase()]);
  const candidates = shuffle(pool.filter((w) => w.id !== word.id && w.english.trim().toLowerCase() !== english));
  const ordered = [...candidates.filter((w) => w.word_type === word.word_type), ...candidates.filter((w) => w.word_type !== word.word_type)];

  const wrong: string[] = [];
  for (const w of ordered) {
    const label = choiceLabel(w);
    if (seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    wrong.push(label);
    if (wrong.length === 3) break;
  }
  if (wrong.length < 3) return null;
  return { options: shuffle([answer, ...wrong]), answer };
}
