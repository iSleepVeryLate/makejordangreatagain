-- =====================================================================
-- Jordan Stand Tall — profile write guard  (migration 0024)
-- Paste into the Supabase SQL editor and run. Idempotent — safe to re-run.
--
-- THE HOLE THIS CLOSES
--   0001 let a signed-in member UPDATE their whole own profiles row
--   (policy profiles_update: id = auth.uid()). 0016 then added profiles.is_admin
--   to that same row, and every admin RPC trusts it. With the default table
--   grants, any member could run
--       update profiles set is_admin = true where id = auth.uid()
--   and become an admin (force-close any room), or rewrite their own
--   username / discord_id to impersonate someone else.
--
-- THE FIX
--   * Clients can no longer write to profiles at all (privileges revoked, the
--     update policy dropped). Reads are unchanged.
--   * The one legitimate client write — refreshing name/avatar from Discord on
--     sign-in — moves server-side into sync_my_profile(), which copies from
--     auth.identities.identity_data. That is what Discord itself sent at the
--     last sign-in; unlike user_metadata, a user cannot edit it.
--
-- DEPLOY SAFETY
--   Bundles already open in members' tabs still call the old client-side
--   update. It now fails with "permission denied", which that code already
--   ignores (it only reads `data`), so they keep working — they just don't
--   refresh the name/avatar until the tab reloads onto the new bundle.
--
-- Also starts a tiny migration ledger (private.schema_migrations) so "code
-- merged but migration never applied" is detectable from here on.
-- =====================================================================

set lock_timeout = '3s';

-- ---------- migration ledger ----------
create schema if not exists private;

create table if not exists private.schema_migrations (
  version    text primary key,
  applied_at timestamptz not null default now(),
  note       text
);
revoke all on private.schema_migrations from anon, authenticated;

create or replace function public.schema_version()
returns text
language sql stable security definer set search_path = public as $$
  select max(version) from private.schema_migrations
$$;
revoke all on function public.schema_version() from public;
grant execute on function public.schema_version() to anon, authenticated;

-- ---------- server-side Discord profile sync ----------
create or replace function public.sync_my_profile()
returns public.profiles
language plpgsql security definer set search_path = public as $$
declare
  uid        uuid := auth.uid();
  d          jsonb;
  p          public.profiles;
  v_username text;
  v_global   text;
  v_avatar   text;
begin
  if uid is null then raise exception 'Not authenticated'; end if;

  -- What Discord sent at this user's most recent sign-in. Not user-editable.
  select i.identity_data into d
    from auth.identities i
   where i.user_id = uid and i.provider = 'discord'
   order by i.last_sign_in_at desc nulls last
   limit 1;

  if d is not null then
    -- Same fallbacks the client used (AuthContext.discordFields) and the signup
    -- trigger uses (handle_new_user), so nobody's shown name changes.
    v_username := coalesce(nullif(d->>'user_name', ''), nullif(d->>'name', ''),
                           nullif(d->>'full_name', ''), nullif(d->>'preferred_username', ''),
                           'jordanian');
    v_global   := coalesce(nullif(d->>'global_name', ''),
                           nullif(d->'custom_claims'->>'global_name', ''),
                           nullif(d->>'full_name', ''), nullif(d->>'name', ''));
    v_avatar   := coalesce(nullif(d->>'avatar_url', ''), nullif(d->>'picture', ''));

    -- Normally the signup trigger already made the row; the insert arm only
    -- covers a row that is somehow missing.
    insert into public.profiles (id, discord_id, username, global_name, avatar_url)
    values (uid, coalesce(d->>'provider_id', d->>'sub'), v_username, v_global, v_avatar)
    on conflict (id) do update
       set username    = excluded.username,
           global_name = excluded.global_name,
           avatar_url  = excluded.avatar_url,
           updated_at  = now()
     where profiles.username    is distinct from excluded.username
        or profiles.global_name is distinct from excluded.global_name
        or profiles.avatar_url  is distinct from excluded.avatar_url;
  end if;

  select * into p from public.profiles where id = uid;
  return p;
end $$;

revoke all on function public.sync_my_profile() from public, anon;
grant execute on function public.sync_my_profile() to authenticated;

-- ---------- lock the table down ----------
-- No client role may write profiles. (anon never could in practice — it had the
-- grant but no policy — revoke it anyway so the grants say what is true.)
revoke insert, update, delete, truncate, references, trigger
  on public.profiles from anon, authenticated;

drop policy if exists profiles_update on public.profiles;

-- ---------- ledger stamp ----------
insert into private.schema_migrations (version, note)
values ('0024', 'profile write guard + sync_my_profile')
on conflict (version) do nothing;
