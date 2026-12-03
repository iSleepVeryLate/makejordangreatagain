-- =====================================================================
-- Jordan Stand Tall — client event log  (migration 0025)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- WHY
--   The site had no crash or error reporting of any kind: when a game froze on
--   a Discord night, nothing recorded it. This is a small first-party log —
--   no third-party service, no cookies, no tracking — that the app writes to
--   when a page crashes or a game action fails, so problems leave evidence.
--
-- SHAPE
--   * public.client_events — append-only. RLS on with NO policies and all
--     client privileges revoked: browsers can neither read nor write it.
--   * log_client_event(kind, message, context) — the only way in. Callable by
--     visitors and members, hard-capped in size and rate so it cannot be used
--     to flood the database.
--   * client_event_summary(hours) — admin-only roll-up for the ops page.
--   * A daily job deletes rows older than 30 days.
--
-- What is stored: the kind of event, the error text, the page path, which game,
-- phone vs computer, language, build id, and the signed-in member's id (if any).
-- Nothing typed by a user, no IP address.
-- =====================================================================

set lock_timeout = '3s';

create table if not exists public.client_events (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_id    uuid,
  kind       text not null,
  message    text,
  context    jsonb not null default '{}'::jsonb
);
create index if not exists client_events_created_idx on public.client_events (created_at desc);
create index if not exists client_events_kind_idx    on public.client_events (kind, created_at desc);

alter table public.client_events enable row level security;
revoke all on public.client_events from anon, authenticated;

create or replace function public.log_client_event(
  p_kind    text,
  p_message text default null,
  p_context jsonb default '{}'::jsonb
)
returns void
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  ctx jsonb := coalesce(p_context, '{}'::jsonb);
begin
  if p_kind is null or p_kind !~ '^[a-z_]{2,40}$' then return; end if;

  -- Flood guards. Silently drop rather than error: reporting must never be the
  -- thing that breaks a page.
  if (select count(*) from public.client_events
       where created_at > now() - interval '1 minute') >= 300 then
    return;
  end if;
  if uid is not null and
     (select count(*) from public.client_events
       where user_id = uid and created_at > now() - interval '1 minute') >= 20 then
    return;
  end if;

  if jsonb_typeof(ctx) <> 'object' or pg_column_size(ctx) > 4000 then
    ctx := '{}'::jsonb;
  end if;

  insert into public.client_events (user_id, kind, message, context)
  values (uid, p_kind, left(p_message, 600), ctx);
end $$;

revoke all on function public.log_client_event(text, text, jsonb) from public;
grant execute on function public.log_client_event(text, text, jsonb) to anon, authenticated;

-- Admin roll-up: what went wrong in the last N hours, most frequent first.
create or replace function public.client_event_summary(p_hours int default 24)
returns table (kind text, message text, game text, device text, events bigint, members bigint, last_seen timestamptz)
language plpgsql stable security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is not null and not exists (select 1 from public.profiles where id = uid and is_admin) then
    raise exception 'forbidden';
  end if;
  return query
    select e.kind, e.message, e.context->>'game', e.context->>'device',
           count(*), count(distinct e.user_id), max(e.created_at)
      from public.client_events e
     where e.created_at > now() - make_interval(hours => greatest(1, least(coalesce(p_hours, 24), 720)))
     group by 1, 2, 3, 4
     order by count(*) desc, max(e.created_at) desc
     limit 200;
end $$;

revoke all on function public.client_event_summary(int) from public, anon;
grant execute on function public.client_event_summary(int) to authenticated;

-- Retention: keep 30 days. (cron.schedule upserts by job name.)
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'purge-client-events', '17 3 * * *',
      $job$ delete from public.client_events where created_at < now() - interval '30 days'; $job$
    );
  else
    raise notice 'pg_cron not installed — client_events will not be purged automatically';
  end if;
end $$;

insert into private.schema_migrations (version, note)
values ('0025', 'client event log')
on conflict (version) do nothing;
