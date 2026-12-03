-- =====================================================================
-- Jordan Stand Tall — robot test players  (migration 0027)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- WHY
--   Multiplayer bugs (stuck turns, players out of step, dropped actions) can
--   only be proven fixed with several signed-in players acting at once. The
--   owner chose to run automated "robot" players against THIS live project
--   rather than a separate practice copy. This migration makes that safe:
--   robots are real accounts flagged profiles.is_bot, and the DATABASE — not
--   the test scripts — guarantees they can never touch a human's game.
--
-- THE GUARANTEES (each enforced by a trigger, so no RPC can route around it)
--   1. A robot and a human can never be in the same two-player match.
--   2. A robot's two-player room is always private (never in "open rooms",
--      never picked by quick match).
--   3. A robot can only take a seat in a Draw / Monopoly / Mundass room hosted
--      by a robot, and a human only in one hosted by a human.
--   4. A robot and a human can never challenge each other.
--   5. Robots never appear on the leaderboard or in the live game counts.
--   6. One switch (private.game_config 'bots_enabled') stops every robot from
--      creating or joining anything.
--   bot_cleanup() (service role only) deletes what robots left behind, and only
--   rooms in which every participant is a robot.
--
-- is_bot can only be set by the service role / SQL: since 0024 clients have no
-- write access to profiles at all.
--
-- In-flight safety: for humans nothing changes — every guard is a no-op unless
-- a robot is involved, and no function signature changes.
-- =====================================================================

set lock_timeout = '3s';

alter table public.profiles add column if not exists is_bot boolean not null default false;
create index if not exists profiles_is_bot_idx on public.profiles (id) where is_bot;

-- ---------- settings (private: clients cannot read or write) ----------
create table if not exists private.game_config (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
revoke all on private.game_config from anon, authenticated;
insert into private.game_config (key, value) values ('bots_enabled', 'true'::jsonb)
on conflict (key) do nothing;

create or replace function public.is_bot(p_uid uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select p.is_bot from public.profiles p where p.id = p_uid), false)
$$;
revoke all on function public.is_bot(uuid) from public, anon, authenticated;

create or replace function public.bots_enabled()
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select c.value = 'true'::jsonb from private.game_config c where c.key = 'bots_enabled'), false)
$$;
revoke all on function public.bots_enabled() from public, anon, authenticated;

-- ---------- guard 1 + 2: two-player matches ----------
create or replace function public.guard_bot_match()
returns trigger
language plpgsql security definer set search_path = public as $$
declare p1_bot boolean := public.is_bot(new.player1);
begin
  if p1_bot then
    if not public.bots_enabled() then raise exception 'Robot players are switched off'; end if;
    new.is_private := true;                       -- never listed, never quick-matched
  end if;
  if new.player2 is not null then
    if public.is_bot(new.player2) is distinct from p1_bot then
      raise exception 'Room not available';        -- same words a full/closed room gives
    end if;
    if p1_bot and not public.bots_enabled() then raise exception 'Robot players are switched off'; end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_guard_bot_match on public.matches;
create trigger trg_guard_bot_match
  before insert or update of player1, player2, is_private on public.matches
  for each row execute function public.guard_bot_match();

-- ---------- guard 3: seats in Draw / Monopoly / Mundass rooms ----------
-- tg_argv[0] is the rooms table the seat belongs to.
create or replace function public.guard_bot_seat()
returns trigger
language plpgsql security definer set search_path = public as $$
declare host_id uuid; joiner_bot boolean := public.is_bot(new.profile_id);
begin
  if joiner_bot and not public.bots_enabled() then
    raise exception 'Robot players are switched off';
  end if;
  execute format('select host from public.%I where id = $1', tg_argv[0]) into host_id using new.room_id;
  if host_id is not null and public.is_bot(host_id) is distinct from joiner_bot then
    raise exception 'Room not found';
  end if;
  return new;
end $$;

drop trigger if exists trg_guard_bot_seat on public.draw_players;
create trigger trg_guard_bot_seat before insert on public.draw_players
  for each row execute function public.guard_bot_seat('draw_rooms');

drop trigger if exists trg_guard_bot_seat on public.monopoly_players;
create trigger trg_guard_bot_seat before insert on public.monopoly_players
  for each row execute function public.guard_bot_seat('monopoly_rooms');

drop trigger if exists trg_guard_bot_seat on public.mundass_players;
create trigger trg_guard_bot_seat before insert on public.mundass_players
  for each row execute function public.guard_bot_seat('mundass_rooms');

-- ---------- guard 4: challenges ----------
create or replace function public.guard_bot_challenge()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.is_bot(new.from_id) is distinct from public.is_bot(new.to_id) then
    raise exception 'Player not available';
  end if;
  return new;
end $$;

drop trigger if exists trg_guard_bot_challenge on public.challenges;
create trigger trg_guard_bot_challenge before insert on public.challenges
  for each row execute function public.guard_bot_challenge();

-- ---------- guard 5: leaderboard + live counts ----------
create or replace view public.leaderboard as
  select
    gs.game_type,
    p.id as profile_id,
    p.username,
    p.global_name,
    p.avatar_url,
    gs.rating, gs.wins, gs.losses, gs.draws, gs.games_played,
    rank() over (partition by gs.game_type order by gs.rating desc, gs.wins desc) as rank
  from public.game_stats gs
  join public.profiles p on p.id = gs.profile_id
  where gs.games_played > 0
    and not p.is_bot;

create or replace function public.live_game_counts()
returns table (game_type public.game_type, active bigint)
language sql stable security definer set search_path = public as $$
  select m.game_type, count(*)::bigint as active
  from public.matches m
  where m.status = 'active'
    and not public.is_bot(m.player1)
  group by m.game_type;
$$;

-- ---------- robots are exempt from the room-creation limits ----------
-- (a drill opens many rooms quickly; the limits exist to stop humans piling up
-- abandoned rooms, and bot_cleanup() removes robot rooms anyway)
create or replace function public.assert_can_create_room(p_uid uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare open_count int; recent_count int; retry_secs int;
begin
  if p_uid is null then raise exception 'Not authenticated'; end if;

  if public.is_bot(p_uid) then
    if not public.bots_enabled() then raise exception 'Robot players are switched off'; end if;
    return;
  end if;

  select
      (select count(*) from public.matches
         where player1 = p_uid and status in ('waiting','active')
           and now() - last_activity_at < interval '30 minutes')
    + (select count(*) from public.draw_rooms
         where host = p_uid and status <> 'finished'
           and now() - last_activity_at < interval '30 minutes')
    + (select count(*) from public.monopoly_rooms
         where host = p_uid and status <> 'finished'
           and now() - last_activity_at < interval '30 minutes')
    + (select count(*) from public.mundass_rooms
         where host = p_uid and status <> 'finished'
           and now() - last_activity_at < interval '30 minutes')
  into open_count;
  if open_count >= 5 then
    raise exception 'cap:%', open_count;
  end if;

  select count(*) into recent_count
    from public.room_events
   where actor = p_uid and event_type = 'create' and created_at > now() - interval '1 minute';
  if recent_count >= 5 then
    select greatest(1, ceil(60 - extract(epoch from (now() - min(created_at)))))::int
      into retry_secs
      from public.room_events
     where actor = p_uid and event_type = 'create' and created_at > now() - interval '1 minute';
    raise exception 'cooldown:%', retry_secs;
  end if;
end $$;

-- ---------- clean up after a robot run (service role only) ----------
-- Deletes only rooms where EVERY participant is a robot. The guards above mean
-- no other kind of robot room can exist; the extra condition is belt and braces.
create or replace function public.bot_cleanup()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare n_matches int; n_draw int; n_mono int; n_mund int; n_notes int;
begin
  -- challenges first: they point at matches (ON DELETE SET NULL) and at profiles
  delete from public.challenges c
   where public.is_bot(c.from_id) and public.is_bot(c.to_id);

  with gone as (
    delete from public.matches m
     where public.is_bot(m.player1)
       and (m.player2 is null or public.is_bot(m.player2))
    returning 1)
  select count(*) into n_matches from gone;

  with gone as (
    delete from public.draw_rooms r
     where public.is_bot(r.host)
       and not exists (select 1 from public.draw_players dp
                        where dp.room_id = r.id and not public.is_bot(dp.profile_id))
    returning 1)
  select count(*) into n_draw from gone;

  with gone as (
    delete from public.monopoly_rooms r
     where public.is_bot(r.host)
       and not exists (select 1 from public.monopoly_players mp
                        where mp.room_id = r.id and not public.is_bot(mp.profile_id))
    returning 1)
  select count(*) into n_mono from gone;

  with gone as (
    delete from public.mundass_rooms r
     where public.is_bot(r.host)
       and not exists (select 1 from public.mundass_players mp
                        where mp.room_id = r.id and not public.is_bot(mp.profile_id))
    returning 1)
  select count(*) into n_mund from gone;

  with gone as (
    delete from public.notifications n where public.is_bot(n.user_id) returning 1)
  select count(*) into n_notes from gone;

  delete from public.room_presence rp where public.is_bot(rp.profile_id);

  update public.game_stats gs
     set rating = 1000, wins = 0, losses = 0, draws = 0, updated_at = now()
   where public.is_bot(gs.profile_id)
     and (gs.rating <> 1000 or gs.wins <> 0 or gs.losses <> 0 or gs.draws <> 0);

  return jsonb_build_object('matches', n_matches, 'draw', n_draw, 'monopoly', n_mono,
                            'mundass', n_mund, 'notifications', n_notes);
end $$;

revoke all on function public.bot_cleanup() from public, anon, authenticated;
grant execute on function public.bot_cleanup() to service_role;

insert into private.schema_migrations (version, note)
values ('0027', 'robot test players: is_bot + isolation guards + cleanup')
on conflict (version) do nothing;
