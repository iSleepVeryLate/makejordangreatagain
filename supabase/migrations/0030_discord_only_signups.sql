-- =====================================================================
-- Jordan Stand Tall — sign-ups are through Discord only  (migration 0030)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- THE SIDE DOOR
--   The website only offers "Continue with Discord", but the project's auth
--   service also has the Email provider switched on with sign-ups allowed. So
--   anyone holding the site's public key could create an account straight
--   against the auth API with an email address — an account with no Discord
--   identity behind it, which then gets a profile and can play.
--
--   The Email provider itself cannot simply be switched off: the robot test
--   players (0027) sign in through it with one-time tokens.
--
-- THE FIX
--   A BEFORE INSERT trigger on auth.users refuses any new account whose
--   provider is something other than Discord. It lets through:
--     * Discord sign-ups (provider = 'discord'),
--     * a row with no provider recorded at all (fail OPEN on anything we do not
--       recognise — a guard on the sign-up path must never lock real people
--       out), and
--     * a robot account, but only when the service role has just issued a
--       one-time ticket for that exact robot address (bot_signup_ticket).
--   Existing accounts are untouched; this only concerns new rows.
--
-- SAFETY
--   * Any error inside the guard's own logic lets the sign-up through.
--   * One switch turns it off without a migration:
--       update private.game_config set value = 'false'
--        where key = 'discord_only_signups';
-- =====================================================================

set lock_timeout = '3s';

insert into private.game_config (key, value) values ('discord_only_signups', 'true'::jsonb)
on conflict (key) do nothing;

-- One-time permission slips for creating a robot account (service role only).
create table if not exists private.signup_tickets (
  email      text primary key,
  expires_at timestamptz not null
);
revoke all on private.signup_tickets from anon, authenticated;

create or replace function public.bot_signup_ticket(p_n int)
returns text
language plpgsql security definer set search_path = public as $$
declare v_email text;
begin
  if p_n is null or p_n < 1 or p_n > 16 then
    raise exception 'robot number must be 1..16';
  end if;
  v_email := 'jst-bot-' || lpad(p_n::text, 2, '0') || '@bots.jordanstandtall.invalid';
  insert into private.signup_tickets (email, expires_at)
  values (v_email, now() + interval '5 minutes')
  on conflict (email) do update set expires_at = excluded.expires_at;
  return v_email;
end $$;
revoke all on function public.bot_signup_ticket(int) from public, anon, authenticated;
grant execute on function public.bot_signup_ticket(int) to service_role;

create or replace function public.guard_signup_provider()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  prov    text;
  enabled boolean;
  ticket  boolean;
begin
  -- Everything that could conceivably fail lives in this block, and any failure
  -- lets the sign-up through. Only the deliberate refusal below can stop one.
  begin
    prov := lower(coalesce(new.raw_app_meta_data->>'provider', ''));
    if prov = '' or prov = 'discord' then
      return new;
    end if;

    select coalesce((select c.value = 'true'::jsonb
                       from private.game_config c
                      where c.key = 'discord_only_signups'), true)
      into enabled;
    if not enabled then
      return new;
    end if;

    -- a robot account the service role has just authorised (ticket is used up)
    delete from private.signup_tickets t
     where t.email = lower(new.email) and t.expires_at > now()
    returning true into ticket;
    if coalesce(ticket, false) then
      return new;
    end if;
  exception when others then
    return new;
  end;

  raise exception 'Sign-ups are through Discord only' using errcode = 'P0001';
end $$;
revoke all on function public.guard_signup_provider() from public, anon, authenticated;

-- The auth service inserts as its own role; make sure it may run the guard.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant execute on function public.guard_signup_provider() to supabase_auth_admin;
  end if;
end $$;

drop trigger if exists trg_guard_signup_provider on auth.users;
create trigger trg_guard_signup_provider
  before insert on auth.users
  for each row execute function public.guard_signup_provider();

insert into private.schema_migrations (version, note)
values ('0030', 'sign-ups through Discord only (email side door closed)')
on conflict (version) do nothing;
