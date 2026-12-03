-- =====================================================================
-- Jordan Stand Tall — the two-minute seat hold  (migration 0031)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- BEFORE
--   A player's browser checks in every 20 s, but only while the tab is on
--   screen. Flip to the Discord app (which is what a Discord community does all
--   night) and the check-ins stop. Then:
--     * Draw / Monopoly / Mundass: after 45 s of silence the player was marked
--       absent — and NOTHING ever marked them present again. They looked "in"
--       but were left out of the next deal, never got a turn to draw, and could
--       not be targeted in Mundass.
--     * Two-player games: the opponent could claim the win 30 s after your last
--       check-in, even with most of your move clock left.
--
-- AFTER (owner's decision: a quiet player keeps their seat for 2 minutes)
--   "Connected" and "seated" are now two different things.
--     * connected = checked in within the last 45 s. Used for "is the other
--       player actually there right now".
--     * seated (is_present) = still holds a seat. Lost only by pressing Leave,
--       or after seat_hold_seconds (120) of silence. Any check-in from someone
--       who is a member of the room gives the seat straight back.
--   Two-player claim rule:
--     * opponent connected but slow  → claim when their move clock runs out
--     * opponent gone quiet          → claim when BOTH the move clock has run
--       out AND they have been silent for the full seat hold
--   A lobby whose host goes silent past the hold is handed to the next player,
--   so a host's dead phone no longer leaves a lobby nobody can start.
--
-- Also restores two rules that 0015 dropped by accident when it rewrote
-- claim_timeout: checkers' 2-minute move clock (it had fallen back to 60 s) and
-- the trivia fairness rule (you may only claim if YOU answered the current
-- question and your opponent did not).
--
-- monopoly_commit no longer writes is_present: the engine was writing back the
-- value it had READ, racing with — and undoing — a leave, a reap or a restore.
--
-- In-flight safety: every change here is more lenient than before. Signatures
-- are unchanged; room_heartbeat() (called by bundles already open in tabs) now
-- simply does what room_beat() does, so old tabs get the restore too.
-- =====================================================================

set lock_timeout = '3s';

-- ---------- settings ----------
insert into private.game_config (key, value) values
  ('seat_hold_seconds', '120'::jsonb),
  ('connected_seconds', '45'::jsonb)
on conflict (key) do nothing;

create or replace function public.game_setting_int(p_key text, p_default int)
returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select (c.value #>> '{}')::int from private.game_config c where c.key = p_key),
    p_default)
$$;
revoke all on function public.game_setting_int(text, int) from public, anon, authenticated;

-- ---------- the check-in ----------
create or replace function public.room_beat(p_system text, p_room uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid      uuid := auth.uid();
  ok       boolean := false;
  restored int := 0;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  if p_system not in ('match','draw','monopoly','mundass') then
    return jsonb_build_object('ok', false, 'server_now', clock_timestamp());
  end if;

  if p_system = 'draw' then
    ok := public.draw_is_member(p_room);
  elsif p_system = 'monopoly' then
    ok := public.monopoly_is_member(p_room);
  elsif p_system = 'mundass' then
    ok := public.mundass_is_member(p_room);
  else
    ok := exists (select 1 from public.matches m
                   where m.id = p_room and (m.player1 = uid or m.player2 = uid));
  end if;
  if not ok then
    return jsonb_build_object('ok', false, 'server_now', clock_timestamp());
  end if;

  insert into public.room_presence (system, room_id, profile_id, last_seen)
  values (p_system, p_room, uid, now())
  on conflict (system, room_id, profile_id) do update set last_seen = now();

  -- A member who checks in holds a seat. This is the piece that was missing:
  -- nothing used to turn is_present back on after it had been turned off.
  if p_system = 'draw' then
    update public.draw_players set is_present = true
     where room_id = p_room and profile_id = uid and not is_present;
    get diagnostics restored = row_count;
  elsif p_system = 'monopoly' then
    update public.monopoly_players set is_present = true
     where room_id = p_room and profile_id = uid and not is_present;
    get diagnostics restored = row_count;
  elsif p_system = 'mundass' then
    update public.mundass_players set is_present = true
     where room_id = p_room and profile_id = uid and not is_present;
    get diagnostics restored = row_count;
  end if;

  return jsonb_build_object(
    'ok', true,
    'restored', restored > 0,
    'server_now', clock_timestamp(),
    'seat_hold_seconds', public.game_setting_int('seat_hold_seconds', 120));
end $$;
revoke all on function public.room_beat(text, uuid) from public, anon;
grant execute on function public.room_beat(text, uuid) to authenticated;

-- Same name and signature that open tabs already call; now it restores too.
create or replace function public.room_heartbeat(p_system text, p_room uuid)
returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.room_beat(p_system, p_room);
end $$;

-- ---------- releasing seats that have gone silent ----------
create or replace function public.reap_ghost_presence()
returns integer
language plpgsql security definer set search_path = public as $$
declare
  hold interval := make_interval(secs => public.game_setting_int('seat_hold_seconds', 120));
  n int := 0; m int := 0; o int := 0;
begin
  update public.draw_players dp set is_present = false
    from public.room_presence rp
   where rp.system = 'draw' and rp.room_id = dp.room_id and rp.profile_id = dp.profile_id
     and dp.is_present and now() - rp.last_seen > hold;
  get diagnostics n = row_count;

  update public.monopoly_players mp set is_present = false
    from public.room_presence rp
   where rp.system = 'monopoly' and rp.room_id = mp.room_id and rp.profile_id = mp.profile_id
     and mp.is_present and now() - rp.last_seen > hold;
  get diagnostics m = row_count;

  update public.mundass_players up set is_present = false
    from public.room_presence rp
   where rp.system = 'mundass' and rp.room_id = up.room_id and rp.profile_id = up.profile_id
     and up.is_present and now() - rp.last_seen > hold;
  get diagnostics o = row_count;

  -- Host handover. *_leave already hands a lobby on when the host presses Leave;
  -- a host who simply went silent (dead phone) used to leave a lobby that nobody
  -- could start. Hand it to the earliest-joined player still seated.
  update public.draw_rooms r
     set host = (select dp.profile_id from public.draw_players dp
                  where dp.room_id = r.id and dp.is_present
                  order by dp.joined_at asc limit 1),
         updated_at = now()
   where r.status = 'lobby'
     and not exists (select 1 from public.draw_players h
                      where h.room_id = r.id and h.profile_id = r.host and h.is_present)
     and exists (select 1 from public.draw_players dp where dp.room_id = r.id and dp.is_present);

  update public.monopoly_rooms r
     set host = (select mp.profile_id from public.monopoly_players mp
                  where mp.room_id = r.id and mp.is_present
                  order by mp.joined_at asc limit 1),
         updated_at = now()
   where r.status = 'lobby'
     and not exists (select 1 from public.monopoly_players h
                      where h.room_id = r.id and h.profile_id = r.host and h.is_present)
     and exists (select 1 from public.monopoly_players mp where mp.room_id = r.id and mp.is_present);

  update public.mundass_rooms r
     set host = (select up.profile_id from public.mundass_players up
                  where up.room_id = r.id and up.is_present
                  order by up.joined_at asc limit 1),
         updated_at = now()
   where r.status = 'lobby'
     and not exists (select 1 from public.mundass_players h
                      where h.room_id = r.id and h.profile_id = r.host and h.is_present)
     and exists (select 1 from public.mundass_players up where up.room_id = r.id and up.is_present);

  delete from public.room_presence where last_seen < now() - interval '6 hours';

  return n + m + o;
end $$;
revoke all on function public.reap_ghost_presence() from public, anon, authenticated;

-- Seats are released on the 5-second timer, so "2 minutes" means 2 minutes
-- (inside the once-a-minute sweep it would have been anywhere from 2 to 3).
create or replace function public.pump_all_deadlines()
returns integer
language plpgsql security definer set search_path = public as $$
begin
  begin
    perform public.reap_ghost_presence();
  exception when others then
    null;  -- never let seat-keeping stop the game timers
  end;
  return coalesce(public.pump_draw_deadlines(interval '2 seconds'), 0)
       + coalesce(public.pump_monopoly_deadlines(interval '2 seconds'), 0);
end $$;
revoke all on function public.pump_all_deadlines() from public, anon, authenticated;

-- ---------- two-player games: when may the win be claimed? ----------
create or replace function public.match_move_clock(p_game public.game_type)
returns interval
language sql immutable as $$
  select case p_game
    when 'chess'    then interval '180 seconds'
    when 'checkers' then interval '120 seconds'
    else interval '60 seconds' end
$$;
revoke all on function public.match_move_clock(public.game_type) from public, anon, authenticated;

-- The moment a timeout may be claimed, given when the opponent last checked in.
create or replace function public.match_claim_at(
  p_game public.game_type, p_last_move timestamptz, p_opp_seen timestamptz)
returns timestamptz
language plpgsql stable security definer set search_path = public as $$
declare
  clock     interval := public.match_move_clock(p_game);
  connected interval := make_interval(secs => public.game_setting_int('connected_seconds', 45));
  hold      interval := make_interval(secs => public.game_setting_int('seat_hold_seconds', 120));
begin
  if p_opp_seen is null then
    return p_last_move + clock;                               -- never checked in: plain clock
  elsif now() - p_opp_seen < connected then
    return p_last_move + clock;                               -- there, just slow
  else
    return greatest(p_last_move + clock, p_opp_seen + hold);  -- gone quiet: their seat is held
  end if;
end $$;
revoke all on function public.match_claim_at(public.game_type, timestamptz, timestamptz) from public, anon, authenticated;

create or replace function public.claim_timeout(p_match_id uuid)
returns public.matches
language plpgsql security definer set search_path = public as $$
declare
  m public.matches; uid uuid := auth.uid();
  opp uuid; opp_seen timestamptz;
  round int; answered jsonb; round_ans jsonb;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into m from public.matches where id = p_match_id for update;
  if not found then raise exception 'Match not found'; end if;
  if uid <> m.player1 and uid <> m.player2 then raise exception 'Not your match'; end if;
  if m.status <> 'active' then return m; end if;
  if m.player2 is null then raise exception 'No opponent to time out'; end if;

  opp := case when uid = m.player1 then m.player2 else m.player1 end;

  if m.game_type = 'trivia' then
    -- You may only claim if you answered the current question and they did not.
    round := (m.board_state->>'round')::int;
    answered := coalesce(m.board_state->'answered', '{}'::jsonb);
    round_ans := coalesce(answered->round::text, '{}'::jsonb);
    if not (round_ans ? uid::text) then
      raise exception 'Answer the current question before claiming a timeout';
    end if;
    if round_ans ? opp::text then
      raise exception 'Your opponent has answered — no timeout to claim';
    end if;
  elsif m.current_turn = uid then
    raise exception 'It is your move — you cannot claim a timeout';
  end if;

  select rp.last_seen into opp_seen
    from public.room_presence rp
   where rp.system = 'match' and rp.room_id = m.id and rp.profile_id = opp;

  if now() < public.match_claim_at(m.game_type, m.last_move_at, opp_seen) then
    raise exception 'Too soon to claim a timeout';
  end if;

  if uid = m.player1 then m.winner := m.player1; m.result := 'p1';
  else m.winner := m.player2; m.result := 'p2'; end if;
  update public.matches set status='finished', winner=m.winner, result=m.result, finished_at=now()
   where id=m.id returning * into m;
  return m;
end $$;

create or replace function public.match_grace_status(p_match uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  m public.matches; uid uuid := auth.uid(); opp uuid; opp_seen timestamptz;
  claim_at timestamptz; present boolean; my_claim boolean;
  round int; round_ans jsonb;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into m from public.matches where id = p_match;
  if not found then raise exception 'Match not found'; end if;
  if uid <> m.player1 and uid <> m.player2 then raise exception 'Not your match'; end if;

  opp := case when uid = m.player1 then m.player2 else m.player1 end;
  select rp.last_seen into opp_seen
    from public.room_presence rp
   where rp.system = 'match' and rp.room_id = m.id and rp.profile_id = opp;

  present := (opp_seen is not null
              and now() - opp_seen < make_interval(secs => public.game_setting_int('connected_seconds', 45)));
  claim_at := public.match_claim_at(m.game_type, m.last_move_at, opp_seen);

  -- is it even mine to claim? (mirrors claim_timeout)
  if m.game_type = 'trivia' then
    round := (m.board_state->>'round')::int;
    round_ans := coalesce(coalesce(m.board_state->'answered', '{}'::jsonb)->round::text, '{}'::jsonb);
    my_claim := (round_ans ? uid::text) and not (round_ans ? opp::text);
  else
    my_claim := m.current_turn is distinct from uid;
  end if;

  return jsonb_build_object(
    'status',        m.status,
    'opp_present',   present,
    'opp_last_seen', opp_seen,
    'claim_at',      claim_at,
    'ready',         (m.status = 'active') and m.player2 is not null and coalesce(my_claim, false) and now() >= claim_at,
    'server_now',    now(),
    'seat_hold_seconds', public.game_setting_int('seat_hold_seconds', 120)
  );
end $$;

-- ---------- Monopoly: a commit must not overwrite who is seated ----------
create or replace function public.monopoly_commit(p_room uuid, p_expected_seq integer, p_patch jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.monopoly_rooms;
begin
  select * into r from public.monopoly_rooms where id = p_room for update;
  if not found then raise exception 'Room not found'; end if;
  if r.seq <> p_expected_seq then
    return public.monopoly_snapshot(p_room, false) || jsonb_build_object('conflict', true);
  end if;

  -- ---- room: only the dynamic game-state columns are writable here ----
  if p_patch ? 'room' then
    update public.monopoly_rooms m set
      status           = x.status,
      phase            = x.phase,
      current_seat     = x.current_seat,
      turn_order       = x.turn_order,
      dice             = x.dice,
      doubles_count    = x.doubles_count,
      last_card        = x.last_card,
      phase_ends_at    = x.phase_ends_at,
      bank_houses      = x.bank_houses,
      bank_hotels      = x.bank_hotels,
      pending_purchase = x.pending_purchase,
      pending_auction  = x.pending_auction,
      pending_trade    = x.pending_trade,
      pending_debt     = x.pending_debt,
      winner           = x.winner,
      log              = x.log,
      seq              = p_expected_seq + 1,
      updated_at       = now()
    from jsonb_populate_record(null::public.monopoly_rooms, p_patch->'room') x
    where m.id = p_room;
  else
    update public.monopoly_rooms set seq = p_expected_seq + 1, updated_at = now() where id = p_room;
  end if;

  -- ---- players (upsert only the rows that actually CHANGED) ----
  -- is_present is deliberately NOT updated here. The engine sends back the value
  -- it READ at the start of the action; writing it would undo a leave, a seat
  -- release or a seat restore that happened while the action was being worked
  -- out. Who is seated is owned by room_beat / *_leave / reap_ghost_presence.
  insert into public.monopoly_players
    (room_id, profile_id, seat, token, position, cash, in_jail, jail_turns, goojf_cards, bankrupt, is_present)
  select p_room, x.profile_id, x.seat, x.token, x.position, x.cash, x.in_jail,
         x.jail_turns, x.goojf_cards, x.bankrupt, coalesce(x.is_present, true)
  from jsonb_to_recordset(coalesce(p_patch->'players', '[]'::jsonb)) as x(
    profile_id uuid, seat int, token text, position int, cash int,
    in_jail boolean, jail_turns int, goojf_cards int, bankrupt boolean, is_present boolean)
  on conflict (room_id, profile_id) do update set
    seat = excluded.seat, token = excluded.token, position = excluded.position,
    cash = excluded.cash, in_jail = excluded.in_jail, jail_turns = excluded.jail_turns,
    goojf_cards = excluded.goojf_cards, bankrupt = excluded.bankrupt
  where (monopoly_players.seat, monopoly_players.token, monopoly_players.position,
         monopoly_players.cash, monopoly_players.in_jail, monopoly_players.jail_turns,
         monopoly_players.goojf_cards, monopoly_players.bankrupt)
        is distinct from
        (excluded.seat, excluded.token, excluded.position, excluded.cash, excluded.in_jail,
         excluded.jail_turns, excluded.goojf_cards, excluded.bankrupt);

  -- ---- properties (upsert only the rows that actually CHANGED) ----
  insert into public.monopoly_properties (room_id, tile_index, owner, houses, mortgaged)
  select p_room, x.tile_index, x.owner, x.houses, x.mortgaged
  from jsonb_to_recordset(coalesce(p_patch->'properties', '[]'::jsonb)) as x(
    tile_index int, owner uuid, houses int, mortgaged boolean)
  on conflict (room_id, tile_index) do update set
    owner = excluded.owner, houses = excluded.houses, mortgaged = excluded.mortgaged
  where (monopoly_properties.owner, monopoly_properties.houses, monopoly_properties.mortgaged)
        is distinct from
        (excluded.owner, excluded.houses, excluded.mortgaged);

  -- ---- secrets (deck order; never leaves the server) ----
  if p_patch ? 'secrets' then
    update public.monopoly_secrets set
      chance     = coalesce(p_patch->'secrets'->'chance', chance),
      chest      = coalesce(p_patch->'secrets'->'chest', chest),
      chance_pos = coalesce((p_patch->'secrets'->>'chance_pos')::int, chance_pos),
      chest_pos  = coalesce((p_patch->'secrets'->>'chest_pos')::int, chest_pos)
    where room_id = p_room;
  end if;

  return public.monopoly_snapshot(p_room, false);
end $$;
revoke all on function public.monopoly_commit(uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.monopoly_commit(uuid, integer, jsonb) to service_role;

insert into private.schema_migrations (version, note)
values ('0031', 'two-minute seat hold; connected vs seated; claim rule; host handover')
on conflict (version) do nothing;
