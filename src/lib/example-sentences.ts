import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { writeExampleSentences } from "@/lib/ai";

// Words need at least one sentence that marks where the word is (its
// "target"), for reading in context and for gap-fill. Gemini writes them for
// words that don't have one yet, a batch at a time.

export const SENTENCE_BATCH = 20;

type Client = SupabaseClient<Database>;

/** Words without a gap-fill sentence, oldest first. Limited to entryIds when given. */
async function wordsWithoutSentences(supabase: Client, entryIds?: string[]) {
  let entriesQuery = supabase.from("entries").select("id, dutch, english, article, word_type").order("created_at");
  let sentencesQuery = supabase.from("example_sentences").select("entry_id, position, target");
  if (entryIds) {
    entriesQuery = entriesQuery.in("id", entryIds);
    sentencesQuery = sentencesQuery.in("entry_id", entryIds);
  }
  const [{ data: entries, error: e1 }, { data: sentences, error: e2 }] = await Promise.all([entriesQuery, sentencesQuery]);
  if (e1 || e2) throw e1 ?? e2;

  const covered = new Set<string>();
  const nextPosition = new Map<string, number>();
  for (const s of sentences ?? []) {
    if (s.target) covered.add(s.entry_id);
    nextPosition.set(s.entry_id, Math.max(nextPosition.get(s.entry_id) ?? 0, s.position + 1));
  }
  return { missing: (entries ?? []).filter((e) => !covered.has(e.id)), nextPosition };
}

export async function countWordsWithoutSentences(supabase: Client) {
  return (await wordsWithoutSentences(supabase)).missing.length;
}

/**
 * Writes sentences for up to SENTENCE_BATCH words that have none.
 * `remaining` is how many words still need them after this batch.
 */
export async function fillExampleSentences(supabase: Client, entryIds?: string[]) {
  const { missing, nextPosition } = await wordsWithoutSentences(supabase, entryIds);
  const batch = missing.slice(0, SENTENCE_BATCH);
  if (!batch.length) return { added: 0, words: 0, remaining: 0 };

  const written = await writeExampleSentences(batch);
  const rows = batch.flatMap((word) =>
    (written.get(word.id) ?? []).map((s, i) => ({
      entry_id: word.id,
      dutch: s.dutch,
      english: s.english,
      target: s.target,
      source: "ai" as const,
      position: (nextPosition.get(word.id) ?? 0) + i,
    })),
  );
  if (rows.length) {
    const { error } = await supabase.from("example_sentences").insert(rows);
    if (error) throw error;
  }
  return {
    added: rows.length,
    words: new Set(rows.map((r) => r.entry_id)).size,
    remaining: missing.length - batch.length,
  };
}
