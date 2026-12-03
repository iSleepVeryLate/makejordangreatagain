-- =====================================================================
-- Jordan Stand Tall — the server keeps games moving  (migration 0029)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- BEFORE
--   A Draw & Guess or Monopoly game only moved past an expired turn/phase when
--   some player's BROWSER asked it to. The server's own backstop ran inside the
--   once-a-minute room sweep, so if the one browser that was supposed to push
--   the game on had gone to sleep (phone locked, tab in the background), the
--   whole table sat frozen for up to a minute — every time.
--
-- AFTER
--   pump_all_deadlines() runs every 5 seconds. Browsers still push first (it is
--   instant when they are awake); the server steps in 2 seconds after a
--   deadline if nobody has. Worst case a stuck turn now clears in about 7-8
--   seconds instead of about a minute.
--
-- ALSO: stop playing abandoned games.
--   The backstop used to tick every overdue game, forever, even with nobody at
--   the table — and each tick counted as "activity", so the idle sweep never
--   closed the room. A real 5-player Monopoly room was found being played by the
--   server for hours with all five players gone. A game is now only pushed on
--   while at least one player is present; an empty table simply waits, and the
--   idle sweep closes it after its normal 30 minutes.
--
-- In-flight safety: the pumps are idempotent backstops (each engine re-checks
-- the deadline and the seq itself), so running them more often cannot double-
-- advance a game. The two existing pump functions keep working for the minute
-- sweep (same call, new optional argument). Fails loudly if pg_cron is missing
-- rather than silently doing nothing.
-- =====================================================================

set lock_timeout = '3s';

-- ---------- Draw & Guess (pure SQL engine) ----------
drop function if exists public.pump_draw_deadlines();
create or replace function public.pump_draw_deadlines(p_grace interval default interval '0')
returns integer
language plpgsql security definer set search_path = public as $$
declare rec record; n int := 0;
begin
  for rec in
    select r.id from public.draw_rooms r
     where r.status = 'playing' and r.phase in ('choosing','drawing','reveal')
       and r.phase_ends_at is not null
       and now() >= r.phase_ends_at + coalesce(p_grace, interval '0')
       and exists (select 1 from public.draw_players dp where dp.room_id = r.id and dp.is_present)
     order by r.phase_ends_at
     limit 200
  loop
    begin
      perform public.draw_advance_internal(rec.id);
      n := n + 1;
    exception when others then
      null;  -- one bad room must never stop the rest
    end;
  end loop;
  return n;
end $$;
revoke all on function public.pump_draw_deadlines(interval) from public, anon, authenticated;

-- ---------- Monopoly (Edge Function engine, called over pg_net) ----------
drop function if exists public.pump_monopoly_deadlines();
create or replace function public.pump_monopoly_deadlines(p_grace interval default interval '0')
returns integer
language plpgsql security definer set search_path = public as $$
declare rec record; cfg private.scheduler_config; n int := 0;
begin
  select * into cfg from private.scheduler_config where id = 1;
  if cfg.monopoly_action_url is null or coalesce(cfg.enabled, true) = false then
    return 0;  -- not provisioned / disabled → no-op; client pumps still drive play
  end if;

  for rec in
    select r.id from public.monopoly_rooms r
     where r.status = 'playing' and r.phase_ends_at is not null
       and now() >= r.phase_ends_at + coalesce(p_grace, interval '0')
       and exists (select 1 from public.monopoly_players mp where mp.room_id = r.id and mp.is_present)
     order by r.phase_ends_at
     limit 200
  loop
    perform net.http_post(
      url     := cfg.monopoly_action_url,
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
revoke all on function public.pump_monopoly_deadlines(interval) from public, anon, authenticated;

-- ---------- the 5-second backstop ----------
-- 2 s of grace: an awake browser's own push (the fast path) gets first go.
create or replace function public.pump_all_deadlines()
returns integer
language plpgsql security definer set search_path = public as $$
begin
  return coalesce(public.pump_draw_deadlines(interval '2 seconds'), 0)
       + coalesce(public.pump_monopoly_deadlines(interval '2 seconds'), 0);
end $$;
revoke all on function public.pump_all_deadlines() from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise exception 'pg_cron is not installed — the 5-second game pump cannot be scheduled. Enable pg_cron (Database → Extensions) and re-run this migration.';
  end if;

  -- cron.schedule upserts by job name. Sub-minute intervals need pg_cron >= 1.5.
  perform cron.schedule('pump-deadlines', '5 seconds', $job$ select public.pump_all_deadlines(); $job$);

  -- A 5-second job writes ~17,000 run records a day; keep only its last 6 hours.
  -- (Touches this job's own records only — nothing else in the run history.)
  perform cron.schedule('pump-deadlines-log-trim', '41 * * * *', $job$
    delete from cron.job_run_details d
     using cron.job j
     where d.jobid = j.jobid and j.jobname = 'pump-deadlines'
       and d.end_time < now() - interval '6 hours';
  $job$);
end $$;

insert into private.schema_migrations (version, note)
values ('0029', '5-second deadline pump; skip tables with nobody present')
on conflict (version) do nothing;
