-- =====================================================================
-- Jordan Stand Tall — Draw & Guess reliability  (migration 0033)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- 1. A CHANGE COUNTER on the room (draw_rooms.seq, bumped by a trigger on every
--    update). Chess-type games, Monopoly and Mundass already have one and their
--    screens refuse an update older than the one they hold. Draw had none, so a
--    slow read that arrived after a newer live update put the phase, the drawer
--    and the countdown BACK to where they had been.
--
-- 2. draw_enter(room): a room LINK now works for a game that has already
--    started. The page could only join through the room code, which it could
--    only read while the room was still a lobby — so a friend opening the link
--    mid-game got "Room not found". Late joiners guess this game and draw in the
--    next one, exactly as joining by code already allowed.
--
-- 3. A room holds at most 16 players (the same as Mundass). There was no limit.
--
-- 4. A drawer who is not at the table is skipped. The turn order is fixed when
--    the game starts; someone who has since left (pressed Leave, or silent past
--    the 2-minute seat hold) used to be handed the pen anyway — 20 s of
--    "choosing" plus a blank round for everyone.
--
-- 5. "Everyone has guessed, end the round early" no longer waits for a player
--    who is seated but has gone quiet (their phone is in their pocket).
--
-- draw_advance() and draw_advance_internal() were two copies of the same 50
-- lines; the client-callable one now checks who is calling and defers to the
-- internal one, so the rules cannot drift apart.
--
-- In-flight safety: no signature changes; the counter is an extra column that
-- screens already open simply ignore; every rule change only removes a wait.
-- =====================================================================

set lock_timeout = '3s';

-- ---------- 1. change counter ----------
alter table public.draw_rooms add column if not exists seq bigint not null default 0;

create or replace function public.draw_bump_seq()
returns trigger
language plpgsql as $$
begin
  new.seq := coalesce(old.seq, 0) + 1;
  return new;
end $$;
revoke all on function public.draw_bump_seq() from public, anon, authenticated;

drop trigger if exists trg_draw_seq on public.draw_rooms;
create trigger trg_draw_seq
  before update on public.draw_rooms
  for each row execute function public.draw_bump_seq();

-- ---------- 2 + 3. joining ----------
create or replace function public.draw_join(p_code text)
returns public.draw_rooms
language plpgsql security definer set search_path = public as $$
declare r public.draw_rooms; uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into r from public.draw_rooms where code = upper(btrim(p_code)) for update;
  if not found then raise exception 'Room not found'; end if;
  if r.status = 'finished' then raise exception 'That game has already ended'; end if;
  if not exists (select 1 from public.draw_players where room_id = r.id and profile_id = uid)
     and (select count(*) from public.draw_players where room_id = r.id) >= 16 then
    raise exception 'Room is full';
  end if;
  -- Late joiners (status='playing') come in score 0; they guess this game but are
  -- not in turn_order, so they won't draw until the host hits "play again".
  insert into public.draw_players (room_id, profile_id, is_present, score)
  values (r.id, uid, true, 0)
  on conflict (room_id, profile_id) do update set is_present = true;
  return r;
end $$;

-- Join by the room's id (what a shared link carries). Never raises for the
-- ordinary outcomes: the page shows the reason in the player's language.
create or replace function public.draw_enter(p_room uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.draw_rooms; uid uuid := auth.uid(); member boolean;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into r from public.draw_rooms where id = p_room for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;

  member := exists (select 1 from public.draw_players where room_id = r.id and profile_id = uid);
  if member then
    update public.draw_players set is_present = true
     where room_id = r.id and profile_id = uid and not is_present;
    return jsonb_build_object('ok', true, 'joined', false, 'status', r.status);
  end if;

  if r.status = 'finished' then return jsonb_build_object('ok', false, 'reason', 'ended'); end if;
  if (select count(*) from public.draw_players where room_id = r.id) >= 16 then
    return jsonb_build_object('ok', false, 'reason', 'full');
  end if;

  insert into public.draw_players (room_id, profile_id, is_present, score)
  values (r.id, uid, true, 0);
  return jsonb_build_object('ok', true, 'joined', true, 'status', r.status);
end $$;
revoke all on function public.draw_enter(uuid) from public, anon;
grant execute on function public.draw_enter(uuid) to authenticated;

-- ---------- 4. moving the game on (one copy of the rules) ----------
create or replace function public.draw_advance_internal(p_room uuid)
returns public.draw_rooms
language plpgsql security definer set search_path = public as $$
declare
  r public.draw_rooms; w text; n int; idx int; cand uuid; found_drawer boolean := false;
  next_round int;
begin
  select * into r from public.draw_rooms where id = p_room for update;
  if not found then return null; end if;
  if r.status = 'finished' then return r; end if;

  if r.phase = 'choosing' then
    if now() < r.phase_ends_at then return r; end if;       -- drawer still has time
    -- drawer never chose: auto-pick the first option, skip straight to reveal
    select word_choices->>0 into w from public.draw_secrets where room_id = p_room;
    update public.draw_secrets set word = w where room_id = p_room;
    update public.draw_rooms
       set phase = 'reveal', reveal_word = w,
           phase_ends_at = now() + interval '6 seconds', updated_at = now()
     where id = p_room and phase = 'choosing' returning * into r;

  elsif r.phase = 'drawing' then
    if now() < r.phase_ends_at then return r; end if;
    select word into w from public.draw_secrets where room_id = p_room;
    update public.draw_rooms
       set phase = 'reveal', reveal_word = w,
           phase_ends_at = now() + interval '6 seconds', updated_at = now()
     where id = p_room and phase = 'drawing' returning * into r;

  elsif r.phase = 'reveal' then
    if now() < r.phase_ends_at then return r; end if;
    update public.draw_secrets set word = null, word_choices = null where room_id = p_room;
    n := jsonb_array_length(r.turn_order);

    -- The next drawer is the next person in the turn order who is still at the
    -- table. Look through the rest of this round, then through the rounds that
    -- remain; if nobody is left to draw, the game is over.
    idx := r.turn_index + 1;
    next_round := r.round;
    loop
      while idx < n loop
        cand := (r.turn_order->>idx)::uuid;
        if exists (select 1 from public.draw_players
                    where room_id = p_room and profile_id = cand and is_present) then
          found_drawer := true;
          exit;
        end if;
        idx := idx + 1;
      end loop;
      exit when found_drawer or next_round >= r.total_rounds;
      next_round := next_round + 1;
      idx := 0;
    end loop;

    if found_drawer then
      update public.draw_secrets set word_choices = public.draw_pick_words(r.lang, 3) where room_id = p_room;
      update public.draw_players set guessed_at = null, round_score = 0 where room_id = p_room;
      update public.draw_rooms
         set phase = 'choosing', drawer = cand, round = next_round, turn_index = idx,
             reveal_word = null, phase_ends_at = now() + interval '20 seconds', updated_at = now()
       where id = p_room returning * into r;
    else
      update public.draw_rooms
         set status = 'finished', phase = 'ended', drawer = null, reveal_word = null,
             phase_ends_at = null, updated_at = now()
       where id = p_room returning * into r;
    end if;
  end if;
  return r;
end $$;
revoke all on function public.draw_advance_internal(uuid) from public, anon, authenticated;

create or replace function public.draw_advance(p_room uuid)
returns public.draw_rooms
language plpgsql security definer set search_path = public as $$
declare r public.draw_rooms; uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into r from public.draw_rooms where id = p_room;
  if not found then raise exception 'Room not found'; end if;
  if r.status = 'finished' then return r; end if;
  if not public.draw_is_member(p_room) then raise exception 'You are not in this room'; end if;
  return public.draw_advance_internal(p_room);
end $$;

-- ---------- 5. guessing: the early finish ----------
create or replace function public.draw_guess(p_room uuid, p_text text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.draw_rooms; uid uuid := auth.uid(); me public.draw_players;
  w text; remaining numeric; frac numeric; pts int;
  connected interval := make_interval(secs => public.game_setting_int('connected_seconds', 45));
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  if p_text is null or length(p_text) > 80 then return jsonb_build_object('correct', false); end if;
  select * into r from public.draw_rooms where id = p_room for update;  -- lock serialises guesses
  if not found then raise exception 'Room not found'; end if;
  if r.phase <> 'drawing' then return jsonb_build_object('correct', false); end if;
  if now() >= r.phase_ends_at then return jsonb_build_object('correct', false); end if;  -- past buzzer
  if r.drawer = uid then raise exception 'The drawer cannot guess'; end if;
  select * into me from public.draw_players where room_id = p_room and profile_id = uid;
  if not found then raise exception 'You are not in this room'; end if;
  if me.guessed_at is not null then return jsonb_build_object('correct', false); end if;  -- no double credit
  select word into w from public.draw_secrets where room_id = p_room;
  if w is null then return jsonb_build_object('correct', false); end if;
  if public.draw_normalize(p_text, r.lang) <> public.draw_normalize(w, r.lang) then
    return jsonb_build_object('correct', false);
  end if;
  -- speed-based: 100 (slow) .. 250 (instant)
  remaining := greatest(0, extract(epoch from (r.phase_ends_at - now())));
  frac := case when r.round_seconds > 0 then remaining / r.round_seconds else 0 end;
  pts  := 100 + round(150 * frac);
  update public.draw_players
     set guessed_at = now(), round_score = round_score + pts, score = score + pts
   where room_id = p_room and profile_id = uid;
  -- drawer earns a slice for each correct guess (rewards a clear drawing)
  update public.draw_players
     set round_score = round_score + 30, score = score + 30
   where room_id = p_room and profile_id = r.drawer;
  -- Everyone who is actually THERE (besides the drawer) has guessed → end the
  -- round now by collapsing the deadline. "There" = seated and either checking
  -- in (within connected_seconds) or with no check-in record at all. A seated
  -- player who has gone quiet no longer holds the whole table to the full timer.
  if not exists (
    select 1 from public.draw_players dp
      left join public.room_presence rp
        on rp.system = 'draw' and rp.room_id = dp.room_id and rp.profile_id = dp.profile_id
     where dp.room_id = p_room and dp.profile_id <> r.drawer
       and dp.is_present and dp.guessed_at is null
       and (rp.last_seen is null or now() - rp.last_seen < connected)
  ) then
    update public.draw_rooms set phase_ends_at = now() where id = p_room;
  end if;
  return jsonb_build_object('correct', true);
end $$;

insert into private.schema_migrations (version, note)
values ('0033', 'draw: change counter, enter by link, 16 cap, skip absent drawer, early finish ignores quiet players')
on conflict (version) do nothing;
