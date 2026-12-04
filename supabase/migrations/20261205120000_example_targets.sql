-- Gap-fill sentences: each example sentence can record the exact form of the
-- word it uses ("liep" in "Ik liep naar huis" for lopen), so practice can
-- blank it out and ask for that form.

alter table public.example_sentences add column target text;

alter table public.example_sentences add constraint example_sentences_target_in_sentence
  check (target is null or (length(btrim(target)) > 0 and position(lower(target) in lower(dutch)) > 0));

-- Existing sentences that contain the word exactly as saved (first variant of
-- "a / b", without de/het). Inflected forms are left for the AI sentences.
with words as (
  select s.id,
         s.dutch as sentence,
         btrim(regexp_replace(split_part(split_part(e.dutch, '/', 1), ';', 1), '^(de|het)\s+', '', 'i')) as word
  from public.example_sentences s
  join public.entries e on e.id = s.entry_id
  where s.target is null
)
update public.example_sentences s
set target = substr(w.sentence, position(lower(w.word) in lower(w.sentence)), length(w.word))
from words w
where s.id = w.id
  and length(w.word) > 0
  and position(lower(w.word) in lower(w.sentence)) > 0;
