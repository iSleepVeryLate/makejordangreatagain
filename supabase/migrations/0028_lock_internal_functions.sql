-- =====================================================================
-- Jordan Stand Tall — lock the internal functions  (migration 0028)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- THE HOLE
--   Earlier migrations protected engine-only functions with
--       revoke all on function … from public;
--       grant execute on function … to service_role;
--   On Supabase that is not enough. The platform's DEFAULT PRIVILEGES give
--   every new function in schema public an explicit EXECUTE grant to the
--   `anon` and `authenticated` roles, and revoking from PUBLIC does not remove
--   those. So every "service role only" function was in fact callable by any
--   signed-in member AND by any signed-out visitor holding the site's public
--   key (which is in every page). Verified on production before this migration:
--     * mundass_load(room)  → the full game state including every player's
--       secret role (who the mundass is)
--     * monopoly_load(room) → the shuffled Chance / Community Chest decks
--     * monopoly_commit / mundass_commit → write arbitrary game state
--       (money, positions, who is alive) into any room
--     * draw_advance_internal → skip any Draw & Guess turn
--     * sweep_all_rooms, reap_ghost_presence, log_room_event → run the
--       housekeeping jobs, forge audit-log entries
--     * room_admin_stats() → its admin check passes when there is no user at
--       all, so a signed-out visitor could read the admin statistics
--
-- THE FIX
--   1. INTERNAL functions: no client role may execute them. Only the service
--      role (the Edge Function engines) and the database owner (cron jobs,
--      and SECURITY DEFINER functions, which run as the owner and are
--      unaffected) can.
--   2. MEMBER functions (everything a signed-in player's browser calls): the
--      signed-out `anon` role loses EXECUTE; `authenticated` keeps it.
--   3. Fail closed from now on: functions created in schema public no longer
--      get an automatic grant to anon / authenticated / PUBLIC. A migration
--      must grant what it means to expose (they all already do).
--
-- NOT TOUCHED: *_is_member() (row-level-security policies call them as the
-- querying user), trigger functions (never callable directly), and the three
-- deliberately public functions: log_client_event, schema_version, and the pure
-- helpers.
--
-- In-flight safety: nothing a legitimate browser or Edge Function does is
-- removed — see the robot "every button still answers" drill.
-- =====================================================================

set lock_timeout = '3s';

do $$
declare
  r record;
  internal_fns constant text[] := array[
    -- game engines (Edge Functions call these with the service role)
    'monopoly_load', 'monopoly_commit', 'monopoly_snapshot',
    'mundass_load',  'mundass_commit',  'mundass_snapshot',
    -- Draw & Guess internals
    'draw_advance_internal', 'draw_pick_words',
    -- housekeeping (cron, or called from inside other functions)
    'pump_draw_deadlines', 'pump_monopoly_deadlines', 'pump_all_deadlines',
    'reap_ghost_presence', 'sweep_all_rooms', 'sweep_matches', 'sweep_draw_rooms',
    'sweep_monopoly_rooms', 'sweep_mundass_rooms',
    'log_room_event', 'assert_can_create_room',
    'is_bot', 'bots_enabled', 'bot_cleanup'
  ];
  member_fns constant text[] := array[
    -- two-player games
    'create_room', 'join_open_room', 'join_by_id', 'make_move', 'trivia_answer',
    'resign', 'claim_timeout', 'match_grace_status', 'room_heartbeat', 'live_game_counts',
    -- challenges + notifications
    'create_challenge', 'respond_challenge', 'cancel_challenge', 'mark_notifications_read',
    'save_push_subscription', 'delete_push_subscription',
    -- Draw & Guess
    'draw_create_room', 'draw_join', 'draw_leave', 'draw_start', 'draw_choose_word',
    'draw_guess', 'draw_advance', 'draw_reset', 'draw_drawer_view',
    -- Monopoly lobby
    'monopoly_create_room', 'monopoly_join', 'monopoly_leave', 'monopoly_reset', 'monopoly_set_token',
    -- Mundass lobby
    'mundass_create_room', 'mundass_join', 'mundass_leave', 'mundass_reset', 'mundass_me',
    -- profile + admin (each re-checks who is calling)
    'sync_my_profile', 'admin_force_close', 'room_admin_stats', 'client_event_summary'
  ];
begin
  -- 1. internal: service role + owner only
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f' and p.proname = any (internal_fns)
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
    execute format('grant execute on function %s to service_role', r.sig);
  end loop;

  -- 2. member: signed-in only
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f' and p.proname = any (member_fns)
  loop
    execute format('revoke all on function %s from public, anon', r.sig);
    execute format('grant execute on function %s to authenticated', r.sig);
  end loop;
end $$;

-- room_admin_stats(): its guard was "if there IS a user and they are not an
-- admin → forbidden", which lets a call with NO user through. Step 2 removes
-- the anon grant; this makes the function itself refuse too. The service role
-- (no user, used for ops) is still allowed.
do $$
declare def text;
begin
  select pg_get_functiondef('public.room_admin_stats()'::regprocedure) into def;
  if def is not null and position('uid is not null and not exists' in def) > 0 then
    def := replace(def,
      'if uid is not null and not exists',
      'if coalesce(auth.role(), '''') <> ''service_role'' and not exists');
    execute def;
  end if;
exception when undefined_function then
  null;  -- not installed in this environment
end $$;

-- 3. fail closed for functions created from now on
alter default privileges for role postgres in schema public
  revoke execute on functions from anon, authenticated;
alter default privileges for role postgres
  revoke execute on functions from public;

insert into private.schema_migrations (version, note)
values ('0028', 'lock internal functions; member functions signed-in only; fail-closed defaults')
on conflict (version) do nothing;
