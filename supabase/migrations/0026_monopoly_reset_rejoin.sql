-- =====================================================================
-- Jordan Stand Tall — Monopoly: "Play again" and rejoin-by-code  (migration 0026)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- BUG 1 — "Play again" left everyone on the finished screen.
--   monopoly_reset() set seq = 0. Every client refuses a room row whose seq is
--   LOWER than the one it already holds (that guard is what stops the board
--   snapping backward), so after a game that reached seq 95 the reset row — and
--   every row of the new game until its seq passed 95 — was silently dropped,
--   including by the host who pressed the button. Only a page reload recovered.
--   Fix: the counter keeps counting. seq = seq + 1 (mundass_reset already does this).
--
-- BUG 2 — a player could not get back into a started game by its room code.
--   monopoly_join() rejected on status BEFORE checking membership, so a member
--   who closed the tab and typed the code again got "That game has already
--   started". Fix: an existing member is always let back in (and marked present);
--   only a NON-member is refused once the game has started.
--
-- In-flight safety: reset only ever touches a room the host is restarting, and
-- the join change only turns a refusal into a success for existing members.
-- Signatures are unchanged, so bundles already open in tabs keep working.
-- =====================================================================

set lock_timeout = '3s';

create or replace function public.monopoly_reset(p_room uuid)
returns public.monopoly_rooms
language plpgsql security definer set search_path = public as $$
declare r public.monopoly_rooms; uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into r from public.monopoly_rooms where id = p_room for update;
  if not found then raise exception 'Room not found'; end if;
  if r.host <> uid then raise exception 'Only the host can restart'; end if;

  delete from public.monopoly_properties where room_id = p_room;
  update public.monopoly_secrets
     set chance = '[]'::jsonb, chest = '[]'::jsonb, chance_pos = 0, chest_pos = 0
   where room_id = p_room;
  update public.monopoly_players
     set position = 0, cash = r.start_cash, in_jail = false, jail_turns = 0,
         goojf_cards = 0, bankrupt = false
   where room_id = p_room;
  update public.monopoly_rooms
     set status = 'lobby', phase = 'waiting', current_seat = 0, turn_order = '[]'::jsonb,
         dice = null, doubles_count = 0, last_card = null, phase_ends_at = null,
         seq = seq + 1,   -- never rewind: clients drop any row with a lower seq
         pending_purchase = null, pending_auction = null, pending_trade = null,
         pending_debt = null, winner = null, log = '[]'::jsonb, updated_at = now()
   where id = p_room returning * into r;
  return r;
end $$;

create or replace function public.monopoly_join(p_code text)
returns public.monopoly_rooms
language plpgsql security definer set search_path = public as $$
declare r public.monopoly_rooms; uid uuid := auth.uid(); n int; v_token text;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into r from public.monopoly_rooms where code = upper(btrim(p_code)) for update;
  if not found then raise exception 'Room not found'; end if;

  -- Already a member → always welcome back, whatever the game's status.
  if exists (select 1 from public.monopoly_players where room_id = r.id and profile_id = uid) then
    update public.monopoly_players set is_present = true where room_id = r.id and profile_id = uid;
    return r;
  end if;

  if r.status <> 'lobby' then raise exception 'That game has already started'; end if;

  select count(*) into n from public.monopoly_players where room_id = r.id and is_present;
  if n >= r.max_players then raise exception 'Room is full'; end if;

  -- assign the first free token
  select tk into v_token
  from unnest(array['car','ship','thimble','dog','hat','boot','iron','wheelbarrow']) tk
  where tk not in (select token from public.monopoly_players where room_id = r.id)
  limit 1;

  insert into public.monopoly_players (room_id, profile_id, seat, token, cash, is_present)
  values (r.id, uid, n, coalesce(v_token, 'car'), r.start_cash, true);
  return r;
end $$;

insert into private.schema_migrations (version, note)
values ('0026', 'monopoly: reset keeps seq counting; members can rejoin by code')
on conflict (version) do nothing;
