-- =====================================================================
-- Jordan Stand Tall — two-player games move on by themselves  (migration 0035)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- BEFORE
--   * A turn never ended on its own. When a player ran out of time, nothing
--     happened until the OTHER player noticed and pressed "claim timeout".
--   * Trivia had no clock at all: one player answered and then simply waited
--     for the other, for as long as it took.
--   * Quick match seated you in the oldest open room without checking its
--     creator was still there — often a room abandoned minutes earlier.
--
-- AFTER (all on the 5-second server timer)
--   * auto_timeout_matches(): when the player to move is out of time (the same
--     rule the "claim" button uses — migration 0031) and the waiting player is
--     actually there, the game is awarded to the waiting player. If nobody is
--     there, nothing is awarded; the normal 30-minute idle rule closes it.
--   * Trivia: each question has a clock (trivia_question_seconds, 25). When it
--     runs out, whoever has not answered gets that question marked "no answer"
--     and the quiz moves to the next question. The quiz is never forfeited for
--     one slow answer.
--   * join_open_room only pairs you with a creator who is connected right now,
--     and an open room whose creator has been gone past the seat hold is closed.
--
-- In-flight safety: signatures unchanged. A trivia game already in progress
-- gets its first clock the next time either player answers.
-- =====================================================================

set lock_timeout = '3s';

insert into private.game_config (key, value) values ('trivia_question_seconds', '25'::jsonb)
on conflict (key) do nothing;

-- ---------- trivia: stamp the start of each question ----------
create or replace function public.trivia_stamp_round()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.game_type = 'trivia' and new.status = 'active' then
    if tg_op = 'INSERT'
       or old.status is distinct from 'active'
       or (new.board_state->>'round') is distinct from (old.board_state->>'round')
       or not (new.board_state ? 'round_started_at') then
      new.board_state := new.board_state || jsonb_build_object(
        'round_started_at', to_jsonb(now()),
        'round_seconds',    public.game_setting_int('trivia_question_seconds', 25));
    end if;
  end if;
  return new;
end $$;
revoke all on function public.trivia_stamp_round() from public, anon, authenticated;

drop trigger if exists trg_trivia_round on public.matches;
create trigger trg_trivia_round
  before insert or update on public.matches
  for each row execute function public.trivia_stamp_round();

-- Close the current question: anyone who has not answered gets "no answer",
-- then the quiz moves on (or finishes) exactly as it does when both answer.
create or replace function public.trivia_force_round(p_match uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  m public.matches; bs jsonb; round int; total int; answered jsonb; round_ans jsonb; scores jsonb;
  s1 int; s2 int; started timestamptz; secs int;
  none constant jsonb := jsonb_build_object('choice', null, 'correct', false, 'timeout', true);
begin
  select * into m from public.matches where id = p_match for update;
  if not found or m.game_type <> 'trivia' or m.status <> 'active' or m.player2 is null then return false; end if;
  bs := m.board_state;
  started := (bs->>'round_started_at')::timestamptz;
  secs := coalesce((bs->>'round_seconds')::int, public.game_setting_int('trivia_question_seconds', 25));
  if started is null or now() < started + make_interval(secs => secs) then return false; end if;  -- re-check under the lock

  round := (bs->>'round')::int;
  total := (bs->>'total')::int;
  if round >= total then return false; end if;
  scores := coalesce(bs->'scores', '{}'::jsonb);
  answered := coalesce(bs->'answered', '{}'::jsonb);
  round_ans := coalesce(answered->(round::text), '{}'::jsonb);
  if not (round_ans ? m.player1::text) then round_ans := round_ans || jsonb_build_object(m.player1::text, none); end if;
  if not (round_ans ? m.player2::text) then round_ans := round_ans || jsonb_build_object(m.player2::text, none); end if;
  answered := answered || jsonb_build_object(round::text, round_ans);
  bs := bs || jsonb_build_object('answered', answered);

  if round + 1 >= total then
    s1 := coalesce((scores->>m.player1::text)::int, 0);
    s2 := coalesce((scores->>m.player2::text)::int, 0);
    update public.matches set
      board_state = bs, status = 'finished', finished_at = now(),
      winner = case when s1 > s2 then m.player1 when s2 > s1 then m.player2 else null end,
      result = case when s1 > s2 then 'p1' when s2 > s1 then 'p2' else 'draw' end,
      move_count = m.move_count + 1, last_move_at = now()
     where id = m.id;
  else
    update public.matches set
      board_state = bs || jsonb_build_object('round', round + 1),
      move_count = m.move_count + 1, last_move_at = now()
     where id = m.id;
  end if;
  return true;
end $$;
revoke all on function public.trivia_force_round(uuid) from public, anon, authenticated;

create or replace function public.trivia_timeout_rounds()
returns integer
language plpgsql security definer set search_path = public as $$
declare rec record; n int := 0;
  connected interval := make_interval(secs => public.game_setting_int('connected_seconds', 45));
begin
  for rec in
    select m.id from public.matches m
     where m.game_type = 'trivia' and m.status = 'active' and m.player2 is not null
       and (m.board_state ? 'round_started_at')
       and now() >= (m.board_state->>'round_started_at')::timestamptz
                    + make_interval(secs => coalesce((m.board_state->>'round_seconds')::int, 25))
                    + interval '2 seconds'
       -- only while somebody is actually there; an empty quiz is left for the idle sweep
       and exists (select 1 from public.room_presence rp
                    where rp.system = 'match' and rp.room_id = m.id and now() - rp.last_seen < connected)
     limit 200
  loop
    begin
      if public.trivia_force_round(rec.id) then n := n + 1; end if;
    exception when others then null;
    end;
  end loop;
  return n;
end $$;
revoke all on function public.trivia_timeout_rounds() from public, anon, authenticated;

-- ---------- the other games: award an overdue turn ----------
create or replace function public.auto_timeout_matches()
returns integer
language plpgsql security definer set search_path = public as $$
declare rec record; n int := 0; k int;
  connected interval := make_interval(secs => public.game_setting_int('connected_seconds', 45));
begin
  for rec in
    select m.id, m.current_turn, m.last_move_at,
           case when m.current_turn = m.player1 then m.player2 else m.player1 end as waiter,
           case when m.current_turn = m.player1 then 'p2' else 'p1' end as res
      from public.matches m
      left join public.room_presence slow
        on slow.system = 'match' and slow.room_id = m.id and slow.profile_id = m.current_turn
      join public.room_presence waiting
        on waiting.system = 'match' and waiting.room_id = m.id
       and waiting.profile_id = case when m.current_turn = m.player1 then m.player2 else m.player1 end
     where m.status = 'active' and m.game_type <> 'trivia'
       and m.player2 is not null and m.current_turn is not null
       and now() - waiting.last_seen < connected                      -- the waiting player is really there
       and now() >= public.match_claim_at(m.game_type, m.last_move_at, slow.last_seen) + interval '2 seconds'
     limit 200
  loop
    update public.matches
       set status = 'finished', winner = rec.waiter, result = rec.res, finished_at = now()
     where id = rec.id and status = 'active'
       and current_turn = rec.current_turn and last_move_at = rec.last_move_at;  -- nothing moved meanwhile
    get diagnostics k = row_count;
    n := n + k;
  end loop;
  return n;
end $$;
revoke all on function public.auto_timeout_matches() from public, anon, authenticated;

-- ---------- quick match: only a creator who is there ----------
create or replace function public.join_open_room(p_game_type public.game_type)
returns public.matches
language plpgsql security definer set search_path = public as $$
declare v_match public.matches; v_uid uuid := auth.uid();
  connected interval := make_interval(secs => public.game_setting_int('connected_seconds', 45));
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;
  with candidate as (
    select m.id from public.matches m
    where m.game_type = p_game_type and m.status = 'waiting'
      and m.is_private = false and m.player1 <> v_uid
      -- the creator is on their waiting screen right now (it checks in every 20 s);
      -- a room whose creator wandered off is not a game, it is a trap
      and exists (select 1 from public.room_presence rp
                   where rp.system = 'match' and rp.room_id = m.id and rp.profile_id = m.player1
                     and now() - rp.last_seen < connected)
    order by m.created_at asc
    limit 1
    for update skip locked
  )
  update public.matches m
     set player2 = v_uid,
         status  = 'active',
         current_turn = case when m.game_type='trivia' then null else m.player1 end,
         last_move_at = now()
    from candidate c
   where m.id = c.id
   returning m.* into v_match;
  if v_match.id is null then
    begin
      insert into public.matches (game_type, player1, board_state)
      values (p_game_type, v_uid, public.initial_board(p_game_type))
      returning * into v_match;
    exception when unique_violation then
      select * into v_match from public.matches
       where player1=v_uid and game_type=p_game_type and status='waiting' and is_private=false
       limit 1;
    end;
  end if;
  return v_match;
end $$;

-- An open room whose creator has been gone past the seat hold is closed (it
-- used to sit in the "open rooms" list for up to ten minutes).
create or replace function public.close_orphan_waiting_rooms()
returns integer
language plpgsql security definer set search_path = public as $$
declare n int := 0;
  hold interval := make_interval(secs => public.game_setting_int('seat_hold_seconds', 120));
begin
  update public.matches m
     set status = 'abandoned', result = coalesce(m.result, 'abandoned'),
         finished_at = now(), closed_reason = 'inactive'
   where m.status = 'waiting'
     and exists (select 1 from public.room_presence rp
                  where rp.system = 'match' and rp.room_id = m.id and rp.profile_id = m.player1
                    and now() - rp.last_seen > hold);
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.close_orphan_waiting_rooms() from public, anon, authenticated;

-- ---------- the 5-second timer ----------
create or replace function public.pump_all_deadlines()
returns integer
language plpgsql security definer set search_path = public as $$
declare n int := 0;
begin
  begin perform public.reap_ghost_presence();        exception when others then null; end;
  begin perform public.close_orphan_waiting_rooms(); exception when others then null; end;
  begin n := n + coalesce(public.auto_timeout_matches(), 0);  exception when others then null; end;
  begin n := n + coalesce(public.trivia_timeout_rounds(), 0); exception when others then null; end;
  return n
       + coalesce(public.pump_draw_deadlines(interval '2 seconds'), 0)
       + coalesce(public.pump_monopoly_deadlines(interval '2 seconds'), 0)
       + coalesce(public.pump_mundass_deadlines(interval '2 seconds'), 0);
end $$;
revoke all on function public.pump_all_deadlines() from public, anon, authenticated;

insert into private.schema_migrations (version, note)
values ('0035', 'two-player: server ends overdue turns, trivia question clock, quick match needs a present creator')
on conflict (version) do nothing;
