-- Track each admin grant independently so it can be revoked without changing payment history.
create or replace function public.admin_grant_vendor_access(
  p_actor uuid,
  p_owner_id uuid,
  p_days integer,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_store public.stores;
  sub public.subscriptions;
  has_subscription boolean;
  grant_id uuid := gen_random_uuid();
  previous_status text;
  previous_period_start timestamptz;
  previous_period_end timestamptz;
  previous_trial_started_at timestamptz;
  previous_trial_ends_at timestamptz;
  period_start timestamptz;
  period_end timestamptz;
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor) then
    raise exception 'admin_required' using errcode = '42501';
  end if;
  if p_owner_id is null or p_days is null or p_days < 1 or p_days > 3650
     or char_length(btrim(coalesce(p_reason, ''))) < 5 or char_length(coalesce(p_reason, '')) > 1000 then
    raise exception 'invalid_admin_action' using errcode = '22023';
  end if;

  select * into target_store from public.stores where owner_id = p_owner_id for update;
  if not found then raise exception 'vendor_not_found' using errcode = 'P0002'; end if;

  select * into sub from public.subscriptions where owner_id = p_owner_id for update;
  has_subscription := found;
  previous_status := case when has_subscription then sub.status else null end;
  previous_period_start := case when has_subscription then sub.current_period_start else null end;
  previous_period_end := case when has_subscription then sub.current_period_end else null end;
  previous_trial_started_at := case when has_subscription then sub.trial_started_at else null end;
  previous_trial_ends_at := case when has_subscription then sub.trial_ends_at else null end;

  if has_subscription and sub.status <> 'trialing' and sub.current_period_end > now() then
    period_start := sub.current_period_start;
    period_end := sub.current_period_end + make_interval(days => p_days);
  else
    period_start := now();
    period_end := period_start + make_interval(days => p_days);
  end if;

  insert into public.subscriptions (
    owner_id, plan_code, status, current_period_start, current_period_end, trial_started_at, trial_ends_at
  ) values (p_owner_id, 'monthly', 'active', period_start, period_end, null, null)
  on conflict (owner_id) do update
    set plan_code = excluded.plan_code,
        status = 'active',
        current_period_start = excluded.current_period_start,
        current_period_end = excluded.current_period_end,
        trial_started_at = null,
        trial_ends_at = null,
        renewal_failed_at = null,
        renewal_failure_reason = null;

  update public.stores set is_published = true where owner_id = p_owner_id and status = 'active';
  insert into public.admin_audit_log(actor_id, action, target_type, target_id, reason, details)
  values (
    p_actor, 'vendor_access_granted', 'vendor', p_owner_id::text, btrim(p_reason),
    jsonb_build_object(
      'grant_id', grant_id,
      'store_id', target_store.id,
      'store_name', target_store.name,
      'slug', target_store.slug,
      'days_granted', p_days,
      'previous_status', previous_status,
      'previous_period_start', previous_period_start,
      'previous_period_end', previous_period_end,
      'previous_trial_started_at', previous_trial_started_at,
      'previous_trial_ends_at', previous_trial_ends_at,
      'current_period_start', period_start,
      'current_period_end', period_end,
      'payment_required', false
    )
  );

  return jsonb_build_object(
    'grant_id', grant_id, 'owner_id', p_owner_id, 'status', 'active', 'days_granted', p_days,
    'current_period_start', period_start, 'current_period_end', period_end
  );
end;
$$;

create or replace function public.admin_list_vendor_access_grants(p_actor uuid, p_owner_ids uuid[])
returns table(owner_id uuid, grant_id uuid, days_granted integer, granted_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor) then
    raise exception 'admin_required' using errcode = '42501';
  end if;
  return query
  select log.target_id::uuid, (log.details ->> 'grant_id')::uuid,
         (log.details ->> 'days_granted')::integer, log.created_at
    from public.admin_audit_log log
   where log.action = 'vendor_access_granted'
     and log.target_type = 'vendor'
     and log.target_id::uuid = any(coalesce(p_owner_ids, array[]::uuid[]))
     and log.details ->> 'grant_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     and not exists (
       select 1 from public.admin_audit_log revoked
        where revoked.action = 'vendor_access_revoked'
          and revoked.details ->> 'grant_id' = log.details ->> 'grant_id'
     )
   order by log.created_at desc;
end;
$$;

create or replace function public.admin_revoke_vendor_access(p_actor uuid, p_grant_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  grant_log public.admin_audit_log;
  sub public.subscriptions;
  grant_days integer;
  revised_end timestamptz;
  prior_status text;
  prior_end timestamptz;
  has_later_payment boolean;
  revised_status text;
  restore_trial boolean;
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor) then
    raise exception 'admin_required' using errcode = '42501';
  end if;
  if p_grant_id is null or char_length(btrim(coalesce(p_reason, ''))) < 5 or char_length(coalesce(p_reason, '')) > 1000 then
    raise exception 'invalid_admin_action' using errcode = '22023';
  end if;

  select * into grant_log
    from public.admin_audit_log
   where action = 'vendor_access_granted'
     and target_type = 'vendor'
     and details ->> 'grant_id' = p_grant_id::text
   for update;
  if not found then raise exception 'access_grant_not_found' using errcode = 'P0002'; end if;
  if exists (select 1 from public.admin_audit_log a where a.action = 'vendor_access_revoked' and a.details ->> 'grant_id' = p_grant_id::text) then
    raise exception 'access_grant_already_revoked' using errcode = '22023';
  end if;

  grant_days := (grant_log.details ->> 'days_granted')::integer;
  select * into sub from public.subscriptions where owner_id = grant_log.target_id::uuid for update;
  if not found then raise exception 'subscription_not_found' using errcode = 'P0002'; end if;
  if sub.plan_code <> 'monthly' then raise exception 'subscription_changed' using errcode = '22023'; end if;

  revised_end := sub.current_period_end - make_interval(days => grant_days);
  prior_status := nullif(grant_log.details ->> 'previous_status', '');
  prior_end := nullif(grant_log.details ->> 'previous_period_end', '')::timestamptz;
  select exists (
    select 1 from public.payments p
     where p.owner_id = grant_log.target_id::uuid and p.status = 'success'
       and p.paid_at >= grant_log.created_at
  ) into has_later_payment;
  restore_trial := not has_later_payment and prior_status = 'trialing'
    and revised_end <= coalesce(prior_end, revised_end);

  if restore_trial then
    revised_status := 'trialing';
  elsif not has_later_payment and prior_status in ('expired', 'cancelled')
        and revised_end <= coalesce(prior_end, revised_end) then
    revised_status := prior_status;
  elsif revised_end <= now() then
    revised_status := 'expired';
  else
    revised_status := 'active';
  end if;

  update public.subscriptions
     set status = revised_status,
         current_period_start = case when restore_trial then nullif(grant_log.details ->> 'previous_period_start', '')::timestamptz else current_period_start end,
         current_period_end = revised_end,
         trial_started_at = case when restore_trial then nullif(grant_log.details ->> 'previous_trial_started_at', '')::timestamptz else null end,
         trial_ends_at = case when restore_trial then nullif(grant_log.details ->> 'previous_trial_ends_at', '')::timestamptz else null end
   where owner_id = grant_log.target_id::uuid;

  update public.stores
     set is_published = revised_status in ('active', 'trialing') and revised_end > now()
   where owner_id = grant_log.target_id::uuid and status = 'active';

  insert into public.admin_audit_log(actor_id, action, target_type, target_id, reason, details)
  values (
    p_actor, 'vendor_access_revoked', 'vendor', grant_log.target_id, btrim(p_reason),
    jsonb_build_object(
      'grant_id', p_grant_id,
      'days_removed', grant_days,
      'store_name', grant_log.details ->> 'store_name',
      'subscription_status', revised_status,
      'current_period_end', revised_end
    )
  );

  return jsonb_build_object('grant_id', p_grant_id, 'status', revised_status, 'current_period_end', revised_end);
end;
$$;

revoke all on function public.admin_grant_vendor_access(uuid, uuid, integer, text) from public, anon, authenticated;
revoke all on function public.admin_list_vendor_access_grants(uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.admin_revoke_vendor_access(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.admin_grant_vendor_access(uuid, uuid, integer, text) to service_role;
grant execute on function public.admin_list_vendor_access_grants(uuid, uuid[]) to service_role;
grant execute on function public.admin_revoke_vendor_access(uuid, uuid, text) to service_role;
