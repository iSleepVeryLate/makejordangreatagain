-- =====================================================================
-- Jordan Stand Tall — Monopoly: players who have left  (migration 0034)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- The Monopoly engine (monopoly-action, redeployed with this) now
--   * passes the turn over a player whose seat has lapsed, and keeps them off
--     the auction clock — each of their turns used to burn a full roll + buy +
--     end timer with the whole table waiting;
--   * resigns for a player who has been gone longer than a limit, returning
--     their estate to the bank (or to their creditor if they owe a debt).
--     Without this a player who never comes back holds their properties for the
--     rest of the game and it can never be won.
--
-- "Gone" is decided in the database, not by any browser: is_present says the
-- seat has lapsed (migration 0031), and this migration tells the engine HOW LONG
-- each such player has been silent, by adding two fields to what monopoly_load
-- hands it:
--     away        { "<player id>": seconds since their last check-in }  (unseated players only)
--     away_limit  seconds before the engine resigns for them (default 600)
-- monopoly_commit writes named columns only, so the extra fields are never saved.
--
-- In-flight safety: the previous engine build ignores the two extra fields.
-- =====================================================================

set lock_timeout = '3s';

insert into private.game_config (key, value) values ('monopoly_away_resign_seconds', '600'::jsonb)
on conflict (key) do nothing;

create or replace function public.monopoly_load(p_room uuid)
returns jsonb
language sql stable security definer set search_path = public as $$
  select public.monopoly_snapshot(p_room, true)
      || jsonb_build_object(
           'away', coalesce((
             select jsonb_object_agg(mp.profile_id::text,
                                     floor(extract(epoch from (now() - rp.last_seen)))::int)
               from public.monopoly_players mp
               join public.room_presence rp
                 on rp.system = 'monopoly' and rp.room_id = mp.room_id and rp.profile_id = mp.profile_id
              where mp.room_id = p_room and not mp.is_present), '{}'::jsonb),
           'away_limit', public.game_setting_int('monopoly_away_resign_seconds', 600))
$$;
revoke all on function public.monopoly_load(uuid) from public, anon, authenticated;
grant execute on function public.monopoly_load(uuid) to service_role;

insert into private.schema_migrations (version, note)
values ('0034', 'monopoly: engine told how long unseated players have been away')
on conflict (version) do nothing;
