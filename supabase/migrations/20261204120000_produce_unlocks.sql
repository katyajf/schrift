-- English → Dutch cards on a fixed track.
--
-- Before: a word's English → Dutch ("produce") card counted as a new card. It
-- was drawn at random alongside every unstudied word and shared the daily
-- new-word limit, so it rarely came up.
--
-- Now: once you've answered a word's Dutch → English card correctly twice,
-- its English → Dutch card is "unlocked". Unlocked cards
--   - come before brand-new words in a lesson (up to 6 per lesson),
--   - don't count towards the daily new-word limit,
--   - count as "due" on the Today screen,
--   - hold new words back to 1 per lesson while more than 20 are waiting.

-- English → Dutch cards ready to start: never studied, and the same word's
-- Dutch → English card has been answered correctly at least twice.
create or replace function public.unlocked_produce_cards()
returns setof public.cards
language sql
stable
security invoker
set search_path = ''
as $$
  select p.*
  from public.cards p
  join public.cards r on r.entry_id = p.entry_id and r.kind = 'recognise'
  where p.kind = 'produce'
    and p.state = 0
    and not p.suspended
    and (
      select count(*) from public.review_logs l
      where l.card_id = r.id and l.rating >= 3
    ) >= 2
$$;

-- New words only: a word's first card (Dutch → English, or de/het for nouns).
-- English → Dutch cards come in through unlocked_produce_cards instead.
create or replace function public.eligible_new_cards()
returns setof public.cards
language sql
stable
security invoker
set search_path = ''
as $$
  select c.*
  from public.cards c
  join public.entries e on e.id = c.entry_id
  where c.state = 0
    and not c.suspended
    and c.kind in ('recognise', 'article')
  order by e.created_at, c.kind
$$;

-- Same columns as before. due_count now includes unlocked English → Dutch
-- cards, and new_today no longer counts them against the new-word limit.
create or replace function public.practice_overview()
returns table (
  due_count integer,
  new_count integer,
  new_today integer,
  reviews_today integer,
  streak integer,
  studied_today boolean
)
language sql
stable
security invoker
set search_path = ''
as $$
  with
  tz as (select public.user_timezone() as name),
  bounds as (
    select public.local_day_start(tz.name) as day_start,
           public.local_day_start(tz.name) + interval '1 day' as day_end,
           (now() at time zone tz.name)::date as today
    from tz
  ),
  lim as (
    select coalesce((select new_cards_per_day from public.user_settings limit 1), 10) as n
  ),
  today_logs as (
    select l.*, c.kind from public.review_logs l
    join public.cards c on c.id = l.card_id, bounds b
    where l.reviewed_at >= b.day_start
  ),
  new_today as (
    select count(distinct card_id)::integer as n from today_logs where state = 0 and kind <> 'produce'
  ),
  days as (
    select distinct (l.reviewed_at at time zone tz.name)::date as d
    from public.review_logs l, tz
  ),
  -- The streak counts back from today if you've studied today, else from yesterday.
  anchor as (
    select case when exists (select 1 from days, bounds where d = bounds.today)
                then bounds.today else bounds.today - 1 end as d
    from bounds
  ),
  ranked as (
    select (anchor.d - days.d) as gap, row_number() over (order by days.d desc) - 1 as rn
    from days, anchor
    where days.d <= anchor.d
  )
  select
    (select count(*)::integer from public.cards c, bounds b
      where not c.suspended and c.state <> 0 and c.due < b.day_end)
      + (select count(*)::integer from public.unlocked_produce_cards()),
    greatest(0, least(
      (select n from lim) - (select n from new_today),
      (select count(*)::integer from public.eligible_new_cards())
    )),
    (select n from new_today),
    (select count(*)::integer from today_logs),
    (select count(*)::integer from ranked where gap = rn),
    exists (select 1 from today_logs)
$$;

-- A lesson (~15 cards), optionally limited to one set:
--   1. due reviews, most overdue first
--   2. unlocked English → Dutch cards, up to 6, ahead of new words; 4 slots
--      stay free for them even when there's a backlog of reviews
--   3. new words (up to 5; 2 with a review backlog; 1 while more than 20
--      English → Dutch cards are waiting), within the daily allowance
--   4. refreshers: known words that aren't due yet
--   5. if there's still room: more new words, then more English → Dutch cards
-- Each word appears at most once per lesson.
create or replace function public.lesson_cards(p_size integer default 15, p_page_id uuid default null)
returns setof public.cards
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_day_end timestamptz := public.local_day_start(public.user_timezone()) + interval '1 day';
  v_new_allowance integer := case
    when p_page_id is null then coalesce((select new_count from public.practice_overview()), 0)
    else p_size
  end;
  v_in_set uuid[];
  v_due_total integer;
  v_unlocked_total integer;
  v_new_target integer;
  v_refreshers constant integer := 2; -- slots kept free for refreshers
  v_produce_max constant integer := 6;
  v_produce_kept constant integer := 4; -- slots kept for them even with a review backlog
  v_due uuid[];
  v_produce uuid[];
  v_new uuid[];
  v_refresh uuid[];
begin
  -- Entries this lesson may draw from (null = all of them).
  if p_page_id is not null then
    select coalesce(array_agg(id), '{}') into v_in_set from public.entries where page_id = p_page_id;
  end if;

  select count(*) into v_due_total
  from public.lesson_due_cards(v_day_end) d
  where v_in_set is null or d.entry_id = any (v_in_set);

  select count(*) into v_unlocked_total
  from public.unlocked_produce_cards() u
  where v_in_set is null or u.entry_id = any (v_in_set);

  v_new_target := least(v_new_allowance, case when v_due_total > p_size then 2 else 5 end);
  if v_unlocked_total > 20 then
    v_new_target := least(v_new_target, 1);
  end if;

  select coalesce(array_agg(id), '{}') into v_due from (
    select d.id from public.lesson_due_cards(v_day_end) d
    where v_in_set is null or d.entry_id = any (v_in_set)
    order by d.due
    limit greatest(p_size - v_new_target - v_refreshers - least(v_produce_kept, v_unlocked_total), 0)
  ) d;

  -- English → Dutch cards that are ready, ahead of new words.
  select coalesce(array_agg(id), '{}') into v_produce from (
    select u.id from public.unlocked_produce_cards() u
    where (v_in_set is null or u.entry_id = any (v_in_set))
      and u.entry_id not in (select x.entry_id from public.cards x where x.id = any (v_due))
    order by random()
    limit least(v_produce_max, greatest(p_size - cardinality(v_due) - v_refreshers, 0))
  ) u;

  -- A few new words, at random, one card each (a new noun has both a
  -- recognise and an article card), never a word already in the lesson.
  select coalesce(array_agg(id), '{}') into v_new from (
    select one_per_word.id from (
      select distinct on (n.entry_id) n.id
      from public.eligible_new_cards() n
      where (v_in_set is null or n.entry_id = any (v_in_set))
        and n.entry_id not in (select x.entry_id from public.cards x where x.id = any (v_due || v_produce))
      order by n.entry_id, random()
    ) one_per_word
    order by random()
    limit least(v_new_target, greatest(p_size - cardinality(v_due) - cardinality(v_produce), 0))
  ) n;

  -- Fill the rest with known words that aren't due, one card per word.
  select coalesce(array_agg(id), '{}') into v_refresh from (
    select r.id from (
      select distinct on (c.entry_id) c.id
      from public.cards c
      where not c.suspended
        and c.state = 2
        and c.due >= v_day_end
        and (v_in_set is null or c.entry_id = any (v_in_set))
        and c.entry_id not in (select x.entry_id from public.cards x where x.id = any (v_due || v_produce || v_new))
      order by c.entry_id, random()
    ) r
    order by random()
    limit greatest(p_size - cardinality(v_due) - cardinality(v_produce) - cardinality(v_new), 0)
  ) picked;

  -- Still room: top up with new words, within the allowance ...
  if cardinality(v_due) + cardinality(v_produce) + cardinality(v_new) + cardinality(v_refresh) < p_size then
    v_new := v_new || coalesce((
      select array_agg(id) from (
        select one_per_word.id from (
          select distinct on (n.entry_id) n.id
          from public.eligible_new_cards() n
          where (v_in_set is null or n.entry_id = any (v_in_set))
            and n.entry_id not in (
              select x.entry_id from public.cards x where x.id = any (v_due || v_produce || v_new || v_refresh)
            )
          order by n.entry_id, random()
        ) one_per_word
        order by random()
        limit greatest(least(
          v_new_allowance - cardinality(v_new),
          p_size - cardinality(v_due) - cardinality(v_produce) - cardinality(v_new) - cardinality(v_refresh)
        ), 0)
      ) extra
    ), '{}');
  end if;

  -- ... then with more English → Dutch cards.
  if cardinality(v_due) + cardinality(v_produce) + cardinality(v_new) + cardinality(v_refresh) < p_size then
    v_produce := v_produce || coalesce((
      select array_agg(id) from (
        select u.id from public.unlocked_produce_cards() u
        where (v_in_set is null or u.entry_id = any (v_in_set))
          and u.entry_id not in (
            select x.entry_id from public.cards x where x.id = any (v_due || v_produce || v_new || v_refresh)
          )
        order by random()
        limit p_size - cardinality(v_due) - cardinality(v_produce) - cardinality(v_new) - cardinality(v_refresh)
      ) extra
    ), '{}');
  end if;

  return query select c.* from public.cards c where c.id = any (v_due || v_produce || v_new || v_refresh);
end;
$$;

-- Replaced by lesson_cards in 20261102120000; no longer called by the app.
drop function if exists public.session_cards(boolean);
