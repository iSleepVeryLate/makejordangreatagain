-- =====================================================================
-- Jordan Stand Tall — the server keeps Mundass moving  (migration 0032)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- BEFORE
--   Mundass was the one game with no server timer at all (0022: "no server
--   pump"). Two things only ever happened if a player's BROWSER made them:
--     * a meeting moving from discussion → voting → reveal → back to play;
--     * a player who left being taken out of the game. In fact that second one
--       never happened: the browser never sent the engine's `leave` action, so
--       anyone who closed their tab stayed "alive" for the rest of the game.
--       They could not be killed (nobody could see them), their tasks never
--       finished, and they counted toward the alive totals — the game could not
--       end by tasks or by numbers, only by voting someone out.
--
-- AFTER
--   pump_mundass_deadlines() runs on the 5-second timer and sends the Mundass
--   engine a server tick for any running game that either
--     * has a meeting stage past its deadline, or
--     * has a member whose seat is gone (pressed Leave, or silent past the
--       2-minute hold) but who is still alive in the game.
--   The engine (mundass-action, redeployed with this) then advances the stage
--   and takes those players out exactly as if they had pressed Leave.
--   A table with nobody present is left alone, like Draw and Monopoly.
--
-- Uses the same scheduler settings as the Monopoly tick (0018 / 0020): the
-- Mundass function lives beside the Monopoly one, so its address is derived
-- from the configured one. In-flight safety: a tick is idempotent and the engine
-- re-checks everything against the seq it loaded.
-- =====================================================================

set lock_timeout = '3s';

create or replace function public.pump_mundass_deadlines(p_grace interval default interval '0')
returns integer
language plpgsql security definer set search_path = public as $$
declare rec record; cfg private.scheduler_config; target text; n int := 0;
begin
  select * into cfg from private.scheduler_config where id = 1;
  if cfg.monopoly_action_url is null or coalesce(cfg.enabled, true) = false then
    return 0;  -- not provisioned / disabled → no-op; players' browsers still drive play
  end if;
  target := replace(cfg.monopoly_action_url, 'monopoly-action', 'mundass-action');
  if target = cfg.monopoly_action_url then
    return 0;  -- address is not in the expected shape; do nothing rather than tick the wrong function
  end if;

  for rec in
    select r.id from public.mundass_rooms r
     where r.status = 'playing'
       and exists (select 1 from public.mundass_players mp where mp.room_id = r.id and mp.is_present)
       and (
            (r.phase_ends_at is not null and now() >= r.phase_ends_at + coalesce(p_grace, interval '0'))
         or exists (select 1 from public.mundass_players mp
                     where mp.room_id = r.id and not mp.is_present
                       and coalesce((r.state->'alive'->>(mp.profile_id::text))::boolean, false))
           )
     order by r.phase_ends_at nulls last
     limit 200
  loop
    perform net.http_post(
      url     := target,
      headers := jsonb_build_object(
        'Content-Type',   'application/json',
        'x-tick-secret',  coalesce(cfg.tick_secret, ''),
        'Authorization',  'Bearer ' || coalesce(cfg.auth_bearer, ''),
        'apikey',         coalesce(cfg.auth_bearer, '')
      ),
      body    := jsonb_build_object('room_id', rec.id, 'action', 'tick', 'server_tick', true),
      timeout_milliseconds := 8000
    );
    n := n + 1;
  end loop;
  return n;
exception when others then
  return n;  -- a pg_net hiccup must never abort the caller
end $$;
revoke all on function public.pump_mundass_deadlines(interval) from public, anon, authenticated;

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
       + coalesce(public.pump_monopoly_deadlines(interval '2 seconds'), 0)
       + coalesce(public.pump_mundass_deadlines(interval '2 seconds'), 0);
end $$;
revoke all on function public.pump_all_deadlines() from public, anon, authenticated;

insert into private.schema_migrations (version, note)
values ('0032', 'mundass server pump: meeting stages + lapsed seats')
on conflict (version) do nothing;
