-- Admin communications: persistent per-user email opt-out preferences, email send logs,
-- 1-day-before-expiry reminder deduplication, and RPCs for the Admin Console & Edge Functions.

-- 1. Allow 'communications' in platform_admins permissions.
alter table public.platform_admins
  drop constraint if exists platform_admins_permissions_check;

alter table public.platform_admins
  add constraint platform_admins_permissions_check check (
    permissions <@ array['overview', 'vendors', 'payments', 'support', 'activity', 'communications']::text[]
  );

create or replace function public.admin_manage_membership(
  p_actor uuid,
  p_operation text,
  p_email text,
  p_permissions text[] default '{}'::text[],
  p_reason text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user_id uuid;
  target_email text;
  prior_permissions text[];
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor and a.role = 'super_admin') then
    raise exception 'super_admin_required' using errcode = '42501';
  end if;
  if p_operation is null or p_operation not in ('add', 'update_permissions', 'remove')
     or char_length(btrim(coalesce(p_reason, ''))) < 5
     or char_length(coalesce(p_reason, '')) > 1000 then
    raise exception 'invalid_admin_action' using errcode = '22023';
  end if;
  if p_operation in ('add', 'update_permissions') and (
    coalesce(cardinality(p_permissions), 0) = 0
    or not coalesce(p_permissions <@ array['overview', 'vendors', 'payments', 'support', 'activity', 'communications']::text[], false)
  ) then
    raise exception 'invalid_admin_permissions' using errcode = '22023';
  end if;

  select u.id, u.email::text into target_user_id, target_email
    from auth.users u
   where lower(u.email) = lower(btrim(coalesce(p_email, '')))
   limit 1;
  if target_user_id is null then raise exception 'admin_user_not_found' using errcode = 'P0002'; end if;

  if p_operation = 'add' then
    if exists (select 1 from public.platform_admins a where a.user_id = target_user_id) then
      raise exception 'admin_already_exists' using errcode = '23505';
    end if;
    insert into public.platform_admins(user_id, role, permissions, added_by)
    values (target_user_id, 'admin', p_permissions, p_actor);
    insert into public.admin_audit_log(actor_id, action, target_type, target_id, reason, details)
    values (p_actor, 'admin_added', 'admin', target_user_id::text, btrim(p_reason),
            jsonb_build_object('email', target_email, 'permissions', p_permissions));
    return jsonb_build_object('user_id', target_user_id, 'email', target_email, 'role', 'admin', 'permissions', p_permissions);
  end if;

  select a.permissions into prior_permissions
    from public.platform_admins a
   where a.user_id = target_user_id and a.role = 'admin'
   for update;
  if not found then raise exception 'admin_account_not_found' using errcode = 'P0002'; end if;

  if p_operation = 'update_permissions' then
    update public.platform_admins set permissions = p_permissions, added_by = p_actor where user_id = target_user_id;
    insert into public.admin_audit_log(actor_id, action, target_type, target_id, reason, details)
    values (p_actor, 'admin_permissions_updated', 'admin', target_user_id::text, btrim(p_reason),
            jsonb_build_object('email', target_email, 'previous_permissions', prior_permissions, 'permissions', p_permissions));
    return jsonb_build_object('user_id', target_user_id, 'email', target_email, 'role', 'admin', 'permissions', p_permissions);
  end if;

  delete from public.platform_admins where user_id = target_user_id and role = 'admin';
  insert into public.admin_audit_log(actor_id, action, target_type, target_id, reason, details)
  values (p_actor, 'admin_removed', 'admin', target_user_id::text, btrim(p_reason),
          jsonb_build_object('email', target_email, 'previous_permissions', prior_permissions));
  return jsonb_build_object('user_id', target_user_id, 'email', target_email, 'removed', true);
end;
$$;

-- 2. Persistent admin email exclusion preferences ("marked out" users).
create table if not exists public.user_email_preferences (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  email_opt_out boolean not null default false,
  updated_at    timestamptz not null default now(),
  updated_by    uuid references auth.users (id) on delete set null
);

drop trigger if exists user_email_preferences_set_updated_at on public.user_email_preferences;
create trigger user_email_preferences_set_updated_at
  before update on public.user_email_preferences
  for each row execute function public.set_updated_at();

alter table public.user_email_preferences enable row level security;
revoke all on public.user_email_preferences from public, anon, authenticated;
grant select, insert, update, delete on public.user_email_preferences to service_role;

-- 3. Email send history log (broadcasts, tests, and automated reminders).
create table if not exists public.admin_email_logs (
  id              uuid primary key default gen_random_uuid(),
  actor_id        uuid references auth.users (id) on delete set null,
  kind            text not null check (kind in ('broadcast', 'expiry_reminder', 'test')),
  subject         text not null,
  audience        text not null default 'custom',
  recipient_count integer not null default 0,
  sent_count      integer not null default 0,
  failed_count    integer not null default 0,
  details         jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now()
);
create index if not exists admin_email_logs_created_idx on public.admin_email_logs (created_at desc);

alter table public.admin_email_logs enable row level security;
revoke all on public.admin_email_logs from public, anon, authenticated;
grant select, insert on public.admin_email_logs to service_role;

-- 4. Deduplication table for 1-day-before-expiry reminders so each vendor gets at most one per period.
create table if not exists public.subscription_reminder_logs (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references auth.users (id) on delete cascade,
  reminder_type text not null default '1_day_before',
  period_end    timestamptz not null,
  resend_id     text,
  sent_at       timestamptz not null default now(),
  unique (owner_id, reminder_type, period_end)
);
create index if not exists subscription_reminder_logs_sent_idx on public.subscription_reminder_logs (sent_at desc);

alter table public.subscription_reminder_logs enable row level security;
revoke all on public.subscription_reminder_logs from public, anon, authenticated;
grant select, insert on public.subscription_reminder_logs to service_role;

-- 5. RPC: List users with store, subscription, and persistent email preference.
create or replace function public.admin_list_email_recipients(
  p_actor uuid,
  p_search text default '',
  p_filter text default 'all',
  p_limit integer default 200,
  p_offset integer default 0
)
returns table (
  user_id uuid,
  email text,
  full_name text,
  store_id uuid,
  store_name text,
  store_slug text,
  store_status text,
  is_published boolean,
  subscription_status text,
  current_period_end timestamptz,
  email_opt_out boolean,
  opt_out_updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_search text := btrim(coalesce(p_search, ''));
  v_filter text := lower(btrim(coalesce(p_filter, 'all')));
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor) then
    raise exception 'admin_required' using errcode = '42501';
  end if;

  return query
    select u.id,
           u.email::text,
           coalesce(pr.full_name, ''),
           s.id,
           s.name,
           s.slug,
           s.status,
           coalesce(s.is_published, false),
           sub.status,
           sub.current_period_end,
           coalesce(ep.email_opt_out, false),
           ep.updated_at
      from auth.users u
      left join public.profiles pr on pr.id = u.id
      left join public.stores s on s.owner_id = u.id
      left join public.subscriptions sub on sub.owner_id = u.id
      left join public.user_email_preferences ep on ep.user_id = u.id
     where u.email is not null
       and btrim(u.email) <> ''
       and (
         v_search = ''
         or u.email ilike '%' || v_search || '%'
         or coalesce(pr.full_name, '') ilike '%' || v_search || '%'
         or coalesce(s.name, '') ilike '%' || v_search || '%'
         or coalesce(s.slug, '') ilike '%' || v_search || '%'
       )
       and (
         v_filter = 'all'
         or (v_filter = 'included' and coalesce(ep.email_opt_out, false) = false)
         or (v_filter = 'opted_out' and coalesce(ep.email_opt_out, false) = true)
         or (v_filter = 'active_stores' and s.id is not null and sub.status in ('active', 'trialing') and sub.current_period_end > now())
         or (v_filter = 'expiring_soon' and s.id is not null and sub.status in ('active', 'trialing') and sub.current_period_end > now() and sub.current_period_end <= now() + interval '36 hours')
         or (v_filter = 'expired' and s.id is not null and (sub.id is null or sub.status = 'expired' or sub.current_period_end <= now()))
       )
     order by coalesce(s.created_at, u.created_at) desc
     limit greatest(1, least(coalesce(p_limit, 200), 500))
    offset greatest(0, coalesce(p_offset, 0));
end;
$$;

revoke all on function public.admin_list_email_recipients(uuid, text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.admin_list_email_recipients(uuid, text, text, integer, integer) to service_role;

-- 6. RPC: Toggle a user's persistent email exclusion preference.
create or replace function public.admin_set_user_email_preference(
  p_actor uuid,
  p_user_id uuid,
  p_opt_out boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_email text;
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor) then
    raise exception 'admin_required' using errcode = '42501';
  end if;

  select u.email::text into target_email from auth.users u where u.id = p_user_id;
  if target_email is null then
    raise exception 'user_not_found' using errcode = 'P0002';
  end if;

  insert into public.user_email_preferences (user_id, email_opt_out, updated_by, updated_at)
  values (p_user_id, coalesce(p_opt_out, false), p_actor, now())
  on conflict (user_id) do update
    set email_opt_out = excluded.email_opt_out,
        updated_by = excluded.updated_by,
        updated_at = now();

  insert into public.admin_audit_log (actor_id, action, target_type, target_id, reason, details)
  values (
    p_actor,
    case when coalesce(p_opt_out, false) then 'user_email_opted_out' else 'user_email_opted_in' end,
    'user',
    p_user_id::text,
    case when coalesce(p_opt_out, false) then 'Marked user out of admin emails' else 'Re-enabled user for admin emails' end,
    jsonb_build_object('email', target_email, 'email_opt_out', coalesce(p_opt_out, false))
  );

  return jsonb_build_object('user_id', p_user_id, 'email', target_email, 'email_opt_out', coalesce(p_opt_out, false));
end;
$$;

revoke all on function public.admin_set_user_email_preference(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_set_user_email_preference(uuid, uuid, boolean) to service_role;

-- 7. RPC: List vendors whose store subscription expires within the next ~1 day (default 36h window)
-- who have NOT been marked out and have NOT already received a reminder for this period_end.
create or replace function public.admin_list_expiring_subscriptions(
  p_window_hours integer default 36
)
returns table (
  owner_id uuid,
  email text,
  full_name text,
  store_name text,
  store_slug text,
  subscription_status text,
  current_period_end timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
    select sub.owner_id,
           u.email::text,
           coalesce(pr.full_name, ''),
           s.name,
           s.slug,
           sub.status,
           sub.current_period_end
      from public.subscriptions sub
      join public.stores s on s.owner_id = sub.owner_id
      join auth.users u on u.id = sub.owner_id
      left join public.profiles pr on pr.id = sub.owner_id
      left join public.user_email_preferences ep on ep.user_id = sub.owner_id
     where sub.status in ('active', 'trialing')
       and s.status = 'active'
       and sub.current_period_end > now()
       and sub.current_period_end <= now() + make_interval(hours => greatest(1, least(coalesce(p_window_hours, 36), 168)))
       and u.email is not null
       and btrim(u.email) <> ''
       and coalesce(ep.email_opt_out, false) = false
       and not exists (
         select 1
           from public.subscription_reminder_logs rl
          where rl.owner_id = sub.owner_id
            and rl.reminder_type = '1_day_before'
            and rl.period_end = sub.current_period_end
       )
     order by sub.current_period_end asc;
end;
$$;

revoke all on function public.admin_list_expiring_subscriptions(integer) from public, anon, authenticated;
grant execute on function public.admin_list_expiring_subscriptions(integer) to service_role;
